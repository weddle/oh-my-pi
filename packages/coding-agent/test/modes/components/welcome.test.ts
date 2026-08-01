import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type GuardianStartupInfo,
	pickWeightedTip,
	WelcomeComponent,
} from "@oh-my-pi/pi-coding-agent/modes/components/welcome";
import { initTheme, theme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme";

describe("WelcomeComponent tips", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
		await initTheme(false);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("selects standard tip when preset is not unicode", () => {
		vi.spyOn(theme, "getSymbolPreset").mockReturnValue("nerd");

		const welcome = new WelcomeComponent("1.0.0", "model", "provider");
		expect(welcome.tip).not.toBe("Please use nerdfont 😭.");
		expect(welcome.tip).toBeDefined();
	});

	it("selects nerdfont tip with 10% probability under unicode preset", () => {
		vi.spyOn(theme, "getSymbolPreset").mockReturnValue("unicode");

		// 9% chance => selects special tip
		vi.spyOn(Math, "random").mockReturnValue(0.09);
		const welcomeSpecial = new WelcomeComponent("1.0.0", "model", "provider");
		expect(welcomeSpecial.tip).toBe("Please use nerdfont 😭.");

		// 10% chance => selects regular tip
		vi.spyOn(Math, "random").mockReturnValue(0.1);
		const welcomeRegular = new WelcomeComponent("1.0.0", "model", "provider");
		expect(welcomeRegular.tip).not.toBe("Please use nerdfont 😭.");
		expect(welcomeRegular.tip).toBeDefined();
	});

	it("weights [NEW] tips above ordinary tips in selection", () => {
		// Data-independent: tips.txt may legitimately carry zero "[NEW]" tips, so
		// exercise the weighting contract on a synthetic list.
		const tips = ["plain one", "shiny thing [NEW]", "plain two"] as const;

		const counts = new Map<string, number>();
		const samples = 10_000;
		for (let i = 0; i < samples; i++) {
			const tip = pickWeightedTip(tips, (i + 0.5) / samples); // sweep the selection domain uniformly
			counts.set(tip, (counts.get(tip) ?? 0) + 1);
		}

		let newMax = 0;
		let ordinaryMax = 0;
		for (const [tip, count] of counts) {
			if (/\[NEW\]\s*$/.test(tip)) newMax = Math.max(newMax, count);
			else ordinaryMax = Math.max(ordinaryMax, count);
		}

		// A "[NEW]" tip carries a >1 weight, so it covers strictly more of the
		// uniform selection domain than any single ordinary tip.
		expect(newMax).toBeGreaterThan(0);
		expect(newMax).toBeGreaterThan(ordinaryMax);
		expect(pickWeightedTip([], 0.5)).toBe("");
	});

	it("renders Guardian posture states fitted to the left column", () => {
		// The left column is ~26 cells in the two-column layout, so the on-state
		// compacts to its shortest prefix form; headless/off compact one step.
		const states: Array<[GuardianStartupInfo, string]> = [
			[
				{
					reviewer: "always",
					activeForSurface: true,
					storedMode: "yolo",
					effectiveMode: "always-ask",
					subagentsResolved: "ask",
					reviewerModel: { selector: "codex-auto-review", available: true },
				},
				"⛨ Guardian on ✓",
			],
			[
				{
					reviewer: "headless",
					activeForSurface: false,
					storedMode: "yolo",
					effectiveMode: "yolo",
					subagentsResolved: "ask",
					reviewerModel: { selector: "codex-auto-review", available: true },
				},
				"⛨ Guardian headless",
			],
			[
				{
					reviewer: "off",
					activeForSurface: false,
					storedMode: "write",
					effectiveMode: "write",
					subagentsResolved: "off",
					reviewerModel: { selector: "codex-auto-review", available: false },
				},
				"⛨ Guardian off",
			],
		];

		for (const [guardianInfo, expected] of states) {
			const rendered = Bun.stripANSI(
				new WelcomeComponent("1.0.0", "model", "provider", [], [], guardianInfo).render(120).join("\n"),
			);
			expect(rendered).toContain(expected);
		}

		// The guardian line never widens the left column: the right column
		// (tips) must survive an on-state with a long reviewer selector.
		const narrowOn: GuardianStartupInfo = {
			reviewer: "always",
			activeForSurface: true,
			storedMode: "yolo",
			effectiveMode: "always-ask",
			subagentsResolved: "ask",
			reviewerModel: { selector: "openai-codex/codex-auto-review", available: true },
		};
		const narrowRendered = Bun.stripANSI(
			new WelcomeComponent("1.0.0", "model", "provider", [], [], narrowOn).render(80).join("\n"),
		);
		expect(narrowRendered).toContain("⛨ Guardian on ✓");
		expect(narrowRendered).toContain("Tips");
	});
});
