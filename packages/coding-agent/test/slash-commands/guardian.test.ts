import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

type ApprovalMode = "always-ask" | "write" | "yolo";
type GuardianReviewerMode = "always" | "headless" | "off";
type GuardianSubagentsMode = "auto" | "off" | "write" | "ask";

const REVIEWER_MODEL = { provider: "test", id: "reviewer", name: "Reviewer" };

interface RuntimeOptions {
	mode?: ApprovalMode;
	reviewer?: GuardianReviewerMode;
	subagents?: GuardianSubagentsMode;
	models?: readonly (typeof REVIEWER_MODEL)[];
}

function sessionHarness({ mode = "yolo", reviewer = "always", subagents = "auto", models = [] }: RuntimeOptions = {}) {
	const store: Record<string, unknown> = {
		"tools.approvalMode": mode,
		"guardian.reviewer": reviewer,
		"guardian.subagents": subagents,
	};
	const modelRoles: Record<string, string | undefined> = {};
	const get = vi.fn((path: string) => store[path]);
	const override = vi.fn((path: string, value: unknown) => {
		store[path] = value;
	});
	const set = vi.fn();
	const getModelRole = vi.fn((role: string) => modelRoles[role]);
	const overrideModelRoles = vi.fn((roles: Record<string, string>) => {
		Object.assign(modelRoles, roles);
	});
	const listRecentGuardianDenials = vi.fn(() => []);
	const approveGuardianDenial = vi.fn(async () => true);
	const modelRegistry = {
		getAvailable: vi.fn(() => models),
		getAll: vi.fn(() => models),
	};
	const settings = { get, override, set, getModelRole, overrideModelRoles };
	const session = {
		settings,
		modelRegistry,
		listRecentGuardianDenials,
		approveGuardianDenial,
	};
	return {
		approveGuardianDenial,
		get,
		getModelRole,
		listRecentGuardianDenials,
		modelRegistry,
		modelRoles,
		override,
		overrideModelRoles,
		session,
		set,
		store,
	};
}

function acpRuntime(options: RuntimeOptions = {}) {
	const h = sessionHarness(options);
	const output = vi.fn();
	const notifyConfigChanged = vi.fn();
	const runtime = {
		session: h.session,
		settings: h.session.settings,
		output,
		notifyConfigChanged,
	} as unknown as SlashCommandRuntime;
	return { ...h, notifyConfigChanged, output, runtime };
}

function tuiRuntime(options: RuntimeOptions = {}) {
	const h = sessionHarness(options);
	const showStatus = vi.fn();
	const showHookSelector = vi.fn(async (): Promise<string | undefined> => undefined);
	const setText = vi.fn();
	const runtime = {
		ctx: {
			session: h.session,
			showStatus,
			showHookSelector,
			editor: { setText } as unknown as InteractiveModeContext["editor"],
		} as unknown as InteractiveModeContext,
	};
	return { ...h, runtime, setText, showHookSelector, showStatus };
}

describe("/guardian reviewer state (ACP/text)", () => {
	it.each([
		["on", "always"],
		["headless", "headless"],
		["off", "off"],
	] as const)("sets %s only on guardian.reviewer", async (verb, reviewer) => {
		const h = acpRuntime({ mode: "write", reviewer: "off" });

		const result = await executeAcpBuiltinSlashCommand(`/guardian ${verb}`, h.runtime);

		expect(result).toEqual({ consumed: true });
		expect(h.override).toHaveBeenCalledTimes(1);
		expect(h.override).toHaveBeenCalledWith("guardian.reviewer", reviewer);
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.set).not.toHaveBeenCalled();
		if (verb === "off") {
			expect(h.output).toHaveBeenCalledWith("Guardian: off — approval mode write now governs (prompts for exec).");
		} else {
			expect(h.output).toHaveBeenCalledWith(
				expect.stringContaining(`Guardian: ${verb === "on" ? "on" : "headless"}`),
			);
		}
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
	});

	it("renders the complete posture from the live session settings and model registry", async () => {
		const h = acpRuntime({ mode: "yolo", reviewer: "always", subagents: "auto" });

		await executeAcpBuiltinSlashCommand("/guardian status", h.runtime);

		expect(h.override).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			[
				"Guardian: on",
				"Approval mode: yolo (effective: always-ask) (overridden while Guardian is on — reads auto, write/exec reviewed)",
				"Subagents: auto → ask (applies to children spawned from now on)",
				"Reviewer model: openai-codex/codex-auto-review (default · UNAVAILABLE)",
			].join("\n"),
		);
	});

	it("keeps approve-for-me as a Guardian-axis legacy alias with a deprecation hint", async () => {
		const h = acpRuntime({ reviewer: "off" });

		await executeAcpBuiltinSlashCommand("/guardian approve-for-me", h.runtime);

		expect(h.override).toHaveBeenCalledWith("guardian.reviewer", "always");
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.output).toHaveBeenCalledWith(
			expect.stringContaining("Deprecated: /guardian approve-for-me is deprecated; use /guardian on."),
		);
	});

	it("keeps ask as the legacy root-mode alias and warns when Guardian intercepts this surface", async () => {
		const h = acpRuntime({ reviewer: "always" });

		await executeAcpBuiltinSlashCommand("/guardian ask", h.runtime);

		expect(h.override).toHaveBeenCalledWith("tools.approvalMode", "always-ask");
		expect(h.output).toHaveBeenCalledWith(
			expect.stringContaining("stored; no effect while Guardian is on; governs when Guardian is off."),
		);
	});
});

describe("/guardian subagents and reviewer model (ACP/text)", () => {
	it("accepts auto and reports the raw-to-resolved policy for future children", async () => {
		const h = acpRuntime({ reviewer: "always", subagents: "off" });

		await executeAcpBuiltinSlashCommand("/guardian subagents auto", h.runtime);

		expect(h.override).toHaveBeenCalledWith("guardian.subagents", "auto");
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.output).toHaveBeenCalledWith("Subagents: auto → ask (applies to children spawned from now on)");
	});

	it("resolves a reviewer selector and stores it only in the session model role", async () => {
		const h = acpRuntime({ reviewer: "off", models: [REVIEWER_MODEL] });

		await executeAcpBuiltinSlashCommand("/guardian model test/reviewer", h.runtime);

		expect(h.overrideModelRoles).toHaveBeenCalledWith({ guardian: "test/reviewer" });
		expect(h.override).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith(
			"Guardian reviewer model set. Reviewer model: test/reviewer (explicit · available)",
		);
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
	});

	it("uses the same appeal path as /auto-review", async () => {
		const h = acpRuntime();

		await executeAcpBuiltinSlashCommand("/guardian appeal denial-123", h.runtime);

		expect(h.approveGuardianDenial).toHaveBeenCalledWith("denial-123");
		expect(h.output).toHaveBeenCalledWith(
			"Selected denial denial-123 for one elevated re-review; the agent's next matching attempt is authorized once.",
		);
	});
});

describe("/guardian reviewer state (TUI)", () => {
	it("opens the three-option reviewer selector on bare /guardian", async () => {
		const h = tuiRuntime({ reviewer: "off" });
		h.showHookSelector.mockResolvedValueOnce("Headless only");

		const handled = await executeBuiltinSlashCommand("/guardian", h.runtime);

		expect(handled).toBe(true);
		expect(h.showHookSelector).toHaveBeenCalledWith("Guardian reviewer", [
			{
				label: "On",
				description: "Guardian reviews write- and exec-tier calls; reads stay automatic.",
			},
			{
				label: "Headless only",
				description: "Guardian reviews only unattended surfaces; interactive sessions keep the human prompt.",
			},
			{ label: "Off", description: "No reviewer; the approval mode governs alone." },
		]);
		expect(h.override).toHaveBeenCalledWith("guardian.reviewer", "headless");
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Guardian: headless"));
		expect(h.setText).toHaveBeenCalledWith("");
	});

	it("does not show the shadowed-mode notice when headless Guardian leaves the interactive surface alone", async () => {
		const h = tuiRuntime({ reviewer: "headless" });

		await executeBuiltinSlashCommand("/guardian yolo", h.runtime);

		expect(h.override).toHaveBeenCalledWith("tools.approvalMode", "yolo");
		expect(h.showStatus).toHaveBeenCalledWith(expect.not.stringContaining("stored; no effect while Guardian is on"));
	});

	it("runs the same off verb and names the governing approval mode", async () => {
		const h = tuiRuntime({ mode: "always-ask" });

		await executeBuiltinSlashCommand("/guardian off", h.runtime);

		expect(h.override).toHaveBeenCalledWith("guardian.reviewer", "off");
		expect(h.override).not.toHaveBeenCalledWith("tools.approvalMode", expect.anything());
		expect(h.showStatus).toHaveBeenCalledWith(
			"Guardian: off — approval mode always-ask now governs (prompts for write/exec).",
		);
	});
});
