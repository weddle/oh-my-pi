/**
 * Step 3 cross-slice coverage: one real `AgentSession` and one real
 * `GuardianGate`, wired exactly the way `sdk.ts` wires them — lazy closures over
 * the session for abort and display-only cards, and a `getPrimaryModel` that
 * reads the live agent model rather than a construction-time capture.
 *
 * The per-piece behaviour lives elsewhere: `gate.test.ts` owns reviewer
 * resolution and breaker arithmetic, `wrapper.test.ts` owns approval ordering.
 * What only becomes observable once all three are assembled is here — a live
 * settings switch changing `isEnabledForSurface` on a running session, approval
 * cards that render and survive reload but never reach the provider, an appeal
 * that is single-use and branch-bound, a breaker that reaches
 * `AgentSession.abort`, and an interactively accepted primary reviewer that is
 * pinned for the session instead of following later model switches.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { GUARDIAN_DEFAULT_MODEL, GuardianGate } from "../../src/guardian/gate";
import {
	type GuardianManagerReviewInput,
	type GuardianManagerReviewResult,
	GuardianReviewSessionManager,
} from "../../src/guardian/review-session";
import {
	GUARDIAN_APPEAL_MESSAGE_TYPE,
	GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE,
	GUARDIAN_BREAKER_ENTRY_TYPE,
	GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE,
	GUARDIAN_VERDICT_ENTRY_TYPE,
	type GuardianReviewRequest,
	type GuardianVerdictAudit,
} from "../../src/guardian/types";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import type { CustomMessage } from "../../src/session/messages";
import { buildSessionContext, type SessionContext } from "../../src/session/session-context";
import type { SessionEntry } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";

/** The Codex default reviewer, as the catalog surfaces it after Step 1. */
const AUTO_REVIEW_MODEL: Model = {
	...buildModel({
		id: "codex-auto-review",
		name: "codex-auto-review",
		api: "openai-responses",
		provider: "openai-codex",
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	}),
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
};

/** Real bundled models so the session's own registry/auth path stays honest. */
const PRIMARY_MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const SWITCHED_MODEL = getBundledModel("anthropic", "claude-haiku-4-5")!;

interface ReviewCall {
	model: Model;
	input: GuardianManagerReviewInput;
}

function reviewerResult(
	outcome: "allow" | "deny",
	options: {
		risk?: "low" | "medium" | "high" | "critical";
		rationale?: string;
		reviewSessionKind?: "trunk-new" | "trunk-reused" | "ephemeral";
		transcriptMode?: "full" | "delta" | "resync";
	} = {},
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
		reviewSessionKind: options.reviewSessionKind ?? "trunk-new",
		transcriptMode: options.transcriptMode ?? "full",
		transcriptTruncated: false,
		transcriptDegraded: false,
		actionTruncated: false,
		ledgerRecords: 0,
	};
}

function denials(count: number): GuardianManagerReviewResult[] {
	return Array.from({ length: count }, () =>
		reviewerResult("deny", { rationale: "irreversible without a stated goal" }),
	);
}

/**
 * Gate integration owns its call into the session manager, not provider-loop
 * mechanics. The manager's real mock-model runtime is covered in
 * review-session.test.ts; this prototype spy keeps these tests at the public
 * Gate/session boundary without reviving the deleted one-shot transport.
 */
function scriptReviews(responses: GuardianManagerReviewResult[]): ReviewCall[] {
	const calls: ReviewCall[] = [];
	vi.spyOn(GuardianReviewSessionManager.prototype, "review").mockImplementation(async input => {
		calls.push({ model: input.model, input });
		const next = responses.shift();
		if (!next) throw new Error("guardian made an unscripted session-manager review");
		return next;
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

function customTypesIn(context: SessionContext): string[] {
	const types: string[] = [];
	for (const message of context.messages) {
		if (message.role === "custom") types.push(message.customType);
	}
	return types;
}

/** What resume does: rebuild the views from re-parsed JSONL, not from live objects. */
function rebuildAfterResume(sessionManager: SessionManager, options?: { transcript: boolean }): SessionContext {
	const reloaded = JSON.parse(JSON.stringify(sessionManager.getEntries())) as SessionEntry[];
	return buildSessionContext(reloaded, undefined, undefined, options);
}

function auditsIn(sessionManager: SessionManager): GuardianVerdictAudit[] {
	const audits: GuardianVerdictAudit[] = [];
	for (const entry of sessionManager.getEntries()) {
		// The gate under test is the only writer of this entry's payload.
		if (entry.type === "custom" && entry.customType === GUARDIAN_VERDICT_ENTRY_TYPE) {
			audits.push(entry.data as GuardianVerdictAudit);
		}
	}
	return audits;
}

function entriesOfCustomType(sessionManager: SessionManager, customType: string): SessionEntry[] {
	return sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === customType);
}

/** Appeal messages as the *primary agent* received them — the surface that matters. */
function appealMessages(agent: Agent): CustomMessage[] {
	const messages: CustomMessage[] = [];
	for (const message of agent.state.messages) {
		if (message.role === "custom" && message.customType === GUARDIAN_APPEAL_MESSAGE_TYPE) messages.push(message);
	}
	return messages;
}

interface HarnessOptions {
	/** Models the reviewer's registry reports as available with configured auth. */
	reviewerModels?: Model[];
	roles?: Record<string, string>;
}

interface Harness {
	agent: Agent;
	session: AgentSession;
	gate: GuardianGate;
	settings: Settings;
	sessionManager: SessionManager;
	/** Provider turns the primary agent actually ran. */
	primaryTurns: () => number;
	dispose: () => Promise<void>;
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const tempDir = TempDir.createSync("@pi-guardian-session-");
	const authStorage = await AuthStorage.create(tempDir.join(`auth-${Snowflake.next()}.db`));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));

	const mock = createMockModel({ handler: async () => ({ content: ["acknowledged"], stopReason: "stop" }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: PRIMARY_MODEL, systemPrompt: ["Guardian session test"], tools: [] },
		streamFn: mock.stream,
	});
	const sessionManager = SessionManager.inMemory();
	const settings = Settings.isolated({
		"compaction.enabled": false,
		...(options.roles ? { modelRoles: options.roles } : {}),
	});

	// The gate reaches the registry for exactly two things — the available-model
	// list and an API key — so it gets a stub that can present a catalog with or
	// without the Codex default reviewer. The session keeps the real registry it
	// needs to run a turn.
	const reviewerRegistry = {
		getAvailable: () => options.reviewerModels ?? [AUTO_REVIEW_MODEL, PRIMARY_MODEL],
		getApiKey: async () => "test-key",
	} as unknown as ModelRegistry;

	// Deliberately the sdk.ts construction shape: the gate is built before the
	// session and closes over it lazily, so a regression that reordered them
	// would fail here the same way it would in production.
	let session!: AgentSession;
	const gate = new GuardianGate({
		settings,
		modelRegistry: reviewerRegistry,
		sessionManager,
		getPrimaryModel: () => agent.state.model,
		createReviewerCapabilities: async () => ({ tools: [], toolNames: [], capabilityText: "", reuseRoots: [] }),
		getAdditionalDirectories: () => [],
		abortSession: reason => {
			void session.abort({ reason });
		},
		appendDisplayOnlyMessage: (customType, content, details) =>
			session.appendDisplayOnlyCustomMessage(customType, content, details),
		isSubagent: false,
	});
	session = new AgentSession({ agent, sessionManager, settings, modelRegistry, guardian: gate });

	return {
		agent,
		session,
		gate,
		settings,
		sessionManager,
		primaryTurns: () => mock.calls.length,
		dispose: async () => {
			await session.dispose();
			authStorage.close();
			await tempDir.remove();
		},
	};
}

let active: Harness | undefined;

async function harness(options?: HarnessOptions): Promise<Harness> {
	active = await createHarness(options);
	return active;
}

afterEach(async () => {
	vi.restoreAllMocks();
	const current = active;
	active = undefined;
	await current?.dispose();
});

describe("guardian enablement on a live session", () => {
	it("follows guardian.reviewer changes on one running session", async () => {
		const h = await harness();

		// The default reviewer is always active, independently of the stored
		// approval mode. Changing that mode must not silently turn Guardian off.
		expect(h.gate.isEnabledForSurface(true)).toBe(true);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);

		h.settings.override("tools.approvalMode", "always-ask");
		expect(h.gate.isEnabledForSurface(true)).toBe(true);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);

		h.settings.override("guardian.reviewer", "headless");
		expect(h.gate.isEnabledForSurface(true)).toBe(false);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);

		h.settings.override("guardian.reviewer", "off");
		expect(h.gate.isEnabledForSurface(true)).toBe(false);
		expect(h.gate.isEnabledForSurface(false)).toBe(false);

		h.settings.clearOverride("guardian.reviewer");
		expect(h.gate.isEnabledForSurface(true)).toBe(true);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);
		h.settings.clearOverride("tools.approvalMode");
		expect(h.settings.get("tools.approvalMode")).toBe("yolo");
	});

	it("keeps reviewer enablement separate from reviewer availability", async () => {
		const h = await harness({ reviewerModels: [PRIMARY_MODEL] });

		expect(h.gate.isEnabledForSurface(false)).toBe(true);
		expect(h.gate.isEnabledForSurface(true)).toBe(true);
	});

	it("enables a headless reviewer for an explicit role and still fails that review closed", async () => {
		const h = await harness({ reviewerModels: [PRIMARY_MODEL], roles: { guardian: "nowhere/missing-reviewer" } });
		const calls = scriptReviews([]);
		h.settings.override("guardian.reviewer", "headless");

		// Enablement and resolution are separate concerns: the surface stays on,
		// and a named-but-missing reviewer blocks the action instead of quietly
		// falling back to the default or the primary.
		expect(h.gate.isEnabledForSurface(true)).toBe(false);
		expect(h.gate.isEnabledForSurface(false)).toBe(true);
		expect(await h.gate.review(reviewRequest())).toMatchObject({ kind: "unavailable", reason: "no-model" });
		expect(calls).toHaveLength(0);
	});
});

describe("guardian display-only cards on a live session", () => {
	it("renders the approval card live and on reload but never in provider context", async () => {
		const h = await harness();
		const reviews = scriptReviews([
			reviewerResult("allow", { reviewSessionKind: "trunk-new", transcriptMode: "full" }),
		]);
		// Session fan-out is asynchronous, so await the real event instead of a delay.
		const cardRendered = Promise.withResolvers<boolean>();
		const unsubscribe = h.session.subscribe(event => {
			if (
				event.type === "message_start" &&
				event.message.role === "custom" &&
				event.message.customType === GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE
			) {
				cardRendered.resolve(event.message.display);
			}
		});

		const outcome = await h.gate.review(reviewRequest());
		expect(outcome.kind).toBe("allow");
		expect(await cardRendered.promise).toBe(true);
		unsubscribe();

		// Persisted, so a transcript rebuild shows it...
		expect(customTypesIn(h.sessionManager.buildSessionContext({ transcript: true }))).toEqual([
			GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE,
		]);
		// ...and absent from the provider context, before and after a resume.
		expect(customTypesIn(h.sessionManager.buildSessionContext())).toEqual([]);
		expect(customTypesIn(rebuildAfterResume(h.sessionManager))).toEqual([]);
		expect(customTypesIn(rebuildAfterResume(h.sessionManager, { transcript: true }))).toEqual([
			GUARDIAN_AUTO_APPROVAL_MESSAGE_TYPE,
		]);
		// The durable audit is rebuilt from serialized entries alongside the
		// display card; neither artifact reaches the primary provider context.
		const persistedAudit = JSON.parse(JSON.stringify(auditsIn(h.sessionManager)[0])) as GuardianVerdictAudit;
		expect(persistedAudit).toMatchObject({
			outcome: "allow",
			reviewSessionKind: "trunk-new",
			transcriptMode: "full",
			attempts: 1,
			reviewAttempts: 1,
			inspectionCalls: 0,
		});
		expect(reviews[0].input.request).toMatchObject({ toolCallId: "call-1", toolName: "bash" });
		// The primary agent's own message list never received it. A `message_end`
		// on the card is exactly what would have put it here.
		expect(h.agent.state.messages).toHaveLength(0);
	});

	it("persists review lifecycle, accounting, and TTFT on the verdict audit", async () => {
		const h = await harness();
		let now = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		vi.spyOn(GuardianReviewSessionManager.prototype, "review").mockImplementation(async () => {
			now = 10_007;
			const result = reviewerResult("allow");
			result.stats.durationMs = 7;
			result.stats.usage = {
				input: 3,
				output: 5,
				cacheRead: 7,
				cacheWrite: 11,
				totalTokens: 26,
				reasoningTokens: 13,
				cost: 17,
			};
			result.stats.timeToFirstTokenMs = 2;
			return result;
		});

		expect(await h.gate.review(reviewRequest())).toMatchObject({ kind: "allow" });

		const audit = auditsIn(h.sessionManager)[0];
		expect(audit).toMatchObject({
			startedAtMs: 10_000,
			completedAtMs: 10_007,
			durationMs: 7,
			timeToFirstTokenMs: 2,
			usage: {
				input: 3,
				output: 5,
				cacheRead: 7,
				cacheWrite: 11,
				totalTokens: 26,
				reasoningTokens: 13,
				cost: 17,
			},
		});
		expect(audit.startedAtMs!).toBeLessThanOrEqual(audit.completedAtMs!);
		expect(audit.completedAtMs! - audit.startedAtMs!).toBe(audit.durationMs);
	});

	it("pins an interactively accepted primary model as the session reviewer", async () => {
		const h = await harness({ reviewerModels: [PRIMARY_MODEL] });
		let fallbackPrompt: { missingReviewer: string; primaryModel: string } | undefined;
		const calls = scriptReviews([
			reviewerResult("allow", { reviewSessionKind: "trunk-new", transcriptMode: "full" }),
			reviewerResult("allow", { reviewSessionKind: "trunk-reused", transcriptMode: "delta" }),
		]);

		const preparation = await h.gate.prepareReviewer(async prompt => {
			fallbackPrompt = prompt;
			return "use-primary";
		});
		expect(preparation).toBe("guardian");
		expect(fallbackPrompt).toEqual({
			missingReviewer: GUARDIAN_DEFAULT_MODEL,
			primaryModel: `${PRIMARY_MODEL.provider}/${PRIMARY_MODEL.id}`,
		});
		await h.gate.review(reviewRequest());
		expect(calls[0].model.id).toBe(PRIMARY_MODEL.id);

		// The interactive choice writes a session-only Guardian role. A later
		// primary-model switch therefore cannot silently change the reviewer.
		h.agent.setModel(SWITCHED_MODEL);
		await h.gate.review(reviewRequest({ toolCallId: "call-2" }));
		expect(calls[1].model.id).toBe(PRIMARY_MODEL.id);

		const audits = auditsIn(h.sessionManager);
		expect(audits.map(audit => audit.model)).toEqual([
			`${PRIMARY_MODEL.provider}/${PRIMARY_MODEL.id}`,
			`${PRIMARY_MODEL.provider}/${PRIMARY_MODEL.id}`,
		]);
		expect(audits.every(audit => !audit.degradedModel)).toBe(true);

		// Interactive confirmation is visible only in the transcript and is
		// emitted once because the session role resolves on subsequent calls.
		const transcriptTypes = customTypesIn(h.sessionManager.buildSessionContext({ transcript: true }));
		expect(transcriptTypes.filter(type => type === GUARDIAN_MODEL_DEGRADED_MESSAGE_TYPE)).toHaveLength(1);
		expect(customTypesIn(h.sessionManager.buildSessionContext())).toEqual([]);
		expect(customTypesIn(rebuildAfterResume(h.sessionManager))).toEqual([]);
	});
});

describe("guardian denial breaker on a live session", () => {
	it("aborts the session through AgentSession.abort with the breaker reason", async () => {
		const h = await harness();
		scriptReviews(denials(3));
		// Stubbed rather than called through: the contract this wiring owns is that
		// the breaker reaches `AgentSession.abort` carrying its reason. Running the
		// real teardown here would race disposal without testing anything new.
		const abortSpy = vi.spyOn(h.session, "abort").mockImplementation(async () => {});

		for (let index = 0; index < 3; index++) {
			const outcome = await h.gate.review(
				reviewRequest({ toolCallId: `call-${index}`, resolvedArgs: { command: `rm -rf build-${index}` } }),
			);
			expect(outcome.kind).toBe("deny");
		}

		expect(abortSpy).toHaveBeenCalledTimes(1);
		expect(abortSpy.mock.calls[0][0]?.reason ?? "").toContain("Guardian denial breaker tripped");
		expect(entriesOfCustomType(h.sessionManager, GUARDIAN_BREAKER_ENTRY_TYPE)).toHaveLength(1);
	});
});

describe("guardian denial appeals through AgentSession", () => {
	it("re-reviews exactly one action once and never executes it", async () => {
		const h = await harness();
		const calls = scriptReviews(denials(3));

		expect((await h.gate.review(reviewRequest())).kind).toBe("deny");

		const reachable = h.session.listRecentGuardianDenials();
		expect(reachable).toHaveLength(1);
		expect(reachable[0].toolName).toBe("bash");
		expect(reachable[0].actionSummary).toContain("bash");

		// An unknown id arms nothing and says nothing.
		expect(await h.session.approveGuardianDenial("not-a-review-id")).toBe(false);
		expect(appealMessages(h.agent)).toHaveLength(0);
		expect(h.primaryTurns()).toBe(0);

		expect(await h.session.approveGuardianDenial(reachable[0].reviewId)).toBe(true);

		// One fixed, visible, user-attributed message naming the exact denial —
		// and no second reviewer call, because selecting a denial is a request to
		// the agent, not an approval of anything.
		const appeals = appealMessages(h.agent);
		expect(appeals).toHaveLength(1);
		expect(appeals[0].attribution).toBe("user");
		expect(appeals[0].display).toBe(true);
		expect(appeals[0].content).toContain(reachable[0].reviewId);
		expect(calls).toHaveLength(1);
		// The message asked the primary agent to retry, so exactly one turn ran.
		expect(h.primaryTurns()).toBe(1);

		// The retry is reviewed again, now carrying the harness-held appeal block,
		// and is still free to be denied a second time.
		const second = await h.gate.review(reviewRequest());
		expect(calls).toHaveLength(2);
		expect(calls[1].input.appeal).toMatchObject({ reviewId: reachable[0].reviewId });
		expect(second.kind).toBe("deny");
		expect(auditsIn(h.sessionManager)[1].appealConsumed).toBe(true);

		// Single use: the same action reviewed again carries no authorization.
		await h.gate.review(reviewRequest());
		expect(calls).toHaveLength(3);
		expect(calls[2].input.appeal).toBeUndefined();
	});

	it("never lends an armed appeal to a different action", async () => {
		const h = await harness();
		const calls = scriptReviews(denials(2));

		await h.gate.review(reviewRequest());
		const [denial] = h.session.listRecentGuardianDenials();
		expect(await h.session.approveGuardianDenial(denial.reviewId)).toBe(true);

		await h.gate.review(reviewRequest({ toolCallId: "other", resolvedArgs: { command: "rm -rf dist" } }));

		expect(calls).toHaveLength(2);
		expect(calls[1].input.appeal).toBeUndefined();
	});

	it("drops a pending appeal when a history rewrite starts a new conversation", async () => {
		const h = await harness();
		const resetSpy = vi.spyOn(GuardianReviewSessionManager.prototype, "reset");
		const calls = scriptReviews(denials(2));

		await h.gate.review(reviewRequest());
		const [denial] = h.session.listRecentGuardianDenials();
		expect(await h.session.approveGuardianDenial(denial.reviewId)).toBe(true);

		// `newSession()` is one of the six history rewrites that reset guardian
		// state: an appeal selected against the old branch must not authorize the
		// same action on the new one.
		await h.session.newSession();
		expect(h.session.listRecentGuardianDenials()).toHaveLength(0);
		expect(resetSpy).toHaveBeenCalledTimes(1);

		await h.gate.review(reviewRequest());
		expect(calls).toHaveLength(2);
		expect(calls[1].input.appeal).toBeUndefined();
	});
});
