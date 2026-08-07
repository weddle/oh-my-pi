import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { isSubcommand } from "@oh-my-pi/pi-coding-agent/cli-commands";
import { renderLicenses } from "@oh-my-pi/pi-coding-agent/commands/licenses";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
async function expectedOutput(): Promise<string> {
	const packageRoot = path.join(repoRoot, "packages", "coding-agent");
	const [notice, mitLicense, apacheLicense] = await Promise.all([
		Bun.file(path.join(packageRoot, "NOTICE")).text(),
		Bun.file(path.join(packageRoot, "LICENSE-MIT")).text(),
		Bun.file(path.join(packageRoot, "LICENSE-APACHE")).text(),
	]);
	return (
		"Oh My Pi Guardian fork\nSPDX-License-Identifier: MIT AND Apache-2.0\n\nNOTICE\n\n" +
		notice +
		"\nMIT License\n\n" +
		mitLicense +
		"\nApache License 2.0\n\n" +
		apacheLicense
	);
}

describe("gomp licenses", () => {
	it("renders the complete notices and license terms", async () => {
		expect(renderLicenses()).toBe(await expectedOutput());
	});

	it.each(["license", "licenses"] as const)("registers `%s` as a command", command => {
		expect(isSubcommand(command)).toBe(true);
	});
});
