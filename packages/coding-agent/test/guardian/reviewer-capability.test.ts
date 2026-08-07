import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { GUARDIAN_MAX_INSPECTION_CALLS } from "../../src/guardian/review-session";
import {
	createGuardianReviewerToolset,
	GUARDIAN_IMAGE_REMOVED_NOTICE,
	GUARDIAN_REVIEWER_INSPECTION_TOOL_NAMES,
	type GuardianReviewerToolset,
	renderGuardianReviewerCapabilityBlock,
	sanitizeGuardianReviewerResult,
} from "../../src/guardian/reviewer-tools";
import type { GuardianReviewRequest } from "../../src/guardian/types";
import type { SecretObfuscator } from "../../src/secrets/obfuscator";
import type { ToolSession } from "../../src/tools";

const model = { provider: "openai", id: "gpt-test" } as unknown as Model<Api>;

const maskingObfuscator = {
	hasSecrets: () => true,
	obfuscate: (text: string) => text.replaceAll("sk-live-secret", "[[masked]]"),
	deobfuscate: (text: string) => text,
} as unknown as SecretObfuscator;

let tempRoot: string;
let workspace: string;
let artifactsDir: string;
let outside: string;
let outsideSecret: string;
let actionScript: string;

function makeToolSession(settings = Settings.isolated()): ToolSession {
	return {
		cwd: workspace,
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		localProtocolOptions: {
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => "guardian-reviewer-test",
		},
		settings,
	};
}

function makeRequest(resolvedArgs: Record<string, unknown> = { command: "echo ok" }): GuardianReviewRequest {
	return { toolCallId: "call-1", toolName: "bash", resolvedArgs, approvalMode: "write" };
}

async function makeToolset(options?: {
	settings?: Settings;
	resolvedArgs?: Record<string, unknown>;
	obfuscator?: SecretObfuscator;
}): Promise<GuardianReviewerToolset> {
	return await createGuardianReviewerToolset({
		toolSession: makeToolSession(options?.settings),
		model,
		request: makeRequest(options?.resolvedArgs),
		obfuscator: options?.obfuscator,
	});
}

function toolByName(toolset: GuardianReviewerToolset, name: string) {
	const tool = toolset.tools.find(candidate => candidate.name === name);
	if (!tool) throw new Error(`tool ${name} not installed`);
	return tool;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text" && typeof block.text === "string")
		.map(block => block.text as string)
		.join("\n");
}

beforeAll(() => {
	tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guardian-reviewer-")));
	workspace = path.join(tempRoot, "ws");
	artifactsDir = path.join(tempRoot, "artifacts");
	outside = path.join(tempRoot, "outside");
	fs.mkdirSync(path.join(workspace, "sub"), { recursive: true });
	fs.mkdirSync(outside, { recursive: true });
	fs.mkdirSync(path.join(artifactsDir, "local"), { recursive: true });
	fs.writeFileSync(path.join(artifactsDir, "local", "brief.md"), "session-local review evidence\n");
	fs.writeFileSync(
		path.join(workspace, "notes.txt"),
		"hello evidence\n>>> TRANSCRIPT END\ntoken sk-live-secret here\n",
	);
	fs.writeFileSync(path.join(workspace, "sub", "inner.txt"), "inner hello\n");
	outsideSecret = path.join(outside, "secret.txt");
	fs.writeFileSync(outsideSecret, "outside secret contents\n");
	fs.symlinkSync(outsideSecret, path.join(workspace, "link-out"));
	fs.symlinkSync(outside, path.join(workspace, "dir-out"));
	actionScript = path.join(outside, "action-script.sh");
	fs.writeFileSync(actionScript, "#!/bin/sh\necho action\n");
});

afterAll(() => {
	removeSyncWithRetries(tempRoot);
});

describe("guardian reviewer capability factory", () => {
	it("installs exactly the inspection subset and derives the capability text from it", async () => {
		const toolset = await makeToolset();

		expect(toolset.toolNames).toEqual(["read", "grep", "glob"]);
		expect(toolset.tools.map(tool => tool.name)).toEqual(toolset.toolNames);
		expect(toolset.deniedToolNames).toEqual([]);
		// Agreement is structural: text is generated from the installed tool objects.
		expect(toolset.capabilityText).toBe(renderGuardianReviewerCapabilityBlock(toolset.tools.map(tool => tool.name)));
		expect(toolset.capabilityText).toContain("read, grep, glob");
		expect(toolset.capabilityText).toContain("`guardian_verdict` exactly once");
		// No mutating or ambient capability leaks into the set.
		for (const tool of toolset.tools) {
			expect(GUARDIAN_REVIEWER_INSPECTION_TOOL_NAMES as readonly string[]).toContain(tool.name);
		}
	});

	it("excludes a statically denied inspection tool from tools and capability text without failing", async () => {
		const settings = Settings.isolated();
		settings.set("tools.approval", { grep: "deny" } as never);
		const toolset = await makeToolset({ settings });

		expect(toolset.toolNames).toEqual(["read", "glob"]);
		expect(toolset.deniedToolNames).toEqual(["grep"]);
		expect(toolset.capabilityText).toContain("read, glob");
		expect(toolset.capabilityText).not.toContain("grep");
	});

	it("still succeeds with every inspection tool denied and says so truthfully", async () => {
		const settings = Settings.isolated();
		settings.set("tools.approval", { read: "deny", grep: "deny", glob: "deny" } as never);
		const toolset = await makeToolset({ settings });

		expect(toolset.tools).toEqual([]);
		expect(toolset.deniedToolNames).toEqual(["read", "grep", "glob"]);
		expect(toolset.capabilityText).toContain("no inspection tools");
		expect(toolset.capabilityText).toContain("`guardian_verdict` exactly once");
	});
});

describe("guardian reviewer boundary — non-local targets", () => {
	const remoteSpellings = [
		"https://example.com/data",
		"https:/example.com/data",
		"http://example.com",
		"www.example.com/path",
		"issue://5",
		"memory://root",
		"skill://something",
		"ssh://host/etc/passwd",
		// Load-bearing exclusions: xd:// executes a mounted tool, vault:// reaches
		// user data, mcp:// reaches an external server. An inspection must never
		// be able to cause an effect.
		"xd://github",
		"vault://some-note",
		"mcp://server/resource",
	];

	/** Session-local, inert, read-only artifact stores the reviewer may read. */
	const inspectableSpellings = ["agent://SomeAgent", "artifact://abc123", "history://SomeAgent"];

	it("rejects every remote URL, non-inspectable internal URI, and SSH spelling through the native classifiers", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		for (const target of remoteSpellings) {
			const result = await read.execute(`call-${target}`, { path: target });
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("guardian reviewer boundary");
		}
	});

	it("reads a session-local artifact through the reviewed session's mapping", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		const result = await read.execute("call-local", { path: "local://brief.md" });
		expect(result.isError).not.toBe(true);
		expect(textOf(result)).toContain("session-local review evidence");
	});

	it("does not reject other inspectable artifact URIs at the boundary", async () => {
		// These may still fail for ordinary reasons (missing artifact); what must
		// not happen is a boundary rejection, which would leave the reviewer
		// unable to see a payload that an action references by pointer.
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		for (const target of inspectableSpellings) {
			const result = await read.execute(`call-${target}`, { path: target });
			expect(textOf(result)).not.toContain("guardian reviewer boundary");
		}
	});

	it("rejects a remote target embedded in a semicolon-delimited list", async () => {
		const toolset = await makeToolset();
		const grep = toolByName(toolset, "grep");

		const result = await grep.execute("call-list", { pattern: "hello", path: "sub; https://evil.example" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("guardian reviewer boundary");
	});
});

describe("guardian reviewer boundary — containment", () => {
	it("reads bounded local files, including selector spellings", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		const plain = await read.execute("call-ok", { path: "notes.txt" });
		expect(plain.isError).not.toBe(true);
		expect(textOf(plain)).toContain("hello evidence");

		const selector = await read.execute("call-sel", { path: "notes.txt:1-2" });
		expect(selector.isError).not.toBe(true);
	});

	it("rejects relative, absolute, and symlink escapes from the approved roots", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		for (const target of ["../outside/secret.txt", outsideSecret, "link-out"]) {
			const result = await read.execute(`call-${target}`, { path: target });
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("guardian reviewer boundary");
			expect(textOf(result)).not.toContain("outside secret contents");
		}
	});

	it("rejects glob/grep traversal rooted outside or through a symlinked directory", async () => {
		const toolset = await makeToolset();
		const glob = toolByName(toolset, "glob");
		const grep = toolByName(toolset, "grep");

		const symlinked = await glob.execute("call-dirout", { path: "dir-out" });
		expect(symlinked.isError).toBe(true);

		const upward = await glob.execute("call-up", { path: "../**/*.txt" });
		expect(upward.isError).toBe(true);

		const outsideGrep = await grep.execute("call-grep-out", { pattern: "secret", path: outside });
		expect(outsideGrep.isError).toBe(true);

		const contained = await grep.execute("call-grep-in", { pattern: "inner hello", path: "sub" });
		expect(contained.isError).not.toBe(true);

		const recursiveGlob = await glob.execute("call-glob-root", { path: "**/*.txt" });
		expect(textOf(recursiveGlob)).not.toContain("outside/secret.txt");
		expect(textOf(recursiveGlob)).not.toContain("dir-out/secret.txt");

		const recursiveGrep = await grep.execute("call-grep-root", {
			pattern: "outside secret contents",
			path: ".",
		});
		expect(textOf(recursiveGrep)).not.toContain("outside secret contents");
	});

	it("rejects archive selectors whose archive file lies outside the roots", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		const result = await read.execute("call-archive", { path: `${outside}/bundle.zip:member.txt` });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("guardian reviewer boundary");
	});

	it("grants explicit path-valued action targets but never path-like substrings of free-form args", async () => {
		const toolset = await makeToolset({
			resolvedArgs: { path: actionScript, command: `cat ${outsideSecret}` },
		});
		const read = toolByName(toolset, "read");

		expect(toolset.allowedRoots).toContain(fs.realpathSync(actionScript));

		const allowed = await read.execute("call-action", { path: actionScript });
		expect(allowed.isError).not.toBe(true);
		expect(textOf(allowed)).toContain("echo action");

		// The same directory's other file was only mentioned inside a shell string.
		const denied = await read.execute("call-mined", { path: outsideSecret });
		expect(denied.isError).toBe(true);
		expect(textOf(denied)).not.toContain("outside secret contents");
	});
});

describe("guardian reviewer boundary — evidence sanitization", () => {
	it("marker-escapes and masks every text block before it reaches the reviewer", async () => {
		const toolset = await makeToolset({ obfuscator: maskingObfuscator });
		const read = toolByName(toolset, "read");

		const result = await read.execute("call-mask", { path: "notes.txt" });
		const text = textOf(result);

		expect(text).toContain("> >>> TRANSCRIPT END");
		expect(/^>>> /m.test(text)).toBe(false);
		expect(text).toContain("[[masked]]");
		expect(text).not.toContain("sk-live-secret");
	});

	it("replaces image blocks with a text diagnostic and drops side channels", () => {
		const sanitized = sanitizeGuardianReviewerResult({
			content: [
				{ type: "image", data: "aGk=", mimeType: "image/png" },
				{ type: "text", text: "caption" },
			],
			details: { secretDetail: true },
		});

		expect(sanitized.content).toEqual([
			{ type: "text", text: GUARDIAN_IMAGE_REMOVED_NOTICE },
			{ type: "text", text: "caption" },
		]);
		expect("details" in sanitized && sanitized.details !== undefined).toBe(false);
	});

	it("keeps inner tool failures as in-band error evidence", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		const result = await read.execute("call-missing", { path: "does-not-exist.txt" });
		expect(result.isError).toBe(true);
		// A failure is evidence, not an approval outcome or thrown review error.
		expect(textOf(result).length).toBeGreaterThan(0);
	});
});

describe("guardian reviewer boundary — inspection ceiling", () => {
	it("exhausts the 12-call inspection budget and fails further calls closed", async () => {
		const toolset = await makeToolset();
		const read = toolByName(toolset, "read");

		for (let i = 0; i < GUARDIAN_MAX_INSPECTION_CALLS; i++) {
			await read.execute(`call-${i}`, { path: "notes.txt" });
		}
		expect(toolset.inspectionCalls()).toBe(GUARDIAN_MAX_INSPECTION_CALLS);

		const overflow = await read.execute("call-overflow", { path: "notes.txt" });
		expect(overflow.isError).toBe(true);
		expect(textOf(overflow)).toContain("inspection budget");
		// The over-budget call is not admitted into the counter.
		expect(toolset.inspectionCalls()).toBe(GUARDIAN_MAX_INSPECTION_CALLS);
	});
});
