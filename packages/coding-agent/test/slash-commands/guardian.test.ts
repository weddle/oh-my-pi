import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

type GuardianMode = "auto" | "off" | "approve-for-me";
type GuardianSubagentsMode = "off" | "write" | "always-ask";

function acpRuntime(initialMode: GuardianMode = "auto", initialSubagentsMode: GuardianSubagentsMode = "off") {
	const store: Record<string, unknown> = { "guardian.mode": initialMode, "guardian.subagents": initialSubagentsMode };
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

function tuiRuntime(initialMode: GuardianMode = "auto", initialSubagentsMode: GuardianSubagentsMode = "off") {
	const store: Record<string, unknown> = { "guardian.mode": initialMode, "guardian.subagents": initialSubagentsMode };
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

describe("/guardian slash command (ACP/text)", () => {
	it("writes the runtime-override layer, never settings.set, and reports the exact new mode", async () => {
		const h = acpRuntime("auto");

		const result = await executeAcpBuiltinSlashCommand("/guardian approve-for-me", h.runtime);

		expect(result).toEqual({ consumed: true });
		expect(h.override).toHaveBeenCalledWith("guardian.mode", "approve-for-me");
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			"Guardian approvals: Approve for me — Delegate ordinary approval prompts to the guardian on every root surface.",
		);
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
	});

	it("accepts off and auto as session-only overrides", async () => {
		for (const mode of ["off", "auto"] as const) {
			const h = acpRuntime("approve-for-me");
			await executeAcpBuiltinSlashCommand(`/guardian ${mode}`, h.runtime);
			expect(h.override).toHaveBeenCalledWith("guardian.mode", mode);
			expect(h.set).not.toHaveBeenCalled();
		}
	});

	it("reports the live status on a bare invocation without changing anything", async () => {
		const h = acpRuntime("off");

		await executeAcpBuiltinSlashCommand("/guardian", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.notifyConfigChanged).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals: Off"));
	});

	it("reports status explicitly without changing anything", async () => {
		const h = acpRuntime("approve-for-me");

		await executeAcpBuiltinSlashCommand("/guardian status", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals: Approve for me"));
	});

	it("rejects unknown arguments with usage and never touches settings", async () => {
		const h = acpRuntime("auto");

		await executeAcpBuiltinSlashCommand("/guardian bogus", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith("Usage: /guardian [auto|off|approve-for-me|status|subagents]");
	});
});

describe("/guardian subagents slash command (ACP/text)", () => {
	it("writes only guardian.subagents in the runtime-override layer, leaving guardian.mode untouched", async () => {
		const h = acpRuntime("auto", "off");

		const result = await executeAcpBuiltinSlashCommand("/guardian subagents write", h.runtime);

		expect(result).toEqual({ consumed: true });
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "write");
		expect(h.override).not.toHaveBeenCalledWith("guardian.mode", expect.anything());
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			"Guardian approvals for subagents: Write (recommended) — Subagents run at the write approval tier with the guardian reviewing every escalation: exec-tier calls such as bash, eval, browser, and task are reviewed while ordinary writes stay fast.",
		);
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
	});

	it("accepts off and always-ask as session-only overrides", async () => {
		for (const mode of ["off", "always-ask"] as const) {
			const h = acpRuntime("auto", "write");
			await executeAcpBuiltinSlashCommand(`/guardian subagents ${mode}`, h.runtime);
			expect(h.override).toHaveBeenCalledWith("guardian.subagents", mode);
			expect(h.set).not.toHaveBeenCalled();
		}
	});

	it("reports the live subagents status on a bare `subagents` invocation without changing anything", async () => {
		const h = acpRuntime("auto", "always-ask");

		await executeAcpBuiltinSlashCommand("/guardian subagents", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.notifyConfigChanged).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals for subagents: Always ask"));
	});

	it("reports subagents status explicitly without changing anything", async () => {
		const h = acpRuntime("auto", "write");

		await executeAcpBuiltinSlashCommand("/guardian subagents status", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			expect.stringContaining("Guardian approvals for subagents: Write (recommended)"),
		);
	});

	it("rejects unknown subagents arguments with usage and never touches settings", async () => {
		const h = acpRuntime("auto", "off");

		await executeAcpBuiltinSlashCommand("/guardian subagents bogus", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.set).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith("Usage: /guardian subagents [off|write|always-ask|status]");
	});
});

describe("/guardian slash command (TUI)", () => {
	it("opens the selector with the exact Approvals settings labels on a bare invocation", async () => {
		const h = tuiRuntime("auto");
		h.showHookSelector.mockResolvedValueOnce("Approve for me");

		const handled = await executeBuiltinSlashCommand("/guardian", h.runtime);

		expect(handled).toBe(true);
		expect(h.showHookSelector).toHaveBeenCalledWith("Guardian approvals", [
			{
				label: "Auto (headless only)",
				description: "Use a configured guardian when no interactive UI exists; ask the human when present.",
			},
			{ label: "Off", description: "Never delegate root approvals to a guardian." },
			{
				label: "Approve for me",
				description: "Delegate ordinary approval prompts to the guardian on every root surface.",
			},
		]);
		expect(h.override).toHaveBeenCalledWith("guardian.mode", "approve-for-me");
		expect(h.set).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(
			"Guardian approvals: Approve for me — Delegate ordinary approval prompts to the guardian on every root surface.",
		);
		expect(h.setText).toHaveBeenCalledWith("");
	});

	it("does nothing when the selector is cancelled", async () => {
		const h = tuiRuntime("auto");
		h.showHookSelector.mockResolvedValueOnce(undefined);

		await executeBuiltinSlashCommand("/guardian", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).not.toHaveBeenCalled();
	});

	it("sets a mode directly from an argument without opening the selector", async () => {
		const h = tuiRuntime("auto");

		await executeBuiltinSlashCommand("/guardian off", h.runtime);

		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).toHaveBeenCalledWith("guardian.mode", "off");
		expect(h.set).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals: Off"));
	});

	it("reports status without opening the selector or touching settings", async () => {
		const h = tuiRuntime("approve-for-me");

		await executeBuiltinSlashCommand("/guardian status", h.runtime);

		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals: Approve for me"));
	});

	it("rejects unknown arguments with usage", async () => {
		const h = tuiRuntime("auto");

		await executeBuiltinSlashCommand("/guardian bogus", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("Usage: /guardian [auto|off|approve-for-me|status|subagents]");
	});
});

describe("/guardian subagents slash command (TUI)", () => {
	it("opens the subagents selector with the exact Approvals settings labels on a bare `subagents` invocation", async () => {
		const h = tuiRuntime("auto", "off");
		h.showHookSelector.mockResolvedValueOnce("Write (recommended)");

		const handled = await executeBuiltinSlashCommand("/guardian subagents", h.runtime);

		expect(handled).toBe(true);
		expect(h.showHookSelector).toHaveBeenCalledWith("Guardian approvals for subagents", [
			{ label: "Off", description: "Subagents run unattended at yolo, same as no-guardian users today." },
			{
				label: "Write (recommended)",
				description:
					"Subagents run at the write approval tier with the guardian reviewing every escalation: exec-tier calls such as bash, eval, browser, and task are reviewed while ordinary writes stay fast.",
			},
			{
				label: "Always ask",
				description:
					"Subagents run at the always-ask approval tier with the guardian reviewing every escalation, including ordinary write-tier calls.",
			},
		]);
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "write");
		expect(h.override).not.toHaveBeenCalledWith("guardian.mode", expect.anything());
		expect(h.set).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(
			"Guardian approvals for subagents: Write (recommended) — Subagents run at the write approval tier with the guardian reviewing every escalation: exec-tier calls such as bash, eval, browser, and task are reviewed while ordinary writes stay fast.",
		);
		expect(h.setText).toHaveBeenCalledWith("");
	});

	it("does nothing when the subagents selector is cancelled", async () => {
		const h = tuiRuntime("auto", "off");
		h.showHookSelector.mockResolvedValueOnce(undefined);

		await executeBuiltinSlashCommand("/guardian subagents", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).not.toHaveBeenCalled();
	});

	it("sets a subagents mode directly from an argument without opening the selector", async () => {
		const h = tuiRuntime("auto", "write");

		await executeBuiltinSlashCommand("/guardian subagents off", h.runtime);

		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "off");
		expect(h.set).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Guardian approvals for subagents: Off"));
	});

	it("reports subagents status without opening the selector or touching settings", async () => {
		const h = tuiRuntime("auto", "always-ask");

		await executeBuiltinSlashCommand("/guardian subagents status", h.runtime);

		expect(h.showHookSelector).not.toHaveBeenCalled();
		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("Guardian approvals for subagents: Always ask"),
		);
	});

	it("rejects unknown subagents arguments with usage", async () => {
		const h = tuiRuntime("auto", "off");

		await executeBuiltinSlashCommand("/guardian subagents bogus", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("Usage: /guardian subagents [off|write|always-ask|status]");
	});
});
