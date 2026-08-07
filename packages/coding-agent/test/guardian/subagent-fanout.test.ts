/**
 * Step 4 fan-out coverage: `createSubagentSettings` (`task/executor.ts`)
 * wiring a child's own `GuardianGate` against its own session branch, and a
 * grandchild built the same way from the child's own settings.
 *
 * `gate.test.ts` owns reviewer-resolution and breaker-arithmetic unit
 * coverage in isolation; `session-integration.test.ts` owns the root-surface
 * live-session wiring. What only becomes observable once
 * `createSubagentSettings` and `GuardianGate` are assembled together for a
 * subagent surface — `off` staying byte-for-behavior legacy yolo, a `write`
 * child reviewing its own exec-tier escalations in its own audit trail, a
 * child's own breaker aborting only that child, nested inheritance including
 * `modelRoles.guardian`, and an explicit broken reviewer failing closed
 * instead of falling back to yolo — is here.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { GuardianGate } from "../../src/guardian/gate";
import {
	type GuardianManagerReviewInput,
	type GuardianManagerReviewResult,
	GuardianReviewSessionManager,
} from "../../src/guardian/review-session";
import {
	GUARDIAN_BREAKER_ENTRY_TYPE,
	GUARDIAN_VERDICT_ENTRY_TYPE,
	type GuardianReviewRequest,
	type GuardianVerdictAudit,
} from "../../src/guardian/types";
import type { SessionEntry } from "../../src/session/session-entries";
import type { SessionManager } from "../../src/session/session-manager";
import { createSubagentSettings } from "../../src/task/executor";

const BASE_TIME = Date.UTC(2026, 0, 1);
let nextHarnessSession = 0;

function makeModel(provider: "openai" | "openai-codex", id: string, lowEffort: boolean): Model {
	const base = buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: lowEffort,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
	return {
		...base,
		thinking: lowEffort ? { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } : undefined,
	};
}

const AUTO_REVIEW_MODEL = makeModel("openai-codex", "codex-auto-review", true);
const PRIMARY_MODEL = makeModel("openai", "gpt-5.6", true);
const EXPLICIT_MODEL = makeModel("openai", "reviewer-explicit", false);

interface ReviewCall {
	input: GuardianManagerReviewInput;
}

type ReviewResponse =
	| GuardianManagerReviewResult
	| ((input: GuardianManagerReviewInput) => GuardianManagerReviewResult);

function reviewerResult(
	outcome: "allow" | "deny",
	options: { rationale?: string; risk?: "low" | "medium" | "high" | "critical" } = {},
): GuardianManagerReviewResult {
	return {
		verdict: {
			risk_level: options.risk ?? (outcome === "allow" ? "low" : "high"),
			user_authorization: outcome === "allow" ? "high" : "unknown",
			outcome,
			rationale: options.rationale ?? "narrow, reversible",
		},
		stats: {
			providerTurns: 1,
			reviewAttempts: 1,
			inspectionCalls: 0,
			inspectionTrace: [],
			durationMs: 1,
		},
		reviewSessionKind: "trunk-new",
		transcriptMode: "full",
		transcriptTruncated: false,
		transcriptDegraded: false,
		actionTruncated: false,
		ledgerRecords: 0,
	};
}

function scriptReviews(responses: ReviewResponse[]): ReviewCall[] {
	const calls: ReviewCall[] = [];
	vi.spyOn(GuardianReviewSessionManager.prototype, "review").mockImplementation(async input => {
		calls.push({ input });
		const next = responses.shift();
		if (!next) throw new Error("guardian made an unscripted session-manager review");
		return typeof next === "function" ? next(input) : next;
	});
	return calls;
}

function reviewRequest(overrides: Partial<GuardianReviewRequest> = {}): GuardianReviewRequest {
	return {
		toolCallId: "call-1",
		toolName: "bash",
		resolvedArgs: { command: "rm -rf build" },
		escalationReason: "matched destructive pattern",
		approvalMode: "write",
		...overrides,
	};
}

interface AgentHarness {
	gate: GuardianGate;
	aborts: string[];
	audits: () => GuardianVerdictAudit[];
	breakerEntries: () => SessionEntry[];
}

/**
 * One agent's own session branch + `GuardianGate`, exactly the shape `sdk.ts`
 * builds per session: a fresh `SessionManager` stand-in and a gate closed
 * over it, so audits and breaker entries for one agent never leak into
 * another's — the property that makes a child's own gate independent of its
 * parent's.
 */
function buildAgentGate(settings: Settings, isSubagent: boolean, models: Model[] = [PRIMARY_MODEL]): AgentHarness {
	const branch: SessionEntry[] = [];
	const aborts: string[] = [];
	let seq = 0;
	const sessionId = `${isSubagent ? "sess-child" : "sess-root"}-${++nextHarnessSession}`;
	const sessionManagerStub = {
		getSessionId: () => sessionId,
		getBranch: () => branch,
		appendCustomEntry: (customType: string, data?: unknown) => {
			seq++;
			const id = `c${seq}`;
			branch.push({
				type: "custom",
				id,
				parentId: null,
				timestamp: new Date(BASE_TIME + seq).toISOString(),
				customType,
				data,
			});
			return id;
		},
	};
	const modelRegistryStub = {
		getAvailable: () => models,
		getApiKey: async () => "test-api-key",
	};
	const gate = new GuardianGate({
		settings,
		modelRegistry: modelRegistryStub as unknown as ModelRegistry,
		sessionManager: sessionManagerStub as unknown as SessionManager,
		getPrimaryModel: () => PRIMARY_MODEL,
		createReviewerCapabilities: async () => ({ tools: [], toolNames: [], capabilityText: "", reuseRoots: [] }),
		getAdditionalDirectories: () => [],
		abortSession: reason => aborts.push(reason),
		appendDisplayOnlyMessage: () => {},
		isSubagent,
	});
	const audits = (): GuardianVerdictAudit[] => {
		const records: GuardianVerdictAudit[] = [];
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== GUARDIAN_VERDICT_ENTRY_TYPE) continue;
			// This harness's gate is the only writer of this entry's payload.
			records.push(entry.data as GuardianVerdictAudit);
		}
		return records;
	};
	const breakerEntries = (): SessionEntry[] =>
		branch.filter(entry => entry.type === "custom" && entry.customType === GUARDIAN_BREAKER_ENTRY_TYPE);
	return { gate, aborts, audits, breakerEntries };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("createSubagentSettings off — legacy yolo", () => {
	it("stamps yolo with a disabled child reviewer even when the root reviewer is active", () => {
		const parent = Settings.isolated({
			"guardian.subagents": "off",
			"guardian.reviewer": "always",
			"tools.approvalMode": "yolo",
		});
		const child = createSubagentSettings(parent);

		expect(child.get("tools.approvalMode")).toBe("yolo");
		expect(child.get("guardian.reviewer")).toBe("off");
		const h = buildAgentGate(child, true);
		expect(h.gate.isEnabledForSurface(false)).toBe(false);
		expect(h.gate.isEnabledForSurface(true)).toBe(false);
	});
});

describe("createSubagentSettings auto — follows the root reviewer", () => {
	it("guards children of an active root at always-ask and keeps guarding grandchildren", () => {
		// The regression this exists to prevent: an active root reviewer whose
		// children silently run at yolo because `guardian.subagents` defaulted off.
		// `ask` mirrors the root so a child is not less-reviewed than its parent,
		// and so `xd://` device calls (which travel via the `write` tool) are seen.
		const parent = Settings.isolated({
			"guardian.subagents": "auto",
			"guardian.reviewer": "always",
			"tools.approvalMode": "yolo",
		});
		const child = createSubagentSettings(parent);

		expect(child.get("tools.approvalMode")).toBe("always-ask");
		expect(child.get("guardian.reviewer")).toBe("always");
		// The resolved mode must be stamped, not left as `auto`: the child gets
		// concrete approval and reviewer settings, so grandchildren retain it.
		expect(child.get("guardian.subagents")).toBe("ask");
		expect(buildAgentGate(child, true).gate.isEnabledForSurface(false)).toBe(true);

		const grandchild = createSubagentSettings(child);
		expect(grandchild.get("tools.approvalMode")).toBe("always-ask");
		expect(grandchild.get("guardian.reviewer")).toBe("always");
		expect(grandchild.get("guardian.subagents")).toBe("ask");
		expect(buildAgentGate(grandchild, true).gate.isEnabledForSurface(false)).toBe(true);
	});

	it("treats a headless root reviewer as active when resolving auto", () => {
		const parent = Settings.isolated({ "guardian.subagents": "auto", "guardian.reviewer": "headless" });
		const child = createSubagentSettings(parent);

		expect(child.get("tools.approvalMode")).toBe("always-ask");
		expect(child.get("guardian.reviewer")).toBe("always");
		expect(child.get("guardian.subagents")).toBe("ask");
	});

	it("leaves children of a root with reviewer off unattended, preserving legacy behavior", () => {
		const parent = Settings.isolated({
			"guardian.subagents": "auto",
			"guardian.reviewer": "off",
			"tools.approvalMode": "yolo",
		});
		const child = createSubagentSettings(parent);

		expect(child.get("tools.approvalMode")).toBe("yolo");
		expect(child.get("guardian.reviewer")).toBe("off");
		expect(child.get("guardian.subagents")).toBe("off");
		expect(buildAgentGate(child, true).gate.isEnabledForSurface(false)).toBe(false);
	});

	it("honors an explicit off even under an active root reviewer", () => {
		const parent = Settings.isolated({ "guardian.subagents": "off", "guardian.reviewer": "always" });
		const child = createSubagentSettings(parent);
		expect(child.get("tools.approvalMode")).toBe("yolo");
		expect(child.get("guardian.reviewer")).toBe("off");
	});
});

describe("createSubagentSettings write — real child approval mode", () => {
	it("stamps write with an active child reviewer and denies an exec-tier call through the child's own gate and audit", async () => {
		const parent = Settings.isolated({ "guardian.subagents": "write" });
		const child = createSubagentSettings(parent);
		expect(child.get("tools.approvalMode")).toBe("write");
		expect(child.get("guardian.reviewer")).toBe("always");
		const h = buildAgentGate(child, true, [AUTO_REVIEW_MODEL, PRIMARY_MODEL]);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);

		scriptReviews([reviewerResult("deny", { rationale: "unauthorized destructive command" })]);
		const outcome = await h.gate.review(reviewRequest());

		expect(outcome.kind).toBe("deny");
		expect(h.audits()).toHaveLength(1);
		expect(h.audits()[0]).toMatchObject({ outcome: "deny", isSubagent: true, toolName: "bash" });
	});

	it("trips the breaker on the third consecutive denial and aborts only this child", async () => {
		const parent = Settings.isolated({ "guardian.subagents": "ask" });
		const child = createSubagentSettings(parent);
		const h = buildAgentGate(child, true, [AUTO_REVIEW_MODEL, PRIMARY_MODEL]);
		scriptReviews([reviewerResult("deny"), reviewerResult("deny"), reviewerResult("deny")]);

		for (let index = 0; index < 3; index++) {
			const outcome = await h.gate.review(
				reviewRequest({ toolCallId: `call-${index}`, resolvedArgs: { command: `rm -rf build-${index}` } }),
			);
			expect(outcome.kind).toBe("deny");
		}

		expect(h.aborts).toHaveLength(1);
		expect(h.aborts[0]).toContain("Guardian denial breaker tripped");
		expect(h.breakerEntries()).toHaveLength(1);
	});

	it("keeps parallel child reviews, audits, and breaker state isolated by child session", async () => {
		const parent = Settings.isolated({ "guardian.subagents": "ask" });
		const first = buildAgentGate(createSubagentSettings(parent), true, [AUTO_REVIEW_MODEL, PRIMARY_MODEL]);
		const second = buildAgentGate(createSubagentSettings(parent), true, [AUTO_REVIEW_MODEL, PRIMARY_MODEL]);
		const calls = scriptReviews(
			Array.from(
				{ length: 4 },
				() => input => reviewerResult(input.request.toolCallId.startsWith("first-") ? "deny" : "allow"),
			),
		);

		const [firstOutcome, secondOutcome] = await Promise.all([
			first.gate.review(reviewRequest({ toolCallId: "first-1" })),
			second.gate.review(reviewRequest({ toolCallId: "second-1" })),
		]);
		expect(firstOutcome.kind).toBe("deny");
		expect(secondOutcome.kind).toBe("allow");

		await first.gate.review(reviewRequest({ toolCallId: "first-2" }));
		await first.gate.review(reviewRequest({ toolCallId: "first-3" }));

		expect(calls.map(call => call.input.request.toolCallId).sort()).toEqual([
			"first-1",
			"first-2",
			"first-3",
			"second-1",
		]);
		expect(first.audits().map(audit => audit.toolCallId)).toEqual(["first-1", "first-2", "first-3"]);
		expect(second.audits().map(audit => audit.toolCallId)).toEqual(["second-1"]);
		expect(first.aborts).toHaveLength(1);
		expect(second.aborts).toHaveLength(0);
		expect(first.breakerEntries()).toHaveLength(1);
		expect(second.breakerEntries()).toHaveLength(0);
	});
});

describe("createSubagentSettings nested inheritance", () => {
	it("propagates guardian.subagents and modelRoles.guardian to a grandchild built from the child's own settings", () => {
		const parent = Settings.isolated({
			"guardian.subagents": "write",
			modelRoles: { guardian: "openai/reviewer-explicit" },
		});
		const child = createSubagentSettings(parent);
		const grandchild = createSubagentSettings(child);

		expect(grandchild.get("guardian.subagents")).toBe("write");
		expect(grandchild.get("tools.approvalMode")).toBe("write");
		expect(grandchild.getModelRole("guardian")).toBe("openai/reviewer-explicit");

		const h = buildAgentGate(grandchild, true, [EXPLICIT_MODEL, PRIMARY_MODEL]);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);
	});

	it("lets an explicit createSubagentSettings override win over the guardian.subagents-derived stamp", () => {
		const parent = Settings.isolated({ "guardian.subagents": "write" });
		const child = createSubagentSettings(parent, { "tools.approvalMode": "always-ask" });

		expect(child.get("tools.approvalMode")).toBe("always-ask");
	});
});

describe("createSubagentSettings with an explicit broken reviewer", () => {
	it("fails closed in the child instead of restoring yolo", async () => {
		const parent = Settings.isolated({
			"guardian.subagents": "write",
			modelRoles: { guardian: "nowhere/missing-model" },
		});
		const child = createSubagentSettings(parent);
		// The broken role never demotes the child back to yolo.
		expect(child.get("tools.approvalMode")).toBe("write");

		const h = buildAgentGate(child, true, [PRIMARY_MODEL]);
		scriptReviews([]);

		expect(h.gate.isEnabledForSurface(false)).toBe(true);
		const outcome = await h.gate.review(reviewRequest());

		expect(outcome).toMatchObject({ kind: "unavailable", reason: "no-model" });
		expect(h.audits()[0]).toMatchObject({
			outcome: "unavailable",
			unavailableReason: "no-model",
			model: "nowhere/missing-model",
		});
	});
});
