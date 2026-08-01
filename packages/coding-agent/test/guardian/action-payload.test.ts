import { describe, expect, it } from "bun:test";
import { deriveGuardianActionPayload } from "../../src/guardian/prompt";
import type { GuardianActionPayload } from "../../src/guardian/types";

interface DerivationCase {
	name: string;
	toolName: string;
	args: Record<string, unknown>;
	expected: GuardianActionPayload;
}

const longCommand = "x".repeat(501);

const cases: DerivationCase[] = [
	{
		name: "command with cwd",
		toolName: "bash",
		args: { command: "bun test", cwd: "/tmp/project" },
		expected: { type: "command", command: "bun test", cwd: "/tmp/project" },
	},
	{
		name: "command is bounded with an ellipsis",
		toolName: "bash",
		args: { command: longCommand },
		expected: { type: "command", command: `${"x".repeat(499)}…` },
	},
	{
		name: "filesystem write",
		toolName: "write",
		args: { path: "src/index.ts" },
		expected: { type: "file-write", path: "src/index.ts" },
	},
	{
		name: "xd device write",
		toolName: "write",
		args: { path: "xd://resolve" },
		expected: { type: "device", device: "resolve" },
	},
	{
		name: "file edit",
		toolName: "edit",
		args: { path: "src/guardian/gate.ts" },
		expected: { type: "file-edit", path: "src/guardian/gate.ts" },
	},
	{
		name: "multi-agent task dispatch",
		toolName: "task",
		args: {
			tasks: [{ name: "alpha", task: "inspect" }, { agent: "scout", task: "search" }, { task: "summarize" }],
		},
		expected: { type: "task-dispatch", agents: ["alpha", "scout", "task"], count: 3 },
	},
	{
		name: "single task dispatch",
		toolName: "task",
		args: { agent: "scout", task: "inspect" },
		expected: { type: "task-dispatch", agents: ["scout"], count: 1 },
	},
	{
		name: "eval",
		toolName: "eval",
		args: { language: "py", code: "print(1)" },
		expected: { type: "eval", language: "py" },
	},
	{
		name: "process supervision",
		toolName: "hub",
		args: { op: "start", name: "dev-server" },
		expected: { type: "process", op: "start", name: "dev-server" },
	},
	{
		name: "unknown tool fallback",
		toolName: "sqlite",
		args: { path: "data.db" },
		expected: { type: "tool", tool: "sqlite" },
	},
	{
		name: "malformed arguments fallback",
		toolName: "bash",
		args: { command: 42 } as unknown as Record<string, unknown>,
		expected: { type: "tool", tool: "bash" },
	},
];

describe("deriveGuardianActionPayload", () => {
	it("derives every typed action arm and degrades malformed input", () => {
		for (const testCase of cases) {
			expect(deriveGuardianActionPayload(testCase.toolName, testCase.args), testCase.name).toEqual(
				testCase.expected,
			);
		}
	});
});
