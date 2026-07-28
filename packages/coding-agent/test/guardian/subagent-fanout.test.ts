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
import * as ai from "@oh-my-pi/pi-ai";
import { type AssistantMessage, Effort, type Model, type Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { GuardianGate } from "../../src/guardian/gate";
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

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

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

function scriptCompletions(responses: (AssistantMessage | Error)[]): void {
	vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
		const next = responses.shift();
		if (!next) throw new Error("guardian made an unscripted completion call");
		if (next instanceof Error) throw next;
		return next;
	});
}

function verdictMessage(outcome: "allow" | "deny", risk = "high", rationale = "narrow, reversible"): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "tc-1",
				name: "guardian_verdict",
				arguments: {
					risk_level: risk,
					user_authorization: outcome === "allow" ? "high" : "unknown",
					outcome,
					rationale,
				},
			},
		],
		api: "openai-responses",
		provider: "openai",
		model: "reviewer",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: BASE_TIME,
	};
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
	const sessionManagerStub = {
		getSessionId: () => (isSubagent ? "sess-child" : "sess-root"),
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
	it("stamps yolo and never enables the child's own guardian, byte-for-behavior with pre-Step-4 subagents", () => {
		const parent = Settings.isolated({ "guardian.subagents": "off", "guardian.mode": "approve-for-me" });
		const child = createSubagentSettings(parent);

		expect(child.get("tools.approvalMode")).toBe("yolo");
		const h = buildAgentGate(child, true);
		expect(h.gate.isEnabledForSurface(false)).toBe(false);
		expect(h.gate.isEnabledForSurface(true)).toBe(false);
	});
});

describe("createSubagentSettings write — real child approval mode", () => {
	it("stamps write + approve-for-me and denies an exec-tier call through the child's own gate and audit", async () => {
		const parent = Settings.isolated({ "guardian.subagents": "write" });
		const child = createSubagentSettings(parent);
		expect(child.get("tools.approvalMode")).toBe("write");
		expect(child.get("guardian.mode")).toBe("approve-for-me");

		const h = buildAgentGate(child, true, [AUTO_REVIEW_MODEL, PRIMARY_MODEL]);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);

		scriptCompletions([verdictMessage("deny", "high", "unauthorized destructive command")]);
		const outcome = await h.gate.review(reviewRequest());

		expect(outcome.kind).toBe("deny");
		expect(h.audits()).toHaveLength(1);
		expect(h.audits()[0]).toMatchObject({ outcome: "deny", isSubagent: true, toolName: "bash" });
	});

	it("trips the breaker on the third consecutive denial and aborts only this child", async () => {
		const parent = Settings.isolated({ "guardian.subagents": "always-ask" });
		const child = createSubagentSettings(parent);
		const h = buildAgentGate(child, true, [AUTO_REVIEW_MODEL, PRIMARY_MODEL]);
		scriptCompletions([verdictMessage("deny"), verdictMessage("deny"), verdictMessage("deny")]);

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
		expect(grandchild.get("guardian.mode")).toBe("approve-for-me");
		expect(grandchild.getModelRole("guardian")).toBe("openai/reviewer-explicit");

		const h = buildAgentGate(grandchild, true, [EXPLICIT_MODEL, PRIMARY_MODEL]);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);
	});

	it("lets an explicit createSubagentSettings override win over the guardian.subagents-derived stamp", () => {
		const parent = Settings.isolated({ "guardian.subagents": "write" });
		const child = createSubagentSettings(parent, { "tools.approvalMode": "always-ask" });

		expect(child.get("tools.approvalMode")).toBe("always-ask");
		expect(child.get("guardian.mode")).toBe("approve-for-me");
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
		expect(child.get("guardian.mode")).toBe("approve-for-me");

		const h = buildAgentGate(child, true, [PRIMARY_MODEL]);
		scriptCompletions([]);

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
