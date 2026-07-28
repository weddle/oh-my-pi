import { describe, expect, it, vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Settings } from "../../src/config/settings";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import type { GuardianGate } from "../../src/guardian/gate";
import type { GuardianOutcome } from "../../src/guardian/types";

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

function createHarness(
	options: {
		hasUI?: boolean;
		guardianEnabled?: (hasUI: boolean) => boolean;
		outcome?: GuardianOutcome;
		reviewError?: Error;
		userPolicies?: Record<string, unknown>;
		approvalMode?: "ask" | "approve-for-me" | "write" | "yolo";
		reviewerMissing?: { missingReviewer: string; primaryModel: string };
		fallbackDecision?: "use-primary" | "ask";
		extensionVeto?: boolean;
	} = {},
) {
	let hasUI = options.hasUI ?? true;
	const events: ApprovalEvent[] = [];
	const sequence: string[] = [];
	const execute = vi.fn(async () => {
		sequence.push("execute");
		return { content: [{ type: "text" as const, text: "executed" }] };
	});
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
		approval: { tier: "exec" as const, reason: "requires elevated authorization" },
		execute,
	};
	const guardian = { isEnabledForSurface, prepareReviewer, review } as unknown as GuardianGate;
	const settings = {
		get: (path: string) => {
			if (path === "tools.approvalMode") return options.approvalMode ?? "ask";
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
		isEnabledForSurface,
		review,
		prepareReviewer,
		select,
		setHasUI: (next: boolean) => {
			hasUI = next;
		},
	};
}

describe("ExtensionToolWrapper guardian ordering", () => {
	it("keeps user policy deny ahead of the guardian and every approval event", async () => {
		const harness = createHarness({ userPolicies: { dangerous_tool: "deny" } });

		await expect(
			harness.wrapper.execute("policy-deny", {} as never, undefined, undefined, harness.context()),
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

	it("keeps provider safety checks human-only and marks only a human approval", async () => {
		const harness = createHarness();
		const context = harness.context({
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
		expect(context.providerSafetyApproved).toBe(true);
		expect(harness.sequence).toEqual(["tool_approval_requested", "human", "tool_approval_resolved", "execute"]);
	});

	it("fails provider safety checks closed without UI instead of consulting the guardian", async () => {
		const harness = createHarness({ hasUI: false });
		const context = harness.context({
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
});
