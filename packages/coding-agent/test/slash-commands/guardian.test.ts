import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

type ApprovalMode = "write" | "ask" | "approve-for-me" | "yolo";
type GuardianSubagentsMode = "off" | "write" | "ask";

function acpRuntime(initialMode: ApprovalMode = "yolo", initialSubagentsMode: GuardianSubagentsMode = "off") {
	const store: Record<string, unknown> = {
		"tools.approvalMode": initialMode,
		"guardian.subagents": initialSubagentsMode,
	};
	const get = vi.fn((path: string) => store[path]);
	const override = vi.fn((path: string, value: unknown) => {
		store[path] = value;
	});
	const set = vi.fn();
	const output = vi.fn();
	const notifyConfigChanged = vi.fn();
	const runtime = {
		session: { settings: { get, override, set } },
		output,
		notifyConfigChanged,
	} as unknown as SlashCommandRuntime;
	return { get, override, set, output, notifyConfigChanged, runtime, store };
}

function tuiRuntime(initialMode: ApprovalMode = "yolo", initialSubagentsMode: GuardianSubagentsMode = "off") {
	const store: Record<string, unknown> = {
		"tools.approvalMode": initialMode,
		"guardian.subagents": initialSubagentsMode,
	};
	const get = vi.fn((path: string) => store[path]);
	const override = vi.fn((path: string, value: unknown) => {
		store[path] = value;
	});
	const set = vi.fn();
	const showStatus = vi.fn();
	const showHookSelector = vi.fn(async (): Promise<string | undefined> => undefined);
	const setText = vi.fn();
	const runtime = {
		ctx: {
			session: { settings: { get, override, set } },
			showStatus,
			showHookSelector,
			editor: { setText } as unknown as InteractiveModeContext["editor"],
		} as unknown as InteractiveModeContext,
	};
	return { get, override, set, showStatus, showHookSelector, setText, runtime, store };
}

describe("/guardian root approval mode (ACP/text)", () => {
	it("switches to approve-for-me in the runtime layer without persisting", async () => {
		const h = acpRuntime("ask");

		const result = await executeAcpBuiltinSlashCommand("/guardian approve-for-me", h.runtime);

		expect(result).toEqual({ consumed: true });
		expect(h.override).toHaveBeenCalledWith("tools.approvalMode", "approve-for-me");
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			"Approval mode: Approve for me — Allow reads; have Guardian review write- and exec-tier calls.",
		);
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
	});

	it("accepts write, ask, and yolo as session-only root modes", async () => {
		for (const mode of ["write", "ask", "yolo"] as const) {
			const h = acpRuntime("approve-for-me");
			await executeAcpBuiltinSlashCommand(`/guardian ${mode}`, h.runtime);
			expect(h.override).toHaveBeenCalledWith("tools.approvalMode", mode);
			expect(h.set).not.toHaveBeenCalled();
		}
	});

	it("reports the live root status on bare and explicit status invocations", async () => {
		const bare = acpRuntime("write");
		await executeAcpBuiltinSlashCommand("/guardian", bare.runtime);
		expect(bare.override).not.toHaveBeenCalled();
		expect(bare.output).toHaveBeenCalledWith(expect.stringContaining("Approval mode: Write"));

		const explicit = acpRuntime("approve-for-me");
		await executeAcpBuiltinSlashCommand("/guardian status", explicit.runtime);
		expect(explicit.override).not.toHaveBeenCalled();
		expect(explicit.output).toHaveBeenCalledWith(expect.stringContaining("Approval mode: Approve for me"));
	});

	it("rejects unknown root modes without touching settings", async () => {
		const h = acpRuntime();
		await executeAcpBuiltinSlashCommand("/guardian bogus", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith("Usage: /guardian [write|ask|approve-for-me|yolo|status|subagents]");
	});
});

describe("/guardian subagents mode (ACP/text)", () => {
	it("writes only guardian.subagents in the runtime layer", async () => {
		const h = acpRuntime("approve-for-me", "off");

		const result = await executeAcpBuiltinSlashCommand("/guardian subagents write", h.runtime);

		expect(result).toEqual({ consumed: true });
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "write");
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			"Guardian approvals for subagents: Write — Guardian reviews exec-tier child calls such as bash, eval, browser, and task while ordinary writes stay fast.",
		);
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
	});

	it("accepts off and ask as session-only overrides", async () => {
		for (const mode of ["off", "ask"] as const) {
			const h = acpRuntime("yolo", "write");
			await executeAcpBuiltinSlashCommand(`/guardian subagents ${mode}`, h.runtime);
			expect(h.override).toHaveBeenCalledWith("guardian.subagents", mode);
		}
	});

	it("reports live subagent status without changing settings", async () => {
		const h = acpRuntime("yolo", "ask");
		await executeAcpBuiltinSlashCommand("/guardian subagents", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals for subagents: Ask"));
	});

	it("rejects unknown subagent modes without touching settings", async () => {
		const h = acpRuntime();
		await executeAcpBuiltinSlashCommand("/guardian subagents bogus", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith("Usage: /guardian subagents [off|write|ask|status]");
	});
});

describe("/guardian root approval mode (TUI)", () => {
	it("opens the shared four-choice selector and applies the selected mode", async () => {
		const h = tuiRuntime("ask");
		h.showHookSelector.mockResolvedValueOnce("Approve for me");

		const handled = await executeBuiltinSlashCommand("/guardian", h.runtime);

		expect(handled).toBe(true);
		expect(h.showHookSelector).toHaveBeenCalledWith("Approval mode", [
			{
				label: "Write",
				description: "Allow reads and ordinary writes; ask the human before exec-tier calls.",
			},
			{
				label: "Ask",
				description: "Allow reads; ask the human before write- and exec-tier calls.",
			},
			{
				label: "Approve for me",
				description: "Allow reads; have Guardian review write- and exec-tier calls.",
			},
			{
				label: "Yolo",
				description: "Allow read-, write-, and exec-tier calls without ordinary approval.",
			},
		]);
		expect(h.override).toHaveBeenCalledWith("tools.approvalMode", "approve-for-me");
		expect(h.set).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(
			"Approval mode: Approve for me — Allow reads; have Guardian review write- and exec-tier calls.",
		);
		expect(h.setText).toHaveBeenCalledWith("");
	});

	it("does nothing when the selector is cancelled", async () => {
		const h = tuiRuntime();
		h.showHookSelector.mockResolvedValueOnce(undefined);
		await executeBuiltinSlashCommand("/guardian", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).not.toHaveBeenCalled();
	});

	it("sets and reports a root mode directly without opening the selector", async () => {
		const h = tuiRuntime("write");
		await executeBuiltinSlashCommand("/guardian ask", h.runtime);
		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).toHaveBeenCalledWith("tools.approvalMode", "ask");
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Approval mode: Ask"));
	});

	it("reports status without touching settings", async () => {
		const h = tuiRuntime("approve-for-me");
		await executeBuiltinSlashCommand("/guardian status", h.runtime);
		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Approval mode: Approve for me"));
	});

	it("rejects unknown root modes with usage", async () => {
		const h = tuiRuntime();
		await executeBuiltinSlashCommand("/guardian bogus", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("Usage: /guardian [write|ask|approve-for-me|yolo|status|subagents]");
	});
});

describe("/guardian subagents mode (TUI)", () => {
	it("opens the subagent selector and applies the selected mode", async () => {
		const h = tuiRuntime("approve-for-me", "off");
		h.showHookSelector.mockResolvedValueOnce("Write");

		const handled = await executeBuiltinSlashCommand("/guardian subagents", h.runtime);

		expect(handled).toBe(true);
		expect(h.showHookSelector).toHaveBeenCalledWith("Guardian approvals for subagents", [
			{
				label: "Auto (recommended)",
				description:
					"Follow the root: Approve for me guards subagents at Ask, any other root mode leaves them at yolo.",
			},
			{ label: "Off", description: "Subagents run unattended at yolo, same as no-guardian users today." },
			{
				label: "Write",
				description:
					"Guardian reviews exec-tier child calls such as bash, eval, browser, and task while ordinary writes stay fast.",
			},
			{
				label: "Ask",
				description: "Guardian reviews write- and exec-tier child calls; read-tier calls remain automatic.",
			},
		]);
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "write");
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.showStatus).toHaveBeenCalledWith(
			"Guardian approvals for subagents: Write — Guardian reviews exec-tier child calls such as bash, eval, browser, and task while ordinary writes stay fast.",
		);
	});

	it("accepts auto as an explicit subagent mode", async () => {
		const h = tuiRuntime("approve-for-me", "off");
		await executeBuiltinSlashCommand("/guardian subagents auto", h.runtime);
		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "auto");
		expect(h.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("Guardian approvals for subagents: Auto (recommended)"),
		);
	});

	it("does nothing when the subagent selector is cancelled", async () => {
		const h = tuiRuntime();
		h.showHookSelector.mockResolvedValueOnce(undefined);
		await executeBuiltinSlashCommand("/guardian subagents", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).not.toHaveBeenCalled();
	});

	it("sets and reports a subagent mode directly", async () => {
		const h = tuiRuntime("yolo", "write");
		await executeBuiltinSlashCommand("/guardian subagents off", h.runtime);
		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "off");
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals for subagents: Off"));
	});

	it("reports subagent status without touching settings", async () => {
		const h = tuiRuntime("yolo", "ask");
		await executeBuiltinSlashCommand("/guardian subagents status", h.runtime);
		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals for subagents: Ask"));
	});

	it("rejects unknown subagent modes with usage", async () => {
		const h = tuiRuntime();
		await executeBuiltinSlashCommand("/guardian subagents bogus", h.runtime);
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("Usage: /guardian subagents [off|write|ask|status]");
	});
});
