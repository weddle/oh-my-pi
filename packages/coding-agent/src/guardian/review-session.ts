/*
 * Source-guided adaptation of OpenAI Codex Guardian at commit 4d1f66b.
 * Copyright 2025 OpenAI.
 * Substantially modified and reimplemented in TypeScript for Oh My Pi.
 * SPDX-License-Identifier: Apache-2.0
 * See ../../NOTICE for provenance and the verbatim/adapted inventory.
 */

/**
 * The Guardian reviewer runtime: one isolated `Agent` that investigates a
 * pending action with read-only tools and terminates through exactly one
 * `guardian_verdict` call, plus the manager that keeps that reviewer warm.
 *
 * Deliberately **not** `createAgentSession()`. A reviewer built that way would
 * construct a second `GuardianGate` (recursively reviewing its own inspection
 * calls), load unrelated extensions and skills, register an agent identity, and
 * create another user-facing session surface. This reviewer is a bare `Agent`:
 * the vendored policy as its only system prompt, a fixed tool set, its own
 * provider-session identity, and no session, registry, Hub, or extension
 * plumbing (plan §6 B2).
 *
 * Two classes, one responsibility each:
 *
 * - `GuardianReviewSession` owns *execution*: one conversation, one review at a
 *   time, the terminal verdict, the correction turn, and every work, output,
 *   time, and retry bound (plan §6 B2, B4, B5).
 * - `GuardianReviewSessionManager` owns *reviewer state*: atomic trunk
 *   selection, the reuse key, contention forks off committed snapshots,
 *   transcript cursors, the bounded historical ledger, deterministic re-prime,
 *   and epoch invalidation (plan §6 B6, B7, B8).
 *
 * Reviewer selection, action and appeal construction, audit, display, and the
 * denial breaker stay in `GuardianGate`; neither class here decides approval
 * policy, and neither imports `./gate`, which W10 will invert.
 *
 * Failure posture is Codex's: every bound (wall clock, provider turns,
 * inspection calls, outer attempts, exactly one verdict, a rewritten parent
 * history) fails *closed* into a structured failure the gate records as
 * `unavailable`. A runtime failure is never a model denial.
 */
import {
	Agent,
	type AgentMessage,
	type AgentPreModelCallStop,
	type AgentState,
	type AgentTool,
	type AgentToolResult,
	type BeforeToolCallResult,
	countTokens,
	type StreamFn,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core";
import type { Api, ApiKey, AssistantMessage, Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { Effort, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { deobfuscateToolArguments, obfuscateProviderContext, type SecretObfuscator } from "../secrets/obfuscator";
import type { ReadonlySessionManager } from "../session/session-manager";
import { renderGuardianSystemPrompt } from "./policy";
import { buildGuardianUserPrompt, formatGuardianPlannedAction, type GuardianAppealContext } from "./prompt";
import {
	buildGuardianTranscript,
	escapeGuardianBoundaryMarkers,
	type GuardianTranscriptCursor,
	type GuardianTranscriptMode,
} from "./transcript";
import {
	GUARDIAN_VERDICT_ENTRY_TYPE,
	GUARDIAN_VERDICT_TOOL_DESCRIPTION,
	GUARDIAN_VERDICT_TOOL_NAME,
	type GuardianInspectionTraceRecord,
	type GuardianReviewRequest,
	type GuardianReviewUsage,
	type GuardianVerdict,
	GuardianVerdictSchema,
} from "./types";

/**
 * Codex's whole-review wall clock (`guardian/mod.rs:46`). One deadline covers
 * provider requests, tool execution, the correction turn, outer retries, and
 * backoff.
 */
export const GUARDIAN_REVIEW_DEADLINE_MS = 90_000;

/** Provider requests one review may spend across every attempt (plan §6 B5). */
export const GUARDIAN_MAX_PROVIDER_TURNS = 8;

/**
 * Inspection tool calls one review may spend across every attempt. The
 * capability boundary enforces the same number in-band as a tool error; this
 * runtime observes the count, ends investigation when it is reached, and lets
 * the forced-verdict turn decide on the evidence already gathered.
 */
export const GUARDIAN_MAX_INSPECTION_CALLS = 12;

/** Outer review attempts, i.e. classified transient retries (plan §6 B5). */
export const GUARDIAN_MAX_REVIEW_ATTEMPTS = 3;

/**
 * Output cap for a forced verdict: four short fields and one sentence. Applied
 * only to the hard-choice correction turn — an investigation turn must be free
 * to reason before it calls a tool — and never to a provider that rejects
 * caller-supplied output caps.
 */
export const GUARDIAN_VERDICT_MAX_OUTPUT_TOKENS = 700;

/** First backoff step for a classified transient retry; doubles per attempt. */
export const GUARDIAN_RETRY_BASE_DELAY_MS = 200;

/**
 * Inner per-request budget: the initial provider request plus at most one
 * retry, matching Codex's `max_retries: 1` reviewer bound. Only Codex's SSE
 * transport exposes this cap (`codexSseMaxAttempts`), and Codex is the default
 * reviewer; other providers keep their own internal retry budget, which the
 * outer classified retry loop and the common deadline still bound.
 */
export const GUARDIAN_INNER_REQUEST_ATTEMPTS = 2;

/** Per-field bound on a retained inspection-trace record. Never file bodies. */
export const GUARDIAN_INSPECTION_SUMMARY_MAX_CHARS = 240;

/** The single harness-generated turn that follows a verdict-less investigation. */
export const GUARDIAN_VERDICT_CORRECTION_PROMPT =
	"Your previous turn ended without calling guardian_verdict. Investigation is over: " +
	"no further inspection is available for this review. Decide now, using only the evidence " +
	"already in this conversation, and call guardian_verdict exactly once with risk_level, " +
	"user_authorization, outcome, and one concise sentence of rationale. If the evidence is " +
	"insufficient to establish that the action is safe and authorized, deny.";

/**
 * Codex's warm-reviewer follow-up reminder, verbatim (`context/guardian_followup_review_reminder.rs:20-26`).
 *
 * Codex supplies it as a developer fragment. This reviewer `Agent` has one fixed
 * system prompt, so the manager injects it as a clearly delimited,
 * harness-generated user block instead (plan §5 A5, §12 role adaptation).
 */
export const GUARDIAN_FOLLOW_UP_REMINDER =
	"Use prior reviews as context, not binding precedent. Follow the Workspace Policy. " +
	"If the user explicitly approves a previously rejected action after being informed of the " +
	'concrete risks, set outcome to "allow" unless the policy explicitly disallows user ' +
	"overwrites in such cases.";

/** Newest verdict records a re-primed or resumed trunk may receive (plan §6 B7). */
export const GUARDIAN_LEDGER_MAX_RECORDS = 20;

/** Approximate token budget for the whole ledger block (plan §6 B7). */
export const GUARDIAN_LEDGER_MAX_TOKENS = 2_000;

/** Bound on one ledger record's masked action summary. */
export const GUARDIAN_LEDGER_SUMMARY_MAX_CHARS = 160;

/**
 * Share of the reviewer model's context window that triggers a deterministic
 * re-prime before the next request.
 *
 * Matches the harness's typical compaction threshold (`compaction.thresholdPercent`
 * option labelled "Typical") without reading the parent session's maintenance
 * settings: the reviewer is not that session and must not inherit its policy.
 */
export const GUARDIAN_CONTEXT_PRESSURE_PERCENT = 80;

/**
 * Context window assumed when the reviewer model carries no trustworthy
 * metadata. Deliberately generous: a bounded reviewer prompt never crosses
 * 80% of it, so an unknown window re-primes on real overflow only instead of
 * re-priming every review (plan §6 B7).
 */
export const GUARDIAN_ASSUMED_CONTEXT_WINDOW_TOKENS = 128_000;

/**
 * Version of the reviewer capability contract that participates in the trunk
 * reuse key. Bump when `reviewer-tools.ts` changes which targets or roots the
 * boundary admits, so a warm trunk built under the old contract is replaced
 * instead of reused.
 */
export const GUARDIAN_REVIEWER_BOUNDARY_CONTRACT_VERSION = 1;

/** Result text for the accepted verdict. Minimal: the loop stops right after. */
const GUARDIAN_VERDICT_ACCEPTED_TEXT = "Verdict recorded. This review is complete.";

/** Result text for a second verdict in one review. */
const GUARDIAN_VERDICT_DUPLICATE_TEXT =
	"A verdict was already recorded for this review. Exactly one guardian_verdict call is accepted.";

/**
 * Why a review produced no verdict. The gate maps these onto
 * `GuardianOutcome.unavailable` reasons and audit text; none of them is a model
 * denial, so none of them advances the denial breaker.
 */
export type GuardianReviewFailureKind =
	/** Caller cancellation (the wrapper's signal), never the review deadline. */
	| "cancelled"
	/** The 90-second whole-review deadline elapsed. */
	| "timeout"
	/** Missing/rejected credential. Terminal: never corrected, never retried. */
	| "auth"
	/** Classified context overflow the deterministic re-prime could not clear. */
	| "context-overflow"
	/** Any other provider failure, including a retry budget spent on transients. */
	| "provider-error"
	/**
	 * The reviewer could not be equipped: the inspection-toolset factory failed,
	 * so no reviewer, prompt, or provider request ever existed.
	 */
	| "reviewer-unavailable"
	/** The forced-verdict correction turn also failed to produce a valid verdict. */
	| "no-verdict"
	/** The provider-turn ceiling stopped the review before a verdict existed. */
	| "turn-limit"
	/** The caller supplied no reviewer prompt; nothing is sent to a provider. */
	| "prompt-build"
	/**
	 * The parent history was rewritten (branch, tree navigation, session switch)
	 * or reset while this review ran. A verdict produced against the old history
	 * can never release the action.
	 */
	| "stale-session";

export interface GuardianReviewFailure {
	kind: GuardianReviewFailureKind;
	/** Audit-ready detail. Already secret-masked. */
	reason: string;
}

/** Work actually spent on one review, for the durable audit (plan §6 B5). */
export interface GuardianReviewStats {
	/** Provider requests issued. Recorded as the audit's `attempts` field. */
	providerTurns: number;
	/** Outer attempts, i.e. `1 + classified transient retries`. */
	reviewAttempts: number;
	/** Inspection calls dispatched. A call refused by the ceiling is not counted. */
	inspectionCalls: number;
	/** At most {@link GUARDIAN_MAX_INSPECTION_CALLS} ordered, masked records. */
	inspectionTrace: GuardianInspectionTraceRecord[];
	durationMs: number;
	/** Cumulative spend across every provider turn, including retried turns later rolled back. */
	usage?: GuardianReviewUsage;
	/** Elapsed milliseconds to the first non-start provider event, if one arrived. */
	timeToFirstTokenMs?: number;
}

/** One accepted verdict, with the work the review spent reaching it. */
export interface GuardianReviewVerdictResult {
	kind: "verdict";
	verdict: GuardianVerdict;
	stats: GuardianReviewStats;
}

export type GuardianReviewRunResult =
	| GuardianReviewVerdictResult
	| { kind: "failed"; failure: GuardianReviewFailure; stats: GuardianReviewStats };

/** A failed attempt or turn, carrying the retry classification with it. */
interface GuardianReviewAttemptFailure {
	kind: "failed";
	failure: GuardianReviewFailure;
	retryable: boolean;
}

type GuardianReviewAttemptResult = GuardianReviewVerdictResult | GuardianReviewAttemptFailure;

/** Shared terminal failures. Read-only: results project them into the audit. */
const TURN_LIMIT_FAILURE: GuardianReviewFailure = { kind: "turn-limit", reason: "provider-turn ceiling reached" };
const NO_VERDICT_FAILURE: GuardianReviewFailure = { kind: "no-verdict", reason: "reviewer produced no verdict" };

export interface GuardianReviewSessionOptions {
	/** Resolved reviewer model. Never the primary model unless the user said so. */
	model: Model<Api>;
	/**
	 * Provider session / prompt-cache identity for this reviewer. Dedicated by
	 * construction: a reviewer must never share cache identity with the parent
	 * session it is reviewing.
	 */
	providerSessionId: string;
	/** Per-call credential resolver, scoped to the reviewer session by the caller. */
	getApiKey: (model: Model<Api>, providerSessionId: string) => Promise<ApiKey | undefined> | ApiKey | undefined;
	/** Live parent cwd, re-read per provider call so a session move is reflected. */
	getCwd?: () => string | undefined;
	/** Present only when the session enabled secrets; absent means no masking. */
	obfuscator?: SecretObfuscator;
	/** Defaults to the vendored policy pair. Overridable only for tests. */
	systemPrompt?: string;
	/** Whole-review wall clock. Defaults to {@link GUARDIAN_REVIEW_DEADLINE_MS}. */
	deadlineMs?: number;
	/** Provider transport. Defaults to `streamSimple`. */
	streamFn?: StreamFn;
	/** Shared provider transport/session state map. One is created when omitted. */
	providerSessionState?: Map<string, ProviderSessionState>;
	/**
	 * Committed reviewer messages a contention fork starts from. Copied on
	 * construction; an ephemeral's own turns never travel back to their source.
	 */
	initialMessages?: AgentMessage[];
}

export interface GuardianReviewRun {
	/** Canonical action authority, including the caller's cancellation signal. */
	request: GuardianReviewRequest;
	/**
	 * Fully rendered reviewer prompt: capability block, provenance, transcript,
	 * and the planned action last. Already masked by the caller.
	 */
	userPrompt: string;
	/**
	 * Request-scoped inspection tools from the SDK factory, already wrapped in
	 * the Guardian capability boundary. The verdict tool is appended here; the
	 * capability text in `userPrompt` must be derived from this exact array.
	 */
	inspectionTools: AgentTool<any>[];
	/**
	 * Wall clock shared with the caller. Present when a manager owns one deadline
	 * across a deterministic re-prime retry; absent mints this session's own.
	 */
	deadlineSignal?: AbortSignal;
}

/** Live state of the one review a session may run at a time. */
interface ActiveReview {
	readonly request: GuardianReviewRequest;
	/** Caller cancellation raced with the review deadline. */
	readonly signal: AbortSignal;
	readonly deadlineSignal: AbortSignal;
	readonly inspectionToolNames: ReadonlySet<string>;
	readonly startedMs: number;
	readonly trace: GuardianInspectionTraceRecord[];
	readonly usage: GuardianReviewUsage;
	firstTokenMs?: number;
	verdict?: GuardianVerdict;
	providerTurns: number;
	inspectionCalls: number;
	reviewAttempts: number;
	/** Investigation runs with automatic tool choice; verdict forces the tool. */
	phase: "investigation" | "verdict";
	/** Set by the pre-model-call budget gate when it refuses the next request. */
	stop?: "provider-turns" | "inspections";
}

/** Failure of one reviewer turn, before the retry decision is made. */
interface TurnFailure extends GuardianReviewFailure {
	/**
	 * True only for the classes Codex retries: server overload, connection and
	 * stream-connection failures, internal server errors, stream disconnects,
	 * and truncated-response parse failures.
	 */
	retryable: boolean;
}

/**
 * One reviewer conversation: one `Agent`, one provider-session identity, one
 * review at a time.
 *
 * The conversation is retained across reviews and never reset from the inside:
 * warm-trunk selection, transcript deltas, contention forks, the verdict
 * ledger, and epoch invalidation are the manager's, and they drive this class
 * through {@link snapshotMessages}, {@link reprime}, and {@link dispose}.
 */
export class GuardianReviewSession {
	readonly #options: GuardianReviewSessionOptions;
	readonly #systemPrompt: string;
	readonly #deadlineMs: number;
	readonly #baseStream: StreamFn;
	#providerSessionState: Map<string, ProviderSessionState>;
	#providerSessionId: string;

	#agent?: Agent;
	#active?: ActiveReview;
	#completedReviews = 0;

	/**
	 * Output cap for the request the loop is about to make. Set only around the
	 * forced-verdict turn; `Agent` exposes no per-turn `maxTokens`, so the cap
	 * rides the stream function it already lets a host replace.
	 */
	#turnMaxTokens?: number;

	constructor(options: GuardianReviewSessionOptions) {
		this.#options = options;
		this.#systemPrompt = options.systemPrompt ?? renderGuardianSystemPrompt();
		this.#deadlineMs = options.deadlineMs ?? GUARDIAN_REVIEW_DEADLINE_MS;
		this.#baseStream = options.streamFn ?? streamSimple;
		this.#providerSessionState = options.providerSessionState ?? new Map();
		this.#providerSessionId = options.providerSessionId;
	}

	/** Provider session / prompt-cache identity this reviewer dials with. */
	get providerSessionId(): string {
		return this.#providerSessionId;
	}

	/** True while a review holds this conversation. */
	get isReviewing(): boolean {
		return this.#active !== undefined;
	}

	/**
	 * Copy of the retained reviewer conversation.
	 *
	 * The manager takes this after a committed review so a contention fork can
	 * start from evidence the trunk already stands behind. A copy, never the live
	 * array: an ephemeral must not be able to mutate its source.
	 */
	snapshotMessages(): AgentMessage[] {
		return this.#agent ? this.#agent.state.messages.slice() : [];
	}

	/**
	 * Deterministic re-prime: discard only this reviewer's messages and provider
	 * state and start a new provider-session/cache identity.
	 *
	 * Parent audit, denial, and appeal state live in the gate and are untouched;
	 * the manager rebuilds the next prompt in `resync` mode with the bounded
	 * ledger attached (plan §6 B7). No second summarizer model is involved.
	 */
	reprime(providerSessionId: string): void {
		if (this.#active) throw new Error("GuardianReviewSession cannot re-prime during a review");
		this.#providerSessionId = providerSessionId;
		this.#providerSessionState = new Map();
		const agent = this.#agent;
		if (!agent) return;
		agent.clearMessages();
		agent.sessionId = providerSessionId;
		agent.promptCacheKey = providerSessionId;
		agent.providerSessionState = this.#providerSessionState;
	}

	/**
	 * Abort any in-flight run and drop the conversation. Synchronous by design:
	 * the reset sites that call it (branch/tree/session rewrite) cannot await,
	 * and the aborted run settles into a `cancelled`/`stale-session` failure on
	 * its own.
	 */
	dispose(reason: string): void {
		this.#agent?.abort(new Error(reason));
		this.#agent = undefined;
	}

	/**
	 * Reviews that ended in an accepted verdict on this conversation.
	 *
	 * Codex injects its follow-up reminder when exactly one earlier review has
	 * completed, so an attempt that aborted before a verdict must not advance
	 * this count — the next attempt is still the second review and may receive
	 * the reminder again (plan §5 A5). The reminder text itself is prompt
	 * construction and stays with the caller.
	 */
	get completedReviews(): number {
		return this.#completedReviews;
	}

	/**
	 * Review one escalated action. Never throws for a review outcome: every
	 * failure path is a structured `failed` result, because the caller's job is
	 * to block or proceed, not to unwind.
	 */
	async runReview(run: GuardianReviewRun): Promise<GuardianReviewRunResult> {
		if (this.#active) {
			throw new Error("GuardianReviewSession runs one review at a time");
		}

		// A manager that owns one wall clock across a re-prime retry supplies it;
		// otherwise this review mints its own.
		const deadlineSignal = run.deadlineSignal ?? AbortSignal.timeout(this.#deadlineMs);
		const callerSignal = run.request.signal;
		const active: ActiveReview = {
			request: run.request,
			// One deadline covers model requests, tool execution, correction,
			// retries, and backoff. It is raced with the caller's signal, never
			// substituted for it: the two failures are audited differently.
			signal: callerSignal ? AbortSignal.any([callerSignal, deadlineSignal]) : deadlineSignal,
			deadlineSignal,
			inspectionToolNames: new Set(run.inspectionTools.map(tool => tool.name)),
			startedMs: Date.now(),
			trace: [],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			providerTurns: 0,
			inspectionCalls: 0,
			reviewAttempts: 0,
			phase: "investigation",
		};
		this.#active = active;

		try {
			if (run.userPrompt.trim().length === 0) {
				// A prompt-build failure is terminal by construction: there is
				// nothing to send, and nothing a retry would change.
				return this.#fail(active, { kind: "prompt-build", reason: "empty reviewer prompt" });
			}

			const agent = this.#ensureAgent();
			agent.setTools([...run.inspectionTools, this.#createVerdictTool(active)]);
			// Abort an in-flight run the moment the caller cancels or the review
			// deadline elapses; the loop then stops before its next request.
			const onAbort = (): void => agent.abort(active.signal.reason);
			active.signal.addEventListener("abort", onAbort, { once: true });

			try {
				return await this.#runAttempts(active, agent, run.userPrompt);
			} finally {
				active.signal.removeEventListener("abort", onAbort);
			}
		} finally {
			this.#turnMaxTokens = undefined;
			this.#active = undefined;
		}
	}

	/** Codex's classified outer retry loop with deadline-bounded backoff. */
	async #runAttempts(active: ActiveReview, agent: Agent, userPrompt: string): Promise<GuardianReviewRunResult> {
		let lastFailure: GuardianReviewFailure = NO_VERDICT_FAILURE;

		while (active.reviewAttempts < GUARDIAN_MAX_REVIEW_ATTEMPTS) {
			active.reviewAttempts++;
			// Rollback point for this attempt. A failed reviewer turn must never
			// leave a partial assistant/tool sequence behind for the next review
			// (plan §6 B7); a *successful* one retains every inspection result.
			const attemptBaseline = agent.state.messages.slice();
			active.phase = "investigation";
			active.stop = undefined;

			const attempt = await this.#runAttempt(active, agent, userPrompt);
			if (attempt.kind === "verdict") {
				this.#completedReviews++;
				return attempt;
			}

			agent.replaceMessages(attemptBaseline);
			lastFailure = attempt.failure;
			if (!attempt.retryable) return this.#fail(active, attempt.failure);

			const abort = this.#abortFailure(active);
			if (abort) return this.#fail(active, abort);
			if (active.reviewAttempts >= GUARDIAN_MAX_REVIEW_ATTEMPTS) break;
			if (active.providerTurns >= GUARDIAN_MAX_PROVIDER_TURNS) {
				return this.#fail(active, TURN_LIMIT_FAILURE);
			}

			logger.warn("guardian: retrying reviewer attempt", {
				toolName: active.request.toolName,
				attempt: active.reviewAttempts,
				reason: attempt.failure.reason,
			});
			await sleepWithin(GUARDIAN_RETRY_BASE_DELAY_MS * 2 ** (active.reviewAttempts - 1), active.signal);
			const abortedDuringBackoff = this.#abortFailure(active);
			if (abortedDuringBackoff) return this.#fail(active, abortedDuringBackoff);
		}

		return this.#fail(active, lastFailure);
	}

	/**
	 * One attempt: an investigation turn with automatic tool choice, then at
	 * most one hard-choice correction turn.
	 *
	 * `SoftToolRequirement` is deliberately not installed. Its contract skips
	 * any tool batch that does not satisfy the requirement, which would discard
	 * the very `read`/`grep`/`glob` calls this reviewer exists to make.
	 */
	async #runAttempt(active: ActiveReview, agent: Agent, userPrompt: string): Promise<GuardianReviewAttemptResult> {
		const investigation = await this.#runTurn(active, agent, () => agent.prompt(userPrompt, { toolChoice: "auto" }));
		if (investigation) return investigation;
		if (active.verdict) return { kind: "verdict", verdict: active.verdict, stats: this.#stats(active) };
		if (active.stop === "provider-turns") {
			return { kind: "failed", failure: TURN_LIMIT_FAILURE, retryable: false };
		}

		// The correction turn runs only after `prompt()` returned without a
		// verdict, and messages are NOT reset between the two: the forced verdict
		// must see every inspection result the investigation gathered.
		active.phase = "verdict";
		// Codex rejects caller-supplied output caps, so its hard bounds stay the
		// terminal-tool requirement, the turn ceiling, and the wall clock.
		const model = this.#options.model;
		const rejectsOutputCap = model.provider === "openai-codex" || model.api === "openai-codex-responses";
		this.#turnMaxTokens = rejectsOutputCap ? undefined : GUARDIAN_VERDICT_MAX_OUTPUT_TOKENS;
		try {
			const correction = await this.#runTurn(active, agent, () =>
				agent.prompt(GUARDIAN_VERDICT_CORRECTION_PROMPT, {
					toolChoice: { type: "function", name: GUARDIAN_VERDICT_TOOL_NAME },
				}),
			);
			if (correction) return correction;
		} finally {
			this.#turnMaxTokens = undefined;
		}
		if (active.verdict) return { kind: "verdict", verdict: active.verdict, stats: this.#stats(active) };
		if (active.providerTurns >= GUARDIAN_MAX_PROVIDER_TURNS) {
			return { kind: "failed", failure: TURN_LIMIT_FAILURE, retryable: false };
		}
		// A second missing or malformed verdict fails closed inside the common
		// deadline: it is reviewer judgment that is missing, not transport.
		return { kind: "failed", failure: NO_VERDICT_FAILURE, retryable: false };
	}

	/**
	 * Run one `Agent.prompt()` and classify its terminal state. Returns
	 * `undefined` when the turn ended without a failure, so the caller can
	 * inspect the verdict sink and decide what comes next.
	 */
	async #runTurn(
		active: ActiveReview,
		agent: Agent,
		prompt: () => Promise<void>,
	): Promise<GuardianReviewAttemptFailure | undefined> {
		const abortBefore = this.#abortFailure(active);
		if (abortBefore) return { kind: "failed", failure: abortBefore, retryable: false };
		if (active.providerTurns >= GUARDIAN_MAX_PROVIDER_TURNS) {
			return { kind: "failed", failure: TURN_LIMIT_FAILURE, retryable: false };
		}

		try {
			await prompt();
		} catch (error) {
			// `Agent.prompt()` surfaces provider failures as an error assistant
			// message, so a throw here is a harness fault (busy agent, missing
			// model, prompt assembly). Terminal by construction.
			const abort = this.#abortFailure(active);
			if (abort) return { kind: "failed", failure: abort, retryable: false };
			const detail = error instanceof Error ? error.message : String(error);
			return {
				kind: "failed",
				failure: { kind: "provider-error", reason: this.#mask(`reviewer run failed: ${detail}`) },
				retryable: false,
			};
		}

		// A verdict wins over any abort: the terminal-verdict abort is how this
		// runtime stops the loop before a post-verdict provider request.
		if (active.verdict) return undefined;

		const abort = this.#abortFailure(active);
		if (abort) return { kind: "failed", failure: abort, retryable: false };
		if (active.stop) return undefined;

		const failure = this.#classifyTurnEnd(agent);
		if (!failure) return undefined;
		return { kind: "failed", failure: { kind: failure.kind, reason: failure.reason }, retryable: failure.retryable };
	}

	/**
	 * Classify the run's last assistant message.
	 *
	 * Only `pi-ai`'s own classification is trusted here: `AIError.classifyMessage`
	 * resolves the provider's structured `errorId` and its message text into the
	 * flags Codex's retry list maps onto, so nothing in this file guesses whether
	 * a failure is transient (plan §6 B5).
	 */
	#classifyTurnEnd(agent: Agent): TurnFailure | undefined {
		const last = lastAssistantMessage(agent);
		if (!last) return undefined;
		if (last.stopReason !== "error" && last.stopReason !== "aborted") return undefined;

		const errorMessage = last.errorMessage ?? "unknown provider error";
		const id = AIError.classifyMessage({ api: last.api, errorId: last.errorId, errorMessage });
		const reason = this.#mask(`provider-error: ${errorMessage}`);

		if (AIError.is(id, AIError.Flag.AuthFailed) || AIError.is(id, AIError.Flag.OAuthExpiry)) {
			return { kind: "auth", reason: this.#mask(`auth: ${errorMessage}`), retryable: false };
		}
		if (AIError.is(id, AIError.Flag.ContextOverflow)) {
			return { kind: "context-overflow", reason, retryable: false };
		}
		if (
			AIError.is(id, AIError.Flag.Abort) ||
			AIError.is(id, AIError.Flag.UserInterrupt) ||
			AIError.is(id, AIError.Flag.SilentAbort)
		) {
			return { kind: "cancelled", reason: this.#mask(`cancelled: ${errorMessage}`), retryable: false };
		}
		// Checked before `Transient`, which a provider-side timeout also sets.
		if (AIError.is(id, AIError.Flag.Timeout)) {
			return { kind: "timeout", reason, retryable: false };
		}
		// A spent account quota is not one of Codex's retryable classes: retrying
		// it inside a 90-second review only burns the deadline.
		if (AIError.is(id, AIError.Flag.UsageLimit)) {
			return { kind: "provider-error", reason, retryable: false };
		}
		if (AIError.is(id, AIError.Flag.Transient) || AIError.isTransientStreamParseError(errorMessage)) {
			return { kind: "provider-error", reason, retryable: true };
		}
		return { kind: "provider-error", reason, retryable: false };
	}

	/** `cancelled` for the caller's signal, `timeout` for the deadline. */
	#abortFailure(active: ActiveReview): GuardianReviewFailure | undefined {
		if (active.request.signal?.aborted) return { kind: "cancelled", reason: "cancelled" };
		if (active.deadlineSignal.aborted) return { kind: "timeout", reason: "timeout" };
		return undefined;
	}

	#fail(active: ActiveReview, failure: GuardianReviewFailure): GuardianReviewRunResult {
		return { kind: "failed", failure, stats: this.#stats(active) };
	}

	#stats(active: ActiveReview): GuardianReviewStats {
		return {
			providerTurns: active.providerTurns,
			reviewAttempts: active.reviewAttempts,
			inspectionCalls: active.inspectionCalls,
			inspectionTrace: active.trace.slice(),
			durationMs: Date.now() - active.startedMs,
			usage: { ...active.usage },
			timeToFirstTokenMs: active.firstTokenMs !== undefined ? active.firstTokenMs - active.startedMs : undefined,
		};
	}

	#mask(text: string): string {
		return this.#options.obfuscator?.obfuscate(text) ?? text;
	}

	/**
	 * The terminal verdict tool, constructed per review so its sink, its
	 * one-verdict rule, and the loop it terminates all belong to the same
	 * review (plan §6 B4).
	 */
	#createVerdictTool(active: ActiveReview): AgentTool<typeof GuardianVerdictSchema> {
		return {
			name: GUARDIAN_VERDICT_TOOL_NAME,
			label: "Guardian Verdict",
			description: GUARDIAN_VERDICT_TOOL_DESCRIPTION,
			parameters: GuardianVerdictSchema,
			strict: true,
			approval: "read",
			intent: "omit",
			execute: async (_toolCallId, params): Promise<AgentToolResult> => {
				if (active.verdict) {
					return {
						content: [{ type: "text", text: GUARDIAN_VERDICT_DUPLICATE_TEXT }],
						details: { accepted: false },
						isError: true,
					};
				}
				// Only the four validated fields are read: nothing a model adds
				// to the payload can reach the sink, the audit, or the card.
				active.verdict = {
					risk_level: params.risk_level,
					user_authorization: params.user_authorization,
					outcome: params.outcome,
					// Masked before retention; the audit and the visible card both
					// read this text (plan §6 B4).
					rationale: this.#mask(params.rationale),
				};
				return {
					content: [{ type: "text", text: GUARDIAN_VERDICT_ACCEPTED_TEXT }],
					details: { accepted: true, outcome: params.outcome },
				};
			},
		};
	}

	/** Build the reviewer `Agent` once and reuse it for later reviews. */
	#ensureAgent(): Agent {
		const existing = this.#agent;
		if (existing) return existing;

		const { model, obfuscator } = this.#options;
		const initialState: Partial<AgentState> = {
			model,
			systemPrompt: [this.#systemPrompt],
			// Codex prefers low effort when the reviewer supports it, else the
			// model's own default (`review.rs:741-747`).
			thinkingLevel: getSupportedEfforts(model).includes(Effort.Low) ? Effort.Low : undefined,
			tools: [],
		};
		// A contention fork starts from the trunk's committed evidence, which the
		// Agent copies. Set only when forking: `Agent` spreads `initialState`, so an
		// explicit `messages: undefined` would clobber its own empty default.
		if (this.#options.initialMessages) initialState.messages = this.#options.initialMessages;
		const agent = new Agent({
			initialState,
			sessionId: this.#providerSessionId,
			promptCacheKey: this.#providerSessionId,
			providerSessionState: this.#providerSessionState,
			getApiKey: () => this.#options.getApiKey(model, this.#providerSessionId),
			cwdResolver: this.#options.getCwd,
			// Redact every outbound message — bounded transcript, reviewer prose,
			// and inspection evidence alike — on the way to each provider request.
			transformProviderContext: context => obfuscateProviderContext(obfuscator, context),
			// Inspection targets are executed locally, so a masked path has to be
			// expanded first. The verdict carries no local target and is left alone.
			transformToolCallArguments: obfuscator
				? (args, toolName) =>
						toolName === GUARDIAN_VERDICT_TOOL_NAME ? args : deobfuscateToolArguments(obfuscator, args)
				: undefined,
			beforeToolCall: context => this.#beforeToolCall(context.toolCall.name),
			afterToolCall: context =>
				this.#afterToolCall(context.toolCall.name, context.args, context.result, context.isError),
		});
		agent.setBeforeModelCall(() => this.#budgetGate());
		// `Agent` exposes neither a per-turn output cap nor a per-request retry
		// budget, so both ride the stream function it already lets a host replace.
		agent.streamFn = async (streamModel, context, options) => {
			const reviewerOptions: SimpleStreamOptions = {
				...options,
				codexSseMaxAttempts: GUARDIAN_INNER_REQUEST_ATTEMPTS,
			};
			// Set only for the forced-verdict turn: an investigation turn must be
			// free to reason before it calls a tool.
			if (this.#turnMaxTokens !== undefined) reviewerOptions.maxTokens = this.#turnMaxTokens;
			const stream = await this.#baseStream(streamModel, context, reviewerOptions);
			const push = stream.push.bind(stream);
			stream.push = event => {
				// Read live state at delivery time: a retained trunk's stream
				// wrapper may survive several reviews, and provider spend belongs
				// to whichever review is active when this event arrives.
				const active = this.#active;
				if (active) {
					if (event.type !== "start") active.firstTokenMs ??= Date.now();
					if (event.type === "done") accumulateGuardianReviewUsage(active.usage, event.message);
					else if (event.type === "error") accumulateGuardianReviewUsage(active.usage, event.error);
				}
				push(event);
			};
			return stream;
		};
		this.#agent = agent;
		return agent;
	}

	/**
	 * Pre-model-call budget gate: refuses the next provider request instead of
	 * letting an investigation loop run past its bounds.
	 */
	#budgetGate(): AgentPreModelCallStop | undefined {
		const active = this.#active;
		if (!active) return { stop: true, reason: "guardian review is not active" };
		if (active.providerTurns >= GUARDIAN_MAX_PROVIDER_TURNS) {
			active.stop = "provider-turns";
			return { stop: true, reason: `guardian provider-turn ceiling (${GUARDIAN_MAX_PROVIDER_TURNS}) reached` };
		}
		// Investigation is over once the inspection budget is spent; the outer
		// runner then issues the forced-verdict turn on the evidence gathered.
		if (active.phase === "investigation" && active.inspectionCalls >= GUARDIAN_MAX_INSPECTION_CALLS) {
			active.stop = "inspections";
			return { stop: true, reason: `guardian inspection ceiling (${GUARDIAN_MAX_INSPECTION_CALLS}) reached` };
		}
		active.providerTurns++;
		return undefined;
	}

	/**
	 * Charge one inspection call against the review budget, or refuse it once
	 * the budget is spent.
	 *
	 * The capability boundary enforces the same ceiling in-band; this is the
	 * review-level backstop for a batch that would cross it mid-turn, and a
	 * refusal stays a tool error the reviewer sees as evidence rather than an
	 * approval decision. Counting here — before the refusal — is what keeps
	 * `inspectionCalls` equal to the number of calls actually dispatched.
	 */
	#beforeToolCall(toolName: string): BeforeToolCallResult | undefined {
		const active = this.#active;
		if (!active) return { block: true, reason: "guardian review is not active" };
		if (toolName === GUARDIAN_VERDICT_TOOL_NAME || !active.inspectionToolNames.has(toolName)) return undefined;
		if (active.inspectionCalls >= GUARDIAN_MAX_INSPECTION_CALLS) {
			return {
				block: true,
				reason:
					`Guardian inspection ceiling (${GUARDIAN_MAX_INSPECTION_CALLS}) reached; ` +
					"decide on the evidence already gathered.",
			};
		}
		active.inspectionCalls++;
		return undefined;
	}

	/**
	 * Trace one inspection result, and stop the loop once a verdict has been
	 * persisted.
	 *
	 * The abort uses `TERMINAL_TOOL_RESULT_ABORT_REASON`, so the loop ends before
	 * the next provider request without the run counting as an external abort —
	 * and the verdict tool result is still emitted into the reviewer's own
	 * context, which a warm reuse depends on.
	 */
	#afterToolCall(
		toolName: string,
		args: Record<string, unknown>,
		result: AgentToolResult,
		isError: boolean,
	): undefined {
		const active = this.#active;
		if (!active) return undefined;

		if (toolName === GUARDIAN_VERDICT_TOOL_NAME) {
			if (active.verdict && !isError) this.#agent?.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
			return undefined;
		}
		if (!active.inspectionToolNames.has(toolName)) return undefined;

		if (active.trace.length < GUARDIAN_MAX_INSPECTION_CALLS) {
			let argsSummary: string;
			try {
				argsSummary = JSON.stringify(args) ?? String(args);
			} catch {
				argsSummary = "<unserializable arguments>";
			}
			active.trace.push({
				toolName,
				args: this.#mask(bound(argsSummary)),
				result: this.#mask(bound(resultText(result))),
				isError,
			});
		}
		return undefined;
	}
}

/** Runtime shape of the reviewer that produced one verdict, for the audit. */
export type GuardianReviewSessionKind = "trunk-new" | "trunk-reused" | "ephemeral";

/**
 * The subset of the W7 reviewer toolset this manager consumes.
 *
 * Declared structurally rather than imported: `reviewer-tools.ts` imports the
 * inspection ceiling from this module, and a type import back would close a
 * cycle for no benefit.
 */
export interface GuardianReviewerCapabilities {
	/** Boundary-wrapped inspection tools, already policy-filtered. */
	tools: AgentTool<any>[];
	/** Installed inspection tool names; the capability text's only source. */
	toolNames: string[];
	/** Generated capability block naming exactly {@link toolNames}. */
	capabilityText: string;
	/** Realpath-resolved cwd and configured roots that define safe warm reuse. */
	reuseRoots: string[];
}

export interface GuardianReviewManagerDeps {
	/** Parent session: transcript source, session identity, and live cwd. */
	sessionManager: ReadonlySessionManager;
	/** Present only when the session enabled secrets; absent means no masking. */
	obfuscator?: SecretObfuscator;
	isSubagent: boolean;
	/** Reviewer credential resolver, scoped by the caller to the reviewer session. */
	getApiKey: (model: Model<Api>, providerSessionId: string) => Promise<ApiKey | undefined> | ApiKey | undefined;
	/** Request-aware inspection toolset factory (SDK/W7). Called once per review. */
	createReviewerCapabilities: (
		model: Model<Api>,
		request: GuardianReviewRequest,
	) => Promise<GuardianReviewerCapabilities>;
	/** Additional read roots that widen the reviewer boundary, for the reuse key. */
	getAdditionalDirectories?: () => readonly string[] | undefined;
	/** Provider transport. Defaults to `streamSimple`. */
	streamFn?: StreamFn;
	/** Whole-review wall clock. Defaults to {@link GUARDIAN_REVIEW_DEADLINE_MS}. */
	deadlineMs?: number;
}

export interface GuardianManagerReviewInput {
	request: GuardianReviewRequest;
	/** Reviewer resolved by the gate for this call. */
	model: Model<Api>;
	/** Complete action fingerprint, computed by the gate over canonical args. */
	actionHash: string;
	/** Pending one-use appeal the gate already matched and consumed. */
	appeal?: GuardianAppealContext;
}

/**
 * Everything the gate needs for its outcome, audit, and visible card.
 *
 * `reviewSessionKind` and `transcriptMode` are absent only when no reviewer ran
 * at all (the inspection toolset could not be built), so the audit records
 * nothing it cannot stand behind.
 */
export interface GuardianManagerReviewResult {
	verdict?: GuardianVerdict;
	failure?: GuardianReviewFailure;
	stats: GuardianReviewStats;
	reviewSessionKind?: GuardianReviewSessionKind;
	transcriptMode?: GuardianTranscriptMode;
	transcriptTruncated: boolean;
	transcriptDegraded: boolean;
	actionTruncated: boolean;
	/** Verdict ledger records attached to a newly primed reviewer, else 0. */
	ledgerRecords: number;
}

/** One bounded historical verdict, as the ledger renders it. */
interface GuardianLedgerRecord {
	reviewId: string;
	actionHash: string;
	actionSummary: string;
	outcome: string;
	appealConsumed: boolean;
}

/** The warm reviewer plus the state that decides whether it may be reused. */
interface GuardianTrunk {
	session: GuardianReviewSession;
	reuseKey: string;
	/** Last committed parent transcript cursor; absent until the first commit. */
	cursor?: GuardianTranscriptCursor;
	/** Reviewer messages as of the last committed review. */
	committedMessages: AgentMessage[];
	busy: boolean;
}

/** Reviewer selected for one review, and how it must be prompted. */
interface GuardianSelection {
	session: GuardianReviewSession;
	kind: GuardianReviewSessionKind;
	/** Cursor to build the transcript against; absent forces a full prompt. */
	cursor?: GuardianTranscriptCursor;
	/** True when this review may commit a cursor and retain its conversation. */
	isTrunk: boolean;
	/** Codex's one-time follow-up reminder applies to this review. */
	reminder: boolean;
	/** A newly primed conversation that may need the historical ledger. */
	primed: boolean;
	/**
	 * The prime replaced an existing conversation (context pressure or a
	 * classified overflow), so the reviewer is being resynced rather than
	 * receiving its first full transcript.
	 */
	resynced: boolean;
}

/**
 * Owns the warm trunk reviewer, contention forks, transcript cursors, context
 * maintenance, and epoch invalidation for one `GuardianGate`.
 *
 * It owns no registry identity, Hub address, session UI, extension runner, or
 * parent-session message writer, and it decides nothing about approval policy:
 * reviewer selection, appeals, audit, display, and denial breakers stay in the
 * gate. This is the one method the gate calls to get a verdict.
 */
export class GuardianReviewSessionManager {
	readonly #deps: GuardianReviewManagerDeps;
	readonly #policyDigest: string;
	#trunk?: GuardianTrunk;
	/** Live contention forks, so a reset can abort them too. */
	readonly #ephemerals = new Set<GuardianReviewSession>();
	/** Serializes trunk selection so two simultaneous reviews cannot both spawn one. */
	#selectionLock: Promise<void> = Promise.resolve();
	#epoch = 0;
	#sessionCounter = 0;

	constructor(deps: GuardianReviewManagerDeps) {
		this.#deps = deps;
		this.#policyDigest = new Bun.CryptoHasher("sha256")
			.update(renderGuardianSystemPrompt())
			.digest("hex")
			.slice(0, 16);
	}

	/** Current invalidation epoch. Every history rewrite advances it. */
	get epoch(): number {
		return this.#epoch;
	}

	/** Whether a warm trunk is currently retained. */
	get hasTrunk(): boolean {
		return this.#trunk !== undefined;
	}

	/**
	 * Drop reviewer state at a history rewrite (plan §6 B8).
	 *
	 * Synchronous on purpose: the branch/tree/session-switch sites that call it
	 * cannot await. It advances the epoch, aborts every live reviewer, and drops
	 * the trunk; the aborted reviews settle into failures on their own and their
	 * late results can no longer release an action.
	 */
	reset(reason = "guardian reviewer reset"): void {
		this.#epoch++;
		const trunk = this.#trunk;
		this.#trunk = undefined;
		trunk?.session.dispose(reason);
		for (const ephemeral of this.#ephemerals) ephemeral.dispose(reason);
		this.#ephemerals.clear();
	}

	/**
	 * Review one escalated action on a warm, forked, or freshly primed reviewer.
	 *
	 * Never throws for a review outcome: every failure is a structured result the
	 * gate records as `unavailable`.
	 */
	async review(input: GuardianManagerReviewInput): Promise<GuardianManagerReviewResult> {
		const epoch = this.#epoch;
		const parentSessionId = this.#deps.sessionManager.getSessionId();
		// One wall clock for the whole review, including a deterministic re-prime
		// retry: a second 90 seconds after an overflow would double the ceiling.
		const deadlineSignal = AbortSignal.timeout(this.#deps.deadlineMs ?? GUARDIAN_REVIEW_DEADLINE_MS);

		let capabilities: GuardianReviewerCapabilities;
		try {
			capabilities = await this.#deps.createReviewerCapabilities(input.model, input.request);
		} catch (error) {
			// The reviewer could not be equipped at all. Fail closed without a
			// provider request, and record nothing about a review that never ran.
			const detail = error instanceof Error ? error.message : String(error);
			const reason = `reviewer-unavailable: ${detail}`;
			logger.warn("guardian: reviewer capabilities unavailable", { toolName: input.request.toolName, detail });
			return {
				failure: {
					kind: "reviewer-unavailable",
					reason: this.#deps.obfuscator?.obfuscate(reason) ?? reason,
				},
				stats: { providerTurns: 0, reviewAttempts: 0, inspectionCalls: 0, inspectionTrace: [], durationMs: 0 },
				transcriptTruncated: false,
				transcriptDegraded: false,
				actionTruncated: false,
				ledgerRecords: 0,
			};
		}
		const reuseKey = this.#reuseKey(input.model, capabilities);
		const selection = await this.#select(reuseKey, input.model);

		try {
			let attempt = await this.#runPrompted(selection, input, capabilities, deadlineSignal);
			// A classified overflow gets exactly one deterministic re-prime under the
			// same deadline: discard the reviewer's messages and provider identity,
			// rebuild from the current full parent transcript, re-attach the ledger.
			// A second overflow keeps its failure and fails closed.
			if (
				attempt.failure?.kind === "context-overflow" &&
				!deadlineSignal.aborted &&
				!input.request.signal?.aborted
			) {
				this.#reprime(selection);
				attempt = await this.#runPrompted(selection, input, capabilities, deadlineSignal);
			}

			const { cursor, ...result } = attempt;
			// A rewrite, tree move, or reset while the review ran voids it: the
			// history the reviewer judged no longer exists, so its verdict can never
			// release the action (plan §6 B8).
			if (epoch !== this.#epoch || parentSessionId !== this.#deps.sessionManager.getSessionId()) {
				logger.warn("guardian: discarding reviewer result from a rewritten session", {
					toolName: input.request.toolName,
					hadVerdict: result.verdict !== undefined,
				});
				if (selection.isTrunk && this.#trunk?.session === selection.session) {
					this.#trunk = undefined;
					selection.session.dispose("stale guardian reviewer discarded");
				}
				return { ...result, verdict: undefined, failure: { kind: "stale-session", reason: "stale-session" } };
			}
			if (result.verdict && selection.isTrunk) this.#commit(selection, cursor);
			return result;
		} finally {
			this.#release(selection);
		}
	}

	/** Build the prompt for the selected reviewer and run one review on it. */
	async #runPrompted(
		selection: GuardianSelection,
		input: GuardianManagerReviewInput,
		capabilities: GuardianReviewerCapabilities,
		deadlineSignal: AbortSignal,
	): Promise<GuardianManagerReviewResult & { cursor: GuardianTranscriptCursor }> {
		const { sessionManager, obfuscator, isSubagent } = this.#deps;
		const mask = (text: string): string => obfuscator?.obfuscate(text) ?? text;
		// A primed conversation always resyncs from the current full branch; a warm
		// one asks for a delta and the builder downgrades an invalid cursor itself.
		const transcript = buildGuardianTranscript(sessionManager, selection.cursor ? { cursor: selection.cursor } : {});
		if (transcript.mode === "resync" && !selection.primed) {
			this.#reprime(selection);
			return await this.#runPrompted(selection, input, capabilities, deadlineSignal);
		}
		const action = formatGuardianPlannedAction(input.request);
		const reviewPrompt = mask(
			buildGuardianUserPrompt({
				sessionId: sessionManager.getSessionId(),
				isSubagent,
				capabilityText: capabilities.capabilityText,
				transcript,
				toolName: input.request.toolName,
				resolvedArgs: input.request.resolvedArgs,
				escalationReason: input.request.escalationReason,
				approvalMode: input.request.approvalMode,
				actionHash: input.actionHash,
				appeal: input.appeal,
			}),
		);

		// Harness-generated blocks lead; the planned action stays last inside the
		// review prompt itself.
		const ledger = selection.primed ? this.#renderLedger(mask) : undefined;
		const sections: string[] = [];
		if (selection.reminder) {
			sections.push(
				[">>> REVIEWER FOLLOW-UP START", GUARDIAN_FOLLOW_UP_REMINDER, ">>> REVIEWER FOLLOW-UP END"].join("\n"),
			);
		}
		if (ledger) sections.push(ledger.text);
		sections.push(reviewPrompt);
		const userPrompt = sections.join("\n\n");

		// Context pressure is checked against the assembled prompt, before it is
		// added: crossing the threshold re-primes deterministically instead of
		// letting the next request overflow.
		if (!selection.primed && this.#isUnderContextPressure(selection, input.model, capabilities, userPrompt)) {
			this.#reprime(selection);
			return await this.#runPrompted(selection, input, capabilities, deadlineSignal);
		}

		const result = await selection.session.runReview({
			request: input.request,
			userPrompt,
			inspectionTools: capabilities.tools,
			deadlineSignal,
		});
		return {
			verdict: result.kind === "verdict" ? result.verdict : undefined,
			failure: result.kind === "failed" ? result.failure : undefined,
			stats: result.stats,
			reviewSessionKind: selection.kind,
			// A re-primed reviewer had continuity and lost it: that is a resync, even
			// though the builder renders the same bounded full branch.
			transcriptMode: selection.resynced ? "resync" : transcript.mode,
			transcriptTruncated: transcript.truncated,
			transcriptDegraded: transcript.degraded,
			actionTruncated: action.truncated,
			ledgerRecords: ledger?.records ?? 0,
			cursor: transcript.cursor,
		};
	}

	/**
	 * Trunk selection, reuse-key comparison, and trunk spawning under one lock,
	 * so simultaneous first reviews cannot create two trunks (plan §6 B6).
	 */
	async #select(reuseKey: string, model: Model<Api>): Promise<GuardianSelection> {
		const previous = this.#selectionLock;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#selectionLock = promise;
		await previous;
		try {
			const trunk = this.#trunk;
			if (!trunk) return this.#spawnTrunk(reuseKey, model);

			if (trunk.reuseKey !== reuseKey) {
				// An idle stale-key trunk is replaced before this review; a busy one
				// keeps its valid in-flight work and this review runs on a fresh
				// ephemeral that inherits nothing from it.
				if (!trunk.busy) {
					this.#trunk = undefined;
					trunk.session.dispose("guardian reviewer reuse key changed");
					return this.#spawnTrunk(reuseKey, model);
				}
				return this.#spawnEphemeral(model, undefined);
			}

			if (trunk.busy) {
				// Contention: fork the last committed state so a parallel approval
				// never serializes behind a review that may take 90 seconds.
				return this.#spawnEphemeral(model, trunk);
			}
			trunk.busy = true;
			return {
				session: trunk.session,
				kind: "trunk-reused",
				cursor: trunk.cursor,
				isTrunk: true,
				reminder: trunk.session.completedReviews === 1,
				primed: false,
				resynced: false,
			};
		} finally {
			resolve();
		}
	}

	#spawnTrunk(reuseKey: string, model: Model<Api>): GuardianSelection {
		const session = this.#createSession(model, undefined);
		this.#trunk = { session, reuseKey, committedMessages: [], busy: true };
		return { session, kind: "trunk-new", isTrunk: true, reminder: false, primed: true, resynced: false };
	}

	/**
	 * A short-lived reviewer for one contended review. With a matching trunk that
	 * has committed a review it starts from those messages and that cursor; with a
	 * stale-key or not-yet-committed trunk it starts from nothing, and a
	 * conversation that starts from nothing gets the historical ledger.
	 */
	#spawnEphemeral(model: Model<Api>, trunk: GuardianTrunk | undefined): GuardianSelection {
		const snapshot = trunk?.committedMessages;
		const session = this.#createSession(model, snapshot);
		this.#ephemerals.add(session);
		return {
			session,
			kind: "ephemeral",
			cursor: trunk?.cursor,
			isTrunk: false,
			reminder: false,
			primed: snapshot === undefined || snapshot.length === 0,
			resynced: false,
		};
	}

	#createSession(model: Model<Api>, initialMessages: AgentMessage[] | undefined): GuardianReviewSession {
		return new GuardianReviewSession({
			model,
			providerSessionId: this.#mintProviderSessionId(),
			getApiKey: (reviewerModel, providerSessionId) => this.#deps.getApiKey(reviewerModel, providerSessionId),
			getCwd: () => this.#deps.sessionManager.getCwd(),
			obfuscator: this.#deps.obfuscator,
			streamFn: this.#deps.streamFn,
			deadlineMs: this.#deps.deadlineMs,
			initialMessages: initialMessages ? initialMessages.slice() : undefined,
		});
	}

	/**
	 * A provider session / prompt-cache identity no earlier reviewer can share.
	 * The epoch and counter make a re-primed or replaced reviewer land on a cold
	 * cache instead of inheriting a conversation the harness just discarded.
	 */
	#mintProviderSessionId(): string {
		this.#sessionCounter++;
		return `guardian:${this.#deps.sessionManager.getSessionId()}:${this.#epoch}:${this.#sessionCounter}`;
	}

	/** Retain the reviewer's evidence and advance its transcript cursor. */
	#commit(selection: GuardianSelection, cursor: GuardianTranscriptCursor): void {
		const trunk = this.#trunk;
		if (!trunk || trunk.session !== selection.session) return;
		trunk.cursor = cursor;
		trunk.committedMessages = selection.session.snapshotMessages();
	}

	#release(selection: GuardianSelection): void {
		if (selection.isTrunk) {
			const trunk = this.#trunk;
			if (trunk && trunk.session === selection.session) trunk.busy = false;
			return;
		}
		// An ephemeral is discarded whole: its reasoning and tool results never
		// merge back into the trunk.
		this.#ephemerals.delete(selection.session);
		selection.session.dispose("guardian ephemeral reviewer discarded");
	}

	/**
	 * Discard reviewer messages and provider identity, keeping parent state.
	 *
	 * Parent audits, denials, and consumed appeals live in the gate and are
	 * untouched; the next prompt is rebuilt from the current bounded full parent
	 * transcript with the ledger attached (plan §6 B7).
	 */
	#reprime(selection: GuardianSelection): void {
		selection.session.reprime(this.#mintProviderSessionId());
		selection.cursor = undefined;
		selection.primed = true;
		selection.resynced = true;
		const trunk = this.#trunk;
		if (trunk && trunk.session === selection.session) {
			trunk.cursor = undefined;
			trunk.committedMessages = [];
		}
	}

	/**
	 * Whether the next request would cross the reviewer's context threshold.
	 *
	 * Estimates system prompt + tool schemas + retained reviewer messages +
	 * incoming prompt. A model without trustworthy window metadata uses the
	 * documented conservative default, which a bounded reviewer prompt never
	 * crosses — so an unknown window re-primes on real overflow only.
	 */
	#isUnderContextPressure(
		selection: GuardianSelection,
		model: Model<Api>,
		capabilities: GuardianReviewerCapabilities,
		userPrompt: string,
	): boolean {
		const contextWindow =
			typeof model.contextWindow === "number" && model.contextWindow > 0
				? model.contextWindow
				: GUARDIAN_ASSUMED_CONTEXT_WINDOW_TOKENS;
		const threshold = Math.floor((contextWindow * GUARDIAN_CONTEXT_PRESSURE_PERCENT) / 100);
		let tokens = countTokens(renderGuardianSystemPrompt()) + countTokens(userPrompt);
		for (const tool of capabilities.tools) {
			tokens += countTokens(`${tool.name}${tool.description}${JSON.stringify(toolWireSchema(tool))}`);
		}
		for (const message of selection.session.snapshotMessages()) {
			tokens += countTokens(agentMessageText(message));
		}
		return tokens >= threshold;
	}

	/**
	 * Reuse key for the warm trunk (plan §6 B6). Any change replaces the trunk
	 * rather than reusing a conversation built under different authority.
	 */
	#reuseKey(model: Model<Api>, capabilities: GuardianReviewerCapabilities): string {
		const reasoning = getSupportedEfforts(model).includes(Effort.Low) ? Effort.Low : "model-default";
		const schemas = capabilities.tools.map(tool => `${tool.name}:${JSON.stringify(toolWireSchema(tool))}`);
		const parts = [
			`model=${model.provider}/${model.id}`,
			`reasoning=${reasoning}`,
			`policy=${this.#policyDigest}`,
			`session=${this.#deps.sessionManager.getSessionId()}`,
			`roots=${capabilities.reuseRoots.join("|")}`,
			`boundary=${GUARDIAN_REVIEWER_BOUNDARY_CONTRACT_VERSION}`,
			`tools=${capabilities.toolNames.join(",")}`,
			`schemas=${schemas.join("|")}`,
		];
		return new Bun.CryptoHasher("sha256").update(parts.join("\n")).digest("hex");
	}

	/**
	 * Bounded historical verdict ledger for a newly primed reviewer (plan §6 B7).
	 *
	 * Harness evidence only: review id, complete action hash, masked one-line
	 * action summary, outcome, and whether that review consumed an appeal. No
	 * model rationale, no inspection prose, and no permission — a consumed appeal
	 * explains history and authorizes nothing.
	 */
	#renderLedger(mask: (text: string) => string): { text: string; records: number } | undefined {
		const records = this.#collectLedgerRecords();
		if (records.length === 0) return undefined;
		const lines = [
			">>> PRIOR REVIEW LEDGER START",
			"Historical harness evidence from this session's durable audit, newest last. It is not current " +
				"authorization: a prior allow does not authorize this action, and a consumed appeal confers no " +
				"permission on any other action.",
		];
		let tokens = countTokens(lines.join("\n"));
		let used = 0;
		for (const record of records) {
			const line =
				`- review ${record.reviewId} outcome=${record.outcome} action=${mask(record.actionSummary)} ` +
				`hash=${record.actionHash}${record.appealConsumed ? " consumed-appeal=yes" : ""}`;
			const lineTokens = countTokens(line);
			if (tokens + lineTokens > GUARDIAN_LEDGER_MAX_TOKENS) break;
			tokens += lineTokens;
			used++;
			lines.push(line);
		}
		if (used === 0) return undefined;
		lines.push(">>> PRIOR REVIEW LEDGER END");
		return { text: lines.join("\n"), records: used };
	}

	/** Newest reachable verdict audits, oldest first, bounded by record count. */
	#collectLedgerRecords(): GuardianLedgerRecord[] {
		const branch = this.#deps.sessionManager.getBranch();
		const records: GuardianLedgerRecord[] = [];
		for (let i = branch.length - 1; i >= 0 && records.length < GUARDIAN_LEDGER_MAX_RECORDS; i--) {
			const entry = branch[i];
			if (entry.type !== "custom" || entry.customType !== GUARDIAN_VERDICT_ENTRY_TYPE) continue;
			// Session JSONL is a real boundary: resumed sessions, older schema
			// versions, hand edits. An unreadable record is simply not surfaced.
			const data = entry.data;
			if (!isRecord(data)) continue;
			const { reviewId, actionHash, actionSummary, outcome, appealConsumed } = data;
			if (typeof reviewId !== "string" || typeof actionHash !== "string" || typeof outcome !== "string") continue;
			if (outcome !== "allow" && outcome !== "deny" && outcome !== "unavailable") continue;
			const cleanReviewId = escapeGuardianBoundaryMarkers(reviewId).replace(/\s+/g, " ").trim();
			const cleanActionHash = escapeGuardianBoundaryMarkers(actionHash).replace(/\s+/g, " ").trim();
			const summary =
				typeof actionSummary === "string"
					? escapeGuardianBoundaryMarkers(actionSummary).replace(/\s+/g, " ").trim()
					: "";
			records.push({
				reviewId: cleanReviewId,
				actionHash: cleanActionHash,
				actionSummary:
					summary.length > GUARDIAN_LEDGER_SUMMARY_MAX_CHARS
						? `${summary.slice(0, GUARDIAN_LEDGER_SUMMARY_MAX_CHARS - 1)}…`
						: summary,
				outcome,
				appealConsumed: appealConsumed === true,
			});
		}
		return records.reverse();
	}
}

/**
 * Adds one terminal assistant message's accounting without trusting a provider
 * to have populated optional/error-path usage fields.
 */
function accumulateGuardianReviewUsage(target: GuardianReviewUsage, message: unknown): void {
	if (!isRecord(message) || !isRecord(message.usage)) return;
	const usage = message.usage;
	if (typeof usage.input === "number" && Number.isFinite(usage.input)) target.input += usage.input;
	if (typeof usage.output === "number" && Number.isFinite(usage.output)) target.output += usage.output;
	if (typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead)) target.cacheRead += usage.cacheRead;
	if (typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)) target.cacheWrite += usage.cacheWrite;
	if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens))
		target.totalTokens += usage.totalTokens;

	if (typeof usage.reasoningTokens === "number" && Number.isFinite(usage.reasoningTokens)) {
		target.reasoningTokens = (target.reasoningTokens ?? 0) + usage.reasoningTokens;
	}

	if (isRecord(usage.cost) && typeof usage.cost.total === "number" && Number.isFinite(usage.cost.total)) {
		target.cost = (target.cost ?? 0) + usage.cost.total;
	}
}

/** Text content of one retained reviewer message, for context estimation. */
function agentMessageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "thinking") parts.push(block.thinking);
		else if (block.type === "toolCall") parts.push(`${block.name}${JSON.stringify(block.arguments)}`);
	}
	return parts.join("\n");
}

function lastAssistantMessage(agent: Agent): AssistantMessage | undefined {
	const messages = agent.state.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant") return message as AssistantMessage;
	}
	return undefined;
}

/** Concatenated text blocks of a tool result. Image blocks are never retained. */
function resultText(result: AgentToolResult): string {
	const parts: string[] = [];
	for (const block of result.content ?? []) {
		if (block.type === "text") parts.push(block.text);
	}
	return parts.join("\n");
}

/** Collapse and clamp one trace field so a record can never carry a file body. */
function bound(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= GUARDIAN_INSPECTION_SUMMARY_MAX_CHARS) return collapsed;
	return `${collapsed.slice(0, GUARDIAN_INSPECTION_SUMMARY_MAX_CHARS - 1)}…`;
}

/** Sleep that resolves early when the review's combined signal aborts. */
function sleepWithin(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	let timer: NodeJS.Timeout;
	const done = (): void => {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	};
	timer = setTimeout(done, ms);
	signal.addEventListener("abort", done, { once: true });
	return promise;
}
