import { afterAll, describe, expect, expectTypeOf, it } from "bun:test";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { JuliaExecutorOptions } from "@oh-my-pi/pi-coding-agent/eval/jl/executor";
import {
	disposePyToolBridge,
	ensurePyToolBridge,
	registerPyToolBridge,
} from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import type { RubyExecutorOptions } from "@oh-my-pi/pi-coding-agent/eval/rb/executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolApprovalGrant } from "@oh-my-pi/pi-coding-agent/tools/context";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

interface FakeCall {
	id: string;
	args: unknown;
	signal?: AbortSignal;
}

function makeFakeTool(name: string, calls: FakeCall[], result: AgentToolResult): AgentTool {
	const tool = {
		name,
		label: name,
		description: name,
		parameters: { type: "object" },
		async execute(id: string, args: unknown, signal?: AbortSignal): Promise<AgentToolResult> {
			calls.push({ id, args, signal });
			return result;
		},
	} as unknown as AgentTool;
	return tool;
}

function trustedContext(): AgentToolContext {
	return {} as AgentToolContext;
}

function approvalGrant(): ToolApprovalGrant {
	return {
		rootToolCallId: "python-root",
		parentToolCallId: "python-root",
		maxTier: "exec",
		approvalMode: "always-ask",
		source: "human",
		coverage: { coveredCallIds: new Set(), overflowCount: 0 },
	};
}

function makeSession(tools: Map<string, AgentTool>): ToolSession {
	return { getToolByName: (name: string) => tools.get(name) } as unknown as ToolSession;
}

async function call(
	info: { url: string; token: string },
	body: Record<string, unknown>,
	overrides?: { token?: string },
): Promise<Response> {
	return await fetch(`${info.url}/v1/tool`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${overrides?.token ?? info.token}`,
		},
		body: JSON.stringify(body),
	});
}

describe("Python tool bridge HTTP server", () => {
	afterAll(async () => {
		await disposePyToolBridge();
	});

	it("dispatches calls to the registered ToolSession and returns the tool value", async () => {
		const calls: FakeCall[] = [];
		const readTool = makeFakeTool("read", calls, {
			content: [{ type: "text", text: "file body" }],
		});
		const session = makeSession(new Map([["read", readTool]]));
		const info = await ensurePyToolBridge();
		const unregister = registerPyToolBridge("test-session-1", "run-1", {
			toolSession: session,
			parentContext: trustedContext(),
		});
		try {
			const res = await call(info, {
				session: "test-session-1",
				run: "run-1",
				name: "read",
				args: { path: "foo.ts", [INTENT_FIELD]: "py prelude" },
			});
			const body = await res.json();
			expect(res.status).toBe(200);
			expect(body).toEqual({ ok: true, value: "file body" });
			expect(calls).toHaveLength(1);
			// `i` survives the bridge round trip so transcript renderers have a label.
			expect((calls[0]!.args as Record<string, unknown>)[INTENT_FIELD]).toBe("py prelude");
		} finally {
			unregister();
		}
	});

	it("returns ok=false when no session is registered for the given id", async () => {
		const info = await ensurePyToolBridge();
		const res = await call(info, { session: "missing", run: "run-missing", name: "read", args: {} });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean; error?: string };
		expect(body.ok).toBe(false);
		expect(typeof body.error).toBe("string");
	});

	it("surfaces tool errors as ok=false with the error message", async () => {
		const session = {
			getToolByName: (_: string) =>
				({
					name: "boom",
					label: "boom",
					description: "boom",
					parameters: { type: "object" },
					async execute(): Promise<AgentToolResult> {
						throw new Error("kapow");
					},
				}) as unknown as AgentTool,
		} as unknown as ToolSession;
		const info = await ensurePyToolBridge();
		const unregister = registerPyToolBridge("err-session", "run-err", {
			toolSession: session,
			parentContext: trustedContext(),
		});
		try {
			const res = await call(info, { session: "err-session", run: "run-err", name: "boom", args: {} });
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body).toEqual({ ok: false, error: "kapow" });
		} finally {
			unregister();
		}
	});

	it("rejects requests with a bad bearer token", async () => {
		const info = await ensurePyToolBridge();
		const res = await call(
			info,
			{ session: "anything", run: "run-anything", name: "read", args: {} },
			{ token: "wrong" },
		);
		expect(res.status).toBe(403);
	});

	it("returns 400 when body is missing required fields", async () => {
		const info = await ensurePyToolBridge();
		const res = await call(info, { name: "read" });
		expect(res.status).toBe(400);
	});

	it("invokes emitStatus alongside the tool result", async () => {
		const calls: FakeCall[] = [];
		const readTool = makeFakeTool("read", calls, {
			content: [{ type: "text", text: "abc" }],
		});
		const session = makeSession(new Map([["read", readTool]]));
		const info = await ensurePyToolBridge();
		const statusEvents: Array<{ op: string }> = [];
		const unregister = registerPyToolBridge("status-session", "run-status", {
			toolSession: session,
			parentContext: trustedContext(),
			emitStatus: event => statusEvents.push(event),
		});
		try {
			const res = await call(info, {
				session: "status-session",
				run: "run-status",
				name: "read",
				args: { path: "foo.ts" },
			});
			expect(res.status).toBe(200);
			expect(statusEvents).toHaveLength(1);
			expect(statusEvents[0]!.op).toBe("read");
		} finally {
			unregister();
		}
	});
	it("carries the inherited grant through Python into a wrapped tool call", async () => {
		const grant = approvalGrant();
		let executionContext: AgentToolContext | undefined;
		const tool = {
			name: "dangerous",
			label: "Dangerous",
			description: "A test wrapped tool",
			parameters: { type: "object" },
			approval: { tier: "exec", reason: "requires elevated authorization" },
			async execute(
				_toolCallId: string,
				_args: unknown,
				_signal?: AbortSignal,
				_onUpdate?: unknown,
				context?: AgentToolContext,
			): Promise<AgentToolResult> {
				executionContext = context;
				return { content: [{ type: "text", text: "wrapped result" }] };
			},
		} as unknown as AgentTool;
		const wrapped = new ExtensionToolWrapper(tool, {
			consumeToolCallEmitted: () => false,
			hasUI: () => false,
			hasHandlers: () => false,
		} as unknown as ExtensionRunner);
		const session = makeSession(new Map([["dangerous", wrapped]]));
		const info = await ensurePyToolBridge();
		const unregister = registerPyToolBridge("wrapped-session", "run-wrapped", {
			toolSession: session,
			parentContext: {
				settings: { get: (key: string) => (key === "tools.approvalMode" ? "always-ask" : {}) },
				approvalGrant: grant,
			} as unknown as AgentToolContext,
		});
		try {
			const res = await call(info, {
				session: "wrapped-session",
				run: "run-wrapped",
				name: "dangerous",
				args: {},
			});
			expect(await res.json()).toEqual({ ok: true, value: "wrapped result" });
			expect(executionContext?.approvalGrant).toMatchObject({
				maxTier: "exec",
				source: "inherited",
			});
		} finally {
			unregister();
		}
	});

	it("fails closed when the Python bridge has no trusted parent context", async () => {
		const tool = makeFakeTool("read", [], { content: [{ type: "text", text: "unreachable" }] });
		const session = makeSession(new Map([["read", tool]]));
		const info = await ensurePyToolBridge();
		const unregister = registerPyToolBridge("context-free", "run-context-free", {
			toolSession: session,
			parentContext: undefined,
		});
		try {
			const res = await call(info, {
				session: "context-free",
				run: "run-context-free",
				name: "read",
				args: {},
			});
			expect(await res.json()).toEqual({
				ok: false,
				error: "Nested tool dispatch requires a trusted parent context",
			});
		} finally {
			unregister();
		}
	});

	it("exposes parent context on Ruby and Julia executor options", () => {
		expectTypeOf<RubyExecutorOptions["context"]>().toEqualTypeOf<AgentToolContext | undefined>();
		expectTypeOf<JuliaExecutorOptions["context"]>().toEqualTypeOf<AgentToolContext | undefined>();
	});
});
