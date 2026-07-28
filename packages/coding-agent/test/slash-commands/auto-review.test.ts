import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

interface TestGuardianDeniedAction {
	reviewId: string;
	toolCallId: string;
	toolName: string;
	actionSummary: string;
	actionHash: string;
	risk: "low" | "medium" | "high" | "critical";
	userAuthorization: "unknown" | "low" | "medium" | "high";
	rationale: string;
	timestamp: string;
}

function denial(overrides: Partial<TestGuardianDeniedAction> = {}): TestGuardianDeniedAction {
	return {
		reviewId: "rev-1",
		toolCallId: "call-1",
		toolName: "bash",
		actionSummary: "rm -rf /tmp/scratch",
		actionHash: "hash-1",
		risk: "high",
		userAuthorization: "unknown",
		rationale: "Deletes a directory outside the workspace without prior authorization.",
		timestamp: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function acpRuntime(denials: TestGuardianDeniedAction[] = [], approveResult: boolean | Error = true) {
	const listRecentGuardianDenials = vi.fn(() => denials);
	const approveGuardianDenial = vi.fn(async (_reviewId: string) => {
		if (approveResult instanceof Error) throw approveResult;
		return approveResult;
	});
	const output = vi.fn();
	const runtime = {
		session: { listRecentGuardianDenials, approveGuardianDenial },
		output,
	} as unknown as SlashCommandRuntime;
	return { listRecentGuardianDenials, approveGuardianDenial, output, runtime };
}

function tuiRuntime(denials: TestGuardianDeniedAction[] = [], approveResult: boolean | Error = true) {
	const listRecentGuardianDenials = vi.fn(() => denials);
	const approveGuardianDenial = vi.fn(async (_reviewId: string) => {
		if (approveResult instanceof Error) throw approveResult;
		return approveResult;
	});
	const showStatus = vi.fn();
	const showHookSelector = vi.fn(async (): Promise<string | undefined> => undefined);
	const setText = vi.fn();
	const runtime = {
		ctx: {
			session: { listRecentGuardianDenials, approveGuardianDenial },
			showStatus,
			showHookSelector,
			editor: { setText } as unknown as InteractiveModeContext["editor"],
		} as unknown as InteractiveModeContext,
	};
	return { listRecentGuardianDenials, approveGuardianDenial, showStatus, showHookSelector, setText, runtime };
}

describe("/auto-review slash command (ACP/text)", () => {
	it("prints the safe id/summary/rationale for every reachable denial with no id", async () => {
		const d1 = denial({ reviewId: "rev-1", toolName: "bash", actionSummary: "rm -rf /tmp/x" });
		const d2 = denial({ reviewId: "rev-2", toolName: "write", actionSummary: "overwrite .env" });
		const h = acpRuntime([d1, d2]);

		const result = await executeAcpBuiltinSlashCommand("/auto-review", h.runtime);

		expect(result).toEqual({ consumed: true });
		expect(h.approveGuardianDenial).not.toHaveBeenCalled();
		const printed = h.output.mock.calls[0]?.[0] as string;
		expect(printed).toContain("rev-1");
		expect(printed).toContain("rm -rf /tmp/x");
		expect(printed).toContain(d1.rationale);
		expect(printed).toContain("rev-2");
		expect(printed).toContain("overwrite .env");
	});

	it("reports plainly when there are no reachable denials", async () => {
		const h = acpRuntime([]);

		await executeAcpBuiltinSlashCommand("/auto-review", h.runtime);

		expect(h.output).toHaveBeenCalledWith("No reachable guardian denials on this branch.");
	});

	it("invokes session.approveGuardianDenial for an explicit id and reports success", async () => {
		const h = acpRuntime([], true);

		await executeAcpBuiltinSlashCommand("/auto-review rev-1", h.runtime);

		expect(h.approveGuardianDenial).toHaveBeenCalledWith("rev-1");
		expect(h.output).toHaveBeenCalledWith(expect.stringContaining("Selected denial rev-1"));
	});

	it("reports a safe error for a stale/non-denied/unreachable id without throwing", async () => {
		const h = acpRuntime([], false);

		await executeAcpBuiltinSlashCommand("/auto-review stale-id", h.runtime);

		expect(h.output).toHaveBeenCalledWith(expect.stringContaining('No reachable denial matches "stale-id"'));
	});

	it("reports a safe error instead of throwing when approveGuardianDenial rejects", async () => {
		const h = acpRuntime([], new Error("session busy"));

		await executeAcpBuiltinSlashCommand("/auto-review rev-1", h.runtime);

		expect(h.output).toHaveBeenCalledWith("Could not re-review denial rev-1: session busy");
	});
});

describe("/auto-review slash command (TUI)", () => {
	it("shows up to ten denials in the selector with id/summary/rationale and re-reviews the choice", async () => {
		const denials = Array.from({ length: 10 }, (_, i) =>
			denial({ reviewId: `rev-${i}`, toolName: "bash", actionSummary: `action ${i}` }),
		);
		const h = tuiRuntime(denials, true);
		h.showHookSelector.mockResolvedValueOnce(`bash: action 3 (${denials[3]!.reviewId.slice(0, 8)})`);

		const handled = await executeBuiltinSlashCommand("/auto-review", h.runtime);

		expect(handled).toBe(true);
		const [title, items] = h.showHookSelector.mock.calls[0] as unknown as [
			string,
			Array<{ label: string; description: string }>,
		];
		expect(title).toBe("Select a guardian denial to re-review");
		expect(items).toHaveLength(10);
		expect(items[3]).toEqual({
			label: `bash: action 3 (${denials[3]!.reviewId.slice(0, 8)})`,
			description: `risk: ${denials[3]!.risk} · authorization: ${denials[3]!.userAuthorization} · ${denials[3]!.rationale}`,
		});
		expect(h.approveGuardianDenial).toHaveBeenCalledWith("rev-3");
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Selected denial rev-3"));
		expect(h.setText).toHaveBeenCalledWith("");
	});

	it("shows a plain status and no selector when there are no denials", async () => {
		const h = tuiRuntime([]);

		await executeBuiltinSlashCommand("/auto-review", h.runtime);

		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("No reachable guardian denials on this branch.");
	});

	it("does nothing when the selector is cancelled", async () => {
		const h = tuiRuntime([denial()]);
		h.showHookSelector.mockResolvedValueOnce(undefined);

		await executeBuiltinSlashCommand("/auto-review", h.runtime);

		expect(h.approveGuardianDenial).not.toHaveBeenCalled();
		expect(h.showStatus).not.toHaveBeenCalled();
	});

	it("re-reviews directly from an explicit id argument without opening the selector", async () => {
		const h = tuiRuntime([], true);

		await executeBuiltinSlashCommand("/auto-review rev-9", h.runtime);

		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.approveGuardianDenial).toHaveBeenCalledWith("rev-9");
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Selected denial rev-9"));
	});

	it("reports a safe error for a stale id from the TUI", async () => {
		const h = tuiRuntime([], false);

		await executeBuiltinSlashCommand("/auto-review stale-id", h.runtime);

		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining('No reachable denial matches "stale-id"'));
	});
});
