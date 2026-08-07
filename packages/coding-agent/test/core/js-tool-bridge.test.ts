import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, ToolTier } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolApprovalGrant } from "@oh-my-pi/pi-coding-agent/tools/context";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

function createTool(
	name: string,
	execute: (toolCallId: string, args: unknown, signal?: AbortSignal) => Promise<AgentToolResult>,
	approval: ToolTier = "read",
): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({}),
		concurrency: "parallel",
		approval,
		execute,
	} as unknown as AgentTool;
}

function createSession(tools: AgentTool[]): ToolSession {
	const registry = new Map(tools.map(tool => [tool.name, tool]));
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getToolByName: name => registry.get(name),
	};
}

function inheritedContext(settings = Settings.isolated({ "tools.approvalMode": "always-ask" })): AgentToolContext {
	const approvalGrant: ToolApprovalGrant = {
		rootToolCallId: "outer-eval",
		parentToolCallId: "outer-eval",
		maxTier: "exec" as ToolTier,
		approvalMode: "always-ask",
		source: "human",
		coverage: { coveredCallIds: new Set(), overflowCount: 0 },
	};
	return {
		settings,
		approvalGrant,
		providerSafetyApproved: true,
		toolCall: {} as AgentToolContext["toolCall"],
	} as unknown as AgentToolContext;
}

function wrapperRunner(): ExtensionRunner {
	return {
		consumeToolCallEmitted: () => false,
		hasHandlers: () => false,
		hasUI: () => false,
	} as unknown as ExtensionRunner;
}

describe("callSessionTool", () => {
	it("injects js intent and summarizes text results", async () => {
		const execute = vi.fn().mockResolvedValue({
			content: [{ type: "text", text: "hello" }],
		});
		const session = createSession([createTool("read", execute)]);
		const statuses: Array<Record<string, unknown>> = [];

		const result = await callSessionTool(
			"read",
			{ path: "/tmp/demo.txt" },
			{
				session,
				parentContext: inheritedContext(),
				emitStatus: event => {
					statuses.push(event);
				},
			},
		);

		expect(result).toBe("hello");
		expect(execute).toHaveBeenCalledWith(
			expect.stringMatching(/^js-read-/),
			{ path: "/tmp/demo.txt", [INTENT_FIELD]: "js prelude" },
			undefined,
			undefined,
			expect.objectContaining({
				settings: expect.anything(),
				approvalGrant: expect.anything(),
			}),
		);
		expect(statuses).toEqual([expect.objectContaining({ op: "read", path: "/tmp/demo.txt", chars: 5 })]);
	});

	it("returns structured tool results when details or images are present", async () => {
		const session = createSession([
			createTool("custom", async () => ({
				content: [
					{ type: "text", text: "done" },
					{ type: "image", mimeType: "image/png", data: "abc123" },
				],
				details: { ok: true },
			})),
		]);

		const result = await callSessionTool("custom", {}, { session, parentContext: inheritedContext() });

		expect(result).toEqual({
			text: "done",
			details: { ok: true },
			images: [{ mimeType: "image/png", data: "abc123" }],
		});
	});

	it("marks structured results when the underlying tool reports an error", async () => {
		const session = createSession([
			createTool("mcp__demo_fail", async () => ({
				content: [{ type: "text", text: "Error: bad input" }],
				details: { serverName: "demo", mcpToolName: "fail", isError: true },
			})),
		]);
		const statuses: Array<Record<string, unknown>> = [];
		const result = await callSessionTool(
			"mcp__demo_fail",
			{},
			{
				session,
				parentContext: inheritedContext(),
				emitStatus: event => statuses.push(event),
			},
		);
		expect(result).toEqual({
			text: "Error: bad input",
			details: { serverName: "demo", mcpToolName: "fail", isError: true },
			hasError: true,
		});
		expect(statuses).toEqual([
			expect.objectContaining({
				op: "mcp__demo_fail",
				chars: 16,
				hasError: true,
				error: "Error: bad input",
			}),
		]);
	});

	it("marks results with top-level isError", async () => {
		const session = createSession([
			createTool(
				"custom",
				async () =>
					({
						content: [{ type: "text", text: "preview mismatch" }],
						isError: true,
					}) as AgentToolResult,
			),
		]);
		const statuses: Array<Record<string, unknown>> = [];

		const result = await callSessionTool(
			"custom",
			{},
			{
				session,
				parentContext: inheritedContext(),
				emitStatus: event => statuses.push(event),
			},
		);

		expect(result).toEqual({
			text: "preview mismatch",
			details: undefined,
			hasError: true,
		});
		expect(statuses).toEqual([
			expect.objectContaining({
				op: "custom",
				chars: 16,
				hasError: true,
				error: "preview mismatch",
			}),
		]);
	});

	it("throws when the requested tool is not available in the session registry", async () => {
		const session = createSession([]);

		await expect(callSessionTool("missing", {}, { session, parentContext: inheritedContext() })).rejects.toThrow(
			"Unknown tool from js runtime",
		);
	});

	it("carries inherited authority into wrapped session tools without leaking outer safety metadata", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "write" }] });
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		const parentContext = inheritedContext(settings);
		const wrapped = new ExtensionToolWrapper(createTool("write", execute, "write"), wrapperRunner());
		const session = createSession([wrapped]);

		await expect(callSessionTool("write", { path: "package.json" }, { session, parentContext })).resolves.toBe(
			"write",
		);

		const [toolCallId, args, signal, onUpdate, childContext] = execute.mock.calls[0]!;
		expect(toolCallId).toMatch(/^js-write-/);
		expect(args).toEqual({ path: "package.json", [INTENT_FIELD]: "js prelude" });
		expect(signal).toBeUndefined();
		expect(onUpdate).toBeUndefined();
		expect(childContext).toEqual(
			expect.objectContaining({
				settings,
				approvalGrant: expect.objectContaining({
					rootToolCallId: "outer-eval",
					maxTier: "exec",
				}),
			}),
		);
		expect(childContext).not.toHaveProperty("toolCall");
		expect(childContext).not.toHaveProperty("providerSafetyApproved");
		expect(childContext?.approvalGrant?.coverage.coveredCallIds.size).toBe(1);
	});

	it("fails closed before dispatching a wrapped session tool without trusted parent context", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "read" }] });
		const session = createSession([new ExtensionToolWrapper(createTool("read", execute), wrapperRunner())]);

		await expect(
			callSessionTool("read", { path: "package.json" }, { session, parentContext: undefined }),
		).rejects.toThrow("Nested tool dispatch requires a trusted parent context");
		expect(execute).not.toHaveBeenCalled();
	});

	it("keeps an explicit deny authoritative despite inherited authority", async () => {
		const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "read" }] });
		const parentContext = inheritedContext(
			Settings.isolated({
				"tools.approvalMode": "always-ask",
				"tools.approval": { read: "deny" },
			}),
		);
		const session = createSession([new ExtensionToolWrapper(createTool("read", execute), wrapperRunner())]);

		await expect(callSessionTool("read", { path: "package.json" }, { session, parentContext })).rejects.toThrow(
			'Tool "read" is blocked by user policy.',
		);
		expect(execute).not.toHaveBeenCalled();
	});
});
