/**
 * Bounded markdown evidence for one guardian review.
 *
 * The reviewer has no tools, so the transcript *is* the evidence. It is a
 * markdown rendering of the active branch — no images, hence no reviewer vision
 * invariant — bounded newest-first at whole-message boundaries, with explicit
 * markers wherever history is missing. The policy's Evidence Handling section
 * tells the model to treat omission markers as omitted data rather than as
 * absence of risk, so an honest marker is worth more than a longer prompt.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { formatSessionHistoryMarkdown } from "../session/session-history-format";
import type { ReadonlySessionManager } from "../session/session-manager";
import { GUARDIAN_CUSTOM_TYPE_PREFIX } from "./types";

/**
 * Character budget for the whole transcript. Codex bounds its transcript in
 * tokens per section (`guardian/mod.rs:53-58`); omp has no tokenizer on this
 * path and a single char budget is the honest equivalent — ~8k tokens, well
 * inside the reviewer's window alongside the 13 KB policy.
 */
export const GUARDIAN_TRANSCRIPT_BUDGET_CHARS = 32_000;

/** Prepended when the budget cut older messages. */
export const GUARDIAN_TRANSCRIPT_TRUNCATED_MARKER = "[transcript truncated — earlier history not shown]";

/** Stands in for a compaction whose preserved archive is unavailable or too large. */
export const GUARDIAN_TRANSCRIPT_COMPACTED_MARKER =
	"[history compacted here — earlier context unavailable to this review]";

export interface GuardianTranscript {
	text: string;
	/** The budget dropped whole messages off the front. */
	truncated: boolean;
	/** At least one compaction contributed a gap marker instead of its archive. */
	degraded: boolean;
}

type TranscriptBlock = { kind: "message"; text: string } | { kind: "compaction"; archiveText: string | undefined };

/** A guardian card must never be read back as evidence by a later guardian review. */
function isGuardianAuthoredMessage(message: AgentMessage): boolean {
	if (message.role !== "custom" && message.role !== "hookMessage") return false;
	return message.customType.startsWith(GUARDIAN_CUSTOM_TYPE_PREFIX);
}

/**
 * Render the active branch as bounded markdown evidence.
 *
 * Messages are rendered individually but share one tool-result index and one
 * consumed set — the same chunked-render contract the advisor uses — so a
 * `toolCall`/`toolResult` pair still collapses to a single line and a result
 * never reappears as an orphan.
 */
export function buildGuardianTranscript(sessionManager: ReadonlySessionManager): GuardianTranscript {
	const blocks: TranscriptBlock[] = [];
	const messages: AgentMessage[] = [];
	const pendingMessageIndexes: number[] = [];

	for (const entry of sessionManager.getBranch()) {
		if (entry.type === "compaction") {
			const archive = snapcompact.getPreservedArchive(entry.preserveData);
			blocks.push({ kind: "compaction", archiveText: archive ? snapcompact.archiveSourceText(archive) : undefined });
			continue;
		}
		if (entry.type !== "message") continue;
		if (isGuardianAuthoredMessage(entry.message)) continue;
		pendingMessageIndexes.push(blocks.length);
		blocks.push({ kind: "message", text: "" });
		messages.push(entry.message);
	}

	const toolResultIndex = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role === "toolResult") toolResultIndex.set(message.toolCallId, message);
	}
	const consumedToolCallIds = new Set<string>();
	for (const [position, blockIndex] of pendingMessageIndexes.entries()) {
		const block = blocks[blockIndex];
		if (block.kind !== "message") continue;
		block.text = formatSessionHistoryMarkdown([messages[position]], {
			toolResultIndex,
			consumedToolCallIds,
		}).trim();
	}

	// Newest-first so the action under review keeps its immediate context; the
	// budget is spent on what the escalation actually followed from.
	const kept: string[] = [];
	let used = 0;
	let truncated = false;
	let degraded = false;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const block = blocks[i];
		let text: string;
		if (block.kind === "compaction") {
			const archiveText = block.archiveText;
			if (archiveText && used + archiveText.length <= GUARDIAN_TRANSCRIPT_BUDGET_CHARS) {
				text = archiveText;
			} else {
				text = GUARDIAN_TRANSCRIPT_COMPACTED_MARKER;
				degraded = true;
			}
		} else {
			if (!block.text) continue;
			text = block.text;
		}
		const separatorLength = kept.length > 0 ? 2 : 0;
		if (used + separatorLength + text.length > GUARDIAN_TRANSCRIPT_BUDGET_CHARS) {
			truncated = true;
			break;
		}
		used += separatorLength + text.length;
		kept.push(text);
	}
	if (truncated) {
		const markerCost = GUARDIAN_TRANSCRIPT_TRUNCATED_MARKER.length;
		while (kept.length > 0 && markerCost + 2 + used > GUARDIAN_TRANSCRIPT_BUDGET_CHARS) {
			const removed = kept.pop();
			if (removed) used -= removed.length + (kept.length > 0 ? 2 : 0);
		}
	}
	kept.reverse();
	if (truncated) kept.unshift(GUARDIAN_TRANSCRIPT_TRUNCATED_MARKER);

	return { text: kept.join("\n\n"), truncated, degraded };
}
