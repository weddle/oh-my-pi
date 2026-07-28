/**
 * The guardian gate: one schema-validated model call that decides whether an
 * already-escalated action runs, plus the durable record of that decision.
 *
 * There is no reviewer `Agent`, `ToolSession`, provider conversation, registry
 * identity, or reviewer toolset. A one-shot reviewer needs none of them — the
 * in-tree structured-output precedent (`completeSimple` + an ArkType tool +
 * `extractToolCall` + `validateToolCall`, `src/commit/analysis/summary.ts:55-93`)
 * is the whole mechanism.
 *
 * Failure posture is Codex's, made loud: a runtime failure blocks that one
 * action and leaves the breaker alone, real denials trip the breaker at Codex's
 * constants, and every decision — allow, deny, or unavailable — lands in the
 * session log.
 *
 * v1 has no production caller. Step 3 wires the wrapper.
 */
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { completeSimple, Effort, validateToolCall } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { type } from "arktype";
import { extractToolCall } from "../commit/utils";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import type { CustomEntry } from "../session/session-entries";
import type { ApprovalMode } from "../tools/approval";
import { renderGuardianSystemPrompt } from "./policy";
import { buildGuardianUserPrompt, type GuardianAppealContext, summarizeGuardianAction } from "./prompt";
import { buildGuardianTranscript } from "./transcript";
import {
	GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE,
	GUARDIAN_BREAKER_ENTRY_TYPE,
	GUARDIAN_BREAKER_REASON_PREFIX,
	GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE,
	GUARDIAN_VERDICT_ENTRY_TYPE,
	type GuardianBreakerAudit,
	type GuardianDeniedAction,
	type GuardianGateDeps,
	type GuardianOutcome,
	type GuardianReviewerFallbackDecision,
	type GuardianReviewerFallbackPrompt,
	type GuardianReviewPreparation,
	type GuardianReviewRequest,
	type GuardianRisk,
	type GuardianUserAuthorization,
	type GuardianVerdictAudit,
} from "./types";

/**
 * Codex's `codex-auto-review`, the model its guardian policy was tuned against.
 * Hidden from omp discovery until the catalog allowlists it (Step 1).
 */
export const GUARDIAN_DEFAULT_MODEL = "openai-codex/codex-auto-review";

/**
 * Wall clock for a whole review, both verdict attempts included. Tighter than
 * Codex's 90s (`guardian/mod.rs:46`) because omp's reviewer has no tools and
 * therefore no investigation round trips to pay for; a human waiting on an
 * approval prompt should not wait longer than this for a model to stand in.
 */
export const GUARDIAN_REVIEW_TIMEOUT_MS = 60_000;

/** One retry for a missing or malformed verdict — never for a provider failure. */
export const GUARDIAN_MAX_VERDICT_ATTEMPTS = 2;

/** Consecutive real denials that interrupt the run (`guardian/mod.rs:48`). */
export const GUARDIAN_BREAKER_LIMIT = 3;

/** Rolling review window the denial backstop is measured over (`guardian/mod.rs:50`). */
export const GUARDIAN_BREAKER_WINDOW_SIZE = 50;

/** Denials inside that window that interrupt the run (`guardian/mod.rs:49`). */
export const GUARDIAN_BREAKER_WINDOW_LIMIT = 10;

/** Rationale budget for text handed to the primary agent or the UI. */
export const GUARDIAN_RATIONALE_MAX_CHARS = 300;

/** Output cap for a verdict: four short fields and one sentence of rationale. */
export const GUARDIAN_MAX_OUTPUT_TOKENS = 700;

/** Default page size for the denial picker. */
export const GUARDIAN_RECENT_DENIAL_LIMIT = 10;

/** Argument JSON kept in audit, before masking. */
const GUARDIAN_ARGS_PREVIEW_MAX_CHARS = 2_000;

export const GUARDIAN_VERDICT_TOOL_NAME = "guardian_verdict";

/**
 * The verdict contract. Field names and value sets match the vendored policy
 * exactly: the template emits `critical` and derives `outcome` from
 * `user_authorization`, so a narrower schema would reject valid verdicts.
 */
const GuardianVerdictSchema = type({
	risk_level: "'low'|'medium'|'high'|'critical'",
	user_authorization: "'unknown'|'low'|'medium'|'high'",
	outcome: "'allow'|'deny'",
	rationale: "string",
});

export const GuardianVerdictTool = {
	name: GUARDIAN_VERDICT_TOOL_NAME,
	description:
		"Report the guardian assessment of the planned action: its intrinsic risk, the user authorization the transcript establishes, the resulting allow/deny outcome, and one concise sentence of rationale.",
	parameters: GuardianVerdictSchema,
};

const GUARDIAN_RISKS: Record<string, true> = { low: true, medium: true, high: true, critical: true };
const GUARDIAN_USER_AUTHORIZATIONS: Record<string, true> = { unknown: true, low: true, medium: true, high: true };

function isGuardianRisk(value: unknown): value is GuardianRisk {
	return typeof value === "string" && GUARDIAN_RISKS[value] === true;
}

function isGuardianUserAuthorization(value: unknown): value is GuardianUserAuthorization {
	return typeof value === "string" && GUARDIAN_USER_AUTHORIZATIONS[value] === true;
}

/** Recursively key-sort a JSON-shaped value so the hash is order-independent. */
function canonicalizeJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJson);
	if (!isRecord(value)) return value;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(value).sort()) sorted[key] = canonicalizeJson(value[key]);
	return sorted;
}

/**
 * Fingerprint binding one human appeal to one exact action.
 *
 * This is authorization state, not a verdict cache: it never lets a review be
 * skipped or reused, it only lets the harness prove that the action a human
 * selected is the action now being reviewed.
 */
export function guardianActionHash(
	toolName: string,
	resolvedArgs: Record<string, unknown>,
	approvalMode: ApprovalMode,
): string {
	const canonical = JSON.stringify(canonicalizeJson({ approvalMode, resolvedArgs, toolName }));
	return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

/** Clamp reviewer prose for the agent and the UI. Audit keeps the full text. */
export function clampGuardianRationale(rationale: string): string {
	const trimmed = rationale.trim();
	if (trimmed.length <= GUARDIAN_RATIONALE_MAX_CHARS) return trimmed;
	return `${trimmed.slice(0, GUARDIAN_RATIONALE_MAX_CHARS - 1)}…`;
}

function modelKey(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/**
 * Recover a denial from a persisted `guardian-verdict` entry.
 *
 * Session JSONL is a real boundary — resumed sessions, older schema versions,
 * hand-edited files — so every field the appeal flow depends on is checked
 * instead of asserted. A malformed record is simply not appealable.
 */
function readDeniedAction(entry: CustomEntry): GuardianDeniedAction | undefined {
	const data = entry.data;
	if (!isRecord(data) || data.outcome !== "deny") return undefined;
	const { reviewId, toolCallId, toolName, actionHash, actionSummary, rationale, risk, userAuthorization } = data;
	if (typeof reviewId !== "string" || typeof toolName !== "string" || typeof actionHash !== "string") {
		return undefined;
	}
	if (!isGuardianRisk(risk) || !isGuardianUserAuthorization(userAuthorization)) return undefined;
	return {
		reviewId,
		toolCallId: typeof toolCallId === "string" ? toolCallId : "",
		toolName,
		actionSummary: typeof actionSummary === "string" ? actionSummary : toolName,
		actionHash,
		risk,
		userAuthorization,
		rationale: typeof rationale === "string" ? rationale : "",
		timestamp: entry.timestamp,
	};
}

interface GuardianReviewerResolution {
	model?: Model<Api>;
	/** `provider/id` when resolved, otherwise the selector that failed to resolve. */
	selector: string;
}

interface GuardianAuditDraft {
	reviewId: string;
	toolCallId: string;
	toolName: string;
	escalationReason?: string;
	approvalMode: ApprovalMode;
	argsPreview: string;
	actionSummary: string;
	actionHash: string;
	isSubagent: boolean;
}

export class GuardianGate {
	readonly #deps: GuardianGateDeps;

	/** Real denials since the last allow, non-denial, or reset. */
	#consecutiveDenials = 0;

	/**
	 * Rolling record of the last {@link GUARDIAN_BREAKER_WINDOW_SIZE} reviews,
	 * `true` for a denial. Non-denials occupy a slot without contributing a
	 * denial, which is what makes "10 of the last 50 **reviews**" a rolling
	 * backstop rather than a lifetime denial budget — Codex's
	 * `record_recent_review` (`guardian/mod.rs:115-126`) behaves the same way.
	 */
	readonly #recentReviews: boolean[] = [];

	/** Latched so one wedged reviewer aborts the run once, not once per action. */
	#breakerTripped = false;

	/** At most one appeal is ever pending, and it survives exactly one match. */
	#pendingAppeal: GuardianAppealContext | undefined;

	/** Coalesces simultaneous missing-reviewer prompts within one session. */
	#reviewerPreparation?: Promise<GuardianReviewPreparation>;

	constructor(deps: GuardianGateDeps) {
		this.#deps = deps;
	}
	/**
	 * Whether this surface delegates ordinary approval escalations right now.
	 *
	 * Settings are read for every call so `/guardian` mode changes take effect
	 * immediately. Root `approve-for-me` is a complete approval mode: it creates
	 * the same write/exec prompts as `ask` and routes them here. Read-tier calls
	 * remain automatic. Other interactive root modes keep the human reviewer.
	 *
	 * Headless roots retain the internal `guardian.mode: auto` fallback for
	 * automation when Write or Ask produces a prompt. Subagents remain an
	 * independent axis keyed by `guardian.subagents`; their own approval mode
	 * determines which tiers escalate.
	 */
	isEnabledForSurface(hasUI: boolean): boolean {
		const { modelRegistry, settings } = this.#deps;
		if (this.#deps.isSubagent) return settings.get("guardian.subagents") !== "off";
		if (settings.get("tools.approvalMode") === "approve-for-me") return true;
		if (settings.get("guardian.mode") === "off") return false;
		if (hasUI) return false;
		if (settings.getModelRole("guardian") !== undefined) return true;
		return modelRegistry.getAvailable().some(model => model.provider === "openai-codex");
	}

	/**
	 * Resolve a reviewer before an interactive wrapper starts review.
	 *
	 * A missing configured reviewer is never substituted automatically. An
	 * interactive caller may offer the exact primary model as a session-only
	 * Guardian role or switch the session to Ask. Without a chooser (headless,
	 * SDK, or subagent), review proceeds to the ordinary fail-closed `no-model`
	 * outcome.
	 */
	async prepareReviewer(
		choose?: (prompt: GuardianReviewerFallbackPrompt) => Promise<GuardianReviewerFallbackDecision>,
	): Promise<GuardianReviewPreparation> {
		const reviewer = this.#resolveReviewer();
		if (reviewer.model || !choose) return "guardian";
		if (this.#reviewerPreparation) return this.#reviewerPreparation;

		const pending = (async (): Promise<GuardianReviewPreparation> => {
			const primaryModel = this.#deps.getPrimaryModel();
			const primarySelector = modelKey(primaryModel);
			const decision = await choose({
				missingReviewer: reviewer.selector,
				primaryModel: primarySelector,
			});
			if (decision === "use-primary") {
				this.#deps.settings.overrideModelRoles({ guardian: primarySelector });
				const content =
					`Guardian reviewer ${reviewer.selector} is unavailable; ` +
					`using ${primarySelector} for this session after interactive confirmation.`;
				logger.warn("guardian: user accepted primary model as reviewer", {
					missingReviewer: reviewer.selector,
					substituted: primarySelector,
				});
				this.#deps.appendDisplayOnlyMessage(GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE, content, {
					missingReviewer: reviewer.selector,
					model: primarySelector,
					interactive: true,
				});
				return "guardian";
			}

			this.#deps.settings.override("tools.approvalMode", "ask");
			return "ask";
		})();
		this.#reviewerPreparation = pending;
		try {
			return await pending;
		} finally {
			if (this.#reviewerPreparation === pending) this.#reviewerPreparation = undefined;
		}
	}

	/**
	 * Review one escalated action. Never throws: every failure path is an
	 * outcome, because the caller's job is to block or proceed, not to unwind.
	 */
	async review(req: GuardianReviewRequest): Promise<GuardianOutcome> {
		const reviewId = crypto.randomUUID();
		const startedMs = Date.now();
		const { modelRegistry, obfuscator, sessionManager } = this.#deps;
		const sessionId = sessionManager.getSessionId();

		// Tool arguments reach wrappers after deobfuscation, so this side request
		// must mask its own payload — but only when the session actually has an
		// obfuscator; an empty one is not manufactured here.
		const mask = (text: string): string => obfuscator?.obfuscate(text) ?? text;
		const actionHash = guardianActionHash(req.toolName, req.resolvedArgs, req.approvalMode);
		const draft: GuardianAuditDraft = {
			reviewId,
			toolCallId: req.toolCallId,
			toolName: req.toolName,
			escalationReason: req.escalationReason,
			approvalMode: req.approvalMode,
			argsPreview: mask(previewArgs(req.resolvedArgs)),
			actionSummary: mask(summarizeGuardianAction(req.toolName, req.resolvedArgs)),
			actionHash,
			isSubagent: this.#deps.isSubagent,
		};

		// 1. Resolve per call, so a mid-session role change takes effect at once.
		const reviewer = this.#resolveReviewer();
		const unavailable = (reason: string, attempts: number, transcriptTruncated = false, transcriptDegraded = false) =>
			this.#finalize(
				{
					...draft,
					outcome: "unavailable",
					unavailableReason: reason,
					model: reviewer.selector,
					degradedModel: false,
					durationMs: Date.now() - startedMs,
					transcriptTruncated,
					transcriptDegraded,
					attempts,
					appealConsumed: false,
				},
				{ kind: "unavailable", reason, reviewId },
			);

		const model = reviewer.model;
		if (!model) {
			// An explicit `modelRoles.guardian` that resolves to nothing is never
			// silently replaced by the default or the primary: the user named a
			// reviewer, and substituting another one is exactly the silent
			// substitution this feature exists to avoid.
			return unavailable("no-model", 0);
		}

		// One deadline covers both attempts; `completeSimple` supplies no total
		// wall clock of its own. `AbortSignal.any` is only reachable with a
		// defined caller signal.
		const deadlineSignal = AbortSignal.timeout(GUARDIAN_REVIEW_TIMEOUT_MS);
		const signal = req.signal ? AbortSignal.any([req.signal, deadlineSignal]) : deadlineSignal;

		let apiKey: string | undefined;
		try {
			apiKey = await modelRegistry.getApiKey(model, sessionId, { signal });
		} catch (error) {
			const aborted = abortReason(req.signal, deadlineSignal);
			return unavailable(aborted ?? `no-api-key: ${toError(error).message}`, 0);
		}
		if (!apiKey) return unavailable(abortReason(req.signal, deadlineSignal) ?? "no-api-key", 0);

		// 2. Build and mask. The appeal is matched and consumed here, before the
		// model call, so a timeout cannot silently keep it pending.
		const transcript = buildGuardianTranscript(sessionManager);
		const appeal = this.#consumeAppeal(actionHash);
		const userPrompt = mask(
			buildGuardianUserPrompt({
				sessionId,
				isSubagent: this.#deps.isSubagent,
				transcript,
				toolName: req.toolName,
				resolvedArgs: req.resolvedArgs,
				escalationReason: req.escalationReason,
				approvalMode: req.approvalMode,
				actionHash,
				appeal,
			}),
		);
		const systemPrompt = renderGuardianSystemPrompt();
		// Codex prefers low effort when the reviewer supports it, else the model's
		// own default (`review.rs:741-747`); an unsupported effort would be
		// rejected downstream, so `undefined` means "whatever the model does".
		const reasoning = getSupportedEfforts(model).includes(Effort.Low) ? Effort.Low : undefined;

		// 3-4. Complete and validate. Only a missing or invalid verdict retries.
		let attempts = 0;
		let failureReason = "malformed";
		while (attempts < GUARDIAN_MAX_VERDICT_ATTEMPTS) {
			attempts++;
			let message: AssistantMessage;
			try {
				message = await completeSimple(
					model,
					{
						systemPrompt: [systemPrompt],
						messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
						tools: [GuardianVerdictTool],
					},
					{
						apiKey,
						maxTokens: GUARDIAN_MAX_OUTPUT_TOKENS,
						reasoning,
						toolChoice: { type: "function", name: GUARDIAN_VERDICT_TOOL_NAME },
						promptCacheKey: `guardian:${sessionId}`,
						signal,
					},
				);
			} catch (error) {
				failureReason = abortReason(req.signal, deadlineSignal) ?? `provider-error: ${toError(error).message}`;
				break;
			}
			if (message.stopReason === "aborted") {
				failureReason = abortReason(req.signal, deadlineSignal) ?? "aborted";
				break;
			}
			if (message.stopReason === "error") {
				failureReason = `provider-error: ${message.errorMessage ?? "unknown provider error"}`;
				break;
			}
			const verdict = parseGuardianVerdict(message);
			if (!verdict) {
				failureReason = "malformed";
				continue;
			}
			return this.#finalize(
				{
					...draft,
					outcome: verdict.outcome,
					risk: verdict.risk_level,
					userAuthorization: verdict.user_authorization,
					rationale: verdict.rationale,
					model: reviewer.selector,
					degradedModel: false,
					durationMs: Date.now() - startedMs,
					transcriptTruncated: transcript.truncated,
					transcriptDegraded: transcript.degraded,
					attempts,
					appealConsumed: appeal !== undefined,
				},
				{
					kind: verdict.outcome,
					risk: verdict.risk_level,
					userAuthorization: verdict.user_authorization,
					rationale: clampGuardianRationale(verdict.rationale),
					reviewId,
				},
			);
		}

		return this.#finalize(
			{
				...draft,
				outcome: "unavailable",
				unavailableReason: failureReason,
				model: reviewer.selector,
				degradedModel: false,
				durationMs: Date.now() - startedMs,
				transcriptTruncated: transcript.truncated,
				transcriptDegraded: transcript.degraded,
				attempts,
				appealConsumed: appeal !== undefined,
			},
			{ kind: "unavailable", reason: failureReason, reviewId },
		);
	}

	/** Denials still reachable on the active branch, newest first. */
	listRecentDenials(limit: number = GUARDIAN_RECENT_DENIAL_LIMIT): GuardianDeniedAction[] {
		const denials: GuardianDeniedAction[] = [];
		if (limit <= 0) return denials;
		for (const denial of this.#reachableDenials()) {
			denials.push(denial);
			if (denials.length >= limit) break;
		}
		return denials;
	}

	/**
	 * Arm one exact-action appeal for a reachable denial.
	 *
	 * This never runs the action and never approves it. The next review of that
	 * exact fingerprint gets an elevated-authorization block and is decided by
	 * the guardian again, under the vendored policy's post-denial rule.
	 */
	authorizeRetry(reviewId: string): GuardianDeniedAction | undefined {
		for (const denial of this.#reachableDenials()) {
			if (denial.reviewId !== reviewId) continue;
			this.#pendingAppeal = {
				reviewId: denial.reviewId,
				actionHash: denial.actionHash,
				actionSummary: denial.actionSummary,
			};
			return denial;
		}
		return undefined;
	}

	/** Revoke an appeal whose user-visible retry request could not be delivered. */
	clearPendingAppeal(): void {
		this.#pendingAppeal = undefined;
	}

	/**
	 * Drop authorization and breaker state at a history rewrite. Audit entries
	 * are append-only and stay: an appeal selected on one branch must not
	 * authorize an action on another, but the record of it still happened.
	 * Model-degradation announcements remain latched across rewrites because
	 * they describe the session's reviewer substitution, not branch state.
	 */
	reset(): void {
		this.#consecutiveDenials = 0;
		this.#recentReviews.length = 0;
		this.#breakerTripped = false;
		this.#pendingAppeal = undefined;
	}

	*#reachableDenials(): Generator<GuardianDeniedAction> {
		const branch = this.#deps.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type !== "custom" || entry.customType !== GUARDIAN_VERDICT_ENTRY_TYPE) continue;
			const denial = readDeniedAction(entry);
			if (denial) yield denial;
		}
	}

	#consumeAppeal(actionHash: string): GuardianAppealContext | undefined {
		const pending = this.#pendingAppeal;
		if (!pending || pending.actionHash !== actionHash) return undefined;
		this.#pendingAppeal = undefined;
		return pending;
	}

	/**
	 * Resolve the reviewer for this call.
	 *
	 * Deliberately not `resolveAdvisorRoleSelection` and deliberately not
	 * `formatModelRoleAlias("guardian")`: alias resolution owns built-in priority
	 * defaults (`model-resolver.ts:960-968`), which is the wrong abstraction for
	 * a role whose entire contract is "no substitution for an explicit choice".
	 */
	#resolveReviewer(): GuardianReviewerResolution {
		const { modelRegistry, settings } = this.#deps;
		const availableModels = modelRegistry.getAvailable();
		const matchPreferences = getModelMatchPreferences(settings);

		const explicitRole = settings.getModelRole("guardian");
		if (explicitRole !== undefined) {
			const model = resolveModelRoleValue(explicitRole, availableModels, { settings, matchPreferences }).model;
			return model ? { model, selector: modelKey(model) } : { selector: explicitRole };
		}

		const preferred = resolveModelRoleValue(GUARDIAN_DEFAULT_MODEL, availableModels, {
			settings,
			matchPreferences,
		}).model;
		if (preferred) return { model: preferred, selector: modelKey(preferred) };

		return { selector: GUARDIAN_DEFAULT_MODEL };
	}

	/** Steps 5-7: breakers, then durable audit, then the visible approval card. */
	#finalize(audit: GuardianVerdictAudit, outcome: GuardianOutcome): GuardianOutcome {
		if (outcome.kind === "deny") this.#recordDenial(audit);
		else this.#recordNonDenial();

		this.#deps.sessionManager.appendCustomEntry(GUARDIAN_VERDICT_ENTRY_TYPE, audit);

		if (outcome.kind === "allow") {
			const content =
				`✔ Auto-reviewer approved omp to run ${audit.actionSummary} this time ` +
				`(risk: ${outcome.risk}, user authorization: ${outcome.userAuthorization})`;
			this.#deps.appendDisplayOnlyMessage(GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE, content, {
				reviewId: outcome.reviewId,
				toolCallId: audit.toolCallId,
				toolName: audit.toolName,
				risk: outcome.risk,
				userAuthorization: outcome.userAuthorization,
				rationale: outcome.rationale,
				actionHash: audit.actionHash,
				model: audit.model,
				degradedModel: audit.degradedModel,
			});
		}
		return outcome;
	}

	#recordDenial(audit: GuardianVerdictAudit): void {
		this.#consecutiveDenials++;
		this.#pushReview(true);
		const windowDenials = this.#recentReviews.reduce((count, denied) => count + (denied ? 1 : 0), 0);
		if (this.#breakerTripped) return;
		if (this.#consecutiveDenials < GUARDIAN_BREAKER_LIMIT && windowDenials < GUARDIAN_BREAKER_WINDOW_LIMIT) return;

		this.#breakerTripped = true;
		const reason =
			`${GUARDIAN_BREAKER_REASON_PREFIX} ${this.#consecutiveDenials} consecutive denials, ` +
			`${windowDenials} of the last ${this.#recentReviews.length} reviews denied.`;
		const breaker: GuardianBreakerAudit = {
			reviewId: audit.reviewId,
			reason,
			consecutiveDenials: this.#consecutiveDenials,
			windowDenials,
			windowSize: this.#recentReviews.length,
		};
		this.#deps.sessionManager.appendCustomEntry(GUARDIAN_BREAKER_ENTRY_TYPE, breaker);
		this.#deps.abortSession(reason);
	}

	/**
	 * Codex's `record_guardian_non_denial`, copied deliberately — hiccup-reset
	 * weakness and all. An allow, a runtime `unavailable`, or a caller
	 * cancellation resets the consecutive streak and contributes no denial to the
	 * rolling window, so a wedged provider can never trip the breaker.
	 */
	#recordNonDenial(): void {
		this.#consecutiveDenials = 0;
		this.#pushReview(false);
	}

	#pushReview(denied: boolean): void {
		this.#recentReviews.push(denied);
		if (this.#recentReviews.length > GUARDIAN_BREAKER_WINDOW_SIZE) this.#recentReviews.shift();
	}
}

/** `"cancelled"` for the caller's signal, `"timeout"` for the deadline, else undefined. */
function abortReason(callerSignal: AbortSignal | undefined, deadlineSignal: AbortSignal): string | undefined {
	if (callerSignal?.aborted) return "cancelled";
	if (deadlineSignal.aborted) return "timeout";
	return undefined;
}

function previewArgs(resolvedArgs: Record<string, unknown>): string {
	const json = JSON.stringify(resolvedArgs);
	return json.length > GUARDIAN_ARGS_PREVIEW_MAX_CHARS
		? `${json.slice(0, GUARDIAN_ARGS_PREVIEW_MAX_CHARS - 1)}…`
		: json;
}

function parseGuardianVerdict(message: AssistantMessage): (typeof GuardianVerdictSchema)["infer"] | undefined {
	const toolCall = extractToolCall(message, GUARDIAN_VERDICT_TOOL_NAME);
	if (!toolCall) return undefined;
	try {
		// `validateToolCall` has already checked the payload against the ArkType
		// schema, so this narrows a runtime-validated value — the same contract
		// `src/commit/analysis/summary.ts:88` relies on.
		const validated = validateToolCall([GuardianVerdictTool], toolCall) as (typeof GuardianVerdictSchema)["infer"];
		return validated;
	} catch {
		return undefined;
	}
}
