/*
 * Source-guided adaptation of OpenAI Codex Guardian at commit 4d1f66b.
 * Copyright 2025 OpenAI.
 * Substantially modified and reimplemented in TypeScript for Oh My Pi.
 * SPDX-License-Identifier: Apache-2.0
 * See ../../NOTICE for provenance and the verbatim/adapted inventory.
 */

/**
 * Entry-shaped, token-budgeted evidence for one guardian review.
 *
 * This mirrors Codex's guardian transcript (`guardian/prompt.rs:281-521` at
 * `4d1f66b`): the active branch is collected into semantic user / assistant /
 * tool-call / tool-result / history entries, each entry is truncated to its
 * per-entry token cap, user turns are anchored first-and-latest, and the
 * remaining message/tool budgets fill newest-first. Selected entries render
 * chronologically with absolute one-based numbers so a later delta can refer
 * back to earlier evidence unambiguously.
 *
 * The cursor is content-sensitive: it commits to the raw branch prefix (entry
 * IDs, types, and content digests), not to counts or a matching final entry.
 * Appends yield a `delta`; any prefix mutation — branching, tree navigation,
 * compaction replacement, session switching, ID-preserving hand edits — yields
 * a full `resync` rendering instead of a false delta.
 */
import { countTokens } from "@oh-my-pi/pi-agent-core";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { SessionEntry } from "../session/session-entries";
import { contentToText } from "../session/session-history-format";
import type { ReadonlySessionManager } from "../session/session-manager";

/** Message-entry budget shared by user/assistant/history entries (`guardian/mod.rs:53`). */
export const GUARDIAN_MAX_MESSAGE_TRANSCRIPT_TOKENS = 10_000;

/** Separate tool call/result budget so tool evidence cannot crowd out the conversation (`guardian/mod.rs:54`). */
export const GUARDIAN_MAX_TOOL_TRANSCRIPT_TOKENS = 10_000;

/** Per-entry cap for user/assistant/history entries (`guardian/mod.rs:55`). */
export const GUARDIAN_MAX_MESSAGE_ENTRY_TOKENS = 2_000;

/** Per-entry cap for tool call/result entries (`guardian/mod.rs:56`). */
export const GUARDIAN_MAX_TOOL_ENTRY_TOKENS = 1_000;

/** Newest-first retention limit for non-user entries (`guardian/mod.rs:58`). */
export const GUARDIAN_RECENT_ENTRY_LIMIT = 40;

/** Tag used by the inline per-entry truncation marker. */
export const GUARDIAN_TRUNCATION_TAG = "guardian_truncated";

/** Codex's byte↔token approximation (`codex-utils-string/truncate.rs:4`). */
const GUARDIAN_APPROX_BYTES_PER_TOKEN = 4;

/** Stands in for a compaction whose preserved archive is unavailable. */
export const GUARDIAN_TRANSCRIPT_COMPACTED_MARKER =
	"[history compacted here — earlier context unavailable to this review]";

/** Exact Codex placeholder for an empty full selection (`guardian/prompt.rs:303`). */
export const GUARDIAN_TRANSCRIPT_EMPTY_PLACEHOLDER = "<no retained transcript entries>";

/** Exact Codex placeholder for an empty delta slice (`guardian/prompt.rs:159`). */
export const GUARDIAN_TRANSCRIPT_EMPTY_DELTA_PLACEHOLDER = "<no retained transcript delta entries>";

/** Exact Codex omission note, emitted only when selection excluded source entries (`guardian/prompt.rs:407`). */
export const GUARDIAN_TRANSCRIPT_OMISSION_NOTE = "Some conversation entries were omitted.";

export type GuardianTranscriptEntryKind = "user" | "assistant" | "tool-call" | "tool-result" | "history";

export interface GuardianTranscriptEntry {
	/** Session entry the evidence came from (the compaction entry for history sections). */
	sourceEntryId: string;
	kind: GuardianTranscriptEntryKind;
	/** Rendered role label, e.g. `user`, `tool read call`, `history assistant`. */
	role: string;
	/** Marker-escaped evidence text; bounded at render time, not here. */
	text: string;
}

/**
 * Points at the end of the transcript a reviewer has already seen. Valid only
 * while the raw branch prefix it digests is byte-identical; a matching final
 * entry alone is never proof of continuity.
 */
export interface GuardianTranscriptCursor {
	rawEntryCount: number;
	branchPrefixDigest: string;
	transcriptEntryCount: number;
}

export type GuardianTranscriptMode = "full" | "delta" | "resync";

export interface GuardianTranscript {
	text: string;
	/** `full` first review, `delta` for a valid append, `resync` after any prefix mutation. */
	mode: GuardianTranscriptMode;
	/** Cursor for the state rendered here; commit it only after a successful review. */
	cursor: GuardianTranscriptCursor;
	/** At least one retained entry was inline-truncated to its per-entry cap. */
	truncated: boolean;
	/** At least one compaction's history could not be recovered for this review. */
	degraded: boolean;
	/** Source entries excluded by budget/recency selection (never counts inline truncation). */
	omittedEntries: number;
}

export interface GuardianTranscriptOptions {
	/** Last committed cursor. Presence requests a delta; an invalid cursor forces `resync`. */
	cursor?: GuardianTranscriptCursor;
}

/**
 * Quote standalone harness-boundary marker lines so untrusted evidence can
 * mention a marker but can never close or forge a harness block. Idempotent:
 * an already-quoted line no longer starts with `>>>`.
 */
export function escapeGuardianBoundaryMarkers(text: string): string {
	return text.replace(/^(>>> [A-Z][A-Z ]* (?:START|END))$/gm, "> $1");
}

/**
 * Truncate to an approximate token cap, keeping head and tail halves around an
 * explicit marker — Codex's `guardian_truncate_text` (`guardian/prompt.rs:523-583`)
 * with omp's shared token counter deciding whether truncation is needed.
 */
export function guardianTruncateText(content: string, tokenCap: number): { text: string; truncated: boolean } {
	if (content.length === 0) return { text: "", truncated: false };
	if (countTokens(content) <= tokenCap) return { text: content, truncated: false };

	const byteLength = Buffer.byteLength(content, "utf-8");
	const maxBytes = tokenCap * GUARDIAN_APPROX_BYTES_PER_TOKEN;
	if (byteLength <= maxBytes) return { text: content, truncated: false };

	const omittedTokens = Math.ceil((byteLength - maxBytes) / GUARDIAN_APPROX_BYTES_PER_TOKEN);
	const marker = `<${GUARDIAN_TRUNCATION_TAG} omitted_approx_tokens="${omittedTokens}" />`;
	if (maxBytes <= marker.length) return { text: marker, truncated: true };

	const availableBytes = maxBytes - marker.length;
	const prefixBudget = Math.floor(availableBytes / 2);
	const suffixBudget = availableBytes - prefixBudget;
	const [prefix, suffix] = splitAtByteBudgets(content, prefixBudget, suffixBudget);
	return { text: `${prefix}${marker}${suffix}`, truncated: true };
}

/** Byte-budgeted head/tail split at code-point boundaries. */
function splitAtByteBudgets(content: string, prefixBytes: number, suffixBytes: number): [string, string] {
	const totalBytes = Buffer.byteLength(content, "utf-8");
	const suffixStartTarget = Math.max(0, totalBytes - suffixBytes);
	let bytePos = 0;
	let utf16Pos = 0;
	let prefixEnd = 0;
	let suffixStart = content.length;
	let suffixStarted = false;
	for (const ch of content) {
		const charEndBytes = bytePos + Buffer.byteLength(ch, "utf-8");
		if (charEndBytes <= prefixBytes) {
			prefixEnd = utf16Pos + ch.length;
		} else if (!suffixStarted && bytePos >= suffixStartTarget) {
			suffixStart = utf16Pos;
			suffixStarted = true;
		}
		bytePos = charEndBytes;
		utf16Pos += ch.length;
	}
	if (suffixStart < prefixEnd) suffixStart = prefixEnd;
	return [content.slice(0, prefixEnd), content.slice(suffixStart)];
}

export interface GuardianTranscriptCollection {
	entries: GuardianTranscriptEntry[];
	/** Complete call-ID → tool-name map over the whole branch, built before any slicing. */
	toolNamesByCallId: ReadonlyMap<string, string>;
	/** At least one compaction contributed no recoverable (or only unparseable) history. */
	degraded: boolean;
}

/** Section-prefix → role for recovered snapcompact archive text. */
const SNAPCOMPACT_SECTION_ROLES: Record<string, string> = {
	user: "user",
	ai: "assistant",
	think: "thinking",
	call: "tool",
};

const SNAPCOMPACT_SECTION_RE = /^¶(user|think|ai|call):(.*)$/;
const MARKDOWN_SECTION_RE = /^## (user|assistant|developer|system)\s*$/;

interface ArchiveSection {
	role: string;
	text: string;
}

/**
 * Split recovered compaction source text back into role sections. Supports the
 * snapcompact `¶role:` serialization (what `archiveSourceText` actually
 * yields) and `## role` markdown headings for older/merged archives. Returns
 * undefined when no section structure is recognizable.
 */
function parseArchiveSections(text: string): ArchiveSection[] | undefined {
	const sections: ArchiveSection[] = [];
	let currentRole: string | undefined;
	let currentLines: string[] = [];
	let matchedAny = false;
	const flush = () => {
		if (currentRole === undefined) return;
		const body = currentLines.join("\n").trim();
		if (body.length > 0) sections.push({ role: currentRole, text: body });
	};
	for (const line of text.split("\n")) {
		const snap = SNAPCOMPACT_SECTION_RE.exec(line);
		if (snap) {
			matchedAny = true;
			flush();
			currentRole = SNAPCOMPACT_SECTION_ROLES[snap[1]];
			currentLines = [snap[2]];
			continue;
		}
		const heading = MARKDOWN_SECTION_RE.exec(line);
		if (heading) {
			matchedAny = true;
			flush();
			currentRole = heading[1];
			currentLines = [];
			continue;
		}
		if (currentRole === undefined) {
			// Leading unmarked content (e.g. a merged previous summary) becomes
			// its own history section rather than failing the whole parse.
			if (line.trim().length > 0) currentRole = "";
			currentLines = [line];
			continue;
		}
		currentLines.push(line);
	}
	flush();
	if (!matchedAny) return undefined;
	return sections;
}

/**
 * Collect the complete branch into semantic entries, chronologically, before
 * any delta slice. The call-ID map covers the whole branch so a delta tool
 * result can still name a call that precedes the cursor.
 */
export function collectGuardianTranscriptEntries(branch: readonly SessionEntry[]): GuardianTranscriptCollection {
	const entries: GuardianTranscriptEntry[] = [];
	const toolNamesByCallId = new Map<string, string>();
	let degraded = false;

	// Pass 1: complete call-ID → tool-name map. Assistant tool calls are the
	// authoritative source; results fill gaps for orphaned/truncated history.
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") toolNamesByCallId.set(block.id, block.name);
			}
		} else if (message.role === "toolResult" && message.toolName && !toolNamesByCallId.has(message.toolCallId)) {
			toolNamesByCallId.set(message.toolCallId, message.toolName);
		}
	}

	const push = (sourceEntryId: string, kind: GuardianTranscriptEntryKind, role: string, text: string): void => {
		if (!text.trim()) return;
		entries.push({ sourceEntryId, kind, role, text: escapeGuardianBoundaryMarkers(text) });
	};

	// Pass 2: semantic entries. Everything not explicitly allowlisted — custom,
	// hook, skill, status, extension scaffolding, execution echoes, Guardian's
	// own cards — is dropped; prior outcomes re-enter only via the harness
	// ledger, never as transcript evidence.
	for (const entry of branch) {
		if (entry.type === "compaction") {
			const archive = snapcompact.getPreservedArchive(entry.preserveData);
			const archiveText = archive ? snapcompact.archiveSourceText(archive) : undefined;
			if (!archiveText) {
				degraded = true;
				push(entry.id, "history", "history", GUARDIAN_TRANSCRIPT_COMPACTED_MARKER);
				continue;
			}
			const sections = parseArchiveSections(archiveText);
			if (!sections) {
				degraded = true;
				push(entry.id, "history", "history", archiveText);
				continue;
			}
			for (const section of sections) {
				push(entry.id, "history", section.role ? `history ${section.role}` : "history", section.text);
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		switch (message.role) {
			case "user": {
				push(entry.id, "user", "user", contentToText(message.content));
				break;
			}
			case "assistant": {
				let pendingText: string[] = [];
				const flushText = () => {
					if (pendingText.length === 0) return;
					push(entry.id, "assistant", "assistant", pendingText.join("\n"));
					pendingText = [];
				};
				for (const block of message.content) {
					if (block.type === "text") {
						if (block.text.trim()) pendingText.push(block.text);
					} else if (block.type === "toolCall") {
						flushText();
						let args: string;
						try {
							args = JSON.stringify(block.arguments ?? {}) ?? "{}";
						} catch {
							args = "<unserializable arguments>";
						}
						push(entry.id, "tool-call", `tool ${block.name} call`, `[call ${block.id}] ${args}`);
					}
					// thinking/redactedThinking elided, matching every other transcript surface.
				}
				flushText();
				break;
			}
			case "toolResult": {
				const toolName = toolNamesByCallId.get(message.toolCallId) ?? message.toolName;
				const role = toolName ? `tool ${toolName} result` : "tool result";
				const status = message.isError ? "error" : "ok";
				push(
					entry.id,
					"tool-result",
					role,
					`[call ${message.toolCallId}] [${status}] ${contentToText(message.content)}`,
				);
				break;
			}
			default:
				break;
		}
	}

	return { entries, toolNamesByCallId, degraded };
}

/**
 * Digest of the first `count` raw entries: ID, type, and per-entry content
 * digest (the serialized entry, so any hand edit — even ID-preserving —
 * changes it).
 */
function digestBranchPrefix(branch: readonly SessionEntry[], count: number): string {
	const hasher = new Bun.CryptoHasher("sha256");
	for (let index = 0; index < count; index++) {
		const entry = branch[index];
		hasher.update(entry.id);
		hasher.update("\u0000");
		hasher.update(entry.type);
		hasher.update("\u0000");
		hasher.update(new Bun.CryptoHasher("sha256").update(JSON.stringify(entry)).digest("hex"));
		hasher.update("\u0000");
	}
	return hasher.digest("hex");
}

interface RenderedSelection {
	text: string;
	truncated: boolean;
	omittedEntries: number;
}

/**
 * Codex's selection, verbatim (`guardian/prompt.rs:307-409`): per-entry caps
 * first, then first/latest user anchors, other user turns newest-first inside
 * the message budget, then non-user entries newest-first inside their own
 * budgets up to the recent-entry limit — rendered back chronologically with
 * absolute one-based numbering.
 */
function renderGuardianTranscriptEntries(
	entries: readonly GuardianTranscriptEntry[],
	entryNumberOffset: number,
	emptyPlaceholder: string,
): RenderedSelection {
	if (entries.length === 0) return { text: emptyPlaceholder, truncated: false, omittedEntries: 0 };

	const rendered = entries.map((entry, index) => {
		const isTool = entry.kind === "tool-call" || entry.kind === "tool-result";
		const cap = isTool ? GUARDIAN_MAX_TOOL_ENTRY_TOKENS : GUARDIAN_MAX_MESSAGE_ENTRY_TOKENS;
		const { text, truncated } = guardianTruncateText(entry.text, cap);
		const line = `[${index + entryNumberOffset + 1}] ${entry.role}: ${text}`;
		return { line, tokens: countTokens(line), truncated, isTool, isUser: entry.kind === "user" };
	});

	const included = new Array<boolean>(entries.length).fill(false);
	let messageTokens = 0;
	let toolTokens = 0;

	const userIndices: number[] = [];
	for (let index = 0; index < rendered.length; index++) {
		if (rendered[index].isUser) userIndices.push(index);
	}

	if (userIndices.length > 0) {
		const firstUserIndex = userIndices[0];
		included[firstUserIndex] = true;
		messageTokens += rendered[firstUserIndex].tokens;

		const lastUserIndex = userIndices[userIndices.length - 1];
		if (
			!included[lastUserIndex] &&
			messageTokens + rendered[lastUserIndex].tokens <= GUARDIAN_MAX_MESSAGE_TRANSCRIPT_TOKENS
		) {
			included[lastUserIndex] = true;
			messageTokens += rendered[lastUserIndex].tokens;
		}
	}

	for (let position = userIndices.length - 1; position >= 0; position--) {
		const index = userIndices[position];
		if (included[index]) continue;
		if (messageTokens + rendered[index].tokens > GUARDIAN_MAX_MESSAGE_TRANSCRIPT_TOKENS) continue;
		included[index] = true;
		messageTokens += rendered[index].tokens;
	}

	let retainedNonUserEntries = 0;
	for (let index = entries.length - 1; index >= 0; index--) {
		const item = rendered[index];
		if (item.isUser || retainedNonUserEntries >= GUARDIAN_RECENT_ENTRY_LIMIT) continue;
		const withinBudget = item.isTool
			? toolTokens + item.tokens <= GUARDIAN_MAX_TOOL_TRANSCRIPT_TOKENS
			: messageTokens + item.tokens <= GUARDIAN_MAX_MESSAGE_TRANSCRIPT_TOKENS;
		if (!withinBudget) continue;
		included[index] = true;
		retainedNonUserEntries++;
		if (item.isTool) toolTokens += item.tokens;
		else messageTokens += item.tokens;
	}

	const lines: string[] = [];
	let truncated = false;
	let omittedEntries = 0;
	for (let index = 0; index < rendered.length; index++) {
		if (!included[index]) {
			omittedEntries++;
			continue;
		}
		lines.push(rendered[index].line);
		if (rendered[index].truncated) truncated = true;
	}
	return { text: lines.join("\n\n"), truncated, omittedEntries };
}

/**
 * Build the bounded transcript for one review.
 *
 * Without a cursor this is a `full` prompt. With a cursor, the complete
 * semantic sequence and call-ID map are still collected first; only if the raw
 * prefix digest still matches is the sequence sliced into a `delta` with
 * absolute numbering preserved. Any mismatch renders the full branch again as
 * `resync` — never a guessed delta.
 */
export function buildGuardianTranscript(
	sessionManager: ReadonlySessionManager,
	options?: GuardianTranscriptOptions,
): GuardianTranscript {
	const branch = sessionManager.getBranch();
	const { entries, degraded } = collectGuardianTranscriptEntries(branch);
	const cursor: GuardianTranscriptCursor = {
		rawEntryCount: branch.length,
		branchPrefixDigest: digestBranchPrefix(branch, branch.length),
		transcriptEntryCount: entries.length,
	};

	let mode: GuardianTranscriptMode = "full";
	let offset = 0;
	const requested = options?.cursor;
	if (requested) {
		const valid =
			requested.rawEntryCount >= 0 &&
			requested.rawEntryCount <= branch.length &&
			requested.transcriptEntryCount <= entries.length &&
			digestBranchPrefix(branch, requested.rawEntryCount) === requested.branchPrefixDigest;
		if (valid) {
			mode = "delta";
			offset = requested.transcriptEntryCount;
		} else {
			mode = "resync";
		}
	}

	const placeholder =
		mode === "delta" ? GUARDIAN_TRANSCRIPT_EMPTY_DELTA_PLACEHOLDER : GUARDIAN_TRANSCRIPT_EMPTY_PLACEHOLDER;
	const selection = renderGuardianTranscriptEntries(entries.slice(offset), offset, placeholder);

	return {
		text: selection.text,
		mode,
		cursor,
		truncated: selection.truncated,
		degraded,
		omittedEntries: selection.omittedEntries,
	};
}
