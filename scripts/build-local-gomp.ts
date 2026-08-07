#!/usr/bin/env bun
/**
 * Build the local Guardian binary (darwin-arm64 host) with the same generated
 * assets as the release script, without its cross-target matrix. Output:
 * packages/coding-agent/binaries/gomp-darwin-arm64
 */
import { createRequire } from "node:module";
import * as path from "node:path";
import { $ } from "bun";
import { compileCodingAgent } from "../packages/coding-agent/scripts/compile-binary";

const repoRoot = path.join(import.meta.dir, "..");
const entrypoint = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const outfile = path.join(repoRoot, "packages", "coding-agent", "binaries", "gomp-darwin-arm64");
const transformersManifest = createRequire(import.meta.url)("@huggingface/transformers/package.json") as {
	version: string;
};

await $`bun run gen:stats`.cwd(repoRoot);
try {
	await $`bun --cwd=packages/collab-web run gen:tool-views`.cwd(repoRoot);
	await $`bun run gen:native`.cwd(repoRoot).env({ ...Bun.env, TARGET_PLATFORM: "darwin", TARGET_ARCH: "arm64" });
	await $`bun run gen:mupdf`.cwd(repoRoot);
	try {
		await compileCodingAgent({
			repoRoot,
			entrypoint,
			outfile,
			transformersVersion: transformersManifest.version,
			target: "bun-darwin-arm64",
			minifyIdentifiers: true,
			skipBuiltinCodesign: true,
		});
		await $`codesign --force --sign - ${outfile}`;
	} finally {
		await $`bun run gen:mupdf:reset`.cwd(repoRoot);
	}
} finally {
	await $`bun run gen:stats:reset`.cwd(repoRoot);
}
console.log(`Built ${outfile}`);
