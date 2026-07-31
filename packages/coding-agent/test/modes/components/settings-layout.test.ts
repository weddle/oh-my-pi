import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	resolveGuardianSubagentsMode,
	SETTING_TABS,
	SETTINGS_SCHEMA,
	type SettingPath,
	type SettingTab,
	TAB_GROUPS,
} from "@oh-my-pi/pi-coding-agent/config/settings-schema";
import { getSettingsForTab } from "@oh-my-pi/pi-coding-agent/modes/components/settings-defs";

interface UiShape {
	tab: SettingTab;
	group?: string;
}

describe("settings layout", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("every UI setting declares a group registered in TAB_GROUPS for its tab", () => {
		const violations: string[] = [];
		for (const path in SETTINGS_SCHEMA) {
			const ui = (SETTINGS_SCHEMA[path as keyof typeof SETTINGS_SCHEMA] as { ui?: UiShape }).ui;
			if (!ui) continue;
			if (!ui.group) {
				violations.push(`${path}: missing ui.group`);
			} else if (!TAB_GROUPS[ui.tab].includes(ui.group)) {
				violations.push(`${path}: group "${ui.group}" not in TAB_GROUPS["${ui.tab}"]`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("getSettingsForTab returns contiguous groups in TAB_GROUPS order", () => {
		for (const tab of SETTING_TABS) {
			const defs = getSettingsForTab(tab);
			expect(defs.length).toBeGreaterThan(0);

			// Collapse the def sequence into the order groups first appear.
			const sequence: string[] = [];
			for (const def of defs) {
				const group = def.group ?? "";
				if (sequence[sequence.length - 1] !== group) sequence.push(group);
			}

			// Contiguous: no group appears twice in the collapsed sequence.
			expect(new Set(sequence).size).toBe(sequence.length);

			// Ordered: grouped sections follow the TAB_GROUPS declaration order.
			const grouped = sequence.filter(group => group !== "");
			const expected = TAB_GROUPS[tab].filter(group => grouped.includes(group));
			expect(grouped).toEqual(expected);
		}
	});

	it("exposes native terminal progress in the appearance settings menu", () => {
		const def = getSettingsForTab("appearance").find(def => def.path === "terminal.showProgress");

		expect(def).toMatchObject({
			type: "boolean",
			label: "Native Terminal Progress",
			group: "Display",
		});
	});

	it("exposes every accepted snapcompact shape in the settings submenu", () => {
		const def = getSettingsForTab("context").find(def => def.path === "snapcompact.shape");

		expect(def?.type).toBe("submenu");
		if (def?.type !== "submenu") throw new Error("snapcompact.shape should render as a submenu");
		const values = def.options.map(option => option.value);
		expect(values).toContain("silver16-bw");
		expect(values).toEqual([...SETTINGS_SCHEMA["snapcompact.shape"].values]);
	});

	it("hides advisor dependent settings when advisor is disabled", () => {
		const advisorDependentPaths: SettingPath[] = ["advisor.subagents", "advisor.syncBacklog", "advisor.immuneTurns"];
		const advisorDependentPathSet = new Set(advisorDependentPaths);
		const defs = getSettingsForTab("model").filter(def => advisorDependentPathSet.has(def.path));

		expect(defs.map(def => def.path)).toEqual(advisorDependentPaths);
		for (const def of defs) {
			expect(def.condition?.()).toBe(false);
		}

		Settings.instance.set("advisor.enabled", true);

		for (const def of defs) {
			expect(def.condition?.()).toBe(true);
		}
	});

	it("shows provider request limits as a providers services submenu setting", () => {
		const [def] = getSettingsForTab("providers").filter(item => item.path === "providers.maxInFlightRequests");

		expect(def).toMatchObject({
			path: "providers.maxInFlightRequests",
			type: "providerLimits",
			tab: "providers",
			group: "Services",
		});
	});

	it("exposes retry fallback chains as editable JSON in the model settings", () => {
		const def = getSettingsForTab("model").find(item => item.path === "retry.fallbackChains");

		expect(def).toMatchObject({
			path: "retry.fallbackChains",
			type: "text",
			tab: "model",
			group: "Retry & Fallback",
			label: "Retry Fallback Chains",
		});
		if (!def) throw new Error("retry.fallbackChains setting definition missing");

		const description = def.description.toLowerCase();
		expect(description).toContain("json");
		expect(description).toContain("fallback");
		expect(description).toContain("selector");
	});

	it("exposes usage-aware fallback as an opt-in advanced policy", () => {
		const defs = getSettingsForTab("model").filter(def => def.path.startsWith("retry.usage"));
		expect(defs.map(def => def.path)).toEqual([
			"retry.usageAwareFallback",
			"retry.usageReservePct",
			"retry.usageReservePolicy",
		]);
		expect(defs[0]).toMatchObject({ type: "boolean", label: "Usage-Aware Fallback" });
		expect(defs[1]?.condition?.()).toBe(false);
		expect(defs[2]?.condition?.()).toBe(false);
		Settings.instance.set("retry.usageAwareFallback", true);
		expect(defs[1]?.condition?.()).toBe(true);
		expect(defs[2]?.condition?.()).toBe(true);
	});

	it("exposes ask.enabled as a boolean under Available Tools", () => {
		const def = getSettingsForTab("tools").find(def => def.path === "ask.enabled");

		expect(def).toMatchObject({
			type: "boolean",
			label: "Ask",
			group: "Available Tools",
		});
	});

	it("exposes one four-choice root approval submenu and hides the internal Guardian fallback", () => {
		const def = getSettingsForTab("interaction").find(def => def.path === "tools.approvalMode");

		expect(def?.type).toBe("submenu");
		if (def?.type !== "submenu") throw new Error("tools.approvalMode should render as a submenu");
		expect(def.group).toBe("Approvals");
		expect(def.label).toBe("Approval mode");
		expect(SETTINGS_SCHEMA["tools.approvalMode"].default).toBe("yolo");
		expect(SETTINGS_SCHEMA["tools.approvalMode"].values).toEqual(["write", "ask", "approve-for-me", "yolo"]);
		expect(def.options).toEqual([
			{
				value: "write",
				label: "Write",
				description: "Allow reads and ordinary writes; ask the human before exec-tier calls.",
			},
			{
				value: "ask",
				label: "Ask",
				description: "Allow reads; ask the human before write- and exec-tier calls.",
			},
			{
				value: "approve-for-me",
				label: "Approve for me",
				description: "Allow reads; have Guardian review write- and exec-tier calls.",
			},
			{
				value: "yolo",
				label: "Yolo",
				description: "Allow read-, write-, and exec-tier calls without ordinary approval.",
			},
		]);
		expect(getSettingsForTab("interaction").find(def => def.path === "guardian.mode")).toBeUndefined();
	});

	it("exposes guardian.subagents as an Approvals submenu defaulting to auto", () => {
		const def = getSettingsForTab("interaction").find(def => def.path === "guardian.subagents");

		expect(def?.type).toBe("submenu");
		if (def?.type !== "submenu") throw new Error("guardian.subagents should render as a submenu");
		expect(def.group).toBe("Approvals");
		expect(def.label).toBe("Approve for me on subagents");
		expect(SETTINGS_SCHEMA["guardian.subagents"].default).toBe("auto");
		expect(SETTINGS_SCHEMA["guardian.subagents"].values).toEqual(["auto", "off", "write", "ask"]);
		expect(def.options).toEqual([
			{
				value: "auto",
				label: "Auto (recommended)",
				description:
					"Follow the root: Approve for me guards subagents at Ask, any other root mode leaves them at yolo.",
			},
			{
				value: "off",
				label: "Off",
				description: "Subagents run unattended at yolo, same as no-guardian users today.",
			},
			{
				value: "write",
				label: "Write",
				description:
					"Guardian reviews exec-tier child calls such as bash, eval, browser, and task while ordinary writes stay fast.",
			},
			{
				value: "ask",
				label: "Ask",
				description: "Guardian reviews write- and exec-tier child calls; read-tier calls remain automatic.",
			},
		]);
		expect(SETTINGS_SCHEMA["guardian.mode"].default).toBe("auto");
	});

	it("resolves guardian.subagents auto from the root approval mode", () => {
		// The whole point of `auto`: choosing Approve for me at the root must not
		// leave spawned children unreviewed at yolo.
		expect(resolveGuardianSubagentsMode("auto", "approve-for-me")).toBe("ask");
		expect(resolveGuardianSubagentsMode("auto", "yolo")).toBe("off");
		expect(resolveGuardianSubagentsMode("auto", "write")).toBe("off");
		expect(resolveGuardianSubagentsMode("auto", "ask")).toBe("off");

		// Explicit values are never overridden by the root mode.
		expect(resolveGuardianSubagentsMode("off", "approve-for-me")).toBe("off");
		expect(resolveGuardianSubagentsMode("ask", "yolo")).toBe("ask");
		expect(resolveGuardianSubagentsMode("write", "yolo")).toBe("write");
	});
});
