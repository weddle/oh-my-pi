import type { AgentToolContext, ToolCallContext, ToolTier } from "@oh-my-pi/pi-agent-core";
import type { CustomToolContext } from "../extensibility/custom-tools/types";
import type { ExtensionUIContext } from "../extensibility/extensions/types";
import type { GuardianGate } from "../guardian/gate";
import type { ApprovalMode } from "./approval";

/** Bounded, process-local ledger of descendant calls covered by a root grant. */
export interface ToolApprovalCoverage {
	coveredCallIds: Set<string>;
	overflowCount: number;
}

/** Trusted authority for one in-flight root action tree. Never serialize or expose to a model. */
export interface ToolApprovalGrant {
	rootToolCallId: string;
	parentToolCallId: string;
	maxTier: ToolTier;
	approvalMode: ApprovalMode;
	source: "mode" | "tool-policy" | "user-policy" | "human" | "guardian" | "inherited";
	coverage: ToolApprovalCoverage;
}

declare module "@oh-my-pi/pi-agent-core" {
	interface AgentToolContext extends CustomToolContext {
		ui?: ExtensionUIContext;
		hasUI?: boolean;
		toolNames?: string[];
		toolCall?: ToolCallContext;
		/** Set on `xd://` device dispatches: the write tool's outer approval gate
		 *  already resolved this call at the mounted tool's tier, so the inner
		 *  wrapper must not re-prompt for the same action (explicit per-tool
		 *  policies and overrides still apply). */
		xdevApproved?: boolean;
		/** Reports the approval tier resolved after an extension rewrites an
		 *  xd:// device call, so dispatch metadata describes the input that ran. */
		xdevTierResolved?(tier: "read" | "write" | "exec"): void;
		/** Model reviewer for an escalated action when live settings enable it. */
		guardian?: GuardianGate;
		/** Trusted process-local authority for descendants of one approved root action. */
		approvalGrant?: ToolApprovalGrant;
		/** Set only after an interactive prompt approves provider computer safety checks. */
		providerSafetyApproved?: boolean;
	}
}

/**
 * Derive the trusted context for a nested tool dispatch.
 *
 * Provider-native call metadata and a provider-safety acknowledgement authorize
 * only the outer call. Nested bridges must supply their own call metadata when
 * they genuinely have it.
 */
export function deriveChildToolContext(parent: AgentToolContext | undefined): AgentToolContext {
	if (!parent) {
		throw new Error("Nested tool dispatch requires a trusted parent context");
	}
	const child = { ...parent };
	delete child.toolCall;
	delete child.providerSafetyApproved;
	return child;
}

type ToolContextBase = CustomToolContext & { guardian: GuardianGate };

export class ToolContextStore {
	#uiContext: ExtensionUIContext | undefined;
	#hasUI = false;
	#toolNames: string[] = [];

	constructor(private readonly getBaseContext: () => ToolContextBase) {}

	getContext(toolCall?: ToolCallContext): AgentToolContext {
		return {
			...this.getBaseContext(),
			ui: this.#uiContext,
			hasUI: this.#hasUI,
			toolNames: this.#toolNames,
			toolCall,
		};
	}

	setUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#uiContext = uiContext;
		this.#hasUI = hasUI;
	}

	setToolNames(names: string[]): void {
		this.#toolNames = names;
	}
}
