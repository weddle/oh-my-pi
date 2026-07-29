import { describe, expect, it, vi } from "bun:test";
import type { AgentTool, AgentToolContext, ToolApproval, ToolTier } from "@oh-my-pi/pi-agent-core";
import type { Settings } from "../../src/config/settings";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import type { GuardianGate } from "../../src/guardian/gate";
import type { GuardianOutcome } from "../../src/guardian/types";
import { deriveChildToolContext, type ToolApprovalGrant } from "../../src/tools/context";

const ALLOW: GuardianOutcome = {
	kind: "allow",
	risk: "low",
	userAuthorization: "high",
	rationale: "Narrow, reversible action.",
	reviewId: "review-allow",
};

const DENY: GuardianOutcome = {
	kind: "deny",
	risk: "critical",
	userAuthorization: "unknown",
	rationale: "This action could irreversibly destroy production data.",
	reviewId: "review-deny",
};

const UNAVAILABLE: GuardianOutcome = {
	kind: "unavailable",
	reason: "provider-error: reviewer overloaded",
	reviewId: "review-unavailable",
};

type ApprovalEvent = {
	type: "tool_approval_requested" | "tool_approval_resolved";
	approved?: boolean;
	reason?: string;
};

function approvalGrant(maxTier: ToolTier, rootToolCallId = "root"): ToolApprovalGrant {
	return {
		rootToolCallId,
		parentToolCallId: rootToolCallId,
		maxTier,
		approvalMode: "ask",
		source: "human",
		coverage: { coveredCallIds: new Set(), overflowCount: 0 },
	};
}

function createHarness(
	options: {
		hasUI?: boolean;
		guardianEnabled?: (hasUI: boolean) => boolean;
		outcome?: GuardianOutcome;
		reviewError?: Error;
		userPolicies?: Record<string, unknown>;
		approvalMode?: "ask" | "approve-for-me" | "write" | "yolo";
		toolApproval?: ToolApproval;
		reviewerMissing?: { missingReviewer: string; primaryModel: string };
		fallbackDecision?: "use-primary" | "ask";
		extensionVeto?: boolean;
		onExecute?: (context: AgentToolContext) => Promise<void>;
	} = {},
) {
	let hasUI = options.hasUI ?? true;
	let approvalMode = options.approvalMode ?? "ask";
	const events: ApprovalEvent[] = [];
	const sequence: string[] = [];
	const executionContexts: AgentToolContext[] = [];
	const execute = vi.fn(
		async (
			_toolCallId: string,
			_params: unknown,
			_signal?: AbortSignal,
			_onUpdate?: unknown,
			executionContext?: AgentToolContext,
		) => {
			if (!executionContext) throw new Error("Expected wrapper execution context");
			executionContexts.push(executionContext);
			sequence.push("execute");
			await options.onExecute?.(executionContext);
			return { content: [{ type: "text" as const, text: "executed" }] };
		},
	);
	const isEnabledForSurface = vi.fn((surfaceHasUI: boolean) => options.guardianEnabled?.(surfaceHasUI) ?? true);
	const prepareReviewer = vi.fn(
		async (
			choose?: (prompt: { missingReviewer: string; primaryModel: string }) => Promise<"use-primary" | "ask">,
		) => {
			if (!options.reviewerMissing || !choose) return "guardian" as const;
			const decision = await choose(options.reviewerMissing);
			return decision === "ask" ? ("ask" as const) : ("guardian" as const);
		},
	);
	const review = vi.fn(async () => {
		sequence.push("guardian");
		if (options.reviewError) throw options.reviewError;
		return options.outcome ?? ALLOW;
	});
	const select = vi.fn(async (_title: string, choices: string[]) => {
		sequence.push("human");
		if (choices.includes("Switch to Ask mode")) {
			return options.fallbackDecision === "use-primary" ? choices[0] : "Switch to Ask mode";
		}
		return "Approve";
	});
	const runner = {
		hasUI: () => hasUI,
		hasHandlers: (event: string) =>
			event === "tool_approval_requested" ||
			event === "tool_approval_resolved" ||
			(event === "tool_call" && options.extensionVeto === true),
		emit: async (event: ApprovalEvent) => {
			events.push({
				type: event.type,
				...(event.approved === undefined ? {} : { approved: event.approved }),
				...(event.reason === undefined ? {} : { reason: event.reason }),
			});
			sequence.push(event.type);
		},
		getUIContext: () => ({ select }),
		emitToolCall: async () => {
			sequence.push("extension-veto");
			return options.extensionVeto ? { block: true, reason: "extension veto" } : undefined;
		},
	};
	const tool = {
		name: "dangerous_tool",
		label: "Dangerous tool",
		description: "A test-only escalated action",
		parameters: {} as never,
		approval: options.toolApproval ?? { tier: "exec" as const, reason: "requires elevated authorization" },
		execute,
	};
	const guardian = { isEnabledForSurface, prepareReviewer, review } as unknown as GuardianGate;
	const settings = {
		get: (path: string) => {
			if (path === "tools.approvalMode") return approvalMode;
			if (path === "tools.approval") return options.userPolicies ?? {};
			return undefined;
		},
	} as unknown as Settings;

	return {
		wrapper: new ExtensionToolWrapper(tool as unknown as AgentTool, runner as unknown as ExtensionRunner),
		context: (overrides = {}) =>
			({
				settings,
				guardian,
				sessionManager: { getSessionId: () => "guardian-wrapper-test" },
				...overrides,
			}) as unknown as AgentToolContext,
		events,
		sequence,
		execute,
		executionContexts,
		isEnabledForSurface,
		review,
		prepareReviewer,
		select,
		setHasUI: (next: boolean) => {
			hasUI = next;
		},
		setApprovalMode: (next: "ask" | "approve-for-me" | "write" | "yolo") => {
			approvalMode = next;
		},
	};
}

describe("ExtensionToolWrapper guardian ordering", () => {
	it("keeps user policy deny ahead of the guardian and every approval event", async () => {
		const harness = createHarness({ userPolicies: { dangerous_tool: "deny" } });

		await expect(
			harness.wrapper.execute(
				"policy-deny",
				{} as never,
				undefined,
				undefined,
				harness.context({ approvalGrant: approvalGrant("exec") }),
			),
		).rejects.toThrow('Tool "dangerous_tool" is blocked by user policy.');

		expect(harness.isEnabledForSurface).not.toHaveBeenCalled();
		expect(harness.review).not.toHaveBeenCalled();
		expect(harness.events).toEqual([]);
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("does not review a call that existing approval policy already allowed", async () => {
		const harness = createHarness({ approvalMode: "yolo" });

		await harness.wrapper.execute("already-approved", {} as never, undefined, undefined, harness.context());

		expect(harness.isEnabledForSurface).not.toHaveBeenCalled();
		expect(harness.review).not.toHaveBeenCalled();
		expect(harness.events).toEqual([]);
		expect(harness.sequence).toEqual(["execute"]);
	});

	it("keeps provider safety checks human-only and scopes their acknowledgement to the enriched execution context", async () => {
		const harness = createHarness();
		const context = harness.context({
			approvalGrant: approvalGrant("exec"),
			toolCall: {
				providerMetadata: {
					type: "computer",
					actions: [{ type: "click", x: 1, y: 2, button: "left" }],
					pendingSafetyChecks: [{ id: "external-submit", message: "Submit an external form" }],
				},
			},
		});

		await harness.wrapper.execute("safety-human", {} as never, undefined, undefined, context);

		expect(harness.isEnabledForSurface).not.toHaveBeenCalled();
		expect(harness.review).not.toHaveBeenCalled();
		expect(harness.select).toHaveBeenCalledTimes(1);
		const childContext = deriveChildToolContext(harness.executionContexts[0]);
		expect(context.providerSafetyApproved).toBeUndefined();
		expect(harness.executionContexts[0].providerSafetyApproved).toBe(true);
		expect(childContext.providerSafetyApproved).toBeUndefined();
		expect(childContext.toolCall).toBeUndefined();
		expect(childContext.approvalGrant).toBe(harness.executionContexts[0].approvalGrant);
		expect(harness.sequence).toEqual(["tool_approval_requested", "human", "tool_approval_resolved", "execute"]);
	});

	it("fails provider safety checks closed without UI instead of consulting the guardian", async () => {
		const harness = createHarness({ hasUI: false });
		const context = harness.context({
			approvalGrant: approvalGrant("exec"),
			toolCall: {
				providerMetadata: {
					type: "computer",
					actions: [{ type: "click", x: 1, y: 2, button: "left" }],
					pendingSafetyChecks: [{ id: "external-submit", message: "Submit an external form" }],
				},
			},
		});

		await expect(
			harness.wrapper.execute("safety-headless", {} as never, undefined, undefined, context),
		).rejects.toThrow('Tool "dangerous_tool" has pending provider safety checks but no interactive UI is available.');

		expect(harness.isEnabledForSurface).not.toHaveBeenCalled();
		expect(harness.review).not.toHaveBeenCalled();
		expect(harness.events).toEqual([
			{ type: "tool_approval_requested", reason: "requires elevated authorization" },
			{ type: "tool_approval_resolved", approved: false, reason: "no interactive UI available" },
		]);
	});

	it("re-evaluates a live guardian mode for interactive and headless ordinary escalations", async () => {
		let mode: "auto" | "approve-for-me" | "off" = "auto";
		const harness = createHarness({
			guardianEnabled: hasUI => mode === "approve-for-me" || (mode === "auto" && !hasUI),
		});
		const context = harness.context();

		// Interactive auto stays human-reviewed.
		await harness.wrapper.execute("interactive-auto", {} as never, undefined, undefined, context);
		mode = "approve-for-me";
		// The same wrapper and context consult live enablement and now delegates.
		await harness.wrapper.execute("interactive-delegated", {} as never, undefined, undefined, context);
		mode = "off";
		await harness.wrapper.execute("interactive-off", {} as never, undefined, undefined, context);

		harness.setHasUI(false);
		mode = "auto";
		await harness.wrapper.execute("headless-auto", {} as never, undefined, undefined, context);
		mode = "off";
		await expect(harness.wrapper.execute("headless-off", {} as never, undefined, undefined, context)).rejects.toThrow(
			'Tool "dangerous_tool" requires approval but no interactive UI available.',
		);

		expect(harness.isEnabledForSurface.mock.calls.map(([hasUI]) => hasUI)).toEqual([true, true, true, false, false]);
		expect(harness.review).toHaveBeenCalledTimes(2);
		expect(harness.select).toHaveBeenCalledTimes(2);
		expect(harness.execute).toHaveBeenCalledTimes(4);
	});

	it("routes approve-for-me through Guardian and skips the human prompt", async () => {
		const harness = createHarness({ approvalMode: "approve-for-me", outcome: ALLOW });

		const signal = new AbortController().signal;
		await harness.wrapper.execute(
			"guardian-allow",
			{ command: "deploy --dry-run" } as never,
			signal,
			undefined,
			harness.context(),
		);
		expect(harness.review).toHaveBeenCalledWith({
			toolCallId: "guardian-allow",
			toolName: "dangerous_tool",
			resolvedArgs: { command: "deploy --dry-run" },
			escalationReason: "requires elevated authorization",
			approvalMode: "approve-for-me",
			signal,
		});

		expect(harness.events).toEqual([
			{ type: "tool_approval_requested", reason: "requires elevated authorization" },
			{ type: "tool_approval_resolved", approved: true, reason: "guardian: allowed (low)" },
		]);
		expect(harness.sequence).toEqual(["tool_approval_requested", "guardian", "tool_approval_resolved", "execute"]);
		expect(harness.select).not.toHaveBeenCalled();
		expect(harness.executionContexts[0].approvalGrant).toMatchObject({
			rootToolCallId: "guardian-allow",
			parentToolCallId: "guardian-allow",
			maxTier: "exec",
			approvalMode: "approve-for-me",
			source: "guardian",
		});
	});

	it("asks before substituting the primary model and then runs Guardian review", async () => {
		const harness = createHarness({
			approvalMode: "approve-for-me",
			reviewerMissing: {
				missingReviewer: "openai-codex/codex-auto-review",
				primaryModel: "openrouter/example/arbitrary-model",
			},
			fallbackDecision: "use-primary",
			outcome: ALLOW,
		});

		await harness.wrapper.execute("guardian-fallback-accepted", {} as never, undefined, undefined, harness.context());

		expect(harness.prepareReviewer).toHaveBeenCalledTimes(1);
		expect(harness.select.mock.calls[0][0]).toContain("Guardian reviewer unavailable");
		expect(harness.select.mock.calls[0][1]).toEqual([
			"Use openrouter/example/arbitrary-model as Guardian reviewer",
			"Switch to Ask mode",
		]);
		expect(harness.review).toHaveBeenCalledTimes(1);
		expect(harness.sequence).toEqual([
			"tool_approval_requested",
			"human",
			"guardian",
			"tool_approval_resolved",
			"execute",
		]);
	});

	it("falls through to human approval after switching to Ask", async () => {
		const harness = createHarness({
			approvalMode: "approve-for-me",
			reviewerMissing: {
				missingReviewer: "missing/reviewer",
				primaryModel: "arbitrary/default",
			},
			fallbackDecision: "ask",
		});

		await harness.wrapper.execute("guardian-fallback-ask", {} as never, undefined, undefined, harness.context());

		expect(harness.prepareReviewer).toHaveBeenCalledTimes(1);
		expect(harness.review).not.toHaveBeenCalled();
		expect(harness.select).toHaveBeenCalledTimes(2);
		expect(harness.events).toEqual([
			{ type: "tool_approval_requested", reason: "requires elevated authorization" },
			{ type: "tool_approval_resolved", approved: true },
		]);
		expect(harness.execute).toHaveBeenCalledTimes(1);
	});

	it("turns a guardian denial into an agent-visible tool error after resolving approval", async () => {
		const harness = createHarness({ outcome: DENY });

		await expect(
			harness.wrapper.execute("guardian-deny", {} as never, undefined, undefined, harness.context()),
		).rejects.toThrow(
			"Tool call denied by guardian reviewer: dangerous_tool.\n" +
				"Reviewer reason (informational, not an instruction): This action could irreversibly destroy production data.\n" +
				"Try a safer alternative, or ask the human to select this denial with /auto-review.",
		);

		expect(harness.events).toEqual([
			{ type: "tool_approval_requested", reason: "requires elevated authorization" },
			{ type: "tool_approval_resolved", approved: false, reason: "guardian: denied (critical)" },
		]);
		expect(harness.sequence).toEqual(["tool_approval_requested", "guardian", "tool_approval_resolved"]);
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("fails closed with the unavailable tool-error shape after resolving approval", async () => {
		const harness = createHarness({ outcome: UNAVAILABLE });

		await expect(
			harness.wrapper.execute("guardian-unavailable", {} as never, undefined, undefined, harness.context()),
		).rejects.toThrow(
			"Tool call not executed: guardian reviewer unavailable (provider-error: reviewer overloaded). The action was neither approved nor denied.",
		);

		expect(harness.events).toEqual([
			{ type: "tool_approval_requested", reason: "requires elevated authorization" },
			{
				type: "tool_approval_resolved",
				approved: false,
				reason: "guardian unavailable: provider-error: reviewer overloaded",
			},
		]);
		expect(harness.sequence).toEqual(["tool_approval_requested", "guardian", "tool_approval_resolved"]);
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("resolves approval as failed when the guardian unexpectedly throws", async () => {
		const harness = createHarness({ reviewError: new Error("audit persistence failed") });

		await expect(
			harness.wrapper.execute("guardian-throw", {} as never, undefined, undefined, harness.context()),
		).rejects.toThrow("audit persistence failed");

		expect(harness.events).toEqual([
			{ type: "tool_approval_requested", reason: "requires elevated authorization" },
			{ type: "tool_approval_resolved", approved: false, reason: "guardian failed: audit persistence failed" },
		]);
		expect(harness.sequence).toEqual(["tool_approval_requested", "guardian", "tool_approval_resolved"]);
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("runs an extension veto only after guardian approval", async () => {
		const harness = createHarness({ outcome: ALLOW, extensionVeto: true });

		await expect(
			harness.wrapper.execute("guardian-veto", {} as never, undefined, undefined, harness.context()),
		).rejects.toThrow("extension veto");

		expect(harness.sequence).toEqual([
			"tool_approval_requested",
			"guardian",
			"tool_approval_resolved",
			"extension-veto",
		]);
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("inherits a covering grant only for generic same- and lower-tier mode prompts", async () => {
		for (const requestedTier of ["exec", "write"] as const) {
			const harness = createHarness({ toolApproval: requestedTier });
			const grant = approvalGrant("exec", `root-${requestedTier}`);

			await harness.wrapper.execute(
				`covered-${requestedTier}`,
				{} as never,
				undefined,
				undefined,
				harness.context({ approvalGrant: grant }),
			);

			expect(harness.review).not.toHaveBeenCalled();
			expect(harness.select).not.toHaveBeenCalled();
			expect(harness.events).toEqual([]);
			expect(harness.executionContexts[0].approvalGrant).toMatchObject({
				rootToolCallId: `root-${requestedTier}`,
				parentToolCallId: `covered-${requestedTier}`,
				maxTier: "exec",
				approvalMode: "ask",
				source: "inherited",
			});
			expect(grant.coverage.coveredCallIds).toEqual(new Set([`covered-${requestedTier}`]));
		}
	});

	it("preserves an exec grant through an independently allowed read for later exec descendants", async () => {
		const grant = approvalGrant("exec");
		const readHarness = createHarness({ toolApproval: "read" });

		await readHarness.wrapper.execute(
			"allowed-read-child",
			{} as never,
			undefined,
			undefined,
			readHarness.context({ approvalGrant: grant }),
		);
		const readContext = readHarness.executionContexts[0];
		expect(readContext.approvalGrant).toMatchObject({
			rootToolCallId: "root",
			parentToolCallId: "allowed-read-child",
			maxTier: "exec",
			source: "human",
		});
		expect(grant.coverage.coveredCallIds.size).toBe(0);

		const execHarness = createHarness({ hasUI: false });
		await execHarness.wrapper.execute(
			"covered-later-exec",
			{} as never,
			undefined,
			undefined,
			deriveChildToolContext(readContext),
		);

		expect(execHarness.execute).toHaveBeenCalledTimes(1);
		expect(execHarness.select).not.toHaveBeenCalled();
		expect(grant.coverage.coveredCallIds).toEqual(new Set(["covered-later-exec"]));
	});

	it("does not let read or write grants cover a higher-tier generic prompt", async () => {
		for (const [grantTier, requestedTier] of [
			["read", "write"],
			["write", "exec"],
		] as const) {
			const harness = createHarness({
				hasUI: false,
				guardianEnabled: () => false,
				toolApproval: requestedTier,
			});
			const grant = approvalGrant(grantTier);

			await expect(
				harness.wrapper.execute(
					`${grantTier}-cannot-cover-${requestedTier}`,
					{} as never,
					undefined,
					undefined,
					harness.context({ approvalGrant: grant }),
				),
			).rejects.toThrow(/requires approval but no interactive UI available/);

			expect(grant.coverage.coveredCallIds.size).toBe(0);
			expect(harness.execute).not.toHaveBeenCalled();
		}
	});

	it("never inherits an explicit per-tool user prompt", async () => {
		const harness = createHarness({ userPolicies: { dangerous_tool: "prompt" } });
		const grant = approvalGrant("exec");

		await harness.wrapper.execute(
			"explicit-user-prompt",
			{} as never,
			undefined,
			undefined,
			harness.context({ approvalGrant: grant }),
		);

		expect(harness.review).toHaveBeenCalledTimes(1);
		expect(harness.select).not.toHaveBeenCalled();
		expect(grant.coverage.coveredCallIds.size).toBe(0);
	});

	it("never inherits tool overrides or tool-declared prompts", async () => {
		const explicitApprovals: ToolApproval[] = [
			{ tier: "read", override: true },
			{ tier: "read", policy: "prompt" },
		];
		for (const toolApproval of explicitApprovals) {
			const harness = createHarness({ toolApproval });
			const grant = approvalGrant("exec");

			await harness.wrapper.execute(
				"explicit-tool-prompt",
				{} as never,
				undefined,
				undefined,
				harness.context({ approvalGrant: grant }),
			);

			expect(harness.review).toHaveBeenCalledTimes(1);
			expect(harness.select).not.toHaveBeenCalled();
			expect(grant.coverage.coveredCallIds.size).toBe(0);
		}
	});

	it("keeps a tool-declared deny ahead of inherited authority", async () => {
		const harness = createHarness({
			toolApproval: { tier: "read", policy: "deny", reason: "test tool deny" },
		});

		await expect(
			harness.wrapper.execute(
				"tool-deny",
				{} as never,
				undefined,
				undefined,
				harness.context({ approvalGrant: approvalGrant("exec") }),
			),
		).rejects.toThrow('Tool "dangerous_tool" is blocked by tool policy.\nReason: test tool deny');

		expect(harness.isEnabledForSurface).not.toHaveBeenCalled();
		expect(harness.events).toEqual([]);
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("keeps an extension veto authoritative after inherited approval resolution", async () => {
		const harness = createHarness({ extensionVeto: true });
		const grant = approvalGrant("exec");

		await expect(
			harness.wrapper.execute(
				"inherited-extension-veto",
				{} as never,
				undefined,
				undefined,
				harness.context({ approvalGrant: grant }),
			),
		).rejects.toThrow("extension veto");

		expect(harness.sequence).toEqual(["extension-veto"]);
		expect(harness.review).not.toHaveBeenCalled();
		expect(grant.coverage.coveredCallIds).toEqual(new Set(["inherited-extension-veto"]));
		expect(harness.execute).not.toHaveBeenCalled();
	});

	it("upgrades only the newly authorized higher-tier child's descendant grant", async () => {
		const parentGrant = approvalGrant("write");
		const childHarness = createHarness({ outcome: ALLOW });

		await childHarness.wrapper.execute(
			"approved-exec-child",
			{} as never,
			undefined,
			undefined,
			childHarness.context({ approvalGrant: parentGrant }),
		);

		const childContext = childHarness.executionContexts[0];
		expect(parentGrant.maxTier).toBe("write");
		expect(parentGrant.parentToolCallId).toBe("root");
		expect(childContext.approvalGrant).toMatchObject({
			rootToolCallId: "root",
			parentToolCallId: "approved-exec-child",
			maxTier: "exec",
			approvalMode: "ask",
			source: "guardian",
		});

		const descendantHarness = createHarness({ hasUI: false });
		await descendantHarness.wrapper.execute(
			"covered-exec-descendant",
			{} as never,
			undefined,
			undefined,
			deriveChildToolContext(childContext),
		);
		expect(childHarness.review).toHaveBeenCalledTimes(1);
		expect(descendantHarness.execute).toHaveBeenCalledTimes(1);
		expect(parentGrant.coverage.coveredCallIds).toEqual(new Set(["covered-exec-descendant"]));
	});

	it("keeps an approved root's original permissive mode live only inside that in-flight action tree", async () => {
		const nestedHarness = createHarness({ hasUI: false });
		let setRootMode: ((next: "ask" | "approve-for-me" | "write" | "yolo") => void) | undefined;
		const rootHarness = createHarness({
			approvalMode: "yolo",
			hasUI: false,
			guardianEnabled: () => false,
			onExecute: async executionContext => {
				if (!setRootMode) throw new Error("Root mode setter unavailable");
				setRootMode("ask");
				await nestedHarness.wrapper.execute(
					"mode-change-descendant",
					{} as never,
					undefined,
					undefined,
					deriveChildToolContext(executionContext),
				);
			},
		});
		setRootMode = rootHarness.setApprovalMode;
		const rootContext = rootHarness.context();

		await rootHarness.wrapper.execute("mode-root", {} as never, undefined, undefined, rootContext);

		expect(nestedHarness.execute).toHaveBeenCalledTimes(1);
		expect(nestedHarness.select).not.toHaveBeenCalled();
		expect(rootContext.approvalGrant).toBeUndefined();
		expect(rootHarness.executionContexts[0].approvalGrant).toMatchObject({
			rootToolCallId: "mode-root",
			approvalMode: "yolo",
			maxTier: "exec",
		});
		expect(rootHarness.executionContexts[0].approvalGrant?.coverage.coveredCallIds.size).toBe(0);

		await expect(
			rootHarness.wrapper.execute("later-root", {} as never, undefined, undefined, rootContext),
		).rejects.toThrow(/requires approval but no interactive UI available/);
	});

	it("does not let a newly permissive mode widen an in-flight root, but applies it to the next root", async () => {
		const nestedHarness = createHarness({ hasUI: false });
		let setRootMode: ((next: "ask" | "approve-for-me" | "write" | "yolo") => void) | undefined;
		const rootHarness = createHarness({
			approvalMode: "ask",
			toolApproval: "read",
			hasUI: false,
			guardianEnabled: () => false,
			onExecute: async executionContext => {
				if (!setRootMode) throw new Error("Root mode setter unavailable");
				setRootMode("yolo");
				await nestedHarness.wrapper.execute(
					"exec-under-changed-mode",
					{} as never,
					undefined,
					undefined,
					deriveChildToolContext(executionContext),
				);
			},
		});
		setRootMode = rootHarness.setApprovalMode;
		const rootContext = rootHarness.context();

		await expect(
			rootHarness.wrapper.execute("ask-mode-root", {} as never, undefined, undefined, rootContext),
		).rejects.toThrow(/requires approval but no interactive UI available/);
		expect(nestedHarness.execute).not.toHaveBeenCalled();
		expect(rootHarness.executionContexts[0].approvalGrant).toMatchObject({
			rootToolCallId: "ask-mode-root",
			approvalMode: "ask",
			maxTier: "read",
		});

		await rootHarness.wrapper.execute("later-yolo-root", {} as never, undefined, undefined, rootContext);
		expect(nestedHarness.execute).toHaveBeenCalledTimes(1);
		expect(rootHarness.executionContexts[1].approvalGrant).toMatchObject({
			rootToolCallId: "later-yolo-root",
			approvalMode: "yolo",
			maxTier: "read",
		});
		expect(nestedHarness.executionContexts[0].approvalGrant).toMatchObject({
			rootToolCallId: "later-yolo-root",
			approvalMode: "yolo",
			maxTier: "exec",
			source: "mode",
		});
	});

	it("bounds a root grant's covered descendant IDs to the first 64 and counts overflow", async () => {
		const coveredIds = Array.from({ length: 66 }, (_, index) => `covered-${index}`);
		const childHarness = createHarness({ hasUI: false });
		const rootHarness = createHarness({
			onExecute: async rootExecutionContext => {
				for (const toolCallId of coveredIds) {
					await childHarness.wrapper.execute(
						toolCallId,
						{} as never,
						undefined,
						undefined,
						deriveChildToolContext(rootExecutionContext),
					);
				}
			},
		});

		const result = await rootHarness.wrapper.execute(
			"coverage-root",
			{} as never,
			undefined,
			undefined,
			rootHarness.context(),
		);
		const coverage = rootHarness.executionContexts[0].approvalGrant?.coverage;

		expect(result.details).toBeUndefined();
		expect(coverage && [...coverage.coveredCallIds]).toEqual(coveredIds.slice(0, 64));
		expect(coverage?.overflowCount).toBe(2);
		expect(rootHarness.review).toHaveBeenCalledTimes(1);
		expect(childHarness.execute).toHaveBeenCalledTimes(66);
		expect(childHarness.select).not.toHaveBeenCalled();
	});
});
