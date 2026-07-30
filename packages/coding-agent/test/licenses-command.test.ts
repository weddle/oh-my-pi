import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import apacheLicense from "../LICENSE-APACHE" with { type: "text" };
import mitLicense from "../LICENSE-MIT" with { type: "text" };
import notice from "../NOTICE" with { type: "text" };

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const expected =
	"Oh My Pi Guardian fork\nSPDX-License-Identifier: MIT AND Apache-2.0\n\nNOTICE\n\n" +
	notice +
	"\nMIT License\n\n" +
	mitLicense +
	"\nApache License 2.0\n\n" +
	apacheLicense;

async function runLicensesCommand(
	command: "license" | "licenses",
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const proc = Bun.spawn([process.execPath, cliEntry, command], {
		cwd: repoRoot,
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, NO_COLOR: "1", PI_NO_TITLE: "1" },
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

describe("omp licenses", () => {
	it.each(["license", "licenses"] as const)(
		"embeds the complete notices and license terms through `%s`",
		async command => {
			const result = await runLicensesCommand(command);
			expect(result.exitCode).toBe(0);
			expect(result.stderr).toBe("");
			expect(result.stdout).toBe(expected);
		},
	);
});
