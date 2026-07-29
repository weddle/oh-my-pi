# Guardian parity implementation contract

Status: S0 frozen — 2026-07-29  
Authority: `docs/guardian-codex-parity-plan.md`; this artifact only fixes inter-slice interfaces, ownership, and validation gates.

## Invariants

- `tools.approval.*: deny` resolves before inherited authority or Guardian; provider computer-safety remains human-only.
- Nested dispatch always retains a real `AgentToolContext`; absence of trusted parent context is a blocking error, never an implicit `yolo` default.
- An inherited grant covers generic mode prompts only, at the same or lower `ToolTier`, for one root-action tree. It cannot cover explicit prompts, overrides, denies, or provider safety.
- Guardian policy assets stay byte-identical to Codex. The existing one-shot path remains truthful/no-tools until W8 and W10 cutover.
- `src/guardian/types.ts` is Main-owned for the entire implementation. Workers request additions via Main; no worker edits it.

## Frozen interfaces

### Guardian review

`src/guardian/types.ts` (Main-owned) will expose the request-aware SDK seam:

```ts
createReviewerTools(model: Model<Api>, request: GuardianReviewRequest): Promise<AgentTool[]>;
```

`GuardianReviewRequest` remains the canonical action authority: `toolCallId`, `toolName`, `resolvedArgs`, `escalationReason`, `approvalMode`, and caller `signal`. Reviewer-derived types must preserve the existing `GuardianOutcome` three-way external contract and add optional audit fields rather than replacing readers in place.

### Nested approval

`src/tools/context.ts` owns the module augmentation and exports:

```ts
interface ToolApprovalCoverage {
  coveredCallIds: Set<string>;
  overflowCount: number;
}

interface ToolApprovalGrant {
  rootToolCallId: string;
  parentToolCallId: string;
  maxTier: ToolTier;
  approvalMode: ApprovalMode;
  source: "mode" | "tool-policy" | "user-policy" | "human" | "guardian" | "inherited";
  coverage: ToolApprovalCoverage;
}

function deriveChildToolContext(parent: AgentToolContext | undefined): AgentToolContext;
```

`AgentToolContext.approvalGrant?: ToolApprovalGrant` replaces `xdevApproved`. `deriveChildToolContext` throws for an absent parent, preserves session/Guardian/settings services and the grant, then clears `toolCall` and `providerSafetyApproved`.

`src/tools/approval.ts` exports `toolTierCovers(grantTier: ToolTier, requestedTier: ToolTier): boolean`; tier ordering has no duplicate implementation.

W2 keeps coverage only on the process-local in-flight grant and proves its bounds at the wrapper seam; it MUST NOT mutate generic `AgentToolResult.details`. Main W10 owns the typed Guardian audit/display projection after root-action execution completes.

### Eval bridge

The source of `ExecutorBackendExecOptions` is **`src/eval/backend.ts`**, not `executor-base.ts`. It gains `context?: AgentToolContext` and every language backend forwards it without reconstructing it.

`src/eval/js/tool-bridge.ts` exports `ToolBridgeOptions` and it gains `parentContext: AgentToolContext | undefined`. `callSessionTool()` must pass `deriveChildToolContext(options.parentContext)` as the fifth `tool.execute()` argument for ordinary session tools. Completion, agent, budget, and concurrency bridge paths retain their current option shape unless their owning code requires the same context.

`PyToolBridgeEntry` owns the same parent-context field for Python/Ruby/Julia. JavaScript pending-run state owns the same context value. The outer `EvalTool.execute()` forwards its `_ctx` into `ExecutorBackendExecOptions`.

### R1 nested-caller audit

`src/tools/browser/tab-supervisor.ts` and `src/tools/browser/cmux/cmux-tab.ts` can call `callSessionTool()` with a `ToolSession` and abort signal but have no trusted `AgentToolContext`. W6 must disable/fail-close their nested session-tool bridges; it must not synthesize or derive authority from a `ToolSession`. `src/eval/completion-bridge.ts` is shape-coupled to `ToolBridgeOptions` but does not consume parent context; W4 owns any resulting type fallout.

## Exclusive ownership

| Slice | Owner | Production files |
| --- | --- | --- |
| S0/W10 | Main | `src/guardian/types.ts`, `src/guardian/gate.ts`, SDK/session cutover wiring |
| W1→W7 | Fable | `src/guardian/transcript.ts`, `src/guardian/prompt.ts`, needed formatter exports; then reviewer capability factory/boundary and its tests |
| W2 | Sol | `src/tools/context.ts`, `src/tools/approval.ts`, `src/extensibility/extensions/wrapper.ts`, wrapper/approval tests |
| W3 | Luna | `src/tools/write.ts` and mounted-device tests |
| W4 | Terra | `src/eval/backend.ts`, `src/eval/js/tool-bridge.ts`, `src/eval/js/context-manager.ts`, `src/eval/js/index.ts`, `src/eval/js/executor.ts`, `src/tools/eval.ts`, `src/eval/completion-bridge.ts` fallout |
| W5 | Luna | `src/eval/py/tool-bridge.ts`, the required context plumbing in `src/eval/executor-base.ts`, and Python/Ruby/Julia index option plumbing only |
| W6 | Terra | confirmed browser/cmux nested bridge callers only |
| W8→W9 | Opus | `src/guardian/review-session.ts`, reviewer runtime/session tests |
| W11 | Terra | regression tests; cross-cut production fixes route to Main |
| W12 | Sonnet | existing README, approval-mode docs, changelogs only |

## Validation gates

Run from `packages/coding-agent`:

```sh
bun test --parallel=1 test/guardian/transcript.test.ts
bun test --parallel=1 test/guardian/review-session.test.ts test/guardian/gate.test.ts
bun test --parallel=1 test/guardian/wrapper.test.ts test/tools/approval-mode.test.ts
bun test --parallel=1 test/eval/js-context-manager.test.ts test/eval/py/prelude.test.ts
bun test --parallel=1 test/guardian/session-integration.test.ts test/guardian/subagent-fanout.test.ts
bun run check
```

At B3, additionally run the repository root Biome check, the existing Guardian-focused aggregate command, and focused live/headless Guardian scenarios. Workers write focused tests but run no validation, formatting, or commits.

## Wave 1 quota checkpoint

Observed 2026-07-29: Anthropic five-hour window 0% used; seven-day 37% used (63% remaining; reset in 2d20h); Fable seven-day 23% used (77% remaining; same reset). Codex weekly and Spark weekly windows 0% used (reset 2026-08-05). `codexbar` reports `primary: null`, so the Codex short window is **unknown** despite exact weekly data. Allocation: no change to the staffing plan; start one Fable W1 and one Sol W2 only. This stays within the two-new-Codex-worker cap and reserves Sol xhigh capacity for W2, W10, B3, and B4.

User authorization (2026-07-29): lift the temporary two-new-Codex-worker cap for integration work and preserve the original W3–W6 lane assignments; limit concurrent Sol work only. This supersedes the conservative unknown-short-window constraint above.
