import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");
const linkScript = path.join(repoRoot, "scripts", "link-gomp.sh");
const targetWrapper = path.join(repoRoot, "packages", "coding-agent", "scripts", "gomp");
const source = fs.readFileSync(linkScript, "utf8");

describe("scripts/link-gomp.sh", () => {
	it("falls back to BUN_INSTALL/bin when Bun cannot resolve the global bin", () => {
		expect(source).toContain("global_bin=$(bun pm -g bin 2>/dev/null || true)");
		expect(source).toContain(`global_bin=\${BUN_INSTALL:-$HOME/.bun}/bin`);
	});

	it("links the executable gomp wrapper without creating an omp link", () => {
		expect(fs.statSync(targetWrapper).mode & 0o111).not.toBe(0);
		expect(source).toContain("target=$repo_root/packages/coding-agent/scripts/gomp");
		expect(source).toContain('ln -sfn "$target" "$global_bin/gomp"');
		expect(source).not.toContain("$global_bin/omp");
	});
});
