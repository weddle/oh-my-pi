import { beforeAll, describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "../src/config/settings";
import type { GuardianReviewerMode, GuardianSubagentsMode } from "../src/config/settings-schema";
import { renderSegment, type SegmentContext } from "../src/modes/components/status-line/segments";
import { initTheme, theme } from "../src/modes/theme/theme";

const AUTO_REVIEW_MODEL = buildModel({
	id: "codex-auto-review",
	name: "Codex Auto Review",
	api: "openai-responses",
	provider: "openai-codex",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

beforeAll(async () => {
	await initTheme();
});

function createGuardianContext(
	options: {
		reviewer?: GuardianReviewerMode;
		subagents?: GuardianSubagentsMode;
		reviewerModel?: string;
		fallbackChains?: Record<string, string[]>;
		models?: Model[];
	} = {},
): SegmentContext {
	const settings = Settings.isolated({
		...(options.reviewerModel ? { modelRoles: { guardian: options.reviewerModel } } : {}),
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
		"guardian.reviewer": options.reviewer ?? "always",
		"guardian.subagents": options.subagents ?? "off",
		"tools.approvalMode": "yolo",
	});

	return {
		session: {
			settings,
			modelRegistry: { getAvailable: () => options.models ?? [AUTO_REVIEW_MODEL] },
		} as unknown as SegmentContext["session"],
		width: 120,
		compactThinkingLevel: false,
		options: {},
		planMode: null,
		loopMode: null,
		prewalk: null,
		goalMode: null,
		vibeMode: null,
		collab: null,
		usageStats: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			orchestrationInput: 0,
			orchestrationOutput: 0,
			orchestrationCacheRead: 0,
			premiumRequests: 0,
			cost: 0,
			tokensPerSecond: null,
		},
		contextPercent: 0,
		contextTokens: 0,
		contextWindow: 0,
		autoCompactEnabled: false,
		subagentCount: 0,
		activeMs: 0,
		activeRepo: null,
		worktree: null,
		git: { branch: null, status: null, pr: null },
		usage: null,
	};
}

describe("guardian status line segment", () => {
	it("renders the active reviewer shield", () => {
		const rendered = renderSegment("guardian", createGuardianContext());
		expect(rendered.visible).toBe(true);
		expect(rendered.content).toBe(theme.fg("success", theme.symbol("icon.guardian")));
	});

	it("renders a dim off marker", () => {
		const rendered = renderSegment("guardian", createGuardianContext({ reviewer: "off" }));
		expect(rendered.visible).toBe(true);
		expect(rendered.content).toBe(theme.fg("dim", theme.symbol("icon.guardianOff")));
	});

	it("reads reviewer settings again on each render", () => {
		const ctx = createGuardianContext();
		ctx.session.settings.override("guardian.reviewer", "off");
		expect(renderSegment("guardian", ctx).content).toBe(theme.fg("dim", theme.symbol("icon.guardianOff")));
	});

	it("renders a dim headless marker on the interactive status line", () => {
		const rendered = renderSegment("guardian", createGuardianContext({ reviewer: "headless" }));
		expect(rendered.content).toBe(theme.fg("dim", `${theme.symbol("icon.guardian")} hl`));
	});

	it("renders the fallback model in warning color", () => {
		const rendered = renderSegment(
			"guardian",
			createGuardianContext({
				reviewerModel: "missing/reviewer",
				fallbackChains: { "missing/reviewer": ["openai-codex/codex-auto-review"] },
			}),
		);
		expect(rendered.content).toBe(theme.fg("warning", `${theme.symbol("icon.guardian")} codex-auto-review`));
	});

	it("renders a warning shield when the reviewer model is unavailable", () => {
		const rendered = renderSegment("guardian", createGuardianContext({ models: [] }));
		expect(rendered.content).toBe(theme.fg("warning", `${theme.symbol("icon.guardian")} !`));
	});

	it("shows the guarded-subagent marker when subagents resolve on", () => {
		const rendered = renderSegment("guardian", createGuardianContext({ subagents: "auto" }));
		expect(Bun.stripANSI(rendered.content)).toBe(
			`${theme.symbol("icon.guardian")} ${theme.symbol("icon.guardianSubagents")}`,
		);
	});
});
