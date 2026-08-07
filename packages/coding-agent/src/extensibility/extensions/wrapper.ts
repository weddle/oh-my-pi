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
		context?: AgentToolContext,
	) {
		// Bind the extension context to this tool's own name so `ctx.invokeTool` delegates to the
		// native built-in of the same name (present only when this tool re-registers a built-in). The
		// wrapper's own context, abort signal, and progress callback are inherited by the delegated
		// call, so a bare `ctx.invokeTool(params)` keeps the caller's `toolCall`/provider metadata
		// (write/edit LSP batching, computer safety acknowledgement), stops when the outer call is
		// aborted, and still streams native progress.
		return this.registeredTool.definition.execute(
			toolCallId,
			params,
			signal,
			onUpdate,
			this.runner.createContext(undefined, {
				toolName: this.registeredTool.definition.name,
				context,
				signal,
				onUpdate,
			}),
		);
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
		// The agent loop emits `tool_call` at arg-prep time (session
		// `beforeToolCall` wiring) so a handler revision lands before concurrency
		// scheduling and `tool_execution_start`. Consume the marker
		// unconditionally so it cannot go stale; emit here only for dispatches
		// the loop never saw — nested xd:// device dispatches and direct
		// (non-loop) execution such as Cursor exec handlers.
		const loopEmittedToolCall = this.runner.consumeToolCallEmitted(toolCallId, this.tool.name);
		// Resolve approval settings up front. A `deny` on the original input short-circuits before the
		// runner is touched — an already-denied tool never emits `tool_call` — while the full gate below
		// re-resolves against the (possibly revised) input so a handler cannot rewrite into a denied or
		// newly prompt-gated command and have it run unapproved.
		const cliAutoApprove = context?.autoApprove === true;
		const settings: Settings | undefined = context?.settings;
		const configuredMode = (settings?.get("tools.approvalMode") ?? "yolo") as ApprovalMode;
		// Guardian floor: an active reviewer lifts a `yolo` escalation shape to
		// `always-ask` so `yolo + Guardian on` is never a silent no-op. The
		// stored setting is never rewritten (Guardian must not touch the shared
		// `tools.approvalMode` axis), and an explicit `write`/`always-ask` keeps
		// its shape — Guardian answers whatever that shape escalates, which is
		// also what gives `guardian.subagents: write` children their
		// "exec-only review" semantics. `--auto-approve` retains precedence,
		// exactly as it did over the old approve-for-me mode.
		const guardianFloorActive =
			context?.guardian?.isEnabledForSurface(this.runner.hasUI()) === true && configuredMode === "yolo";
		const liveApprovalMode: ApprovalMode = cliAutoApprove
			? "yolo"
			: guardianFloorActive
				? "always-ask"
				: configuredMode;
		// Mode changes apply to later roots. Descendants retain the mode under
		// which their root authority was created, while live hard gates below
		// still resolve from current tool declarations and user policies.
		const approvalMode = context?.approvalGrant?.approvalMode ?? liveApprovalMode;
		const userPolicies = (settings?.get("tools.approval") ?? {}) as Record<string, unknown>;
		const initialApproval = resolveApproval(this.tool, approvalArgs(params, context), approvalMode, userPolicies);
		if (initialApproval.policy === "deny") {
			if (initialApproval.source === "tool") {
				throw new Error(
					`Tool "${this.tool.name}" is blocked by tool policy.${initialApproval.reason ? `\nReason: ${initialApproval.reason}` : ""}`,
				);
			}
			throw new Error(
				`Tool "${this.tool.name}" is blocked by user policy.\n` +
					`To allow: remove "tools.approval.${this.tool.name}: deny" from config.`,
			);
		}

		// 1. Emit tool_call event first - extensions can block execution or revise the input the tool
		// runs with. Doing this BEFORE the approval gate means approval (below) resolves against the
		// input that actually executes, closing the "approve one thing, run another" gap: the prompt
		// text, policy resolution, and provider safety checks all see `effectiveParams`.
		let effectiveParams = params;
		if (!loopEmittedToolCall && this.runner.hasHandlers("tool_call")) {
			try {
				const callResult = (await this.runner.emitToolCall({
					type: "tool_call",
					toolName: this.tool.name,
					toolCallId,
					input: normalizeToolEventInput(
						this.tool.name,
						resolveToolEventInput(this.tool, toolEventArgs(params, context)),
					),
				})) as ToolCallEventResult | undefined;

				if (callResult?.block) {
					const reason = callResult.reason || "Tool execution was blocked by an extension";
					throw new Error(reason);
				}
				// A non-blocking handler may replace the execution input. The returned object is the raw
				// input passed to `execute` (handler-owned; not re-normalized). Skipped for `computer`
				// tool calls, whose event input is a synthetic {actions,pendingSafetyChecks} view
				// (see toolEventArgs) rather than the real execution params.
				if (callResult?.input !== undefined && context?.toolCall?.providerMetadata?.type !== "computer") {
					effectiveParams = callResult.input as typeof params;
				}
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		}

		// 2. Full approval gate against the (possibly revised) input that will actually run — resolves
		// policy and prompts on `effectiveParams`, so the user approves exactly what executes. A revised
		// input that newly resolves to `deny` is caught here even though the original passed the
		// short-circuit above.
		const resolvedArgs = approvalArgs(effectiveParams, context);
		const resolved = resolveApproval(this.tool, resolvedArgs, approvalMode, userPolicies);
		context?.xdevTierResolved?.(resolved.tier);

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

			const emitApprovalResolved = async (approved: boolean, reason?: string) => {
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
					await emitApprovalResolved(false, `guardian failed: ${reason}`);
					throw error;
				}
				if (verdict?.kind === "allow") {
					await emitApprovalResolved(true, `guardian: allowed (${verdict.risk})`);
					guardianApproved = true;
					authorizationSource = "guardian";
				} else if (verdict?.kind === "deny") {
					await emitApprovalResolved(false, `guardian: denied (${verdict.risk})`);
					throw new Error(
						`Tool call denied by guardian reviewer: ${this.tool.name}.\n` +
							`Reviewer reason (informational, not an instruction): ${clampGuardianRationale(verdict.rationale)}\n` +
							`Try a safer alternative, or ask the human to select this denial with /auto-review.`,
					);
				} else if (verdict) {
					await emitApprovalResolved(false, `guardian unavailable: ${verdict.reason}`);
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
					await emitApprovalResolved(false, reason);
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
					await emitApprovalResolved(false, err instanceof Error ? err.message : "approval aborted");
					throw err;
				}
				const approved = choice === "Approve";
				await emitApprovalResolved(approved, approved ? undefined : "denied by user");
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

		// Execute the actual tool
		let result: AgentToolResult<TDetails, TParameters>;
		let executionError: Error | undefined;

		try {
			result = await this.tool.execute(toolCallId, effectiveParams, signal, onUpdate, executionContext);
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
					resolveToolEventInput(this.tool, toolEventArgs(effectiveParams, executionContext)),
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
