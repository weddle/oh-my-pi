/**
 * The Guardian reviewer runtime: one isolated `Agent` that investigates a
 * pending action with read-only tools and terminates through exactly one
 * `guardian_verdict` call.
 *
 * Deliberately **not** `createAgentSession()`. A reviewer built that way would
 * construct a second `GuardianGate` (recursively reviewing its own inspection
 * calls), load unrelated extensions and skills, register an agent identity, and
 * create another user-facing session surface. This reviewer is a bare `Agent`:
 * the vendored policy as its only system prompt, a fixed tool set, its own
 * provider-session identity, and no session, registry, Hub, or extension
 * plumbing (plan §6 B2).
 *
 * The runtime owns *execution*, nothing else. Prompt construction, transcript
 * cursors, appeals, audit, display, and denial breakers stay with the gate; the
 * request-scoped inspection tools are built by the SDK factory and handed in.
 * That split is what keeps A5's capability block provable at the prompt builder
 * — only the caller sees both the installed tool array and the rendered prompt —
 * and keeps this file free of any import from `./gate`, which W10 will invert.
 *
 * Failure posture is Codex's: every bound (wall clock, provider turns,
 * inspection calls, outer attempts, exactly one verdict) fails *closed* into a
 * structured failure the gate records as `unavailable`. Nothing here decides
 * approval policy, and a runtime failure is never a model denial.
 */
import {
	Agent,
	type AgentPreModelCallStop,
	type AgentTool,
	type AgentToolResult,
	type BeforeToolCallResult,
	type StreamFn,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core";
import type { Api, ApiKey, AssistantMessage, Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { Effort, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { logger } from "@oh-my-pi/pi-utils";
import { deobfuscateToolArguments, obfuscateProviderContext, type SecretObfuscator } from "../secrets/obfuscator";
import { renderGuardianSystemPrompt } from "./policy";
import {
	GUARDIAN_VERDICT_TOOL_DESCRIPTION,
	GUARDIAN_VERDICT_TOOL_NAME,
	type GuardianInspectionTraceRecord,
	type GuardianReviewRequest,
	type GuardianVerdict,
	GuardianVerdictSchema,
} from "./types";

/**
 * Codex's whole-review wall clock (`guardian/mod.rs:46`). Restored to 90s now
 * that investigation round trips exist: one deadline covers provider requests,
 * tool execution, the correction turn, outer retries, and backoff.
 *
 * Deliberately a different symbol from the one-shot path's 60s
 * `GUARDIAN_REVIEW_TIMEOUT_MS`: both files are re-exported by `./index`, so
 * reusing the name would collide until W10 deletes the one-shot executor.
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
	/** Classified context overflow. W9 owns the single deterministic re-prime. */
	| "context-overflow"
	/** Any other provider failure, including a retry budget spent on transients. */
	| "provider-error"
	/** The forced-verdict correction turn also failed to produce a valid verdict. */
	| "no-verdict"
	/** The provider-turn ceiling stopped the review before a verdict existed. */
	| "turn-limit"
	/** The caller supplied no reviewer prompt; nothing is sent to a provider. */
	| "prompt-build";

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
	getApiKey: (model: Model<Api>) => Promise<ApiKey | undefined> | ApiKey | undefined;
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
 * review at a time. Warm-trunk selection, transcript deltas, contention forks,
 * the verdict ledger, and reset/epoch invalidation belong to the manager (W9);
 * this class deliberately retains its messages across reviews and never resets
 * them on its own.
 */
export class GuardianReviewSession {
	readonly #options: GuardianReviewSessionOptions;
	readonly #systemPrompt: string;
	readonly #deadlineMs: number;
	readonly #baseStream: StreamFn;
	readonly #providerSessionState: Map<string, ProviderSessionState>;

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
	}

	/** Provider session / prompt-cache identity this reviewer dials with. */
	get providerSessionId(): string {
		return this.#options.providerSessionId;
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

		const deadlineSignal = AbortSignal.timeout(this.#deadlineMs);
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
		if (active.stop === "provider-turns") {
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
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: [this.#systemPrompt],
				// Codex prefers low effort when the reviewer supports it, else the
				// model's own default (`review.rs:741-747`).
				thinkingLevel: getSupportedEfforts(model).includes(Effort.Low) ? Effort.Low : undefined,
				tools: [],
			},
			sessionId: this.#options.providerSessionId,
			promptCacheKey: this.#options.providerSessionId,
			providerSessionState: this.#providerSessionState,
			getApiKey: () => this.#options.getApiKey(model),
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
		agent.streamFn = (streamModel, context, options) => {
			const reviewerOptions: SimpleStreamOptions = {
				...options,
				codexSseMaxAttempts: GUARDIAN_INNER_REQUEST_ATTEMPTS,
			};
			// Set only for the forced-verdict turn: an investigation turn must be
			// free to reason before it calls a tool.
			if (this.#turnMaxTokens !== undefined) reviewerOptions.maxTokens = this.#turnMaxTokens;
			return this.#baseStream(streamModel, context, reviewerOptions);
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
	return new Promise<void>(resolve => {
		const done = (): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer: NodeJS.Timeout = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}
