/**
 * Computed Guardian posture: the single source every surface renders from —
 * `/guardian status`, the status line segment, and the welcome banner — so
 * they can never disagree about what is guarding what.
 *
 * Pure function of live settings + the model catalog. No network, no session
 * state; cheap enough to call per render.
 */
import {
	type GuardianReviewerMode,
	type GuardianSubagentsMode,
	type ResolvedGuardianSubagentsMode,
	resolveGuardianSubagentsMode,
} from "../config/settings-schema";
import type { ApprovalMode } from "../tools/approval";
import { GUARDIAN_DEFAULT_MODEL, resolveGuardianReviewer } from "./gate";
import type { GuardianGateDeps } from "./types";

export interface GuardianPosture {
	/** Raw `guardian.reviewer` setting. */
	reviewer: GuardianReviewerMode;
	/** Whether the reviewer intercepts escalations on THIS surface right now. */
	activeForSurface: boolean;
	/** Stored `tools.approvalMode` (never rewritten by Guardian). */
	storedMode: ApprovalMode;
	/**
	 * Escalation shape actually in force on this surface: the stored mode,
	 * lifted from `yolo` to `always-ask` while the reviewer is active so
	 * `yolo + Guardian on` is never a silent no-op. Mirrors the wrapper's
	 * floor exactly.
	 */
	effectiveMode: ApprovalMode;
	/** Raw `guardian.subagents` setting. */
	subagents: GuardianSubagentsMode;
	/** What children spawned right now would actually get. */
	subagentsResolved: ResolvedGuardianSubagentsMode;
	/** Reviewer model resolution. */
	reviewerModel: {
		/** `provider/id` when resolved; otherwise the selector that failed. */
		selector: string;
		/** Whether the selector resolved against the current catalog. */
		available: boolean;
		/** True when the selector came from `modelRoles.guardian`. */
		explicit: boolean;
		/** True when a retry fallback chain supplied the resolved model. */
		viaFallback: boolean;
	};
}

export function getGuardianPosture(
	settings: GuardianGateDeps["settings"],
	modelRegistry: GuardianGateDeps["modelRegistry"],
	hasUI: boolean,
): GuardianPosture {
	const reviewer = settings.get("guardian.reviewer");
	const activeForSurface = reviewer === "always" || (reviewer === "headless" && !hasUI);
	const storedMode = settings.get("tools.approvalMode");
	const effectiveMode: ApprovalMode = activeForSurface && storedMode === "yolo" ? "always-ask" : storedMode;
	const subagents = settings.get("guardian.subagents");
	const subagentsResolved = resolveGuardianSubagentsMode(subagents, reviewer !== "off");
	const explicitRole = settings.getModelRole("guardian");
	const resolution = resolveGuardianReviewer(settings, modelRegistry);
	const primarySelector = explicitRole ?? GUARDIAN_DEFAULT_MODEL;
	return {
		reviewer,
		activeForSurface,
		storedMode,
		effectiveMode,
		subagents,
		subagentsResolved,
		reviewerModel: {
			selector: resolution.selector,
			available: resolution.model !== undefined,
			explicit: explicitRole !== undefined,
			viaFallback:
				resolution.model !== undefined &&
				resolution.selector !== primarySelector &&
				!primarySelector.includes("*"),
		},
	};
}
