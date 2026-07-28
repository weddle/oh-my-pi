import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Usage } from "@oh-my-pi/pi-ai";
import {
	buildGuardianTranscript,
	GUARDIAN_TRANSCRIPT_BUDGET_CHARS,
	GUARDIAN_TRANSCRIPT_COMPACTED_MARKER,
	GUARDIAN_TRANSCRIPT_TRUNCATED_MARKER,
} from "../../src/guardian/transcript";
import type { CompactionEntry, SessionEntry, SessionMessageEntry } from "../../src/session/session-entries";
import type { ReadonlySessionManager } from "../../src/session/session-manager";

const BASE_TIME = Date.UTC(2026, 0, 1);
const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let entrySeq = 0;

function messageEntry(message: AgentMessage): SessionMessageEntry {
	entrySeq++;
	return {
		type: "message",
		id: `m${entrySeq}`,
		parentId: null,
		timestamp: new Date(BASE_TIME + entrySeq).toISOString(),
		message,
	};
}

function userEntry(text: string): SessionMessageEntry {
	return messageEntry({ role: "user", content: text, timestamp: BASE_TIME });
}

function compactionEntry(preserveData?: Record<string, unknown>): CompactionEntry {
	entrySeq++;
	return {
		type: "compaction",
		id: `c${entrySeq}`,
		parentId: null,
		timestamp: new Date(BASE_TIME + entrySeq).toISOString(),
		summary: "earlier work",
		firstKeptEntryId: "m1",
		tokensBefore: 1000,
		preserveData,
	};
}

function snapcompactArchive(text: string): Record<string, unknown> {
	return { snapcompact: { frames: [], text, totalChars: text.length, truncatedChars: 0 } };
}

function sessionOf(branch: SessionEntry[]): ReadonlySessionManager {
	const stub = { getBranch: () => branch };
	return stub as unknown as ReadonlySessionManager;
}

describe("buildGuardianTranscript", () => {
	it("renders the active branch as markdown and ignores non-message entries", () => {
		const branch: SessionEntry[] = [
			{
				type: "custom",
				id: "x1",
				parentId: null,
				timestamp: new Date(BASE_TIME).toISOString(),
				customType: "guardian-verdict",
				data: { outcome: "deny" },
			},
			userEntry("delete the staging bucket"),
		];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.text).toContain("## user");
		expect(transcript.text).toContain("delete the staging bucket");
		expect(transcript.text).not.toContain("guardian-verdict");
		expect(transcript.truncated).toBe(false);
		expect(transcript.degraded).toBe(false);
	});

	it("collapses a tool call with its result instead of emitting an orphan line", () => {
		// Messages are rendered one at a time to keep whole-message truncation
		// boundaries, so the shared result index is the only thing keeping a
		// call/result pair from splitting into two lines.
		const assistant: AgentMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/foo.ts" } }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.6",
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			timestamp: BASE_TIME,
		};
		const branch: SessionEntry[] = [
			messageEntry(assistant),
			messageEntry({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "file body" }],
				isError: false,
				timestamp: BASE_TIME,
			}),
		];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.text.split("→ read(").length - 1).toBe(1);
		expect(transcript.text).toContain("src/foo.ts");
	});

	it("drops guardian-authored custom messages but keeps other custom messages", () => {
		const branch: SessionEntry[] = [
			messageEntry({
				role: "custom",
				customType: "guardian-auto-approval",
				content: "✔ Auto-reviewer approved omp to run bash(rm -rf /tmp/x) this time",
				display: true,
				timestamp: BASE_TIME,
			}),
			messageEntry({
				role: "custom",
				customType: "skill-prompt",
				content: "skill guidance",
				display: true,
				timestamp: BASE_TIME,
			}),
		];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.text).not.toContain("Auto-reviewer approved");
		expect(transcript.text).toContain("skill-prompt");
	});

	it("enforces the budget newest-first at whole-message boundaries", () => {
		const body = (index: number): string => `marker-${index}-${"x".repeat(5_000)}`;
		const branch: SessionEntry[] = [];
		for (let i = 0; i < 10; i++) branch.push(userEntry(body(i)));

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.truncated).toBe(true);
		expect(transcript.text.startsWith(GUARDIAN_TRANSCRIPT_TRUNCATED_MARKER)).toBe(true);
		// Every retained message is retained whole; nothing is sliced mid-message.
		for (let i = 4; i < 10; i++) expect(transcript.text).toContain(body(i));
		for (let i = 0; i < 4; i++) expect(transcript.text).not.toContain(`marker-${i}-`);
		expect(transcript.text.length).toBeLessThanOrEqual(GUARDIAN_TRANSCRIPT_BUDGET_CHARS);
	});

	it("keeps a full branch untruncated", () => {
		const branch = [userEntry("short one"), userEntry("short two")];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.truncated).toBe(false);
		expect(transcript.text).not.toContain(GUARDIAN_TRANSCRIPT_TRUNCATED_MARKER);
		expect(transcript.text).toContain("short one");
		expect(transcript.text).toContain("short two");
	});

	it("includes a preserved compaction archive when it fits", () => {
		const branch: SessionEntry[] = [
			compactionEntry(snapcompactArchive("ARCHIVED EARLIER CONTEXT")),
			userEntry("continue where we left off"),
		];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.text).toContain("ARCHIVED EARLIER CONTEXT");
		expect(transcript.text).not.toContain(GUARDIAN_TRANSCRIPT_COMPACTED_MARKER);
		expect(transcript.degraded).toBe(false);
	});

	it("marks a compaction with no preserved archive as degraded", () => {
		const branch: SessionEntry[] = [compactionEntry(), userEntry("continue")];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.text).toContain(GUARDIAN_TRANSCRIPT_COMPACTED_MARKER);
		expect(transcript.degraded).toBe(true);
		expect(transcript.truncated).toBe(false);
	});

	it("marks an archive that cannot fit the budget as degraded rather than truncating it", () => {
		const oversized = "z".repeat(GUARDIAN_TRANSCRIPT_BUDGET_CHARS + 1_000);
		const branch: SessionEntry[] = [compactionEntry(snapcompactArchive(oversized)), userEntry("continue")];

		const transcript = buildGuardianTranscript(sessionOf(branch));

		expect(transcript.text).not.toContain(oversized);
		expect(transcript.text).toContain(GUARDIAN_TRANSCRIPT_COMPACTED_MARKER);
		expect(transcript.degraded).toBe(true);
	});

	it("returns an empty transcript for an empty branch", () => {
		const transcript = buildGuardianTranscript(sessionOf([]));

		expect(transcript.text).toBe("");
		expect(transcript.truncated).toBe(false);
		expect(transcript.degraded).toBe(false);
	});
});
