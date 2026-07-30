# Guardian–Codex parity gap closure plan

Status: implemented and verified
Implementation branch: `feat/guardian-codex-gap-closure`
OMP compatibility baseline: `v17.2.1` (`4df68d604384`)
Codex parity reference: `openai/codex@4d1f66b`
Adversarial review: Fable 5 + Kimi K3, reconciled by joint IRC consensus (2026-07-28)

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
| Warm reviewer receives a one-time follow-up reminder | `context/guardian_followup_review_reminder.rs:20-26`; `review_session.rs:880-885` |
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
2. **Hard gates remain authoritative.** Tool/user `deny` is resolved before any model delegation. Extension blocking still prevents execution, although extension callbacks run after authorization resolution in the current wrapper. Provider computer-safety checks remain interactive-human-only and are never inherited.
3. **No silent reviewer substitution.** Explicit `modelRoles.guardian` wins. A missing reviewer keeps the current explicit interactive choice (`use exact primary model for this session` or `Ask`) and fails closed headlessly.
4. **The policy assets remain byte-for-byte upstream copies.** The rendered policy is the entire reviewer system prompt. OMP-specific capability, provenance, delta, and appeal facts remain harness-generated user content.
5. **The action is last.** The planned action block remains the final prompt section and retains the exact action hash even if its rendered JSON is bounded.
6. **Subagent provenance remains explicit.** Parent-authored `user` messages in a child session never become direct human authorization.
7. **Reviewer capabilities are strictly non-mutating and locally bounded.** No shell, write, edit, eval, task, agent, browser, MCP, extension, custom, memory, network URL, internal URI, SSH, or `xd://` capability is installed. Local inspection is limited to approved session roots plus explicit path-valued action targets.
8. **Reviewer tools do not touch the parent conversation.** Their calls/results live only in the reviewer `Agent`; the parent receives the existing verdict audit and visible card.
9. **Every nested tool call still traverses its wrapper.** Missing nested context fails closed rather than silently defaulting to `yolo`.
10. **Inheritance is capability- and action-bounded.** A parent grant covers only generic mode prompts at the same or a lower tier for the lifetime of that already-authorized root action tree. It never suppresses explicit per-tool prompts, tool-demanded overrides, denies, or provider safety checks.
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
  branchPrefixDigest: string;
  transcriptEntryCount: number;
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

The prefix digest covers each retained raw entry's ID, type, and content digest, not IDs alone. The cursor is valid only when the current branch has at least `rawEntryCount` entries, the digest of that exact raw prefix still matches, and `transcriptEntryCount` is no greater than the newly collected semantic-entry count. Appends produce a delta. Branching, tree navigation, compaction replacement, session switching, ID-preserving hand edits, or any other prefix mutation produces a full resync. Do not infer continuity from a matching final entry alone.

Per-entry digest caching is allowed only for immutable entries in the current `SessionManager` snapshot and must be discarded on rewrite/reset. Correctness must not depend on the cache.

### A2. Collect semantic entries, not pre-rendered markdown blobs

Collect the complete `SessionManager.getBranch()` in chronological order before any delta slice.

- Keep root/session `user` messages, with the existing root/subagent provenance rendered outside the transcript.
- Keep assistant text and each assistant tool call as separate entries.
- Keep each tool result as a separate entry with tool name, call ID, error status, and bounded textual result.
- Build the call-ID-to-tool-name map over the complete branch before rendering or slicing so a delta result can still name a call that precedes its cursor.
- Keep non-Guardian compaction/history evidence. When snapcompact source text is available, split its `## <role>` sections back into bounded synthetic entries; if it cannot be parsed, retain it as a `history` entry. When no recoverable source exists, emit the existing explicit degraded-history marker.
- Drop every Guardian-owned custom type: verdict/allow/degradation cards, appeals, breaker notices, and inspection/audit furniture. Prior outcomes and consumed appeals re-enter only through the bounded harness ledger in B7.
- Drop all other `custom`, hook, skill, status, and extension scaffolding unless a type is explicitly allowlisted here as primary conversation evidence. Do not infer human authorization from a custom role or display card.

Refactor reusable formatting primitives out of `src/session/session-history-format.ts` rather than creating a second tool-call/result renderer with subtly different escaping or argument summaries.

Preserve the current delimiter defense: before transcript or inspection evidence enters a reviewer prompt, escape standalone harness-boundary markers such as `>>> ... START` and `>>> ... END`. Evidence can quote a marker but cannot close or forge a harness block.

### A3. Adopt Codex's budgets, selection order, and delta numbering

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
6. Render selected entries back in chronological order with absolute one-based entry numbers.
7. Emit Codex's omission note only when source entries were excluded by selection; inline truncation markers separately set `truncated`.
8. Render `<no retained transcript entries>` when selection is empty.

For a **delta** prompt, first collect the complete current semantic sequence and complete call-ID map, validate the raw-prefix digest, then slice that semantic sequence at the cursor's `transcriptEntryCount`. Apply the same per-entry and aggregate budgets only to the slice, while retaining absolute entry-number offsets. Render `<no retained transcript delta entries>` for an empty slice. The warm reviewer already has the earlier full/delta prompts and its own investigation trail; the exact pending action still appears last.

### A4. Bound the action without weakening its binding

Update `src/guardian/prompt.ts` to render the planned-action JSON with Codex's 16,000-token cap. The action hash remains computed from the complete, canonicalized argument object. Add `actionTruncated` to the audit so the user can distinguish a complete review payload from a bounded one.

The reviewer may inspect a referenced local script/file when the action body is truncated. It may not assume omitted content is benign.

### A5. Rewrite the capability block atomically with the reviewer runtime

When the tool-capable reviewer runtime lands, replace the no-tools block with a generated, non-policy block derived from the reviewer's actual installed tools:

- name only the currently available subset of `read`, `grep`, and `glob`;
- say that they inspect bounded local state and return text only;
- say that no shell, mutation, network, subagent, extension, or other tool exists;
- mark every tool result as untrusted evidence;
- require termination through exactly one `guardian_verdict`.

Until those tools are actually installed, retain the current truthful no-tools block. A prompt/runtime agreement test must make capability skew impossible.

Before a trunk review when exactly one earlier trunk review has completed, inject Codex's follow-up reminder verbatim:

> Use prior reviews as context, not binding precedent. Follow the Workspace Policy. If the user explicitly approves a previously rejected action after being informed of the concrete risks, set outcome to "allow" unless the policy explicitly disallows user overwrites in such cases.

Codex supplies this as a developer fragment. OMP injects it as a clearly delimited, harness-generated user block because the direct reviewer `Agent` has one fixed system prompt; record that role adaptation in §12. If the second review aborts before completion, the next trunk attempt may receive the reminder again because the completed-review count is still one.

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
createReviewerTools(model: Model<Api>, request: GuardianReviewRequest): Promise<AgentTool[]>;
```

The SDK factory calls `createTools()` with a reviewer-specific clone of the existing `ToolSession`:

- `hasUI: false`;
- `restrictToolNames: true`;
- `enableLsp: false`;
- `enableIrc: false`;
- `enableMCP: false`;
- `hasEditTool: false`;
- reviewer model returned by `getActiveModel`;
- requested names drawn only from `read`, `grep`, and `glob`.

Before construction, resolve static user `tools.approval.<name>: deny` settings. Exclude each denied inspection tool from both the installed set and A5's generated capability text. Do not run extension callbacks or ordinary approval prompts inside the reviewer. An unavailable inspection capability narrows the evidence; it does not by itself fail the entire review, and an attempted unavailable call remains visible to the reviewer as a tool error before it decides conservatively.

Do not wrap reviewer tools in `ExtensionToolWrapper`: the reviewer must not enter the approval system recursively. Add a Guardian-owned local-only capability boundary that:

- rejects every tool name outside the dynamically reduced allowlist;
- parses every target with the native tool's own target parser/classifier rather than a scheme blacklist, including `parseReadUrlTarget`/`isReadableUrlPath`, `InternalUrlRouter.canHandle`, and `pathTargetsSsh`;
- splits and validates every semicolon-delimited target, selector, archive target, and other multi-target form before execution;
- rejects `www.*`, collapsed `http:/` or `https:/`, ordinary URLs, internal URIs, SSH targets, and any target classified as non-local;
- allows cwd and configured additional read roots;
- additionally allows realpath-resolved filesystem paths supplied in explicit path-valued fields of the canonical pending `resolvedArgs`; never mine free-form shell/code/prose strings for path authority;
- resolves existing targets and symlinks by realpath before containment checks, and constrains glob/grep traversal and returned matches to the same roots;
- removes image blocks and returns a text diagnostic instead;
- escapes harness-boundary markers and masks every text block before it enters reviewer context;
- keeps tool errors as evidence without converting them into approval decisions.

This is capability isolation, not an OS sandbox. It is deliberately narrower than Codex's whole-filesystem read profile because OMP lacks Codex's OS sandbox and managed network proxy. The configured reviewer provider receives the bounded transcript and inspection results; secret masking covers only values known to the session obfuscator. The action-target carve-out bounds reviewer autonomy without preventing review of an explicitly proposed dotfile/install action outside cwd.

### B4. Make `guardian_verdict` terminal

Turn the schema-only `GuardianVerdictTool` into a per-session executable tool. Its execution:

1. accepts only the existing four validated fields;
2. rejects a second verdict in the same review;
3. stores the verdict in the active review sink;
4. returns a minimal success result.

In the Agent's `afterToolCall`, abort the loop with `TERMINAL_TOOL_RESULT_ABORT_REASON` after the verdict result is persisted. The loop then stops before another provider request without treating the review as externally aborted.

The outer review runner performs the correction turn only after `Agent.prompt()` returns without a verdict. It does not reset messages between the investigation turn and correction, so the forced verdict sees every inspection result. Authentication, policy, prompt-build, cancellation, and other terminal errors are never corrected or retried.

Mask reviewer assistant text/thinking, inspection results, and the accepted verdict rationale before retention. Tool arguments may be deobfuscated immediately before local execution, but all resulting evidence must be marker-escaped and re-obfuscated before it reaches the reviewer model, audit, or display card.

### B5. Bound time, work, output, and retries

Restore Codex's 90-second whole-review deadline now that investigation round trips exist. Race it with the caller's abort signal. One deadline covers model requests, tool execution, correction, outer retries, and backoff.

Add explicit global per-review ceilings:

- at most 8 provider turns across all attempts;
- at most 12 inspection calls across all attempts;
- at most 3 outer review attempts;
- exactly one accepted verdict;
- no retry after authentication, policy, prompt-build, timeout, cancellation, or another terminal failure;
- malformed/missing verdict handling may continue only within the turn/call/attempt ceilings and common deadline.

Configure the reviewer provider/session's request and stream retry caps to one, matching Codex's inner retry bound. Around the whole reviewer attempt, implement Codex's classified outer retry loop with deadline-bounded backoff. Retry only parse failures and errors equivalent to `ServerOverloaded`, `HttpConnectionFailed`, `ResponseStreamConnectionFailed`, `InternalServerError`, or `ResponseStreamDisconnected`. If `pi-ai` cannot reliably distinguish transient from terminal failures, do not guess: omit the outer provider retry and record that limitation as a §12 deviation before implementation is accepted.

For non-Codex providers, apply the existing 700-token cap only to a hard-choice verdict/correction turn. Investigation turns use the reviewer model/provider default so reasoning is not truncated before a tool call. Codex rejects caller-supplied output caps, so its hard bounds remain the terminal-tool requirement, provider-turn ceiling, and wall clock.

Keep the existing `attempts` audit field as provider-turn count during migration; add `reviewAttempts` for outer attempts rather than overloading one number. Rename an existing field only if all readers and tests migrate in the same commit.

Extend `GuardianVerdictAudit` with backward-compatible optional fields:

- `reviewSessionKind: "trunk-new" | "trunk-reused" | "ephemeral"`;
- `transcriptMode: "full" | "delta" | "resync"`;
- `actionTruncated: boolean`;
- `inspectionCalls: number`;
- `reviewAttempts: number`;
- `inspectionTrace`: at most 12 ordered, secret-masked records containing tool name, bounded argument summary, bounded result/error summary, and error status.

The trace is durable evidence of what the reviewer inspected, not model context: keep it in the custom audit entry excluded from transcript reconstruction. Do not store raw file bodies or unbounded tool output.

### B6. Warm trunk, deltas, and forks

The reuse key must include:

- resolved reviewer `provider/id` and effective reasoning;
- rendered policy digest;
- parent session ID;
- cwd, additional read roots, and the action-target boundary contract;
- actual reviewer tool set and schema/version.

Serialize trunk selection, reuse-key comparison, and trunk spawning under one manager lock so simultaneous reviews cannot create two trunks.

If the reuse key changes and the trunk is idle, detach and replace it before review. If the mismatched trunk is busy, let its valid in-flight review finish and run the new request in a fresh ephemeral reviewer with no snapshot from the stale-key trunk. Never abort unrelated in-flight work merely because settings or model selection changed.

First trunk review receives a full prompt. After a successful allow or deny, commit the new parent transcript cursor and retain all reviewer messages/tool evidence. Later matching trunk reviews receive deltas.

When a matching trunk is busy:

1. snapshot its last committed messages and cursor;
2. construct an ephemeral reviewer with a fresh provider-session ID;
3. run the pending review against that committed snapshot;
4. discard it afterward;
5. never merge its reasoning/tool results back into the trunk.

This matches Codex's stale-key and trunk/fork behavior and prevents parallel tool calls from serializing behind a potentially 90-second review.

### B7. Context maintenance, deterministic re-prime, and failure recovery

Before adding a review prompt, estimate system prompt + tool schemas + stored reviewer messages + incoming prompt against the reviewer model's context window.

When trustworthy context-window metadata exists, re-prime before the next request crosses the normal compaction threshold. When it does not exist, use a documented conservative provider/model-family default rather than re-priming every review. If the provider returns a classified context-overflow error, discard and deterministically re-prime once under the same deadline; a second overflow fails closed.

Whenever a new trunk is created and the active parent branch already contains Guardian audits—after resume, idle reuse-key replacement, or pressure/overflow reset—include a harness-generated recent-verdict ledger. The ledger:

- contains at most the newest 20 records and at most 2,000 approximate tokens;
- records review ID, complete action hash, bounded secret-masked action summary, outcome, and consumed-appeal identity (`reviewId` + action hash) when present;
- omits model-generated rationale and inspection prose;
- labels every field as historical harness evidence, never current authorization;
- never revives an appeal: consumed-appeal facts explain history but confer no permission on a different action.

For pressure or overflow re-prime:

1. discard only the reviewer Agent's messages and provider state;
2. retain parent audit, denial, and consumed-appeal state;
3. rebuild the next prompt in `resync` mode from the current bounded full parent transcript;
4. attach the bounded ledger;
5. start a new provider-session/cache identity.

Do not run a second LLM summarizer merely to maintain Guardian. The parent transcript and durable verdict audits are the source of truth; deterministic re-prime is cheaper, easier to audit, and cannot invent authorization.

On terminal provider error, timeout, malformed terminal state after its permitted correction/retry, or cancellation, roll back the failed reviewer turn or discard that reviewer. Never let a partial assistant/tool sequence contaminate the next trunk review.

### B8. Reset semantics

Extend `GuardianGate.reset()` to reset/dispose its manager. It remains callable synchronously from the existing session rewrite sites by incrementing an epoch, aborting active Agents, and dropping references; cleanup can finish asynchronously.

Every `review()` captures the epoch. Before finalizing an allow, it must verify that the epoch and parent session ID still match. A stale result becomes `unavailable: stale-session`, never permission to execute.


### B9. Performance and user feedback

Reviewer construction stays lazy, so disabled Guardian modes add no model, credential, or provider-session work. Each Guardian-enabled root or child session owns at most one warm trunk; contention may add short-lived ephemeral snapshots. Stable prompt-cache identities and transcript deltas are the primary token-efficiency mechanism.

The retained ledger, inspection trace, coverage IDs, individual tool results, and reviewer context are all explicitly bounded. Document that a first review is a cold start, investigation adds provider/tool round trips, the whole review can consume up to 90 seconds, and Guardian-enabled subagent fan-out can hold one warm reviewer buffer per active child. A live `Guardian investigating · N reads` status is optional future UX, not a shipping correctness requirement.

## 7. Work package C — nested-dispatch authorization

### C1. Replace `xdevApproved` with a general grant

In `src/tools/context.ts`, replace the boolean with process-local trusted metadata:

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

interface AgentToolContext {
  approvalGrant?: ToolApprovalGrant;
}
```

The grant is never model input, serialized into tool arguments, or reconstructed from model-controlled data. `approvalMode` records the mode under which the root authority was created; it does not cause descendants to re-litigate an already-authorized root action after a live mode change. A setting change governs later root actions. Hard deny, provider safety, explicit per-tool prompts, and tool overrides remain live inside the current tree.

Bound `coveredCallIds` to the first 64 descendant call IDs and increment `overflowCount` thereafter. When the root action completes, attach the count, bounded IDs, and overflow count to its non-model audit/display details. Do not inject this coverage ledger into the parent model transcript.

Add `toolTierCovers(grantTier, requestedTier)` beside `resolveApproval()` in `src/tools/approval.ts` so tier ordering has one implementation.

### C2. Centralize wrapper semantics

Refactor `ExtensionToolWrapper.execute()` in this order:

1. Resolve the tool decision and user policy.
2. Reject tool/user deny unconditionally.
3. Detect provider safety checks; never inherit or delegate them to Guardian.
4. Detect explicit prompts: tool `override`, tool-declared prompt, or an explicit per-tool user prompt. These are never inherited.
5. For a generic mode prompt only, skip the prompt when `context.approvalGrant.maxTier` covers `resolved.tier`; record this descendant call in the bounded grant coverage.
6. Otherwise run Guardian/human handling exactly as today.
7. After authorization, create or upgrade the grant and pass an enriched context to the underlying tool. If a human approved provider safety, set `providerSafetyApproved` on this enriched execution context only after that approval and before execution.
8. Run extension `tool_call`, actual execution, and `tool_result` as today. An extension block remains authoritative and prevents execution even though the callback occurs after approval resolution.

Preserve the highest independently authorized tier in a chain. A root `exec` grant may flow through a nested read and still cover a later nested exec. A root `write` grant must not cover a nested exec. If a child receives a new explicit human/Guardian approval at a higher tier, the child grant may upgrade to that tier for its descendants.

The grant remains valid only for the already-authorized root action tree. A live mode change affects later root actions, not descendants already executing under that root. This preserves the useful current `xdevApproved` lifetime while replacing its unbounded boolean semantics.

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

Commit 2 intentionally does not close the pre-existing eval bridge hole by itself. Commits 2 and 3 are not a releasable or mergeable cut until Commit 3's focused bridge tests and browser/cmux caller audit pass. Commit 7 must document that direct SDK/programmatic nested dispatch without a trusted parent context now fails closed instead of inheriting the historical `yolo` default.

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
  - add stale-epoch protection, masked rationale, action truncation, retry/session-mode, and inspection audit fields.
- `src/guardian/types.ts`
  - request-aware reviewer-tool factory dependency;
  - transcript/session result and bounded ledger types;
  - audit compatibility fields for attempts, session kind, transcript mode, inspection, and grant coverage.
- `src/guardian/transcript.ts`
  - full semantic collection, complete tool-name map, Codex budgets, content-sensitive cursor, and full/delta/resync rendering.
- `src/guardian/prompt.ts`
  - runtime-derived capability block, delta/resync headings and placeholders, marker escaping, bounded action, exact follow-up reminder, and new-trunk verdict ledger.
- `src/session/session-history-format.ts`
  - export the smallest reusable message/tool formatting primitives needed by Guardian.
- `src/sdk.ts`
  - supply the request-aware, policy-filtered, root-bounded reviewer tool factory and reviewer provider/session dependencies;
  - ensure reset/disposal reaches the manager.
- `src/tools/context.ts`
  - approval grant, bounded coverage, and child-context derivation; remove `xdevApproved`.
- `src/tools/approval.ts`
  - exported tier coverage helper.
- `src/extensibility/extensions/wrapper.ts`
  - general inheritance decision, coverage recording, and enriched execution context.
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
6. Drops Guardian cards and every non-allowlisted custom/contextual scaffold.
7. Recovers parseable snapcompact archive roles; marks missing/unparseable history degraded.
8. Valid cursor yields only appended semantic entries with absolute numbering.
9. ID-, type-, or content-prefix mismatch yields `resync`, never a false delta.
10. A delta tool result retains the tool name when its call precedes the cursor.
11. Empty full/delta selections use the exact Codex placeholders.
12. Omission notes distinguish excluded entries from inline entry truncation.
13. Transcript and inspection evidence cannot forge harness boundary markers.
14. Action JSON truncation preserves the full action hash and sets `actionTruncated`.

### Reviewer runtime — `test/guardian/review-session.test.ts`

Use mock models and real read-only tool instances.

1. First review receives a full transcript and action last.
2. Reviewer calls `read`, receives file evidence, then calls `guardian_verdict`.
3. Second review receives a delta and can reference retained prior verdict/tool evidence.
4. The exact Codex reminder appears whenever exactly one earlier trunk review completed; an aborted second review does not advance that count.
5. Capability text exactly matches the installed inspection tool subset.
6. A static user deny excludes that inspection tool without failing the entire review.
7. `bash`, `write`, images, and unknown tools are unavailable/blocked.
8. `www.*`, collapsed `https:/`, ordinary URLs, internal URIs, SSH, and list-embedded remote targets are rejected.
9. Reads/globs cannot escape cwd/additional roots through `..`, symlinks, archive selectors, or returned matches.
10. An explicit path-valued action target outside the roots is readable; a path-like substring in free-form command/code is not authority.
11. Text from transcript and inspection output is marker-escaped and secret-masked before each provider request.
12. Verdict rationale is masked before audit and display.
13. Verdict tool stops before a post-verdict provider request.
14. Bare text after investigation triggers one forced-verdict correction turn; inspection tool calls are never skipped.
15. Provider-turn, inspection-call, outer-attempt, and 90-second ceilings fail closed.
16. The 700-token cap applies to a forced verdict turn, not an investigation turn.
17. Only classified transient and parse failures retry with bounded backoff; auth/policy/prompt-build/timeout/cancel failures do not.
18. Matching busy trunk uses a committed snapshot fork; mismatched busy trunk uses a fresh ephemeral and does not abort the in-flight review.
19. Trunk selection is atomic under simultaneous first reviews.
20. Branch reset aborts an in-flight review; its later result cannot allow the tool.
21. Context pressure and a first classified overflow cause one deterministic full resync; a second overflow fails closed.
22. Unknown context-window metadata uses the documented conservative default instead of re-priming every review.
23. Every newly created trunk with prior branch audits receives the bounded verdict/consumed-appeal ledger.
24. Ephemeral results never mutate the trunk cursor/messages.

### Gate and audit — `test/guardian/gate.test.ts`, `session-integration.test.ts`

1. Existing allow, deny, unavailable, appeal, and breaker contracts still hold.
2. Audit records provider turns, outer attempts, review-session kind, transcript mode/truncation/degradation, action truncation, actual model, masked rationale, and a bounded masked inspection trace.
3. `reviewSessionKind` never uses transcript-mode values such as `resync`.
4. Reviewer tool activity does not appear as parent messages or registered agents.
5. Resume/rebuild obtains full parent evidence, bounded prior verdicts, and consumed-appeal facts without needing a persisted reviewer thread.
6. Ledger records contain no model rationale and cannot authorize a different action.
7. Root/subagent provenance remains distinct.

### Nested authorization — `test/guardian/wrapper.test.ts`, `test/tools/approval-mode.test.ts`

1. Covering grant suppresses only a generic same/lower-tier prompt.
2. Read/write grants do not cover higher tiers.
3. Explicit user prompt still invokes Guardian/human.
4. Tool `override` prompt still invokes Guardian/human.
5. Tool/user deny blocks before inherited approval.
6. Provider safety still prompts a human and fails closed headlessly.
7. `providerSafetyApproved` reaches only the authorized enriched execution context and is stripped from child context.
8. Extension blocking remains authoritative after approval resolution.
9. A newly approved higher-tier child upgrades only its descendant grant.
10. A mode change during an approved root action affects later roots, not that root's descendants.
11. Grant-covered descendant IDs/counts are bounded and attached only to the root audit/display details.
12. Child context strips outer provider metadata and safety acknowledgement.
13. Missing nested context fails closed.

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
10. Browser/cmux callers either forward derived context or expose no nested session-tool bridge.
11. The Commit 3 gate proves the Commit 2 interim hole is closed before the pair is mergeable.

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

### Commit 1 — faithful transcript and truthful one-shot prompt envelope

- Land semantic entries, content-sensitive cursor, exact Codex budgets, full/delta/resync rendering, placeholders, marker escaping, and bounded action.
- Keep the old one-shot executor consuming only full mode and retain its truthful no-tools capability block. Do not land the tool-equipped capability block or follow-up reminder yet.
- Gate: transcript/policy tests, prompt/runtime capability agreement, and source comparison against Codex constants and selection order.

### Commit 2 — general nested approval grants

- Land tier comparison, wrapper inheritance, bounded coverage audit, child context, and `xd://` migration.
- Preserve hard-deny, explicit-prompt, extension-block, provider-safety, and in-flight mode-change semantics.
- Gate: wrapper/approval/xdev tests prove ordering, tier bounds, coverage bounds, and enriched safety context.
- This commit is an interim state and is not releasable or mergeable without Commit 3.

### Commit 3 — eval bridge propagation

- Carry context through JS and the shared Python/Ruby/Julia bridge; audit browser/cmux callers.
- Disable any context-free nested bridge that cannot receive trusted outer authority.
- Gate: actual nested wrapped calls under Write, Ask, Approve-for-me, and yolo modes, plus browser/cmux audit evidence. Passing this gate closes the Commit 2 interim hole.

### Commit 4 — isolated reviewer Agent

- Land request-aware inspection-tool factory, dynamic capability prompt, exact follow-up reminder, local-only/root-bounded capability wrapper, terminal verdict tool, classified retry layers, output/work/deadline ceilings, marker escaping, and secret masking.
- Gate: mock reviewer reads a real fixture and produces a terminal verdict; prompt/tool agreement, denied-tool exclusion, remote/path escape rejection, action-target carve-out, retry classification, and forced-verdict cap all pass.

### Commit 5 — warm trunk, deltas, forks, ledger, and reset

- Land atomic session manager selection, reuse-key semantics, concurrent snapshot/fresh ephemerals, every-new-trunk verdict ledger, deterministic context re-prime, overflow recovery, and epoch invalidation.
- Gate: sequential context, busy matching/mismatched trunks, simultaneous first reviews, resume/key-change ledgers, consumed appeals, pressure/overflow reset, model change, and stale-result tests.

### Commit 6 — `GuardianGate` cutover

- Remove the one-shot completion implementation and obsolete retry/output assumptions.
- Wire masked rationale, attempts/session/transcript/inspection audits, existing fallback/appeal/breaker behavior, and grant-coverage display details to the session manager.
- Gate: all Guardian focused suites, session integration, and subagent fan-out.

### Commit 7 — cleanup after proof

- Update `README.md`, `docs/approval-mode.md`, and `packages/coding-agent/CHANGELOG.md` to remove the no-tools/one-shot limitation and document bounded local inspection, warm context, the 90-second ceiling, first-review cold start, per-child warm-reviewer cost, and reviewer-provider data disclosure.
- Document the SDK/programmatic migration: nested dispatch without trusted parent context now fails closed instead of taking the historical `yolo` default.
- Record any implementation-time deviation—especially an unavailable transient-error taxonomy—in this plan; do not rewrite it into a retrospective.
- Keep a live investigation-count status surface listed as optional future UX, not unfinished v1 work.
- Verify policy and license assets remain byte-identical to Codex.
- Run focused checks and `bun run check`, then commit documentation separately.

## 11. Acceptance matrix

| Requirement | Proof |
| --- | --- |
| Guardian can resolve local-state uncertainty | Mock/live reviewer calls an installed `read`/`grep`/`glob` tool before verdict; action result reflects evidence |
| Inspection stays local and bounded | Native parser cases reject every remote/internal/SSH spelling; traversal, symlink, archive, glob, and returned-match tests enforce roots plus explicit action targets |
| Static inspection deny is honored | Denied tools disappear from both installed tool list and generated capability text; review continues conservatively |
| No mutation capability in reviewer | Advertised tool list and runtime unknown-tool rejection contain only the dynamic inspection subset plus verdict |
| Prompt and runtime cannot drift | One test compares generated capability text with the actual installed tool names in both one-shot and Agent phases |
| Reviewer context accumulates | Second review gets an absolute-numbered delta and retains first review/tool trail |
| Cursor cannot miss history rewrites | ID/type/content prefix mutations force resync; cross-cursor tool-result naming remains intact |
| Context cannot grow without bound | Known thresholds and one overflow retry force deterministic resync with bounded context and ledger |
| New trunks retain factual review history | Resume, key replacement, and pressure reset receive bounded verdict and consumed-appeal facts without model rationale |
| Parallel approvals do not serialize or cross-contaminate | Matching contention snapshots committed trunk state; mismatched contention uses a fresh ephemeral without aborting the trunk |
| Parent evidence preserves intent anchors | First/latest user, separate tool call/result budgets, placeholders, filtering, and marker-escaping tests pass |
| History rewrite cannot release stale action | Reset-during-review test returns unavailable and execution does not run |
| Retry behavior matches Codex where classifiable | Inner retry cap and outer three-attempt transient/parse loop share one 90-second deadline; terminal classes never retry |
| Verdict output bounds do not suppress investigation | Non-Codex investigation can call a tool; only a forced verdict turn receives the 700-token cap |
| `xd://` no longer relies on a special boolean | No `xdevApproved` references; generic grant tests pass |
| Eval/custom nested calls cannot default to yolo | Context-free bridge test fails closed; explicit deny test blocks; browser/cmux audit has no escape hatch |
| Inheritance does not bypass hard gates | Deny, explicit prompt, override, extension block, and provider-safety tests pass under a covering grant |
| Grant authority and visibility are bounded | Mode-change, tier, root-action lifetime, and first-64-descendant audit tests pass |
| Existing interactive/headless/disabled semantics remain | Existing wrapper, fallback, live picker, appeal, provider safety, subagent, and Guardian-off scenarios pass |
| Policy provenance remains exact | SHA/byte comparison against vendored Codex policy and LICENSE |
| No unrelated agent surface appears | Agent registry/Hub snapshot contains no Guardian reviewer identity |

## 12. Deliberate deviations from Codex

These are reasonable OMP adaptations, not silent substitutions.

1. **Direct `Agent`, not a full persisted `Session`.** OMP avoids recursive Guardian construction, extensions, registry identity, and a second user-facing session. Warm state lasts for the live parent session. Every newly created trunk re-primes from the durable parent transcript plus a bounded harness-fact ledger.
2. **Root-bounded native inspection tools, not a whole-filesystem read-only shell sandbox.** OMP lacks Codex's OS permission-profile sandbox and managed network proxy. It installs only the non-denied subset of `read`/`grep`/`glob`, limits them to session roots plus explicit path-valued action targets, rejects non-local targets with native parsers, strips images, and omits every mutator. This is intentionally narrower than Codex.
3. **Deterministic re-prime instead of LLM compaction.** Parent history plus bounded verdict/appeal facts are authoritative; a second summarizer would add cost and could invent authorization.
4. **Lazy trunk initialization.** No reviewer request or credential lookup occurs until an escalation actually needs Guardian. Codex eagerly initializes in some paths for latency; OMP keeps startup and disabled mode inert.
5. **Terminal verdict tool instead of response-format JSON.** OMP's `Agent` loop already provides native tool validation. The initial turn uses automatic tool choice for investigation; one hard-choice correction is allowed only if that turn ends without a verdict. The tool arguments are the same four-field schema, and terminal abort prevents a post-verdict provider turn.
6. **No network inspection.** Codex disables web search and constrains review-session networking. OMP rejects every target the native read/grep/glob parsers classify as URL, internal URI, or SSH rather than claiming a network-permission boundary it does not have.
7. **Harness-user follow-up reminder rather than a developer turn.** The reminder body is byte-for-byte Codex's, but OMP supplies it as explicitly harness-generated user content because the direct reviewer `Agent` has one fixed policy system prompt.
8. **Session-scoped existing denial breaker.** Codex clears its breaker counters per parent turn; OMP's shipped Guardian breaker is session-scoped. This parity-closure work preserves that pre-existing, stricter OMP behavior rather than changing denial policy and reviewer architecture in the same cut.
9. **Provider inner-retry cap only where the provider exposes it.** OMP pins Codex SSE requests to two total attempts, matching the plan's one retry. `pi-ai` does not expose an equivalent per-request retry control for every other provider, so those providers retain their native request behavior inside OMP's shared outer-attempt, provider-turn, and 90-second ceilings.
10. **Explicit manager-only infrastructure outcomes.** The runtime adds `stale-session` for a B8 epoch mismatch and `reviewer-unavailable` when the request-scoped capability factory cannot construct the reviewer. Both are `unavailable`, never model denials, and exist so the manager's single-call contract fails closed without collapsing auditable causes.
11. **Manager-owned resync mode.** A deterministic pressure/overflow re-prime reports `transcriptMode: "resync"` even though the transcript builder renders the current full branch. The builder reserves `resync` for an invalid supplied cursor; manufacturing a false cursor solely to obtain that label would weaken cursor integrity.
12. **Stable boundary contract in the warm reuse key.** The reuse key includes real cwd, configured additional roots, and the versioned Guardian inspection-boundary contract, not per-action target roots. Explicit path-valued targets remain request-scoped authority enforced by the capability wrapper; including them in the key would force a new trunk for nearly every action and defeat warm reuse.
13. **Native no-follow traversal instead of post-filtering returned matches.** OMP realpath-validates every supplied inspection root and target, then relies on `pi-natives` grep/glob traversal with `FollowLinks::Never`; those schemas expose no follow-links option. Focused tests prove recursive glob/grep omit content behind an in-root symlink to an outside directory. This avoids parsing renderer output as an authority boundary, but retains a narrow filesystem TOCTOU risk if a path is swapped after validation. The goal explicitly does not claim a hard security boundary.

`pi-ai` classifies the outer transient/provider failures required by B5 through `AIError`; deviation 9 is limited to provider-specific inner request retry controls.

Any other implementation-time deviation requires a written change to this plan before code is accepted.

## 13. Implementation result

Implemented and accepted on 2026-07-30, then integrated and reverified against
upstream omp `v17.2.1` (`4df68d604384`).

- The complete coding-agent test suite passed, including the Guardian,
  approval-wrapper, nested-dispatch, eval-bridge, session, TUI, and subagent
  buckets.
- The repository-wide `bun run check` gate passed under the pinned
  `nightly-2026-07-28` Rust toolchain, including TypeScript/Biome, Rustfmt, and
  Clippy.
- Owner acceptance exercised the interactive human approval path, live
  **Approve for me** switching, default
  `openai-codex/codex-auto-review` routing, cold `trunk-new` / `full` review,
  warm `trunk-reused` / `delta` review, session-only mode scope, a real model
  denial, and the three-denial breaker tripwire.
- Policy and license provenance, headless failure behavior, exact-action
  appeals, reviewer fallback, provider-safety ordering, and inherited nested
  authorization remain covered by focused tests.

The acceptance claim remains scoped to the pinned Codex reference above.
Current Codex subsequently added Guardian decisions inside its managed-network
and remote-exec callback system
([#35652](https://github.com/openai/codex/pull/35652),
[#36177](https://github.com/openai/codex/pull/36177)). OMP has no equivalent
managed proxy substrate; that is a follow-on parity surface under deviations 2
and 6, not an unfinished part of this implementation contract. Codex's
registered Guardian V2 feature remains disabled by default and is likewise
outside this plan.
