/**
 * Shared helpers for `/guardian` and `/auto-review` (TUI selector + ACP text
 * dispatch). Pure formatting/parsing lives here so the strings text/ACP mode
 * prints and the values the TUI dispatch branches on can never drift from
 * each other.
 */
import {
	GUARDIAN_SUBAGENTS_VALUES,
	type GuardianSubagentsMode,
	ROOT_APPROVAL_MODE_OPTIONS,
} from "../../config/settings-schema";
import type { GuardianPosture } from "../../guardian/posture";
import type { GuardianDeniedAction } from "../../guardian/types";
import { APPROVAL_MODE_VALUES, type ApprovalMode } from "../../tools/approval";

/** Narrow a lowercased `/guardian` verb to a root approval-mode value. */
export function isRootApprovalMode(value: string): value is ApprovalMode {
	return (APPROVAL_MODE_VALUES as readonly string[]).includes(value);
}

/** `label — description` from the unified root approval selector. */
export function formatRootApprovalModeStatus(mode: ApprovalMode): string {
	const option = ROOT_APPROVAL_MODE_OPTIONS.find(candidate => candidate.value === mode);
	return option ? `Approval mode: ${option.label} — ${option.description}` : `Approval mode: ${mode}`;
}

/** Retain the former `ask` spelling for one release as an approval-mode alias. */
export function resolveRootApprovalModeAlias(value: string): ApprovalMode | undefined {
	return value === "ask" ? "always-ask" : isRootApprovalMode(value) ? value : undefined;
}

/** Narrow a lowercased `/guardian subagents` verb to a valid `guardian.subagents` value. */
export function isGuardianSubagentsMode(value: string): value is GuardianSubagentsMode {
	return (GUARDIAN_SUBAGENTS_VALUES as readonly string[]).includes(value);
}

/** The operating reviewer state rendered by every `/guardian` status surface. */
export function formatGuardianStateLine(posture: GuardianPosture): string {
	return `Guardian: ${posture.reviewer === "always" ? "on" : posture.reviewer}`;
}

/** Reviewer model provenance and catalog availability. */
export function formatGuardianReviewerLine(posture: GuardianPosture): string {
	const { reviewerModel } = posture;
	return `Reviewer model: ${reviewerModel.selector} (${reviewerModel.explicit ? "explicit" : "default"} · ${
		reviewerModel.available ? "available" : "UNAVAILABLE"
	}${reviewerModel.viaFallback ? " · via fallback" : ""})`;
}

/** Stored approval mode plus the effective mode on this particular surface. */
export function formatGuardianApprovalModeLine(posture: GuardianPosture): string {
	const line = `Approval mode: ${posture.storedMode} (effective: ${posture.effectiveMode})`;
	return posture.activeForSurface
		? `${line} (overridden while Guardian is on — reads auto, write/exec reviewed)`
		: line;
}

/** Raw and spawn-time-resolved Guardian policy for future children. */
export function formatGuardianSubagentsLine(posture: GuardianPosture): string {
	return `Subagents: ${posture.subagents} → ${posture.subagentsResolved} (applies to children spawned from now on)`;
}

/** Full diagnostic posture block for `/guardian status` and state changes. */
export function formatGuardianStatus(posture: GuardianPosture): string {
	return [
		formatGuardianStateLine(posture),
		formatGuardianApprovalModeLine(posture),
		formatGuardianSubagentsLine(posture),
		formatGuardianReviewerLine(posture),
	].join("\n");
}

/** Legacy root-mode changes remain stored while this surface is reviewer-intercepted. */
export function formatGuardianShadowedModeNotice(): string {
	return "stored; no effect while Guardian is on; governs when Guardian is off.";
}

/** The stored root approval mode becomes authoritative as soon as Guardian is off. */
export function formatGuardianOffStatus(posture: GuardianPosture): string {
	const detail =
		posture.storedMode === "yolo"
			? "no prompts"
			: posture.storedMode === "write"
				? "prompts for exec"
				: "prompts for write/exec";
	return `Guardian: off — approval mode ${posture.storedMode} now governs (${detail}).`;
}

/** Confirmation after a session-scoped reviewer model change. */
export function formatGuardianReviewerModelSet(posture: GuardianPosture): string {
	return `Guardian reviewer model set. ${formatGuardianReviewerLine(posture)}`;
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
