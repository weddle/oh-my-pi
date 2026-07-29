# Guardian–Codex parity gap closure plan

Status: proposed implementation plan  
Planning branch: `plan/guardian-codex-gap-closure`  
OMP baseline: `294384317` (`Require consent for Guardian reviewer fallback`)  
Codex reference: `openai/codex@4d1f66b`

## 1. Decision

Replace Guardian's forced one-shot completion with an in-memory, session-scoped reviewer runtime built on OMP's `Agent`. Give that reviewer only local, text-only `read`, `grep`, and `glob` inspection tools plus a terminal `guardian_verdict` tool. Retain the reviewer conversation between approvals, send only parent-session transcript deltas after the first review, fork the last committed reviewer state for concurrent approvals, and deterministically re-prime from the parent session when the reviewer context is stale or near its model limit.

At the same time:

1. Replace the current newest-first 32,000-character transcript with Codex's entry-shaped selection policy and token budgets.
2. Replace `xdevApproved?: boolean` with a general, tier-bounded inherited approval grant.
3. Carry that grant through `xd://` and every eval tool bridge so nested calls still enter `ExtensionToolWrapper` and cannot bypass deny rules, provider safety checks, or higher-tier approval.
4. Preserve the existing public `GuardianGate`/wrapper behavior: policy deny remains ahead of Guardian, provider safety remains human-only, reviewer failures block one action, real denials alone affect the breaker, and every terminal review is rendered and audited.

This is a clean replacement, not a second Guardian path. Delete the one-shot completion loop and its obsolete constants/tests when the session runtime lands.

## 2. Source anchors and observed gaps

### Codex behavior to match

| Behavior | Codex source at `4d1f66b` |
| --- | --- |
| 90-second whole-review deadline | `codex-rs/core/src/guardian/mod.rs:46` |
| Reusable trunk reviewer and ephemeral forks under contention | `codex-rs/core/src/guardian/review_session.rs:300-655` |
| Full first prompt, transcript deltas afterward | `review_session.rs:711-723, 755-876`; `prompt.rs:70-80` |
| Read-only permission profile; no apps, plugins, collaboration, MCP, or web search | `review_session.rs:798-835, 996-1077` |
| Separate message/tool transcript budgets | `mod.rs:53-58`; `prompt.rs:281-408` |
| First and latest user turns retained; recent other entries selected newest-first | `prompt.rs:337-408` |
| User, assistant, tool call, and tool-result evidence retained | `prompt.rs:411-521` |
| Structured four-field verdict | `mod.rs:61-68` |
| Warm reviewer receives a one-time follow-up reminder | `review_session.rs:711-753, 880-885` |
| Session failures fail closed but do not count as model denials | `review.rs:434-553, 606-623` |

### Current OMP gaps

| Gap | Current source |
| --- | --- |
| One forced completion, no investigation loop or retained reviewer context | `packages/coding-agent/src/guardian/gate.ts:395-458` |
| Capability prompt explicitly says no tools | `src/guardian/prompt.ts:85-97` |
| Transcript has one 32,000-character budget, collapses tool evidence, and keeps only the newest whole messages | `src/guardian/transcript.ts`; `test/guardian/transcript.test.ts:85-154` |
| `xd://` has a one-off boolean bypass instead of a general nested-call contract | `src/tools/context.ts:14-18`; `src/tools/write.ts:1120-1124`; `src/extensibility/extensions/wrapper.ts:178-189` |
| Eval's JS/Python/Ruby/Julia bridges call wrapped tools without `AgentToolContext`; missing settings therefore fall back to `yolo` | `src/eval/js/tool-bridge.ts:110-128`; `src/eval/js/context-manager.ts:378-395`; `src/eval/py/tool-bridge.ts:14-54`; `src/tools/eval.ts:392-398` |

## 3. Invariants

The implementation is acceptable only if all of these remain true.

1. **Existing policy still decides whether authorization is needed.** Guardian decides who handles an ordinary escalation; it does not lower a tool's tier.
2. **Hard gates stay ahead of the model.** Tool/user `deny` and extension blocking remain authoritative. Provider computer-safety checks remain interactive-human-only and are never inherited.
3. **No silent reviewer substitution.** Explicit `modelRoles.guardian` wins. A missing reviewer keeps the current explicit interactive choice (`use exact primary model for this session` or `Ask`) and fails closed headlessly.
4. **The policy assets remain byte-for-byte upstream copies.** The rendered policy is the entire reviewer system prompt. OMP-specific capability, provenance, delta, and appeal facts remain harness-generated user content.
5. **The action is last.** The planned action block remains the final prompt section and retains the exact action hash even if its rendered JSON is bounded.
6. **Subagent provenance remains explicit.** Parent-authored `user` messages in a child session never become direct human authorization.
7. **Reviewer capabilities are strictly non-mutating.** No shell, write, edit, eval, task, agent, browser, MCP, extension, custom, memory, network URL, or `xd://` capability is installed in the reviewer.
8. **Reviewer tools do not touch the parent conversation.** Their calls/results live only in the reviewer `Agent`; the parent receives the existing verdict audit and visible card.
9. **Every nested tool call still traverses its wrapper.** Missing nested context fails closed rather than silently defaulting to `yolo`.
10. **Inheritance is capability-bounded.** A parent grant covers only generic mode prompts at the same or a lower tier. It never suppresses explicit per-tool prompts, tool-demanded overrides, denies, or provider safety checks.
11. **Reviewer infrastructure failure is not a model denial.** It blocks the pending action, records `unavailable`, resets the consecutive-denial streak as today/Codex do, and does not independently trip the breaker.
12. **History rewrites invalidate authorization state and reviewer state together.** A branch/tree/session reset aborts in-flight reviews, discards the warm trunk, clears one-use appeals, and prevents a stale verdict from releasing an action.

## 4. Target architecture

```mermaid
flowchart TD
    A[Primary tool call] --> B[ExtensionToolWrapper]
    B --> C{deny or provider safety?}
    C -->|deny| X[block]
    C -->|provider safety| H[human-only prompt]
    C -->|ordinary escalation| I{covering inherited grant?}
    I -->|yes| E[execute with bounded grant]
    I -->|no| G[GuardianGate]
    G --> M[GuardianReviewSessionManager]
    M -->|idle| T[warm trunk Agent]
    M -->|trunk busy| F[ephemeral fork]
    T --> R[read / grep / glob]
    F --> R
    R --> V[guardian_verdict]
    V --> D[durable audit + visible decision]
    D -->|allow| E
    D -->|deny or unavailable| X
    E --> N{nested dispatch?}
    N -->|xd:// or eval bridge| B
```

### Runtime ownership

One `GuardianGate` continues to be constructed per root or child `AgentSession`. It owns one `GuardianReviewSessionManager`. That manager owns:

- zero or one reusable **trunk** reviewer;
- zero or more short-lived **ephemeral** reviewers used only when the trunk is busy;
- a generation number used to invalidate work on reset;
- no registry identity, Hub address, session UI, extension runner, or parent-session message writer.

A reviewer runtime owns:

- one `Agent`;
- a dedicated provider-session ID and provider state map;
- a fixed system policy and fixed inspection-tool set;
- its last committed parent transcript cursor;
- a single active review state containing the review ID, verdict sink, model-call count, inspection-call count, and abort controller.

## 5. Work package A — transcript and prompt fidelity

### A1. Replace the transcript data model

Modify `src/guardian/transcript.ts` around an explicit entry model:

```ts
type GuardianTranscriptEntryKind = "user" | "assistant" | "tool-call" | "tool-result" | "history";

interface GuardianTranscriptEntry {
  sourceEntryId: string;
  kind: GuardianTranscriptEntryKind;
  role: string;
  text: string;
}

interface GuardianTranscriptCursor {
  rawEntryCount: number;
  branchPrefixHash: string;
}

interface GuardianTranscript {
  text: string;
  mode: "full" | "delta" | "resync";
  cursor: GuardianTranscriptCursor;
  truncated: boolean;
  degraded: boolean;
  omittedEntries: number;
}
```

The cursor is valid only when the current branch has at least `rawEntryCount` entries and the hash of that exact ID prefix still matches. Appends produce a delta. Branching, tree navigation, compaction replacement, session switching, or hand-edited history produces a full resync. Do not infer continuity from a matching final entry alone.

### A2. Collect semantic entries, not pre-rendered markdown blobs

Collect from `SessionManager.getBranch()` in chronological order.

- Keep root/session `user` messages.
- Keep assistant text and each assistant tool call as separate entries.
- Keep each tool result as a separate entry with tool name, call ID, error status, and bounded textual result.
- Keep non-Guardian compaction/history evidence. When snapcompact source text is available, split its `## <role>` sections back into bounded synthetic entries; if it cannot be parsed, retain it as a `history` entry. When no recoverable source exists, emit the existing explicit degraded-history marker.
- Drop Guardian's own verdict/allow/degradation/appeal furniture to prevent recursive self-authorization.
- Drop unrelated synthetic custom-message scaffolding. Codex excludes contextual user/developer scaffolding from the transcript because its review session gets normal startup context; OMP should not let skill prompts, status cards, or extension notices masquerade as human authorization.
- Preserve the current root/subagent provenance block outside the transcript.

Refactor reusable formatting primitives out of `src/session/session-history-format.ts` rather than creating a second tool-call/result renderer with subtly different escaping or argument summaries.

### A3. Adopt Codex's budgets and selection order

Use the same constants and semantics:

- message transcript: 10,000 approximate tokens;
- tool transcript: 10,000 approximate tokens;
- each user/assistant/history entry: 2,000 approximate tokens;
- each tool call/result entry: 1,000 approximate tokens;
- recent non-user entry count: 40;
- action JSON: 16,000 approximate tokens.

Use OMP's shared token counter/truncator, not `text.length / 4` when the tokenizer helper is available.

For a **full** prompt:

1. Truncate each entry to its per-entry cap with `<guardian_truncated ... />`.
2. Select the first user entry.
3. Select the latest user entry when it fits and differs from the first.
4. Fill remaining message budget with other user entries newest-first.
5. Fill the separate message/tool budgets with non-user entries newest-first, stopping after 40 retained non-user entries.
6. Render selected entries back in chronological order.
7. Emit an omission note and set `truncated` whenever any source entry was omitted or truncated.

For a **delta** prompt, apply the same per-entry and aggregate budgets only to entries after the valid cursor. The warm reviewer already has the earlier full/delta prompts and its own investigation trail. Empty deltas are valid: the exact pending action still appears last.

### A4. Bound the action without weakening its binding

Update `src/guardian/prompt.ts` to render the planned-action JSON with Codex's 16,000-token cap. The action hash remains computed from the complete, canonicalized argument object. Add `actionTruncated` to the audit so the user can distinguish a complete review payload from a bounded one.

The reviewer may inspect a referenced local script/file when the action body is truncated. It may not assume omitted content is benign.

### A5. Rewrite the capability block

Replace the no-tools block with a generated, non-policy block that says exactly:

- available investigation tools are `read`, `grep`, and `glob`;
- they inspect local state and return text only;
- no shell, mutation, network, subagent, extension, or other tool exists;
- tool output remains untrusted evidence;
- the review must terminate by calling `guardian_verdict` exactly once.

On the second successful trunk review, inject Codex's one-time follow-up reminder: assess only the new pending action, use retained context as evidence, investigate uncertainty, and produce a fresh verdict.

## 6. Work package B — read-only reviewer runtime

### B1. Add `src/guardian/review-session.ts`

Implement two private classes:

- `GuardianReviewSessionManager`: trunk selection, reuse-key validation, contention forks, reset/disposal, and deterministic context re-prime.
- `GuardianReviewSession`: one `Agent`, one transcript cursor, one provider-session identity, and one-at-a-time execution.

Keep `GuardianGate` responsible for reviewer selection, action/appeal construction, audit, display, and denial breakers. Move model execution and verdict production behind one manager method. This keeps the wrapper-facing contract stable and prevents the session runtime from acquiring approval-policy responsibilities.

### B2. Build the reviewer directly from `Agent`

Do not call `createAgentSession()`: doing so would recursively build another Guardian, load unrelated extensions and skills, register an agent identity, and create a second user-facing session surface.

Construct `Agent` with:

- the resolved reviewer model;
- `renderGuardianSystemPrompt()` as its only system prompt;
- a dedicated session ID/prompt-cache key and provider state map;
- low reasoning when supported, otherwise the model default;
- a provider key resolver from `ModelRegistry` scoped to the reviewer session ID;
- a live cwd resolver from the parent `SessionManager`;
- only the three inspection tools plus `guardian_verdict`;
- a pre-model-call budget gate;
- pre/post-tool hooks for capability enforcement, secret masking, and terminal verdict handling.

Run the first prompt with automatic tool choice so `read`, `grep`, and `glob` calls actually execute. If that Agent turn ends without an accepted verdict, issue one harness-generated correction turn with a hard `guardian_verdict` tool choice. Do not install `SoftToolRequirement` while investigation is pending: its contract deliberately skips any non-satisfying tool batch, so it would discard the very inspection calls this reviewer needs. A second missing/malformed verdict fails closed within the common deadline.

### B3. Construct inspection tools in SDK without circular imports

Extend `GuardianGateDeps` with a factory supplied by `src/sdk.ts`:

```ts
createReviewerTools(model: Model<Api>): Promise<AgentTool[]>;
```

The SDK factory calls `createTools()` with a reviewer-specific clone of the existing `ToolSession`:

- `hasUI: false`;
- `restrictToolNames: true`;
- `enableLsp: false`;
- `enableIrc: false`;
- `enableMCP: false`;
- `hasEditTool: false`;
- reviewer model returned by `getActiveModel`;
- requested names exactly `read`, `grep`, `glob`.

Do not wrap these tools in `ExtensionToolWrapper`; the reviewer must not run extension callbacks or enter the approval system recursively. Add a small Guardian-owned capability wrapper that:

- rejects every tool name outside the allowlist;
- rejects URL-scheme paths (`http://`, `https://`, `ssh://`, `agent://`, `artifact://`, `skill://`, and other internal/network schemes);
- removes image blocks and returns a text diagnostic instead;
- masks every text block before it enters reviewer context;
- keeps tool errors as evidence without converting them into approval decisions.

This is capability isolation, not an OS sandbox. The reviewer can read local paths that the OMP process can read, matching the project's existing trust model, but cannot mutate them through its installed tools.

### B4. Make `guardian_verdict` terminal

Turn the schema-only `GuardianVerdictTool` into a per-session executable tool. Its execution:

1. accepts only the existing four validated fields;
2. rejects a second verdict in the same review;
3. stores the verdict in the active review sink;
4. returns a minimal success result.

In the Agent's `afterToolCall`, abort the loop with `TERMINAL_TOOL_RESULT_ABORT_REASON` after the verdict result is persisted. The loop then stops before another provider request without treating the review as externally aborted.

The outer review runner performs the correction turn only after `Agent.prompt()` returns without a verdict. It does not reset messages between the investigation turn and correction, so the forced verdict sees every inspection result. A terminal provider/auth error is not corrected or retried.

Mask reviewer assistant text/thinking and inspection results before retaining them. Tool arguments may be deobfuscated immediately before local execution, but all resulting evidence must be re-obfuscated before it reaches the reviewer model.

### B5. Bound time and work

Restore Codex's 90-second whole-review deadline now that investigation round trips exist. Race it with the caller's abort signal. The deadline covers model requests and tool execution.

Add explicit per-review ceilings:

- at most 8 provider turns;
- at most 12 inspection calls;
- exactly one accepted verdict;
- no retry after a terminal provider/auth failure;
- malformed verdict/tool arguments may retry only while the above limits and common deadline remain.

For non-Codex providers, cap generated output to the existing 700-token verdict budget through the reviewer stream wrapper. The Codex backend rejects caller-supplied output caps, so its hard bounds are the terminal-tool requirement, provider-turn ceiling, and wall clock.

Record provider turns in the existing `attempts` audit field during migration; rename the field only if all readers and tests migrate in the same commit.

Extend `GuardianVerdictAudit` with backward-compatible optional fields:

- `reviewSessionKind: "trunk-new" | "trunk-reused" | "ephemeral" | "resync"`;
- `transcriptMode: "full" | "delta" | "resync"`;
- `actionTruncated: boolean`;
- `inspectionCalls: number`;
- `inspectionTrace`: at most 12 ordered, secret-masked records containing tool name, bounded argument summary, bounded result/error summary, and error status.

The trace is durable evidence of what the reviewer inspected, not model context: keep it in the custom audit entry excluded from transcript reconstruction. Do not store raw file bodies or unbounded tool output.

### B6. Warm trunk, deltas, and forks

The reuse key must include:

- resolved reviewer `provider/id` and effective reasoning;
- rendered policy digest;
- parent session ID;
- cwd and additional read roots;
- reviewer tool schema/version.

If the key changes, abort and replace the trunk before review. This covers explicit role changes, reviewer substitution, policy changes, session switches, and workspace changes.

First trunk review receives a full prompt. After a successful allow or deny, commit the new parent transcript cursor and retain all reviewer messages/tool evidence. Later trunk reviews receive deltas.

When the trunk is busy:

1. snapshot its last committed messages and cursor;
2. construct an ephemeral reviewer with a fresh provider-session ID;
3. run the pending review against that snapshot;
4. discard it afterward;
5. never merge its reasoning/tool results back into the trunk.

This matches Codex's trunk/fork behavior and prevents parallel tool calls from serializing behind a potentially 90-second review.

### B7. Context maintenance and failure recovery

Before adding a review prompt, estimate system prompt + tool schemas + stored reviewer messages + incoming prompt against the reviewer model's context window.

If the next request crosses the normal compaction threshold or no trustworthy context window exists with enough headroom:

1. discard only the reviewer Agent's messages and provider state;
2. retain the parent audit and denial state;
3. rebuild the next prompt in `resync` mode from the current bounded full parent transcript;
4. include a harness-generated recent-verdict ledger containing IDs, action hashes/summaries, outcomes, and rationales but no model-generated instructions;
5. start a new provider-session/cache identity.

Do not run a second LLM summarizer merely to maintain Guardian. The parent transcript and durable verdict audits are the source of truth; deterministic re-prime is cheaper, easier to audit, and cannot invent authorization.

On provider error, timeout, malformed terminal state, or cancellation, roll back the failed reviewer turn or discard that reviewer. Never let a partial assistant/tool sequence contaminate the next trunk review.

### B8. Reset semantics

Extend `GuardianGate.reset()` to reset/dispose its manager. It remains callable synchronously from the existing session rewrite sites by incrementing an epoch, aborting active Agents, and dropping references; cleanup can finish asynchronously.

Every `review()` captures the epoch. Before finalizing an allow, it must verify that the epoch and parent session ID still match. A stale result becomes `unavailable: stale-session`, never permission to execute.

## 7. Work package C — nested-dispatch authorization

### C1. Replace `xdevApproved` with a general grant

In `src/tools/context.ts`, replace the boolean with:

```ts
interface ToolApprovalGrant {
  rootToolCallId: string;
  parentToolCallId: string;
  maxTier: ToolTier;
  approvalMode: ApprovalMode;
  source: "mode" | "tool-policy" | "user-policy" | "human" | "guardian" | "inherited";
}

interface AgentToolContext {
  approvalGrant?: ToolApprovalGrant;
}
```

The grant is process-local trusted metadata. It is never model input and never reconstructed from tool arguments.

Add `toolTierCovers(grantTier, requestedTier)` beside `resolveApproval()` in `src/tools/approval.ts` so tier ordering has one implementation.

### C2. Centralize wrapper semantics

Refactor `ExtensionToolWrapper.execute()` in this order:

1. Resolve the tool decision and user policy.
2. Reject tool/user deny unconditionally.
3. Detect provider safety checks; never inherit or delegate them to Guardian.
4. Detect explicit prompts: tool `override`, tool-declared prompt, or an explicit per-tool user prompt. These are never inherited.
5. For a generic mode prompt only, skip the prompt when `context.approvalGrant.maxTier` covers `resolved.tier`.
6. Otherwise run Guardian/human handling exactly as today.
7. After the call is authorized, create or upgrade a grant and pass an enriched context to the underlying tool.
8. Run extension `tool_call`, actual execution, and `tool_result` as today.

Preserve the highest independently authorized tier in a chain. A root `exec` grant may flow through a nested read and still cover a later nested exec. A root `write` grant must not cover a nested exec. If a child receives a new explicit human/Guardian approval at a higher tier, the child grant may upgrade to that tier for its descendants.

### C3. Derive child contexts safely

Add one helper in `src/tools/context.ts`:

```ts
deriveChildToolContext(parent: AgentToolContext | undefined): AgentToolContext;
```

It must:

- require a parent context for nested bridge dispatch and throw if absent;
- preserve settings, Guardian, session services, auto-approve state, and the approval grant;
- clear `toolCall` and `providerSafetyApproved` so provider-native metadata/acknowledgements from the outer call cannot leak into the child call;
- set the child tool's own call metadata only when the bridge genuinely has it.

Do not spread the parent context ad hoc at call sites.

### C4. Migrate `xd://`

In `src/tools/write.ts`:

- remove the hand-written `{ ...context, xdevApproved: true }` path;
- dispatch with `deriveChildToolContext(context)`;
- rely on the outer write tool's argument-dependent `approval()` to establish the mounted tool's actual tier;
- preserve current resolution-device behavior at read tier;
- fail closed when direct/programmatic `xd://` execution lacks a trusted parent context.

The inner mounted tool still enters its wrapper. Its generic prompt is covered only when the outer grant covers the same tier; explicit inner policy and provider safety remain live.

### C5. Migrate eval bridges for every language

Use the existing `_ctx` argument in `EvalTool.execute()` rather than discarding it. Carry the context through:

- `ExecutorBackendExecOptions` in `src/eval/executor-base.ts`;
- JS pending-run state in `src/eval/js/context-manager.ts`;
- `PyToolBridgeEntry` in `src/eval/py/tool-bridge.ts`, which covers Python, Ruby, and Julia;
- `ToolBridgeOptions` and `callSessionTool()` in `src/eval/js/tool-bridge.ts`.

`callSessionTool()` must invoke:

```ts
tool.execute(toolCallId, normalizedArgs, signal, undefined, deriveChildToolContext(parentContext));
```

If the bridge has no parent context, reject the nested call. Never allow `ExtensionToolWrapper` to see `settings === undefined` and choose its legacy `yolo` default.

This path also covers wrapped custom tools reached through eval's `tool.<name>()` API. `CustomToolAPI.exec()` remains part of the outer custom tool's declared capability, not a second AgentTool dispatch; custom tool authors must continue declaring the maximal tier their implementation can exercise.

Audit the other shared `callSessionTool()` callers (browser worker and cmux inline worker). Where they expose nested session tools, pass the same derived context; where no trusted outer context exists, disable that nested bridge rather than retain a context-free escape hatch.

## 8. Exact file plan

### New production file

- `packages/coding-agent/src/guardian/review-session.ts`
  - reviewer/session classes;
  - terminal verdict tool;
  - capability wrappers;
  - deadline/work ceilings;
  - trunk/fork/reset/context-reprime logic.

### Modified production files

- `src/guardian/gate.ts`
  - remove `completeSimple`/`extractToolCall` loop;
  - delegate execution to the manager;
  - keep reviewer resolution, appeals, audits, cards, and breakers;
  - add stale-epoch protection and `actionTruncated` audit.
- `src/guardian/types.ts`
  - reviewer-tool factory dependency;
  - transcript/session result types;
  - audit compatibility fields.
- `src/guardian/transcript.ts`
  - semantic entry collection, Codex budgets, cursor, full/delta/resync rendering.
- `src/guardian/prompt.ts`
  - tool-equipped capability block, delta/resync headings, bounded action, follow-up reminder.
- `src/session/session-history-format.ts`
  - export the smallest reusable message/tool formatting primitives needed by Guardian.
- `src/sdk.ts`
  - supply reviewer tool factory and reviewer provider/session dependencies;
  - ensure reset/disposal reaches the manager.
- `src/tools/context.ts`
  - approval grant and child-context derivation; remove `xdevApproved`.
- `src/tools/approval.ts`
  - exported tier coverage helper.
- `src/extensibility/extensions/wrapper.ts`
  - general inheritance decision and enriched execution context.
- `src/tools/write.ts`
  - migrate `xd://` to child-context helper.
- `src/tools/eval.ts`
  - forward outer context.
- `src/eval/executor-base.ts`
  - carry context in backend options.
- `src/eval/js/tool-bridge.ts`
  - require/forward derived child context.
- `src/eval/js/context-manager.ts`
  - retain context per run.
- `src/eval/py/tool-bridge.ts`
  - retain context in the shared Python/Ruby/Julia bridge.
- language backend option plumbing under `src/eval/{js,py,rb,jl}/` only where required by the type checker.
- browser/cmux bridge files only if the shared-dispatch audit confirms they can invoke wrapped session tools.

### Tests

Prefer extending existing suites. Add `test/guardian/review-session.test.ts` because the warm runtime is a new observable subsystem, not a `gate.test.ts` helper detail.

## 9. Test plan

### Transcript contracts — `test/guardian/transcript.test.ts`

1. Retains first and latest user turns even when 50 newer assistant/tool entries exist.
2. Uses independent 10k message and 10k tool budgets.
3. Enforces 2k message and 1k tool per-entry caps with explicit markers.
4. Retains tool call arguments and tool result text as separate chronological entries.
5. Caps recent non-user entries at 40.
6. Drops Guardian cards and unrelated custom scaffolding.
7. Recovers parseable snapcompact archive roles; marks missing/unparseable history degraded.
8. Valid cursor yields only appended entries.
9. Prefix mismatch yields `resync`, never a false delta.
10. Empty delta remains valid.
11. Action JSON truncation preserves the full action hash and sets `actionTruncated`.

### Reviewer runtime — `test/guardian/review-session.test.ts`

Use mock models and real read-only tool instances.

1. First review receives a full transcript and action last.
2. Reviewer calls `read`, receives file evidence, then calls `guardian_verdict`.
3. Second review receives a delta and can reference retained prior verdict/tool evidence.
4. Follow-up reminder is injected exactly once on the second trunk review.
5. `bash`, `write`, URL reads, images, and unknown tools are unavailable/blocked.
6. Text from transcript and inspection output is secret-masked before each provider request.
7. Verdict tool stops before a post-verdict provider request.
8. Bare text after investigation triggers one forced-verdict correction turn; inspection tool calls are never skipped.
9. Provider-turn and inspection-call ceilings fail closed.
10. Caller cancellation and 90-second deadline abort tool/model work and leave no dirty turn.
11. Provider/auth/malformed failures return `unavailable` and do not count as denial.
12. Model/reuse-key change replaces the trunk.
13. Branch reset aborts an in-flight review; its later result cannot allow the tool.
14. Context pressure causes deterministic full resync with a verdict ledger.
15. Two simultaneous reviews use trunk + ephemeral fork and both complete without sharing uncommitted state.
16. Ephemeral results never mutate the trunk cursor/messages.

### Gate and audit — `test/guardian/gate.test.ts`, `session-integration.test.ts`

1. Existing allow, deny, unavailable, appeal, and breaker contracts still hold.
2. Audit records provider turns, review-session kind, transcript mode/truncation/degradation, action truncation, actual model, and a bounded masked inspection trace.
3. Reviewer tool activity does not appear as parent messages or registered agents.
4. Resume/rebuild obtains full parent evidence and prior verdict ledger without needing a persisted reviewer thread.
5. Root/subagent provenance remains distinct.

### Nested authorization — `test/guardian/wrapper.test.ts`, `test/tools/approval-mode.test.ts`

1. Covering grant suppresses only a generic same/lower-tier prompt.
2. Read/write grants do not cover higher tiers.
3. Explicit user prompt still invokes Guardian/human.
4. Tool `override` prompt still invokes Guardian/human.
5. Tool/user deny blocks before inherited approval.
6. Provider safety still prompts a human and fails closed headlessly.
7. A newly approved higher-tier child upgrades only its descendant grant.
8. Child context strips outer provider metadata and safety acknowledgement.
9. Missing nested context fails closed.

### `xd://` and eval bridge integration

1. `xd://` mounted mutation gets one generic approval, not zero and not two.
2. Explicit inner per-tool prompt causes a second, exact inner review.
3. Mounted inner deny still blocks after the outer allow.
4. JS eval nested write receives the exec grant and traverses the wrapper.
5. Ask-mode eval denial prevents nested execution.
6. Explicit nested-tool deny prevents execution even after eval itself was approved.
7. Shared Python bridge forwards the same grant; one focused Python test is sufficient to cover Python/Ruby/Julia registry plumbing, with type-level coverage for each backend option.
8. Eval bridge without outer context rejects the call rather than running in default `yolo`.
9. Wrapped custom tools invoked through eval follow the same rules.

### Focused commands

Run from `packages/coding-agent` unless noted:

```sh
bun test --parallel=1 test/guardian/transcript.test.ts
bun test --parallel=1 test/guardian/review-session.test.ts test/guardian/gate.test.ts
bun test --parallel=1 test/guardian/wrapper.test.ts test/tools/approval-mode.test.ts
bun test --parallel=1 test/eval/js-context-manager.test.ts test/eval/py/prelude.test.ts
bun test --parallel=1 test/guardian/session-integration.test.ts test/guardian/subagent-fanout.test.ts
bun run check
```

After those pass, run the existing root Biome check and the repository's Guardian-focused aggregate command. Do not use a project-wide test sweep to mask focused failures.

## 10. Implementation sequence and commit gates

### Commit 1 — faithful transcript and prompt envelope

- Land semantic entries, cursor, exact Codex budgets, full/delta/resync rendering, action cap, and capability/follow-up prompt text.
- Keep the old one-shot executor temporarily consuming only full mode if necessary, but do not claim tool parity yet.
- Gate: transcript/policy tests plus source comparison against Codex constants and selection order.

### Commit 2 — general nested approval grants

- Land tier comparison, wrapper inheritance, child context, and `xd://` migration.
- Gate: wrapper/approval/xdev tests prove deny, explicit prompt, and provider safety precedence.

### Commit 3 — eval bridge propagation

- Carry context through JS and the shared Python/Ruby/Julia bridge; audit browser/cmux callers.
- Gate: actual nested wrapped calls under Write, Ask, Approve-for-me, and yolo modes.

### Commit 4 — isolated reviewer Agent

- Land reviewer tool factory, capability wrapper, terminal verdict tool, work/deadline ceilings, and secret masking.
- Gate: mock reviewer reads a real fixture and produces a terminal verdict; forbidden capabilities are absent.

### Commit 5 — warm trunk, deltas, forks, and reset

- Land session manager, reuse key, concurrent ephemeral forks, deterministic context re-prime, and epoch invalidation.
- Gate: sequential context, concurrent reviews, pressure reset, model change, and stale-result tests.

### Commit 6 — `GuardianGate` cutover

- Remove the one-shot completion implementation and obsolete retry/output assumptions.
- Wire audits and existing fallback/appeal/breaker behavior to the session manager.
- Gate: all Guardian focused suites, session integration, and subagent fan-out.

### Commit 7 — cleanup after proof

- Update `README.md`, `docs/approval-mode.md`, and `packages/coding-agent/CHANGELOG.md` to remove the no-tools/one-shot limitation and document local read-only inspection plus warm context.
- Update this plan's status with actual deviations only; do not rewrite it into a retrospective.
- Verify policy and license assets remain byte-identical to Codex.
- Run focused checks and `bun run check`, then commit documentation separately.

## 11. Acceptance matrix

| Requirement | Proof |
| --- | --- |
| Guardian can resolve local-state uncertainty | Mock/live reviewer calls `read`/`grep`/`glob` before verdict; action result reflects evidence |
| No mutation capability in reviewer | Advertised tool list and runtime unknown-tool rejection contain only three inspection tools + verdict |
| Reviewer context accumulates | Second review gets delta and retains first review/tool trail |
| Context cannot grow without bound | Pressure test forces deterministic resync below model threshold |
| Parallel approvals do not serialize or cross-contaminate | Concurrent test observes one trunk and one ephemeral fork with isolated cursors |
| Parent evidence preserves intent anchors | First/latest user and separate tool call/result budget tests |
| History rewrite cannot release stale action | Reset-during-review test returns unavailable and execution does not run |
| `xd://` no longer relies on a special boolean | No `xdevApproved` references; generic grant tests pass |
| Eval/custom nested calls cannot default to yolo | Context-free bridge test fails closed; explicit deny test blocks |
| Inheritance does not bypass hard gates | Deny, explicit prompt, override, and provider-safety tests pass under a covering grant |
| Existing interactive/headless semantics remain | Existing wrapper, fallback, live picker, appeal, provider safety, and subagent scenarios pass |
| Policy provenance remains exact | SHA/byte comparison against vendored Codex policy and LICENSE |
| No unrelated agent surface appears | Agent registry/Hub snapshot contains no Guardian reviewer identity |

## 12. Deliberate deviations from Codex

These are reasonable OMP adaptations, not silent substitutions.

1. **Direct `Agent`, not a full persisted `Session`.** OMP avoids recursive Guardian construction, extensions, registry identity, and a second user-facing session. Warm state lasts for the live parent session. Resume re-primes from the durable parent transcript and Guardian audit.
2. **Three native inspection tools, not a read-only shell sandbox.** OMP has no Codex permission-profile sandbox. Installing only `read`/`grep`/`glob`, rejecting URL schemes/images, and omitting every mutator gives the reviewer the required evidence without claiming an OS security boundary.
3. **Deterministic re-prime instead of LLM compaction.** Parent history plus verdict audits are authoritative; a second summarizer would add cost and could invent authorization.
4. **Lazy trunk initialization.** No reviewer request or credential lookup occurs until an escalation actually needs Guardian. Codex eagerly initializes in some paths for latency; OMP keeps startup and disabled mode inert.
5. **Terminal verdict tool instead of response-format JSON.** OMP's `Agent` loop already provides native tool validation. The initial turn uses automatic tool choice for investigation; one hard-choice correction is allowed only if that turn ends without a verdict. The tool arguments are the same four-field schema, and the terminal abort prevents an extra model turn after success.
6. **No network inspection in v1 parity closure.** Codex disables web search and constrains review-session networking. OMP rejects URL-scheme reads rather than opening a new network-permission surface.

Any implementation-time deviation beyond this list requires a written change to this plan before code is accepted.
