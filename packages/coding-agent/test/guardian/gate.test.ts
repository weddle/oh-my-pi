import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import {
	GUARDIAN_BREAKER_WINDOW_LIMIT,
	GUARDIAN_DEFAULT_MODEL,
	GUARDIAN_RATIONALE_MAX_CHARS,
	GuardianGate,
	guardianActionHash,
} from "../../src/guardian/gate";
import {
	type GuardianManagerReviewInput,
	type GuardianManagerReviewResult,
	GuardianReviewSessionManager,
} from "../../src/guardian/review-session";
import {
	GUARDIAN_APPROVAL_COVERAGE_ENTRY_TYPE,
	GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE,
	GUARDIAN_BREAKER_ENTRY_TYPE,
	GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE,
	GUARDIAN_VERDICT_ENTRY_TYPE,
	type GuardianApprovalCoverageAudit,
	type GuardianReviewRequest,
	type GuardianVerdictAudit,
} from "../../src/guardian/types";
import type { SecretObfuscator } from "../../src/secrets/obfuscator";
import type { SessionEntry } from "../../src/session/session-entries";
import type { SessionManager } from "../../src/session/session-manager";
import type { ToolApprovalGrant } from "../../src/tools/context";

const BASE_TIME = Date.UTC(2026, 0, 1);

function makeModel(provider: "openai" | "openai-codex", id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

const AUTO_REVIEW_MODEL = makeModel("openai-codex", "codex-auto-review");
const PRIMARY_MODEL = makeModel("openai", "gpt-5.6");
const EXPLICIT_MODEL = makeModel("openai", "reviewer-explicit");

interface DisplayedMessage {
	customType: string;
	content: string;
	details: Record<string, unknown>;
}

interface GateOptions {
	models?: Model[];
	roles?: Record<string, string>;
	fallbackChains?: Record<string, string[]>;
	results?: GuardianManagerReviewResult[];
	obfuscator?: SecretObfuscator;
	isSubagent?: boolean;
	primaryModel?: Model;
}

interface GateHarness {
	gate: GuardianGate;
	settings: Settings;
	branch: SessionEntry[];
	displayed: DisplayedMessage[];
	aborts: string[];
	reviewInputs: GuardianManagerReviewInput[];
	audits(): GuardianVerdictAudit[];
}

function verdictResult(overrides: Partial<GuardianManagerReviewResult> = {}): GuardianManagerReviewResult {
	return {
		verdict: {
			risk_level: "low",
			user_authorization: "high",
			outcome: "allow",
			rationale: "narrowly scoped and reversible",
		},
		stats: {
			providerTurns: 1,
			reviewAttempts: 1,
			inspectionCalls: 0,
			inspectionTrace: [],
			durationMs: 7,
		},
		reviewSessionKind: "trunk-new",
		transcriptMode: "full",
		transcriptTruncated: false,
		transcriptDegraded: false,
		actionTruncated: false,
		ledgerRecords: 0,
		...overrides,
	};
}

function denialResult(rationale = "not authorized"): GuardianManagerReviewResult {
	return verdictResult({
		verdict: {
			risk_level: "high",
			user_authorization: "low",
			outcome: "deny",
			rationale,
		},
	});
}

function unavailableResult(reason = "provider overloaded"): GuardianManagerReviewResult {
	return verdictResult({
		verdict: undefined,
		failure: { kind: "provider-error", reason },
	});
}

function createGate(options: GateOptions = {}): GateHarness {
	const models = options.models ?? [AUTO_REVIEW_MODEL, PRIMARY_MODEL, EXPLICIT_MODEL];
	const settings = Settings.isolated({
		...(options.roles ? { modelRoles: options.roles } : {}),
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
	});
	const branch: SessionEntry[] = [];
	const displayed: DisplayedMessage[] = [];
	const aborts: string[] = [];
	const reviewInputs: GuardianManagerReviewInput[] = [];
	const results = [...(options.results ?? [verdictResult()])];
	let seq = 0;

	const sessionManagerStub = {
		getSessionId: () => "sess-guardian",
		getCwd: () => "/tmp/guardian",
		getAdditionalDirectories: () => [],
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
		find: (provider: string, id: string) =>
			[AUTO_REVIEW_MODEL, PRIMARY_MODEL, EXPLICIT_MODEL].find(
				model => model.provider === provider && model.id === id,
			),
		hasProvider: (provider: string) =>
			[AUTO_REVIEW_MODEL, PRIMARY_MODEL, EXPLICIT_MODEL].some(model => model.provider === provider),
		getApiKey: async () => "test-api-key",
	};
	vi.spyOn(GuardianReviewSessionManager.prototype, "review").mockImplementation(async input => {
		reviewInputs.push(input);
		const result = results.shift();
		if (!result) throw new Error("unscripted Guardian review");
		return result;
	});

	const gate = new GuardianGate({
		settings,
		modelRegistry: modelRegistryStub as unknown as ModelRegistry,
		sessionManager: sessionManagerStub as unknown as SessionManager,
		getPrimaryModel: () => options.primaryModel ?? PRIMARY_MODEL,
		obfuscator: options.obfuscator,
		createReviewerCapabilities: async () => ({ tools: [], toolNames: [], capabilityText: "none", reuseRoots: [] }),
		getAdditionalDirectories: () => [],
		abortSession: reason => aborts.push(reason),
		appendDisplayOnlyMessage: (customType, content, details) => displayed.push({ customType, content, details }),
		isSubagent: options.isSubagent ?? false,
	});
	return {
		gate,
		settings,
		branch,
		displayed,
		aborts,
		reviewInputs,
		audits: () => {
			const audits: GuardianVerdictAudit[] = [];
			for (const entry of branch) {
				if (entry.type === "custom" && entry.customType === GUARDIAN_VERDICT_ENTRY_TYPE) {
					audits.push(entry.data as GuardianVerdictAudit);
				}
			}
			return audits;
		},
	};
}

function request(overrides: Partial<GuardianReviewRequest> = {}): GuardianReviewRequest {
	return {
		toolCallId: "call-1",
		toolName: "bash",
		resolvedArgs: { command: "rm -rf build" },
		escalationReason: "matched destructive pattern",
		approvalMode: "write",
		...overrides,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("guardianActionHash", () => {
	it("binds canonical arguments, tool, and approval mode", () => {
		const a = guardianActionHash("bash", { command: "ls", cwd: "/tmp" }, "write");
		const b = guardianActionHash("bash", { cwd: "/tmp", command: "ls" }, "write");
		expect(a).toBe(b);
		expect(a).toHaveLength(64);
		expect(guardianActionHash("bash", { command: "ls" }, "write")).not.toBe(a);
		expect(guardianActionHash("bash", { command: "ls", cwd: "/tmp" }, "always-ask")).not.toBe(a);
	});
});

describe("Guardian surface enablement", () => {
	it("uses guardian.reviewer as the only activation axis", () => {
		const harness = createGate();

		harness.settings.override("guardian.reviewer", "always");
		expect(harness.gate.isEnabledForSurface(true)).toBe(true);
		expect(harness.gate.isEnabledForSurface(false)).toBe(true);

		harness.settings.override("guardian.reviewer", "headless");
		expect(harness.gate.isEnabledForSurface(true)).toBe(false);
		expect(harness.gate.isEnabledForSurface(false)).toBe(true);

		harness.settings.override("guardian.reviewer", "off");
		expect(harness.gate.isEnabledForSurface(true)).toBe(false);
		expect(harness.gate.isEnabledForSurface(false)).toBe(false);
	});
});

describe("reviewer resolution", () => {
	it("uses an explicit Guardian role without substitution", async () => {
		const harness = createGate({ roles: { guardian: "openai/reviewer-explicit" } });
		await harness.gate.review(request());
		expect(harness.reviewInputs[0].model.id).toBe("reviewer-explicit");
		expect(harness.audits()[0].model).toBe("openai/reviewer-explicit");
	});

	it("uses codex-auto-review by default", async () => {
		const harness = createGate();
		await harness.gate.review(request());
		expect(harness.reviewInputs[0].model.id).toBe("codex-auto-review");
		expect(harness.audits()[0].model).toBe(GUARDIAN_DEFAULT_MODEL);
	});

	it("fails closed when the configured reviewer is unresolved", async () => {
		const harness = createGate({ roles: { guardian: "nowhere/missing" } });
		const outcome = await harness.gate.review(request());
		expect(outcome).toEqual(expect.objectContaining({ kind: "unavailable", reason: "no-model" }));
		expect(harness.reviewInputs).toHaveLength(0);
		expect(harness.audits()[0].unavailableReason).toBe("no-model");
	});

	it("uses the configured fallback when the reviewer is unavailable", async () => {
		const harness = createGate({
			models: [PRIMARY_MODEL],
			fallbackChains: {
				[GUARDIAN_DEFAULT_MODEL]: ["openai/gpt-5.6"],
			},
		});
		await harness.gate.review(request());
		expect(harness.reviewInputs[0].model.id).toBe("gpt-5.6");
		expect(harness.audits()[0].model).toBe("openai/gpt-5.6");
	});

	it("requires explicit interactive consent before using the primary model", async () => {
		const harness = createGate({ models: [PRIMARY_MODEL] });
		const decision = vi.fn(async () => "use-primary" as const);
		expect(await harness.gate.prepareReviewer(decision)).toBe("guardian");
		await harness.gate.review(request());
		expect(decision).toHaveBeenCalledWith({
			missingReviewer: GUARDIAN_DEFAULT_MODEL,
			primaryModel: "openai/gpt-5.6",
		});
		expect(harness.reviewInputs[0].model.id).toBe("gpt-5.6");
		expect(harness.displayed[0].customType).toBe(GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE);
	});

	it("turns the Guardian reviewer off when substitution is declined", async () => {
		const harness = createGate({ models: [PRIMARY_MODEL] });
		expect(await harness.gate.prepareReviewer(async () => "ask")).toBe("ask");
		expect(harness.settings.get("guardian.reviewer")).toBe("off");
		expect(harness.settings.get("tools.approvalMode")).toBe("yolo");
		expect(harness.displayed[0]).toMatchObject({
			customType: GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE,
			content:
				"Guardian reviewer openai-codex/codex-auto-review is unavailable and was declined; Guardian is off — approval mode yolo now governs.",
		});
	});
});

describe("manager cutover and audit", () => {
	it("records manager telemetry and renders every automatic approval", async () => {
		const result = verdictResult({
			stats: {
				providerTurns: 3,
				reviewAttempts: 2,
				inspectionCalls: 1,
				inspectionTrace: [{ toolName: "read", args: "a", result: "b", isError: false }],
				durationMs: 19,
			},
			reviewSessionKind: "trunk-reused",
			transcriptMode: "delta",
			transcriptTruncated: true,
			transcriptDegraded: true,
			actionTruncated: true,
		});
		const harness = createGate({ results: [result] });
		const outcome = await harness.gate.review(request());
		expect(outcome.kind).toBe("allow");
		expect(harness.displayed[0].customType).toBe(GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE);
		expect(harness.audits()[0]).toEqual(
			expect.objectContaining({
				attempts: 3,
				reviewAttempts: 2,
				inspectionCalls: 1,
				reviewSessionKind: "trunk-reused",
				transcriptMode: "delta",
				transcriptTruncated: true,
				transcriptDegraded: true,
				actionTruncated: true,
			}),
		);
	});

	it("maps infrastructure failure to unavailable without a denial", async () => {
		const harness = createGate({
			results: [unavailableResult("upstream overloaded"), denialResult(), denialResult()],
		});
		expect((await harness.gate.review(request())).kind).toBe("unavailable");
		await harness.gate.review(request());
		await harness.gate.review(request());
		expect(harness.aborts).toHaveLength(0);
		expect(harness.audits()[0].unavailableReason).toBe("upstream overloaded");
	});

	it("masks rationale and action previews before audit or display", async () => {
		const obfuscator = {
			obfuscate: (text: string) => text.replaceAll("secret", "[MASKED]"),
		} as SecretObfuscator;
		const harness = createGate({
			obfuscator,
			results: [
				verdictResult({
					verdict: {
						risk_level: "low",
						user_authorization: "high",
						outcome: "allow",
						rationale: "secret is safe",
					},
				}),
			],
		});
		await harness.gate.review(request({ resolvedArgs: { command: "echo secret" } }));
		expect(harness.audits()[0].rationale).toBe("[MASKED] is safe");
		expect(harness.audits()[0].argsPreview).not.toContain("secret");
		expect(harness.audits()[0].action).toEqual({ type: "command", command: "echo [MASKED]" });
		expect(harness.displayed[0].details.rationale).not.toContain("secret");
	});

	it("keeps the full rationale in audit and clamps the surfaced outcome", async () => {
		const rationale = "destructive ".repeat(100);
		const harness = createGate({ results: [denialResult(rationale)] });
		const outcome = await harness.gate.review(request());
		expect(harness.audits()[0].rationale).toBe(rationale);
		expect(outcome.kind === "deny" ? outcome.rationale.length : 0).toBeLessThanOrEqual(GUARDIAN_RATIONALE_MAX_CHARS);
	});
});

describe("denial breaker and appeals", () => {
	it("aborts after three consecutive real denials", async () => {
		const harness = createGate({ results: [denialResult(), denialResult(), denialResult()] });
		for (let i = 0; i < 3; i++) await harness.gate.review(request({ toolCallId: `call-${i}` }));
		expect(harness.aborts).toHaveLength(1);
		expect(
			harness.branch.some(entry => entry.type === "custom" && entry.customType === GUARDIAN_BREAKER_ENTRY_TYPE),
		).toBe(true);
	});

	it("trips the rolling breaker at ten denials", async () => {
		const results: GuardianManagerReviewResult[] = [];
		for (let i = 0; i < GUARDIAN_BREAKER_WINDOW_LIMIT; i++) results.push(denialResult(), verdictResult());
		const harness = createGate({ results });
		for (let i = 0; i < results.length; i++) await harness.gate.review(request({ toolCallId: `call-${i}` }));
		expect(harness.aborts).toHaveLength(1);
	});

	it("binds one appeal to the exact action and consumes it once", async () => {
		const harness = createGate({ results: [denialResult(), verdictResult(), denialResult()] });
		const action = { command: "rm -rf build" };
		const denied = await harness.gate.review(request({ resolvedArgs: action }));
		expect(harness.gate.authorizeRetry(denied.reviewId)).toBeDefined();
		await harness.gate.review(request({ resolvedArgs: action }));
		await harness.gate.review(request({ resolvedArgs: action }));
		expect(harness.reviewInputs[1].appeal?.reviewId).toBe(denied.reviewId);
		expect(harness.reviewInputs[2].appeal).toBeUndefined();
	});

	it("reset clears breaker and appeal state while preserving durable audit", async () => {
		const harness = createGate({ results: [denialResult(), denialResult(), denialResult()] });
		const first = await harness.gate.review(request());
		harness.gate.authorizeRetry(first.reviewId);
		harness.gate.reset();
		await harness.gate.review(request());
		await harness.gate.review(request());
		expect(harness.aborts).toHaveLength(0);
		expect(harness.audits()).toHaveLength(3);
		expect(harness.reviewInputs[1].appeal).toBeUndefined();
	});
});

describe("nested approval coverage", () => {
	it("persists bounded post-execution coverage for a Guardian-approved root", () => {
		const harness = createGate();
		const grant: ToolApprovalGrant = {
			rootToolCallId: "root-1",
			parentToolCallId: "root-1",
			maxTier: "exec",
			approvalMode: "always-ask",
			source: "guardian",
			coverage: { coveredCallIds: new Set(["child-1", "child-2"]), overflowCount: 3 },
		};
		harness.gate.recordApprovalCoverage(grant);
		const entry = harness.branch.find(
			candidate => candidate.type === "custom" && candidate.customType === GUARDIAN_APPROVAL_COVERAGE_ENTRY_TYPE,
		);
		const audit = entry?.type === "custom" ? (entry.data as GuardianApprovalCoverageAudit) : undefined;
		expect(audit).toEqual({
			rootToolCallId: "root-1",
			coveredCallIds: ["child-1", "child-2"],
			coveredCallCount: 5,
			overflowCount: 3,
		});
	});

	it("does not emit Guardian coverage for human authority", () => {
		const harness = createGate();
		harness.gate.recordApprovalCoverage({
			rootToolCallId: "root-1",
			parentToolCallId: "root-1",
			maxTier: "exec",
			approvalMode: "always-ask",
			source: "human",
			coverage: { coveredCallIds: new Set(), overflowCount: 0 },
		});
		expect(harness.branch).toHaveLength(0);
	});
});
