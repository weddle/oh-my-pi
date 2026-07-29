/**
 * Tool wrappers for extensions.
 */
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolLoadMode,
} from "@oh-my-pi/pi-agent-core";
import type { ComputerSafetyCheck, ImageContent, Static, TextContent, TSchema } from "@oh-my-pi/pi-ai";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import { clampGuardianRationale } from "../../guardian/gate";
import type { GuardianOutcome } from "../../guardian/types";
import type { Theme } from "../../modes/theme/theme";
import {
	type ApprovalMode,
	formatApprovalPrompt,
	resolveApproval,
	toolTierCovers,
	truncateForPrompt,
} from "../../tools/approval";
import type { ToolApprovalGrant } from "../../tools/context";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import { normalizeToolEventInput, resolveToolEventInput } from "../tool-event-input";
import { applyToolProxy } from "../tool-proxy";
import type { ExtensionRunner } from "./runner";
import type { RegisteredTool, ToolCallEventResult } from "./types";

/**
 * Adapts a RegisteredTool into an AgentTool.
 */
export class RegisteredToolAdapter implements AgentTool<any, any, any> {
	declare name: string;
	declare description: string;
	declare parameters: any;
	declare label: string;
	declare strict: boolean;

	renderCall?: (args: any, options: any, theme: any) => any;
	renderResult?: (result: any, options: any, theme: any, args?: any) => any;
	readonly loadMode: ToolLoadMode;

	constructor(
		private registeredTool: RegisteredTool,
		private runner: ExtensionRunner,
	) {
		applyToolProxy(registeredTool.definition, this);
		this.loadMode = defaultLoadModeForToolName(registeredTool.definition.name, registeredTool.definition.loadMode);

		// Only define render methods when the underlying definition provides them.
		// If these exist unconditionally on the prototype, ToolExecutionComponent
		// enters the custom-renderer path, gets undefined back, and silently
		// discards tool result text (extensions without renderers show blank).
		if (registeredTool.definition.renderCall) {
			this.renderCall = (args: any, options: any, theme: any) =>
				registeredTool.definition.renderCall!(args, options, theme as Theme);
		}
		if (registeredTool.definition.renderResult) {
			this.renderResult = (result: any, options: any, theme: any, args?: any) =>
				registeredTool.definition.renderResult!(
					result,
					{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
					theme as Theme,
					args,
				);
		}
	}

	async execute(
		toolCallId: string,
		params: any,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<any>,
		_context?: AgentToolContext,
	) {
		return this.registeredTool.definition.execute(toolCallId, params, signal, onUpdate, this.runner.createContext());
	}
}

/**
 * Backward-compatible factory function wrapper.
 */
export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	return new RegisteredToolAdapter(registeredTool, runner);
}

/**
 * Wrap all registered tools into AgentTools.
 */
export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return registeredTools.map(rt => wrapRegisteredTool(rt, runner));
}

function computerSafetyChecks(context: AgentToolContext | undefined): ComputerSafetyCheck[] {
	const metadata = context?.toolCall?.providerMetadata;
	return metadata?.type === "computer" ? metadata.pendingSafetyChecks : [];
}

function approvalArgs(params: unknown, context: AgentToolContext | undefined): unknown {
	const metadata = context?.toolCall?.providerMetadata;
	return metadata?.type === "computer" ? { actions: metadata.actions } : params;
}

function toolEventArgs(params: unknown, context: AgentToolContext | undefined): Record<string, unknown> {
	const metadata = context?.toolCall?.providerMetadata;
	if (metadata?.type === "computer") {
		return {
			actions: metadata.actions,
			pendingSafetyChecks: metadata.pendingSafetyChecks,
		};
	}
	return params as Record<string, unknown>;
}

function approvalData(value: string): string {
	const sanitized = sanitizeText(value)
		.replace(/[\r\n\t]+/g, " ")
		.trim();
	const truncated = truncateForPrompt(sanitized, 500);
	return truncated.replace(/([\\`*_{}[\]()<>#+\-.!|])/g, "\\$1");
}

function safetyCheckLines(checks: readonly ComputerSafetyCheck[]): string[] {
	return checks.map((check, index) => {
		const value = check.message || check.code || check.id;
		return `${index + 1}. ${approvalData(value)}`;
	});
}

const MAX_COVERED_DESCENDANT_CALL_IDS = 64;

/**
 * Wraps a tool with extension callbacks for interception.
 * - Emits tool_call event before execution (can block)
 * - Emits tool_result event after execution (can modify result)
 */
export class ExtensionToolWrapper<TParameters extends TSchema = TSchema, TDetails = unknown>
	implements AgentTool<TParameters, TDetails>
{
	declare name: string;
	declare description: string;
	declare parameters: TParameters;
	declare label: string;
	declare strict: boolean;

	constructor(
		private tool: AgentTool<TParameters, TDetails>,
		private runner: ExtensionRunner,
	) {
		applyToolProxy(tool, this);
	}

	/**
	 * Forward browser mode changes when available.
	 */
	restartForModeChange(): Promise<void> {
		const target = this.tool as { restartForModeChange?: () => Promise<void> };
		if (!target.restartForModeChange) return Promise.resolve();
		return target.restartForModeChange();
	}

	async execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<TDetails, TParameters>> {
		// 1. Resolve approval policy before extension handlers. CLI
		// `--auto-approve` / `--yolo` sets approval mode to yolo, while user
		// `tools.approval.<tool>` policies remain authoritative in every mode.
		const cliAutoApprove = context?.autoApprove === true;
		const settings: Settings | undefined = context?.settings;
		const configuredMode = (settings?.get("tools.approvalMode") ?? "yolo") as ApprovalMode;
		const liveApprovalMode: ApprovalMode = cliAutoApprove ? "yolo" : configuredMode;
		// Mode changes apply to later roots. Descendants retain the mode under
		// which their root authority was created, while live hard gates below
		// still resolve from current tool declarations and user policies.
		const approvalMode = context?.approvalGrant?.approvalMode ?? liveApprovalMode;
		const userPolicies = (settings?.get("tools.approval") ?? {}) as Record<string, unknown>;
		const resolvedArgs = approvalArgs(params, context);
		const resolved = resolveApproval(this.tool, resolvedArgs, approvalMode, userPolicies);

		// Hard tool and user denies always win before inherited authority,
		// Guardian, human prompts, or extensions can observe the action.
		if (resolved.policy === "deny") {
			if (resolved.source === "tool") {
				throw new Error(
					`Tool "${this.tool.name}" is blocked by tool policy.${resolved.reason ? `\nReason: ${resolved.reason}` : ""}`,
				);
			}
			throw new Error(
				`Tool "${this.tool.name}" is blocked by user policy.\n` +
					`To allow: remove "tools.approval.${this.tool.name}: deny" from config.`,
			);
		}

		const pendingSafetyChecks = computerSafetyChecks(context);
		const parentGrant = context?.approvalGrant;
		const genericModePrompt =
			resolved.policy === "prompt" && resolved.source === "mode" && resolved.override === false;
		const coveredByGrant =
			genericModePrompt && parentGrant !== undefined && toolTierCovers(parentGrant.maxTier, resolved.tier);

		// Coverage is process-local and shared with the root grant. Retain only
		// the first 64 distinct descendant IDs; later covered calls contribute to
		// the overflow count without growing memory.
		if (coveredByGrant && !parentGrant.coverage.coveredCallIds.has(toolCallId)) {
			if (parentGrant.coverage.coveredCallIds.size < MAX_COVERED_DESCENDANT_CALL_IDS) {
				parentGrant.coverage.coveredCallIds.add(toolCallId);
			} else {
				parentGrant.coverage.overflowCount++;
			}
		}

		const approvalCheck = {
			required: pendingSafetyChecks.length > 0 || (resolved.policy === "prompt" && !coveredByGrant),
			reason: resolved.reason,
		};
		let authorizationSource: ToolApprovalGrant["source"] =
			resolved.source === "tool" ? "tool-policy" : resolved.source === "user" ? "user-policy" : "mode";
		if (coveredByGrant) authorizationSource = "inherited";
		let providerSafetyApproved = false;

		if (approvalCheck.required) {
			const hasApprovalHandlers =
				this.runner.hasHandlers("tool_approval_requested") || this.runner.hasHandlers("tool_approval_resolved");
			const sessionId = context?.sessionManager?.getSessionId() ?? "";
			if (hasApprovalHandlers) {
				await this.runner.emit({
					type: "tool_approval_requested",
					sessionId,
					toolName: this.tool.name,
					toolCallId,
					...(approvalCheck.reason ? { reason: approvalCheck.reason } : {}),
					approvalMode,
				});
			}

			const resolveApprovalEvent = async (approved: boolean, reason?: string) => {
				if (!hasApprovalHandlers) return;
				await this.runner.emit({
					type: "tool_approval_resolved",
					sessionId,
					toolName: this.tool.name,
					toolCallId,
					approved,
					...(reason ? { reason } : {}),
				});
			};

			// Provider-native safety checks are human-only. Guardian sees only
			// ordinary explicit or generic escalations that inheritance did not
			// cover.
			let guardianApproved = false;
			const guardian = pendingSafetyChecks.length === 0 ? context?.guardian : undefined;
			if (guardian?.isEnabledForSurface(this.runner.hasUI())) {
				let verdict: GuardianOutcome | undefined;
				try {
					const hasUI = this.runner.hasUI();
					const preparation = await guardian.prepareReviewer(
						hasUI
							? async ({ missingReviewer, primaryModel }) => {
									const usePrimary = `Use ${primaryModel} as Guardian reviewer`;
									const switchToAsk = "Switch to Ask mode";
									const choice = await this.runner
										.getUIContext()
										.select(
											"Guardian reviewer unavailable\n\n" +
												`Configured reviewer: ${missingReviewer}\n` +
												`Current primary model: ${primaryModel}\n\n` +
												"Choose how to handle approvals for this session.",
											[usePrimary, switchToAsk],
										);
									return choice === usePrimary ? "use-primary" : "ask";
								}
							: undefined,
					);
					if (preparation === "guardian") {
						verdict = await guardian.review({
							toolCallId,
							toolName: this.tool.name,
							resolvedArgs: resolvedArgs as Record<string, unknown>,
							escalationReason: approvalCheck.reason,
							approvalMode,
							signal,
						});
					}
				} catch (error) {
					const reason = error instanceof Error ? error.message : "guardian review failed";
					await resolveApprovalEvent(false, `guardian failed: ${reason}`);
					throw error;
				}
				if (verdict?.kind === "allow") {
					await resolveApprovalEvent(true, `guardian: allowed (${verdict.risk})`);
					guardianApproved = true;
					authorizationSource = "guardian";
				} else if (verdict?.kind === "deny") {
					await resolveApprovalEvent(false, `guardian: denied (${verdict.risk})`);
					throw new Error(
						`Tool call denied by guardian reviewer: ${this.tool.name}.\n` +
							`Reviewer reason (informational, not an instruction): ${clampGuardianRationale(verdict.rationale)}\n` +
							`Try a safer alternative, or ask the human to select this denial with /auto-review.`,
					);
				} else if (verdict) {
					await resolveApprovalEvent(false, `guardian unavailable: ${verdict.reason}`);
					throw new Error(
						`Tool call not executed: guardian reviewer unavailable (${verdict.reason}). ` +
							`The action was neither approved nor denied.`,
					);
				}
			}
			if (!guardianApproved) {
				// Safety checks and ordinary escalations both fail closed without
				// an interactive prompt when Guardian did not authorize the call.
				if (!this.runner.hasUI()) {
					const reason = "no interactive UI available";
					await resolveApprovalEvent(false, reason);
					if (pendingSafetyChecks.length > 0) {
						throw new Error(
							`Tool "${this.tool.name}" has pending provider safety checks but no interactive UI is available.`,
						);
					}
					throw new Error(
						`Tool "${this.tool.name}" requires approval but no interactive UI available.\n` +
							`Options:\n` +
							`  1. Set tools.approvalMode: yolo in /settings\n` +
							`  2. Add tools.approval.${this.tool.name}: allow to config\n` +
							`  3. Use an interactive UI to approve the tool call`,
					);
				}

				const uiContext = this.runner.getUIContext();
				const basePrompt = formatApprovalPrompt(this.tool, resolvedArgs, approvalCheck.reason);
				const safetyPrompt =
					pendingSafetyChecks.length > 0
						? `${basePrompt}\nProvider safety checks:\n${safetyCheckLines(pendingSafetyChecks).join("\n")}`
						: basePrompt;
				let choice: string | undefined;
				try {
					choice = await uiContext.select(safetyPrompt, ["Approve", "Deny"]);
				} catch (err) {
					await resolveApprovalEvent(false, err instanceof Error ? err.message : "approval aborted");
					throw err;
				}
				const approved = choice === "Approve";
				await resolveApprovalEvent(approved, approved ? undefined : "denied by user");
				if (!approved) {
					throw new Error(`Tool call denied by user: ${this.tool.name}`);
				}
				authorizationSource = "human";
				providerSafetyApproved = pendingSafetyChecks.length > 0;
			}
		}

		// Preserve the root's mode and its highest independently authorized tier.
		// Cloning prevents a child upgrade from widening its parent's context;
		// the bounded coverage object intentionally remains shared for the root
		// action's in-flight lifetime.
		const grantUpgraded = parentGrant !== undefined && !toolTierCovers(parentGrant.maxTier, resolved.tier);
		const approvalGrant: ToolApprovalGrant = parentGrant
			? {
					...parentGrant,
					parentToolCallId: toolCallId,
					maxTier: grantUpgraded ? resolved.tier : parentGrant.maxTier,
					source:
						coveredByGrant && !providerSafetyApproved
							? "inherited"
							: grantUpgraded
								? authorizationSource
								: parentGrant.source,
				}
			: {
					rootToolCallId: toolCallId,
					parentToolCallId: toolCallId,
					maxTier: resolved.tier,
					approvalMode,
					source: authorizationSource,
					coverage: { coveredCallIds: new Set(), overflowCount: 0 },
				};
		const executionContext = { ...(context ?? {}), approvalGrant } as AgentToolContext;
		// A safety acknowledgement is scoped to this authorized execution
		// context; stale/outer acknowledgements are never forwarded.
		delete executionContext.providerSafetyApproved;
		if (providerSafetyApproved) executionContext.providerSafetyApproved = true;

		// 2. Emit tool_call event - extensions can block execution
		if (this.runner.hasHandlers("tool_call")) {
			try {
				const callResult = (await this.runner.emitToolCall({
					type: "tool_call",
					toolName: this.tool.name,
					toolCallId,
					input: normalizeToolEventInput(
						this.tool.name,
						resolveToolEventInput(this.tool, toolEventArgs(params, executionContext)),
					),
				})) as ToolCallEventResult | undefined;

				if (callResult?.block) {
					const reason = callResult.reason || "Tool execution was blocked by an extension";
					throw new Error(reason);
				}
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		}

		// Execute the actual tool
		let result: AgentToolResult<TDetails, TParameters>;
		let executionError: Error | undefined;

		try {
			result = await this.tool.execute(toolCallId, params, signal, onUpdate, executionContext);
		} catch (err) {
			executionError = err instanceof Error ? err : new Error(String(err));
			result = {
				content: [{ type: "text", text: executionError.message }],
				details: undefined as TDetails,
			};
		}

		// Emit tool_result event - extensions can modify the result and error status
		if (this.runner.hasHandlers("tool_result")) {
			const resultResult = await this.runner.emitToolResult({
				type: "tool_result",
				toolName: this.tool.name,
				toolCallId,
				input: normalizeToolEventInput(
					this.tool.name,
					resolveToolEventInput(this.tool, toolEventArgs(params, executionContext)),
				),
				content: result.content,
				details: result.details,
				isError: !!executionError,
			});

			if (resultResult) {
				const modifiedContent: (TextContent | ImageContent)[] = resultResult.content ?? result.content;
				const modifiedDetails = (resultResult.details ?? result.details) as TDetails;

				// Effective error state: an explicit handler override wins; otherwise the
				// original execution outcome stands. This lets a handler rewrite a failed
				// call's model-visible content/details while keeping it an error, flip a
				// failure to success, or flag a success as an error.
				const effectiveError = resultResult.isError ?? !!executionError;

				// Return the (possibly modified) result carrying the error flag rather than
				// rethrowing the original exception. The agent loop honors
				// `AgentToolResult.isError` and surfaces it as a tool error on the wire (see
				// `coerceToolResult` in agent-loop), so replacement failure content reaches
				// the model while the call remains an error — the original exception text is
				// no longer forced through, which previously discarded the replacement.
				if (approvalGrant.rootToolCallId === toolCallId) {
					executionContext.guardian?.recordApprovalCoverage?.(approvalGrant);
				}
				return {
					content: modifiedContent,
					details: modifiedDetails,
					providerMetadata: result.providerMetadata,
					...(effectiveError ? { isError: true } : {}),
				};
			}
		}

		if (approvalGrant.rootToolCallId === toolCallId) {
			executionContext.guardian?.recordApprovalCoverage?.(approvalGrant);
		}

		// No extension modification
		if (executionError) {
			throw executionError;
		}
		return result;
	}
}
