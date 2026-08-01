/*
 * Source-guided adaptation of OpenAI Codex Guardian at commit 4d1f66b.
 * Copyright 2025 OpenAI.
 * Substantially modified and reimplemented in TypeScript for Oh My Pi.
 * SPDX-License-Identifier: Apache-2.0
 * See ../../NOTICE for provenance and the verbatim/adapted inventory.
 */

/**
 * Guardian approval gate: reviewer resolution, appeals, durable audit, visible
 * decisions, and denial breakers around one session-scoped reviewer runtime.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	resolveRetryFallbackChainKey,
} from "../session/retry-fallback-chains";
import type { CustomEntry } from "../session/session-entries";
import type { ApprovalMode } from "../tools/approval";
import type { ToolApprovalGrant } from "../tools/context";
import type { GuardianAppealContext } from "./prompt";
import { deriveGuardianActionPayload, summarizeGuardianAction } from "./prompt";
import { type GuardianManagerReviewResult, GuardianReviewSessionManager } from "./review-session";
import {
	GUARDIAN_APPROVAL_COVERAGE_ENTRY_TYPE,
	GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE,
	GUARDIAN_BREAKER_ENTRY_TYPE,
	GUARDIAN_BREAKER_REASON_PREFIX,
	GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE,
	GUARDIAN_VERDICT_ENTRY_TYPE,
	type GuardianActionPayload,
	type GuardianApprovalCoverageAudit,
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
 * Hidden from omp discovery until the catalog allowlists it.
 */
export const GUARDIAN_DEFAULT_MODEL = "openai-codex/codex-auto-review";

/** Consecutive real denials that interrupt the run (`guardian/mod.rs:48`). */
export const GUARDIAN_BREAKER_LIMIT = 3;

/** Rolling review window the denial backstop is measured over (`guardian/mod.rs:50`). */
export const GUARDIAN_BREAKER_WINDOW_SIZE = 50;

/** Denials inside that window that interrupt the run (`guardian/mod.rs:49`). */
export const GUARDIAN_BREAKER_WINDOW_LIMIT = 10;

/** Rationale budget for text handed to the primary agent or the UI. */
export const GUARDIAN_RATIONALE_MAX_CHARS = 300;
/** Default page size for the denial picker. */
export const GUARDIAN_RECENT_DENIAL_LIMIT = 10;

/** Argument JSON kept in audit, before masking. */
const GUARDIAN_ARGS_PREVIEW_MAX_CHARS = 2_000;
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

export interface GuardianReviewerResolution {
	model?: Model<Api>;
	/** `provider/id` when resolved, otherwise the selector that failed to resolve. */
	selector: string;
}

/**
 * Resolve the configured reviewer, then its explicitly configured retry
 * fallback chain when the reviewer is absent from the currently available
 * models. Pure catalog lookup — no network. Shared by the gate and every
 * posture surface (`/guardian status`, status line, welcome banner) so they
 * can never disagree about which model would review.
 *
 * Guardian does not otherwise inherit a model-role priority chain: an
 * explicit `modelRoles.guardian` remains authoritative until it is actually
 * unavailable.
 */
export function resolveGuardianReviewer(
	settings: GuardianGateDeps["settings"],
	modelRegistry: GuardianGateDeps["modelRegistry"],
): GuardianReviewerResolution {
	const availableModels = modelRegistry.getAvailable();
	const matchPreferences = getModelMatchPreferences(settings);
	const explicitRole = settings.getModelRole("guardian");
	const selector = explicitRole ?? GUARDIAN_DEFAULT_MODEL;
	const model = resolveModelRoleValue(selector, availableModels, { settings, matchPreferences }).model;
	if (model) return { model, selector: modelKey(model) };
	const fallbackChains = getRetryFallbackChains(settings);
	const fallbackContext = {
		chains: fallbackChains,
		getModelRole: (role: string) => settings.getModelRole(role),
		modelLookup: modelRegistry,
	};
	const chainKey = resolveRetryFallbackChainKey(
		fallbackContext,
		selector,
		undefined,
		explicitRole === undefined ? undefined : "guardian",
	);
	if (chainKey) {
		for (const fallback of findRetryFallbackCandidates(fallbackContext, chainKey, selector, undefined, {
			allowMissingPrimary: true,
		})) {
			const fallbackModel = availableModels.find(
				candidate => candidate.provider === fallback.provider && candidate.id === fallback.id,
			);
			if (fallbackModel) return { model: fallbackModel, selector: modelKey(fallbackModel) };
		}
	}
	return { selector };
}

function maskGuardianActionPayload(
	payload: GuardianActionPayload,
	mask: (text: string) => string,
): GuardianActionPayload {
	switch (payload.type) {
		case "command":
			return {
				...payload,
				command: mask(payload.command),
				...(payload.cwd === undefined ? {} : { cwd: mask(payload.cwd) }),
			};
		case "file-write":
			return { ...payload, path: mask(payload.path) };
		case "file-edit":
			return { ...payload, path: mask(payload.path) };
		case "device":
			return { ...payload, device: mask(payload.device) };
		case "task-dispatch":
			return { ...payload, agents: payload.agents.map(mask) };
		case "eval":
			return payload.language === undefined ? payload : { ...payload, language: mask(payload.language) };
		case "process":
			return {
				...payload,
				op: mask(payload.op),
				...(payload.name === undefined ? {} : { name: mask(payload.name) }),
			};
		case "tool":
			return { ...payload, tool: mask(payload.tool) };
	}
}

interface GuardianAuditDraft {
	reviewId: string;
	toolCallId: string;
	toolName: string;
	escalationReason?: string;
	approvalMode: ApprovalMode;
	argsPreview: string;
	actionSummary: string;
	action: GuardianActionPayload;
	actionHash: string;
	startedAtMs: number;
	isSubagent: boolean;
}

export class GuardianGate {
	readonly #deps: GuardianGateDeps;
	readonly #reviewManager: GuardianReviewSessionManager;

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
		this.#reviewManager = new GuardianReviewSessionManager({
			sessionManager: deps.sessionManager,
			obfuscator: deps.obfuscator,
			isSubagent: deps.isSubagent,
			getApiKey: (model, providerSessionId) => deps.modelRegistry.getApiKey(model, providerSessionId),
			createReviewerCapabilities: deps.createReviewerCapabilities,
			getAdditionalDirectories: deps.getAdditionalDirectories,
		});
	}
	/**
	 * Whether this surface delegates ordinary approval escalations right now.
	 *
	 * Settings are read for every call so `/guardian` changes take effect
	 * immediately. One rule for every surface, root and subagent alike:
	 * `guardian.reviewer` is the single activation axis. `always` reviews every
	 * surface, `headless` reviews only surfaces without a human reader, `off`
	 * leaves escalations to the human (or fail-closed headless denial).
	 *
	 * Subagents never carry `always`/`headless` distinctions of their own:
	 * `createSubagentSettings` stamps a concrete `guardian.reviewer` derived
	 * from `guardian.subagents` at spawn time, so a child reads its own
	 * concrete state here. Which tiers escalate remains the child's own
	 * `tools.approvalMode`.
	 */
	isEnabledForSurface(hasUI: boolean): boolean {
		switch (this.#deps.settings.get("guardian.reviewer")) {
			case "always":
				return true;
			case "headless":
				return !hasUI;
			default:
				return false;
		}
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

			// Decline: turn the reviewer off on Guardian's own axis — never write
			// `tools.approvalMode`, which is shared with upstream binaries. The
			// stored approval mode governs from the next call; this call still
			// falls back to a human prompt ("ask" preparation).
			const storedMode = this.#deps.settings.get("tools.approvalMode");
			this.#deps.settings.override("guardian.reviewer", "off");
			this.#deps.appendDisplayOnlyMessage(
				GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE,
				`Guardian reviewer ${reviewer.selector} is unavailable and was declined; Guardian is off — ` +
					`approval mode ${storedMode} now governs.`,
				{ missingReviewer: reviewer.selector, interactive: true, declined: true },
			);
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
		const { obfuscator } = this.#deps;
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
			action: maskGuardianActionPayload(deriveGuardianActionPayload(req.toolName, req.resolvedArgs), mask),
			actionHash,
			startedAtMs: startedMs,
			isSubagent: this.#deps.isSubagent,
		};
		const reviewer = this.#resolveReviewer();
		const unavailable = (
			reason: string,
			details: Partial<
				Pick<
					GuardianVerdictAudit,
					| "attempts"
					| "durationMs"
					| "transcriptTruncated"
					| "transcriptDegraded"
					| "appealConsumed"
					| "reviewSessionKind"
					| "transcriptMode"
					| "actionTruncated"
					| "inspectionCalls"
					| "reviewAttempts"
					| "inspectionTrace"
					| "usage"
					| "timeToFirstTokenMs"
				>
			> = {},
		): GuardianOutcome =>
			this.#finalize(
				{
					...draft,
					outcome: "unavailable",
					unavailableReason: mask(reason),
					model: reviewer.selector,
					degradedModel: false,
					durationMs: details.durationMs ?? Date.now() - startedMs,
					transcriptTruncated: details.transcriptTruncated ?? false,
					transcriptDegraded: details.transcriptDegraded ?? false,
					attempts: details.attempts ?? 0,
					appealConsumed: details.appealConsumed ?? false,
					reviewSessionKind: details.reviewSessionKind,
					transcriptMode: details.transcriptMode,
					actionTruncated: details.actionTruncated,
					inspectionCalls: details.inspectionCalls,
					reviewAttempts: details.reviewAttempts,
					inspectionTrace: details.inspectionTrace,
					usage: details.usage,
					timeToFirstTokenMs: details.timeToFirstTokenMs,
					isSubagent: draft.isSubagent,
				},
				{ kind: "unavailable", reason: mask(reason), reviewId },
			);

		const model = reviewer.model;
		if (!model) return unavailable("no-model");

		// Consume a matching appeal before review starts: timeout/cancellation must
		// never leave one-use authorization armed for a later action.
		const appeal = this.#consumeAppeal(actionHash);
		let result: GuardianManagerReviewResult;
		try {
			result = await this.#reviewManager.review({ request: req, model, actionHash, appeal });
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return unavailable(`reviewer-error: ${reason}`, { appealConsumed: appeal !== undefined });
		}
		const auditDetails = {
			model: reviewer.selector,
			degradedModel: false,
			durationMs: result.stats.durationMs,
			transcriptTruncated: result.transcriptTruncated,
			transcriptDegraded: result.transcriptDegraded,
			attempts: result.stats.providerTurns,
			appealConsumed: appeal !== undefined,
			reviewSessionKind: result.reviewSessionKind,
			transcriptMode: result.transcriptMode,
			actionTruncated: result.actionTruncated,
			inspectionCalls: result.stats.inspectionCalls,
			reviewAttempts: result.stats.reviewAttempts,
			inspectionTrace: result.stats.inspectionTrace,
			usage: result.stats.usage,
			timeToFirstTokenMs: result.stats.timeToFirstTokenMs,
		};
		const verdict = result.verdict;
		if (!verdict) {
			return unavailable(result.failure?.reason ?? "reviewer-unavailable", auditDetails);
		}
		const rationale = mask(verdict.rationale);
		return this.#finalize(
			{
				...draft,
				...auditDetails,
				outcome: verdict.outcome,
				risk: verdict.risk_level,
				userAuthorization: verdict.user_authorization,
				rationale,
			},
			{
				kind: verdict.outcome,
				risk: verdict.risk_level,
				userAuthorization: verdict.user_authorization,
				rationale: clampGuardianRationale(rationale),
				reviewId,
			},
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
		this.#reviewManager.reset();
	}

	/** Persist bounded nested-call coverage after an auto-approved root finishes. */
	recordApprovalCoverage(grant: ToolApprovalGrant): void {
		if (grant.source !== "guardian") return;
		const coveredCallIds = [...grant.coverage.coveredCallIds];
		const audit: GuardianApprovalCoverageAudit = {
			rootToolCallId: grant.rootToolCallId,
			coveredCallIds,
			coveredCallCount: coveredCallIds.length + grant.coverage.overflowCount,
			overflowCount: grant.coverage.overflowCount,
		};
		this.#deps.sessionManager.appendCustomEntry(GUARDIAN_APPROVAL_COVERAGE_ENTRY_TYPE, audit);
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
	 * Resolve the configured reviewer, then its explicitly configured retry
	 * fallback chain when the reviewer is absent from the currently available
	 * models.
	 *
	 * Guardian does not otherwise inherit a model-role priority chain: an
	 * explicit `modelRoles.guardian` remains authoritative until it is actually
	 * unavailable.
	 */
	#resolveReviewer(): GuardianReviewerResolution {
		return resolveGuardianReviewer(this.#deps.settings, this.#deps.modelRegistry);
	}

	/** Steps 5-7: breakers, then durable audit, then the visible approval card. */
	#finalize(audit: GuardianVerdictAudit, outcome: GuardianOutcome): GuardianOutcome {
		audit.completedAtMs = Date.now();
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

function previewArgs(resolvedArgs: Record<string, unknown>): string {
	const json = JSON.stringify(resolvedArgs);
	return json.length > GUARDIAN_ARGS_PREVIEW_MAX_CHARS
		? `${json.slice(0, GUARDIAN_ARGS_PREVIEW_MAX_CHARS - 1)}…`
		: json;
}
