import { describe, expect, it, vi } from "bun:test";
import { CmuxTab, runCmuxCode } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import type { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import {
	dispatchToolCall,
	type WorkerTabSession,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

function makeSession(execute: (...args: unknown[]) => unknown): ToolSession {
	return {
		cwd: "/tmp",
		getToolByName: () => ({ execute }),
	} as unknown as ToolSession;
}

describe("browser nested session-tool bridge", () => {
	it("blocks a worker-browser nested tool call before a wrapped tool can execute", async () => {
		const execute = vi.fn();
		const session = makeSession(execute);
		const sent: unknown[] = [];
		const tab = {
			state: "alive",
			pending: new Map([
				[
					"run-1",
					{
						session,
						toolCalls: new Map(),
					},
				],
			]),
			worker: {
				send: (message: unknown) => sent.push(message),
			},
		} as unknown as WorkerTabSession;

		await dispatchToolCall(tab, { type: "tool-call", id: "tool-1", runId: "run-1", name: "wrapped", args: {} });

		expect(execute).not.toHaveBeenCalled();
		expect(sent).toEqual([
			{
				type: "tool-reply",
				id: "tool-1",
				reply: {
					ok: false,
					error: {
						name: "ToolError",
						message:
							"Nested session tool calls from browser code are blocked: no trusted parent tool context is available.",
						isToolError: true,
						isAbort: false,
					},
				},
			},
		]);
	});

	it("blocks a cmux nested tool call before a wrapped tool can execute", async () => {
		const execute = vi.fn();
		const session = makeSession(execute);
		const request = vi.fn();
		const tab = new CmuxTab({
			client: { request } as unknown as CmuxSocketClient,
			surfaceId: "nested-bridge-test",
		});

		await expect(
			runCmuxCode(tab, {
				code: "await tool.wrapped({});",
				timeoutMs: 1_000,
				session,
				snapshot: { cwd: "/tmp" },
			}),
		).rejects.toThrow("Nested session tool calls from cmux browser code are blocked");

		expect(execute).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
	});
});
