/**
 * Shared helpers for `/guardian` and `/auto-review` (TUI selector + ACP text
 * dispatch). Pure formatting/parsing lives here so the strings text/ACP mode
 * prints and the values the TUI dispatch branches on can never drift from
 * each other.
 */
import {
	GUARDIAN_MODE_OPTIONS,
	GUARDIAN_MODE_VALUES,
	GUARDIAN_SUBAGENTS_OPTIONS,
	GUARDIAN_SUBAGENTS_VALUES,
	type GuardianMode,
	type GuardianSubagentsMode,
} from "../../config/settings-schema";
import type { GuardianDeniedAction } from "../../guardian/types";

/** Narrow a lowercased `/guardian` verb to a valid `guardian.mode` value. */
export function isGuardianMode(value: string): value is GuardianMode {
	return (GUARDIAN_MODE_VALUES as readonly string[]).includes(value);
}

/** `label — description` for a mode, read from the settings schema so status output and the `/settings` submenu never say different things. */
export function formatGuardianModeStatus(mode: GuardianMode): string {
	const option = GUARDIAN_MODE_OPTIONS.find(candidate => candidate.value === mode);
	return option ? `Guardian approvals: ${option.label} — ${option.description}` : `Guardian approvals: ${mode}`;
}

/** Narrow a lowercased `/guardian subagents` verb to a valid `guardian.subagents` value. */
export function isGuardianSubagentsMode(value: string): value is GuardianSubagentsMode {
	return (GUARDIAN_SUBAGENTS_VALUES as readonly string[]).includes(value);
}

/** `label — description` for a subagents mode, read from the settings schema so status output and the `/settings` submenu never say different things. */
export function formatGuardianSubagentsStatus(mode: GuardianSubagentsMode): string {
	const option = GUARDIAN_SUBAGENTS_OPTIONS.find(candidate => candidate.value === mode);
	return option
		? `Guardian approvals for subagents: ${option.label} — ${option.description}`
		: `Guardian approvals for subagents: ${mode}`;
}

/**
 * Text/ACP listing for `/auto-review` with no id: every reachable denial
 * (already capped and ordered newest-first by
 * `AgentSession.listRecentGuardianDenials`), with the id needed to select
 * one.
 */
export function formatGuardianDenialList(denials: readonly GuardianDeniedAction[]): string {
	if (denials.length === 0) return "No reachable guardian denials on this branch.";
	const lines = ["Recent guardian denials (newest first):"];
	for (const denial of denials) {
		lines.push(`- ${denial.reviewId}: ${denial.toolName} — ${denial.actionSummary}`);
		lines.push(`  risk: ${denial.risk} · authorization: ${denial.userAuthorization} · ${denial.rationale}`);
	}
	lines.push("", "Re-review one with `/auto-review <id>`.");
	return lines.join("\n");
}

/** Minimal session surface `/auto-review` needs — kept narrow instead of importing `AgentSession` into this pure helper module. */
export interface GuardianAppealSession {
	approveGuardianDenial(reviewId: string): Promise<boolean>;
}

/**
 * Report the outcome of `AgentSession.approveGuardianDenial` in operator
 * language. Never throws: a stale id, a non-denial id, an id on another
 * branch, or a rejected promise all become one safe error message instead of
 * an uncaught exception.
 */
export async function reportGuardianDenialSelection(
	session: GuardianAppealSession,
	reviewId: string,
	output: (text: string) => Promise<void> | void,
): Promise<void> {
	let approved: boolean;
	try {
		approved = await session.approveGuardianDenial(reviewId);
	} catch (error) {
		await output(`Could not re-review denial ${reviewId}: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	await output(
		approved
			? `Selected denial ${reviewId} for one elevated re-review; the agent's next matching attempt is authorized once.`
			: `No reachable denial matches "${reviewId}". It may be stale, not a denial, or on a different branch — run /auto-review to list current denials.`,
	);
}
