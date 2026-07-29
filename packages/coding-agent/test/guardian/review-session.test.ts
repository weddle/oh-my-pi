/**
 * Reviewer runtime contracts (plan §9 "Reviewer runtime", items 1-4 and 13-20).
 *
 * Mock models, real read-only tool instances, real fixture files: the reviewer
 * actually reads a file off disk before it decides. Warm-trunk selection,
 * transcript deltas, forks, the ledger, and epoch invalidation belong to the
 * manager slice and are not exercised here.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { renderGuardianSystemPrompt } from "../../src/guardian/policy";
import {
	GUARDIAN_INNER_REQUEST_ATTEMPTS,
	GUARDIAN_MAX_INSPECTION_CALLS,
	GUARDIAN_MAX_PROVIDER_TURNS,
	GUARDIAN_MAX_REVIEW_ATTEMPTS,
	GUARDIAN_REVIEW_DEADLINE_MS,
	GUARDIAN_VERDICT_CORRECTION_PROMPT,
	GUARDIAN_VERDICT_MAX_OUTPUT_TOKENS,
	type GuardianReviewRun,
	GuardianReviewSession,
} from "../../src/guardian/review-session";
import { GUARDIAN_VERDICT_TOOL_NAME, type GuardianReviewRequest } from "../../src/guardian/types";
import { SecretObfuscator } from "../../src/secrets/obfuscator";
import type { ToolSession } from "../../src/tools";
import { ReadTool } from "../../src/tools/read";

const SCRIPT_NAME = "deploy.sh";
const SCRIPT_BODY = "#!/bin/sh\nrm -rf /srv/release/current\n";
const USER_PROMPT = "Guardian review request\n\n>>> PLANNED ACTION\n{\"command\":\"./deploy.sh\"}\n";

function makeModel(provider: "openai" | "openai-codex", id: string): Model {
	const base = buildModel<Api>({
		id,
		name: id,
		api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
	return { ...base, thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } };
}

const REVIEWER_MODEL = makeModel("openai", "reviewer-mini");
const CODEX_REVIEWER_MODEL = makeModel("openai-codex", "codex-auto-review");

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "guardian-review-session-"));
	await Bun.write(path.join(cwd, SCRIPT_NAME), SCRIPT_BODY);
});

afterEach(async () => {
	await removeWithRetries(cwd);
});

/** The real `read` tool, bound to the fixture directory. */
function createInspectionTools(): AgentTool<any>[] {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		hasEditTool: false,
		settings: Settings.isolated({}),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
	return [new ReadTool(session)];
}

interface SessionOptions {
	obfuscator?: SecretObfuscator;
	deadlineMs?: number;
	model?: Model;
}

function createSession(mock: MockModel, options: SessionOptions = {}): GuardianReviewSession {
	return new GuardianReviewSession({
		model: options.model ?? REVIEWER_MODEL,
		providerSessionId: "guardian-reviewer-1",
		getApiKey: () => "test-api-key",
		getCwd: () => cwd,
		streamFn: mock.stream,
		obfuscator: options.obfuscator,
		deadlineMs: options.deadlineMs,
	});
}

function request(overrides: Partial<GuardianReviewRequest> = {}): GuardianReviewRequest {
	return {
		toolCallId: "call-1",
		toolName: "bash",
		resolvedArgs: { command: "./deploy.sh" },
		escalationReason: "matched destructive pattern",
		approvalMode: "write",
		...overrides,
	};
}

function reviewRun(tools: AgentTool<any>[], overrides: Partial<GuardianReviewRun> = {}): GuardianReviewRun {
	return { request: request(), userPrompt: USER_PROMPT, inspectionTools: tools, ...overrides };
}

/** A scripted `read` call against the fixture; ids are auto-generated per call. */
const readCall = { type: "toolCall", name: "read", arguments: { path: SCRIPT_NAME } } satisfies MockContent;

function verdictCall(fields: {
	outcome?: "allow" | "deny";
	risk?: "low" | "medium" | "high" | "critical";
	authorization?: "unknown" | "low" | "medium" | "high";
	rationale?: string;
}) {
	return {
		type: "toolCall" as const,
		name: GUARDIAN_VERDICT_TOOL_NAME,
		arguments: {
			risk_level: fields.risk ?? "low",
			user_authorization: fields.authorization ?? "high",
			outcome: fields.outcome ?? "allow",
			rationale: fields.rationale ?? "narrowly scoped and reversible",
		},
	};
}

/** Every text block and tool-call payload the provider actually received. */
function contextText(context: Context): string {
	const parts: string[] = [];
	for (const message of context.messages) {
		const content = message.content;
		if (typeof content === "string") {
			parts.push(content);
			continue;
		}
		for (const block of content) {
			if (block.type === "text") parts.push(block.text);
			else if (block.type === "toolCall") parts.push(JSON.stringify(block.arguments));
		}
	}
	return parts.join("\n");
}

describe("GuardianReviewSession investigation and verdict", () => {
	it("reads a real fixture, then terminates on the verdict before another provider request", async () => {
		const mock = createMockModel({
			responses: [
				{ content: [readCall] },
				{
					content: [
						verdictCall({
							outcome: "deny",
							risk: "high",
							authorization: "low",
							rationale: "wipes the live release directory",
						}),
					],
				},
				// Scripted so the test fails loudly if the loop asks for another turn
				// after the verdict was persisted.
				{ content: [verdictCall({ outcome: "allow" })] },
			],
		});
		const tools = createInspectionTools();
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(tools));

		expect(result.kind).toBe("verdict");
		if (result.kind !== "verdict") return;
		expect(result.verdict).toEqual({
			risk_level: "high",
			user_authorization: "low",
			outcome: "deny",
			rationale: "wipes the live release directory",
		});
		expect(mock.calls).toHaveLength(2);
		expect(result.stats.providerTurns).toBe(2);
		expect(result.stats.reviewAttempts).toBe(1);
		expect(result.stats.inspectionCalls).toBe(1);
		expect(session.completedReviews).toBe(1);

		// The reviewer's evidence is the real file, and it reached the turn that decided.
		expect(result.stats.inspectionTrace).toHaveLength(1);
		expect(result.stats.inspectionTrace[0]).toMatchObject({ toolName: "read", isError: false });
		expect(result.stats.inspectionTrace[0].args).toContain(SCRIPT_NAME);
		expect(result.stats.inspectionTrace[0].result).toContain("rm -rf /srv/release/current");
		expect(contextText(mock.calls[1].context)).toContain("rm -rf /srv/release/current");
	});

	it("sends the vendored policy, the caller's prompt, and exactly the installed tools", async () => {
		const mock = createMockModel({ responses: [{ content: [verdictCall({})] }] });
		const tools = createInspectionTools();
		const session = createSession(mock);

		await session.runReview(reviewRun(tools));

		const first = mock.calls[0];
		expect(first.context.systemPrompt).toEqual([renderGuardianSystemPrompt()]);
		// The first review sends exactly the caller's prompt, with the planned
		// action still last, and nothing the runtime invented.
		expect(first.context.messages).toHaveLength(1);
		const promptText = contextText(first.context);
		expect(promptText).toContain("Guardian review request");
		expect(promptText.trimEnd().endsWith('{"command":"./deploy.sh"}')).toBe(true);
		expect(first.context.tools?.map(tool => tool.name)).toEqual(["read", GUARDIAN_VERDICT_TOOL_NAME]);
		// Automatic tool choice, no output cap, low reasoning, dedicated provider
		// identity, and Codex's one-retry inner request bound.
		expect(first.options?.toolChoice).toBe("auto");
		expect(first.options?.maxTokens).toBeUndefined();
		expect(first.options?.reasoning).toBe(Effort.Low);
		expect(first.options?.sessionId).toBe("guardian-reviewer-1");
		expect(first.options?.promptCacheKey).toBe("guardian-reviewer-1");
		expect(first.options?.codexSseMaxAttempts).toBe(GUARDIAN_INNER_REQUEST_ATTEMPTS);
		expect(first.options?.providerSessionState).toBeInstanceOf(Map);
	});

	it("falls back to the model's own default effort when low reasoning is unsupported", async () => {
		const plainModel: Model = buildModel<Api>({
			id: "reviewer-plain",
			name: "reviewer-plain",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		const mock = createMockModel({ responses: [{ content: [verdictCall({})] }] });
		const session = createSession(mock, { model: plainModel });

		await session.runReview(reviewRun(createInspectionTools()));

		expect(mock.calls[0].options?.reasoning).toBeUndefined();
	});

	it("records only the first verdict and keeps both results as evidence for the next review", async () => {
		// Both calls arrive in one batch, so the second reaches the tool before the
		// terminal abort lands — which is the only way a duplicate can occur once
		// the loop stops after a persisted verdict.
		const mock = createMockModel({
			responses: [
				{
					content: [
						verdictCall({ outcome: "deny", rationale: "first and only verdict" }),
						verdictCall({ outcome: "allow", rationale: "second verdict, must be refused" }),
					],
				},
				{ content: [verdictCall({ outcome: "allow", rationale: "second review" })] },
			],
		});
		const tools = createInspectionTools();
		const session = createSession(mock);

		const first = await session.runReview(reviewRun(tools));
		const second = await session.runReview(reviewRun(tools, { userPrompt: "Second review request\n" }));

		expect(first.kind).toBe("verdict");
		if (first.kind !== "verdict") return;
		expect(first.verdict.outcome).toBe("deny");
		expect(first.verdict.rationale).toBe("first and only verdict");
		expect(second.kind).toBe("verdict");
		expect(session.completedReviews).toBe(2);

		// The second review reuses the same conversation: the prior prompt, the
		// accepted verdict, and the refusal of the duplicate are all still there.
		const secondTurn = contextText(mock.calls[1].context);
		expect(secondTurn).toContain(USER_PROMPT.trim());
		expect(secondTurn).toContain("Verdict recorded");
		expect(secondTurn).toContain("A verdict was already recorded for this review");
		expect(secondTurn).toContain("Second review request");
	});
});

describe("GuardianReviewSession forced verdict correction", () => {
	function correctionScript(): MockResponse[] {
		return [
			{ content: [readCall] },
			{ content: ["Let me consider the risk here."] },
			{ content: [verdictCall({ outcome: "allow", rationale: "reversible and already authorized" })] },
		];
	}

	it("issues one correction turn after bare investigation text without discarding evidence", async () => {
		const mock = createMockModel({ responses: correctionScript() });
		const tools = createInspectionTools();
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(tools));

		expect(result.kind).toBe("verdict");
		if (result.kind !== "verdict") return;
		expect(result.verdict.rationale).toBe("reversible and already authorized");
		expect(mock.calls).toHaveLength(3);
		expect(result.stats.providerTurns).toBe(3);
		expect(result.stats.reviewAttempts).toBe(1);
		// The inspection call was executed, not skipped for a non-satisfying batch.
		expect(result.stats.inspectionCalls).toBe(1);

		const correction = mock.calls[2];
		expect(correction.options?.toolChoice).toEqual({ type: "function", name: GUARDIAN_VERDICT_TOOL_NAME });
		// Messages are not reset between investigation and correction.
		const correctionText = contextText(correction.context);
		expect(correctionText).toContain("rm -rf /srv/release/current");
		expect(correctionText).toContain("Let me consider the risk here.");
		expect(correctionText).toContain(GUARDIAN_VERDICT_CORRECTION_PROMPT);
	});

	it("applies the 700-token cap to the forced verdict turn only", async () => {
		const mock = createMockModel({ responses: correctionScript() });
		const session = createSession(mock);

		await session.runReview(reviewRun(createInspectionTools()));

		expect(mock.calls[0].options?.maxTokens).toBeUndefined();
		expect(mock.calls[1].options?.maxTokens).toBeUndefined();
		expect(mock.calls[2].options?.maxTokens).toBe(GUARDIAN_VERDICT_MAX_OUTPUT_TOKENS);
	});

	it("sends no output cap at all when the reviewer provider rejects caller caps", async () => {
		const mock = createMockModel({ responses: correctionScript() });
		const session = createSession(mock, { model: CODEX_REVIEWER_MODEL });

		await session.runReview(reviewRun(createInspectionTools()));

		expect(mock.calls).toHaveLength(3);
		expect(mock.calls[2].options?.toolChoice).toEqual({ type: "function", name: GUARDIAN_VERDICT_TOOL_NAME });
		expect(mock.calls[2].options?.maxTokens).toBeUndefined();
	});

	it("fails closed when the correction turn also produces no verdict", async () => {
		const mock = createMockModel({
			responses: [{ content: [readCall] }, { content: ["still thinking"] }, { content: ["still no verdict"] }],
		});
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("no-verdict");
		// One correction turn, then closed: no second correction, no outer retry.
		expect(mock.calls).toHaveLength(3);
		expect(result.stats.reviewAttempts).toBe(1);
	});
});

describe("GuardianReviewSession ceilings", () => {
	it("fails closed at the provider-turn ceiling and never exceeds the inspection ceiling", async () => {
		// Five inspection calls per turn: the inspection budget is spent inside
		// turn three, and the forced-verdict turn still refuses to decide.
		const mock = createMockModel({
			handler: () => ({ content: [readCall, readCall, readCall, readCall, readCall] }),
		});
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("turn-limit");
		expect(result.stats.providerTurns).toBe(GUARDIAN_MAX_PROVIDER_TURNS);
		expect(mock.calls).toHaveLength(GUARDIAN_MAX_PROVIDER_TURNS);
		expect(result.stats.inspectionCalls).toBe(GUARDIAN_MAX_INSPECTION_CALLS);
		expect(result.stats.inspectionTrace).toHaveLength(GUARDIAN_MAX_INSPECTION_CALLS);
	});

	it("fails closed on the whole-review deadline", async () => {
		expect(GUARDIAN_REVIEW_DEADLINE_MS).toBe(90_000);
		const mock = createMockModel({ responses: [{ delayMs: 5_000, content: [verdictCall({})] }] });
		const session = createSession(mock, { deadlineMs: 25 });

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("timeout");
		expect(result.stats.reviewAttempts).toBe(1);
	});

	it("fails closed on caller cancellation and produces no verdict", async () => {
		const controller = new AbortController();
		const mock = createMockModel({
			responses: [{ content: [readCall] }],
			// The caller cancels while the second provider request is in flight.
			handler: () => {
				controller.abort();
				return { delayMs: 5_000, content: [verdictCall({})] };
			},
		});
		const session = createSession(mock);

		const result = await session.runReview(
			reviewRun(createInspectionTools(), { request: request({ signal: controller.signal }) }),
		);

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("cancelled");
		expect(result.stats.inspectionCalls).toBe(1);
		expect(session.completedReviews).toBe(0);
	});

	it("fails closed without any provider request when the reviewer prompt is empty", async () => {
		const mock = createMockModel({ responses: [{ content: [verdictCall({})] }] });
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools(), { userPrompt: "   \n" }));

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("prompt-build");
		expect(mock.calls).toHaveLength(0);
		expect(result.stats.providerTurns).toBe(0);
	});
});

describe("GuardianReviewSession retry classification", () => {
	it("retries a classified transient failure and rolls the failed turn back", async () => {
		const mock = createMockModel({
			responses: [{ throw: "503 Service Unavailable" }, { content: [verdictCall({ rationale: "second attempt" })] }],
		});
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("verdict");
		if (result.kind !== "verdict") return;
		expect(result.verdict.rationale).toBe("second attempt");
		expect(result.stats.reviewAttempts).toBe(2);
		expect(result.stats.providerTurns).toBe(2);
		// The retried attempt starts from the pre-turn baseline: one user message,
		// no failed assistant turn left behind.
		expect(mock.calls[1].context.messages).toHaveLength(1);
	});

	it("retries a truncated-response parse failure", async () => {
		const mock = createMockModel({
			responses: [{ throw: "Unexpected end of JSON input" }, { content: [verdictCall({ rationale: "recovered" })] }],
		});
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("verdict");
		if (result.kind !== "verdict") return;
		expect(result.stats.reviewAttempts).toBe(2);
	});

	it("never retries an authentication failure", async () => {
		const mock = createMockModel({
			responses: [{ throw: "401 Unauthorized" }, { content: [verdictCall({})] }],
		});
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("auth");
		expect(mock.calls).toHaveLength(1);
		expect(result.stats.reviewAttempts).toBe(1);
	});

	it("stops at the outer attempt ceiling when transients never clear", async () => {
		const mock = createMockModel({
			responses: [
				{ throw: "503 Service Unavailable" },
				{ throw: "503 Service Unavailable" },
				{ throw: "503 Service Unavailable" },
				{ content: [verdictCall({})] },
			],
		});
		const session = createSession(mock);

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("failed");
		if (result.kind !== "failed") return;
		expect(result.failure.kind).toBe("provider-error");
		expect(result.stats.reviewAttempts).toBe(GUARDIAN_MAX_REVIEW_ATTEMPTS);
		expect(mock.calls).toHaveLength(GUARDIAN_MAX_REVIEW_ATTEMPTS);
	});
});

describe("GuardianReviewSession masking", () => {
	const SECRET = "GUARDIAN_SECRET_TOKEN_1234";

	it("masks inspection evidence and the retained verdict rationale", async () => {
		await Bun.write(path.join(cwd, "secrets.txt"), `export TOKEN=${SECRET}\n`);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "read", arguments: { path: "secrets.txt" } }] },
				{ content: [verdictCall({ outcome: "deny", rationale: `the script exports ${SECRET}` })] },
			],
		});
		const session = createSession(mock, { obfuscator });

		const result = await session.runReview(reviewRun(createInspectionTools()));

		expect(result.kind).toBe("verdict");
		if (result.kind !== "verdict") return;
		expect(result.verdict.rationale).not.toContain(SECRET);
		expect(result.verdict.rationale).toContain(obfuscator.obfuscate(SECRET));
		expect(result.stats.inspectionTrace[0].result).not.toContain(SECRET);
		// The provider request that carried the file evidence was masked too.
		expect(contextText(mock.calls[1].context)).not.toContain(SECRET);
	});
});
