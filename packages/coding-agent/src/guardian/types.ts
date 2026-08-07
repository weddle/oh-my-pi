/*
 * Source-guided adaptation of OpenAI Codex Guardian at commit 4d1f66b.
 * Copyright 2025 OpenAI.
 * Substantially modified and reimplemented in TypeScript for Oh My Pi.
 * SPDX-License-Identifier: Apache-2.0
 * See ../../NOTICE for provenance and the verbatim/adapted inventory.
 */

/**
 * Shared vocabulary for the Guardian approval reviewer.
 * The guardian is a second approval axis: tool policy decides *when* an action
 * escalates, a `GuardianGate` can decide *who* reviews that escalation. The
 * verdict shape matches the vendored Codex policy, which emits `critical` and
 * derives its outcome from `user_authorization`
 * (`src/prompts/guardian/policy_template.md:13-30,48-58`, Codex
 * `guardian/mod.rs:61-68`). A three-level risk scale would not round-trip it.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { SessionManager } from "../session/session-manager";
import type { ApprovalMode } from "../tools/approval";

export type GuardianRisk = "low" | "medium" | "high" | "critical";
export type GuardianUserAuthorization = "unknown" | "low" | "medium" | "high";

/** Terminal tool contract for the session-scoped reviewer runtime. */
export const GUARDIAN_VERDICT_TOOL_NAME = "guardian_verdict";
export const GUARDIAN_VERDICT_TOOL_DESCRIPTION =
	"Report the guardian assessment of the planned action: its intrinsic risk, the user authorization the transcript establishes, the resulting allow/deny outcome, and one concise sentence of rationale.";
export const GuardianVerdictSchema = type({
	risk_level: "'low'|'medium'|'high'|'critical'",
	user_authorization: "'unknown'|'low'|'medium'|'high'",
	outcome: "'allow'|'deny'",
	rationale: "string",
});
export type GuardianVerdict = (typeof GuardianVerdictSchema)["infer"];

/**
 * The three external outcomes. Timeout, malformed output, a missing model or
 * key, and a provider failure differ in `reason` and in audit, never in what
 * the caller does: all of them block the action. Collapsing `unavailable` into
 * `deny` would lose the difference between model judgment and infrastructure
 * failure — and only real denials advance the breaker.
 */
export type GuardianOutcome =
	| {
			kind: "allow";
			risk: GuardianRisk;
			userAuthorization: GuardianUserAuthorization;
			/** Clamped for the primary agent / UI; audit keeps the full text. */
			rationale: string;
			reviewId: string;
	  }
	| {
			kind: "deny";
			risk: GuardianRisk;
			userAuthorization: GuardianUserAuthorization;
			/** Clamped for the primary agent / UI; audit keeps the full text. */
			rationale: string;
			reviewId: string;
	  }
	| { kind: "unavailable"; reason: string; reviewId: string };

/** User choice when the configured Guardian reviewer cannot be resolved. */
export type GuardianReviewerFallbackDecision = "use-primary" | "ask";

/** Exact selectors shown before an interactive reviewer substitution. */
export interface GuardianReviewerFallbackPrompt {
	missingReviewer: string;
	primaryModel: string;
}

/** Whether the wrapper should continue to Guardian review or ask the human. */
export type GuardianReviewPreparation = "guardian" | "ask";

export interface GuardianReviewRequest {
	toolCallId: string;
	toolName: string;
	/** Fully resolved arguments, exactly as the wrapper would execute them. */
	resolvedArgs: Record<string, unknown>;
	/** The tool's own escalation reason, e.g. a bash pattern match. */
	escalationReason?: string;
	approvalMode: ApprovalMode;
	/** Caller cancellation. Raced against the review deadline, never replaced by it. */
	signal?: AbortSignal;
}

export interface GuardianGateDeps {
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionManager: SessionManager;
	/** Live primary model offered only through the interactive fallback prompt. */
	getPrimaryModel: () => Model<Api>;
	/**
	 * Present only when the session enabled secrets. The SDK constructs
	 * `SecretObfuscator | undefined` inside the enabled-secrets path; when it is
	 * undefined the gate skips masking rather than manufacturing an empty
	 * obfuscator.
	 */
	obfuscator?: SecretObfuscator;
	/** Request-scoped, policy-filtered local inspection capabilities. */
	createReviewerCapabilities: (
		model: Model<Api>,
		request: GuardianReviewRequest,
	) => Promise<{ tools: AgentTool[]; toolNames: string[]; capabilityText: string; reuseRoots: string[] }>;
	getAdditionalDirectories: () => readonly string[];
	abortSession: (reason: string) => void;
	appendDisplayOnlyMessage: (customType: string, content: string, details: Record<string, unknown>) => void;
	isSubagent: boolean;
}

/** A reachable denial, as surfaced to `/auto-review` and to the appeal flow. */
export interface GuardianDeniedAction {
	reviewId: string;
	toolCallId: string;
	toolName: string;
	/** Harness-generated one-liner. Never model prose, never raw transcript text. */
	actionSummary: string;
	/** SHA-256 fingerprint binding an appeal to this exact action. */
	actionHash: string;
	risk: GuardianRisk;
	userAuthorization: GuardianUserAuthorization;
	/** Full recorded rationale; display surfaces clamp it themselves. */
	rationale: string;
	/** ISO timestamp of the audit entry this was recovered from. */
	timestamp: string;
}

/**
 * Machine-analyzable analog of Codex's `GuardianAssessmentAction`
 * (`vendor approvals.rs:137-170`). It complements, never replaces,
 * `actionSummary`, `argsPreview`, and `actionHash`.
 */
export type GuardianActionPayload =
	| { type: "command"; command: string; cwd?: string }
	| { type: "file-write"; path: string }
	| { type: "file-edit"; path: string }
	| { type: "device"; device: string }
	| { type: "task-dispatch"; agents: string[]; count: number }
	| { type: "eval"; language?: string }
	| { type: "process"; op: string; name?: string }
	| { type: "tool"; tool: string };

/**
 * Cumulative provider work spent reaching one Guardian verdict. Spend covers
 * every provider turn, including failed attempts and the forced-verdict
 * correction; rollback discards messages, never provider spend.
 */
export interface GuardianReviewUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** Undefined when no provider turn reported reasoning-token usage; never coerced to zero. */
	reasoningTokens?: number;
	/** Sum of finite `Usage.cost.total` values reported by provider turns. */
	cost?: number;
}

/**
 * `data` payload of a durable `guardian-verdict` custom entry. Custom entries
 * are append-only and excluded from LLM context, so this is the record that
 * answers "what could that have done?" from the session JSONL.
 */
export interface GuardianVerdictAudit {
	reviewId: string;
	toolCallId: string;
	toolName: string;
	outcome: "allow" | "deny" | "unavailable";
	/** Set only for `unavailable`: `no-model`, `no-api-key`, `timeout`, … */
	unavailableReason?: string;
	risk?: GuardianRisk;
	userAuthorization?: GuardianUserAuthorization;
	/** Full model rationale, never clamped. */
	rationale?: string;
	escalationReason?: string;
	approvalMode: ApprovalMode;
	/** Obfuscated (when an obfuscator exists) and length-bounded argument JSON. */
	argsPreview: string;
	actionSummary: string;
	/** Typed machine-analyzable action; complements the legacy string fields above. */
	action?: GuardianActionPayload;
	actionHash: string;
	/** `provider/id` actually dialed, or the unresolvable selector that was asked for. */
	model: string;
	/** Epoch milliseconds when the gate began this review. */
	startedAtMs?: number;
	/** Epoch milliseconds when the durable audit was finalized. */
	completedAtMs?: number;
	/** Milliseconds from review start until the first non-start stream event, if one arrived. */
	timeToFirstTokenMs?: number;
	/** Spend across all reviewer provider turns, including rolled-back attempts and corrections. */
	usage?: GuardianReviewUsage;
	/** Historical audit compatibility; new interactive substitutions are explicit session roles. */
	degradedModel: boolean;
	durationMs: number;
	transcriptTruncated: boolean;
	transcriptDegraded: boolean;
	/** Verdict attempts spent, 0 when no model call was made. */
	attempts: number;
	/** Runtime shape for the reviewer that produced this audit. */
	reviewSessionKind?: "trunk-new" | "trunk-reused" | "ephemeral";
	transcriptMode?: "full" | "delta" | "resync";
	actionTruncated?: boolean;
	inspectionCalls?: number;
	/** Outer reviewer attempts; `attempts` remains provider turns. */
	reviewAttempts?: number;
	inspectionTrace?: GuardianInspectionTraceRecord[];
	appealConsumed: boolean;
	isSubagent: boolean;
}

/** Bounded, secret-masked evidence from one reviewer inspection tool call. */
export interface GuardianInspectionTraceRecord {
	toolName: string;
	args: string;
	result: string;
	isError: boolean;
}

/** `data` payload of a durable `guardian-breaker` custom entry. */
export interface GuardianBreakerAudit {
	reviewId: string;
	reason: string;
	consecutiveDenials: number;
	windowDenials: number;
	windowSize: number;
}

/** Durable bounded coverage of nested calls under one authorized root action. */
export interface GuardianApprovalCoverageAudit {
	rootToolCallId: string;
	coveredCallIds: string[];
	coveredCallCount: number;
	overflowCount: number;
}

/**
 * Every guardian-authored session entry shares this prefix. The reviewer's own
 * transcript builder drops `guardian-*` custom messages so a review never reads
 * its own prior cards back as evidence.
 */
export const GUARDIAN_CUSTOM_TYPE_PREFIX = "guardian-";

/** Durable per-review audit record. Not rendered, not in LLM context. */
export const GUARDIAN_VERDICT_ENTRY_TYPE = "guardian-verdict";

/** Post-execution nested-call coverage record. Not rendered or model context. */
export const GUARDIAN_APPROVAL_COVERAGE_ENTRY_TYPE = "guardian-approval-coverage";

/** Durable record of a tripped denial breaker. */
export const GUARDIAN_BREAKER_ENTRY_TYPE = "guardian-breaker";

/** Prefix carried by the aborted assistant turn when the denial breaker stops a session. */
export const GUARDIAN_BREAKER_REASON_PREFIX = "Guardian denial breaker tripped:";

/** Display-only card rendered for every automatic approval. */
export const GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE = "guardian-auto-approval";

/** Display-only notice for an interactively confirmed reviewer substitution. */
export const GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE = "guardian-model-degraded";

const GUARDIAN_DISPLAY_ONLY_MESSAGE_TYPES: Record<string, true> = {
	[GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE]: true,
	[GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE]: true,
};

/** Whether a Guardian custom message is transcript furniture, never model context. */
export function isGuardianDisplayOnlyMessageType(customType: string): boolean {
	return GUARDIAN_DISPLAY_ONLY_MESSAGE_TYPES[customType] === true;
}

/**
 * The human's appeal of one denial, sent to the primary agent as a visible,
 * user-attributed request to retry. Unlike the two cards above this one *is*
 * primary-model context — it is the instruction to try again. The gate never
 * reads it: the appeal it honours is the action hash armed by
 * `authorizeRetry`, so transcript text can never stand in for a human's pick.
 */
export const GUARDIAN_APPEAL_MESSAGE_TYPE = "guardian-appeal";
