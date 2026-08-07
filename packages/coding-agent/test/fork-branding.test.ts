import { beforeAll, describe, expect, it } from "bun:test";
import { WELCOME_BRAND, WelcomeComponent } from "@oh-my-pi/pi-coding-agent/modes/components/welcome";
import { renderSetupSplash } from "@oh-my-pi/pi-coding-agent/modes/setup-wizard/scenes/splash";
import { initTheme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme";

function plain(lines: readonly string[]): string {
	return lines.map(line => Bun.stripANSI(line)).join("\n");
}

describe("Guardian fork startup identity", () => {
	beforeAll(async () => {
		await initTheme(false);
	});

	it("labels the normal welcome box as the Guardian fork", () => {
		const welcome = new WelcomeComponent("17.2.1", "gpt-5.6-sol", "openai-codex");

		expect(plain(welcome.render(100))).toContain(`${WELCOME_BRAND} v17.2.1`);
	});

	it("labels both full and compact startup splashes as the Guardian fork", () => {
		expect(plain(renderSetupSplash(80, 24, 1_000))).toContain(WELCOME_BRAND);
		expect(plain(renderSetupSplash(40, 12, 1_000))).toContain(WELCOME_BRAND);
	});
});
