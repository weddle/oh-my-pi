# Guardian parity implementation staffing plan

Status: agreed implementation staffing plan  
Date: 2026-07-28  
Authoritative scope: [`guardian-codex-parity-plan.md`](guardian-codex-parity-plan.md)

Fable 5 and Kimi K3 independently reviewed the staffing proposal, negotiated
disagreements over direct IRC, and returned matching **accept-with-changes**
verdicts. Main accepts the negotiated delta. Unresolved disagreements: **none**.

This document governs who implements the authoritative plan, how work is
partitioned, and where integration gates occur. It does not alter the feature
scope or acceptance criteria in the authoritative plan.

## 1. Routing evidence

Snapshot taken while this plan was prepared:

- OpenAI Codex subscription: 10% of the seven-day quota used; 90% remained.
- Anthropic: 8% of the five-hour quota used; 37% of the general seven-day quota
  used; 23% of the separate Fable seven-day quota used.
- Kimi K3 is an OpenRouter pay-per-use lane rather than subscription quota.
- Sol, Terra, and Luna have 272k context windows and 128k maximum output.
- Opus, Sonnet, and Fable have 1M context windows and 128k maximum output.
- Kimi K3 has a 1,048,576-token context window and 131,072 maximum output.

The cached Artificial Analysis records used for routing were:

| Model and effort | Intelligence | Coding | Agentic | TTFT | Output speed | Public API cost/task |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sol high | 55.9 | 77.2 | 48.5 | 12.48s | 77.68 tok/s | $0.6240 |
| Sol xhigh | 57.7 | 78.3 | 51.8 | 38.11s | 81.76 tok/s | $0.9461 |
| Opus xhigh | 60.1 | 77.0 | 54.5 | 42.93s | 53.86 tok/s | $1.5612 |
| Terra high | 49.0 | 67.1 | 41.3 | 2.32s | 122.37 tok/s | $0.3363 |
| Luna high | 46.1 | 63.3 | 40.1 | 9.07s | 197.46 tok/s | $0.1217 |
| Kimi K3 | 57.1 | 76.2 | 50.1 | 144.34s | 33.28 tok/s | $0.7228 |

Public API cost/task is benchmark evidence, not subscription usage or quota.
Fable has only a max-effort aggregate in the cache, so it is not treated as an
exact comparison for the configured high or xhigh lane. Sonnet's current exact
high-effort evaluation fields are unpublished. Kimi's cached reasoning
configuration has not been verified against the lane's pinned `high` setting;
its scores are directional only.

Local OMP history showed a 96.5% aggregate cache rate. Sol was the most-used
local model, with 1.9k requests and a 94.3% cache rate.

## 2. Supervisor

**GPT-5.6 Sol at `high` runs the main loop.** Raise Main to `xhigh` only for:

- W10: final `GuardianGate` cutover;
- B3: security and test reconciliation; and
- B4: final acceptance reconciliation.

Sol high combines the strongest comparable high-effort coding score, low enough
latency for an interactive coordination loop, abundant remaining OpenAI quota,
and established local cache behavior. Opus's 1M context and higher Agentic score
are better spent on the cohesive reviewer state machine. Sol's 272k context is
sufficient under the 120k active-context compaction ceiling described below.

Main owns the shared contracts, wave dispatch, integration order, commits,
validation commands, failure triage, cutover, final smokes, and acceptance
record. Main does not delegate top-level intent or merge decisions.

## 3. Bounded jobs

Workers edit and write focused tests in one pass but do not run formatters,
linters, tests, project-wide suites, or commits. Main runs each gate once and
commits accepted work. Same-file dependent jobs reuse the same persistent agent.

| Stage | Owner | Deliverable or gate |
| --- | --- | --- |
| **S0** | Main Sol high | Freeze literal TypeScript contracts, file ownership, invariants, focused commands, `ToolBridgeOptions`, and `ExecutorBackendExecOptions` fields in one stable contract artifact. Correct the stale path in the authoritative plan: `ExecutorBackendExecOptions` lives in `src/eval/backend.ts`. Main exclusively owns `src/guardian/types.ts`; workers request additions through directed IRC. |
| **R1** | Scout | Verify the two non-eval nested callers at `src/tools/browser/tab-supervisor.ts:743` and `src/tools/browser/cmux/cmux-tab.ts:1386`; map shape coupling through `completion-bridge.ts:103`. Report paths and symbols only. |
| **W1** | Fable high (`effort: med`) | Implement transcript and prompt semantics: semantic entries, content-sensitive cursor, full/delta rendering, placeholders, marker escaping, bounds, and truthful no-tools prompt. Add focused transcript and prompt tests. |
| **G1** | Main Sol high | Run W1 focused tests and the Codex constant/selection-order source comparison. Land plan Commit 1 before B1 lands Commits 2 and 3. |
| **W2** | Separate Sol xhigh (`effort: hi`) | Implement `ToolApprovalGrant`, tier comparison, root-action and bounded-descendant coverage, wrapper ordering, enriched safety context, and focused tests. Do not deviate from S0's literal signatures. |
| **W3** | Luna high (`effort: med`) | Migrate `xd://` from `xdevApproved` to derived child context. Add focused mounted-device tests only. |
| **W4** | Terra high (`effort: med`) | Implement JS eval propagation and own the shared surfaces: `src/eval/backend.ts`, `src/eval/js/tool-bridge.ts`, `src/tools/eval.ts`, `src/eval/js/context-manager.ts`, `src/eval/js/index.ts`, and `completion-bridge.ts` shape fallout. Add context-free fail-closed tests. |
| **W5** | Luna high (`effort: med`) | Implement `src/eval/py/tool-bridge.ts` and Python/Ruby/Julia `index.ts` option plumbing only. Do not touch W4-owned `backend.ts` or JavaScript files. Add one behavioral Python test and type coverage for all three language options. |
| **W6** | Terra high (`effort: med`) | Forward derived context through the confirmed browser/cmux callers or disable the nested session-tool bridge where trusted outer context cannot be supplied. Add focused proof. |
| **B1** | Main Sol high | Run focused wrapper, approval, xdev, eval, browser, and cmux proof. Land Commits 2 and 3 only as a green, non-releasable pair. Commit 2 must never stand as a mergeable result without Commit 3. |
| **W7** | Same Fable lane, xhigh (`effort: hi`) | Implement the request-aware read/grep/glob reviewer factory and capability boundary: static-deny exclusion, native parser classification, root/action-target carve-out, containment, symlink/selector/match defense, masking, marker escaping, and prompt/capability agreement. Put its tests in a new `test/guardian/reviewer-capability.test.ts`; reviewer-loop implementation is excluded. |
| **W8** | Opus xhigh (`effort: hi`) | Implement the direct-`Agent` reviewer attempt: terminal verdict, correction turn, inner and outer retry bounds, global deadline and turn/call ceilings, verdict-only output cap, rollback, masking, and focused runtime tests. |
| **W9** | Same Opus lane, xhigh (`effort: hi`) | Implement warm trunk selection, matching snapshots, mismatched fresh ephemerals, cursor commits, every-new-trunk ledger, overflow/re-prime, reset/epoch handling, and focused concurrency/recovery tests. |
| **B2** | Main Sol high | Run reviewer proof and policy-byte checks. Land W7 plus W8 as plan Commit 4 and W9 as separate Commit 5. Park the Fable and Opus lanes through B3 for warm remediation. |
| **W10** | Main Sol xhigh | Perform the `GuardianGate` cutover: dependency and type wiring, session-manager integration, masked audit/cards, appeals and breaker, stale epochs, reset sites, SDK construction, and removal of the one-shot implementation. Leave no compatibility shim. |
| **W11** | Terra high (`effort: med`) | Expand session, subagent, and mode regressions: resume, fan-out, picker/fallback, disabled Guardian, audit reconstruction, and provider safety. Route cross-cut production fixes to Main. |
| **R2** | Kimi K3 configured high, PAYG | Run one full-diff, security-first adversarial review at the post-W10 production-diff freeze, in parallel with W11. Review W7's capability boundary and W2's authority inheritance first. If W11 requires production fixes, receive one bounded addendum only for files intersecting R2 findings. |
| **B3** | Main Sol xhigh | Gate on W11 and R2. Run all focused suites, `bun run check`, the root Biome check, and live/headless Guardian smokes; reconcile every accepted finding. Land plan Commit 6 only after this proof. |
| **W12** | Sonnet high (`effort: med`) | After proof, update existing README, approval-mode documentation, and changelog surfaces for bounded inspection, reviewer-provider disclosure, the 90-second ceiling, cold start, warm child cost, SDK fail-closed migration, and optional status UI. Do not create unrelated documentation. |
| **R3** | Scout | In parallel with W12, byte-compare policy and LICENSE assets and perform the final source-anchor check. |
| **B4** | Main Sol xhigh | Run the final docs and policy gate, land plan Commit 7, prepare the owner interactive-smoke checklist, and record final acceptance evidence. Never push. |

## 4. Dependency graph

```mermaid
graph TD
    S0[Main Sol high: contracts] --> W1[Fable high: transcript and prompt]
    S0 --> W2[Sol xhigh worker: grant and wrapper]
    S0 --> R1[Scout: nested caller audit]

    W1 --> G1[Main: Commit 1 gate]
    W1 --> W7[Fable xhigh: capability boundary]
    W1 --> W8[Opus xhigh: reviewer attempt]

    W2 --> W3[Luna: xdev migration]
    W2 --> W4[Terra: JS eval and shared interfaces]
    W2 --> W5[Luna: Python Ruby Julia bridge]
    W2 --> W6[Terra: browser and cmux]
    R1 --> W6

    G1 --> B1[Main: Commits 2 and 3 gate]
    W2 --> B1
    W3 --> B1
    W4 --> B1
    W5 --> B1
    W6 --> B1

    W8 --> W9[Same Opus: warm state manager]
    W7 --> B2[Main: Commits 4 and 5 gate]
    W9 --> B2

    B1 --> W10[Main Sol xhigh: gate cutover]
    B2 --> W10
    W10 --> W11[Terra: regression expansion]
    W10 --> R2[Kimi: adversarial review]
    W11 --> B3[Main Sol xhigh: proof and Commit 6]
    R2 --> B3

    B3 --> W12[Sonnet: documentation]
    B3 --> R3[Scout: byte verification]
    W12 --> B4[Main Sol xhigh: Commit 7 and acceptance]
    R3 --> B4
```

W1 and W2 run in parallel. After their contracts land, W3 through W8 fan out
on disjoint ownership, with a peak width of six. W9 remains on the persistent
Opus lane while Main closes B1. W10 is deliberately serialized with no
competing production editor. R2 overlaps W11 to hide Kimi's high first-token
latency. W12 and R3 overlap only after implementation proof.

The following apparent dependencies are resolved by frozen contracts and file
ownership rather than extra serial edges:

- W4 exclusively owns `backend.ts` and the shared JavaScript bridge shapes; W5
  consumes their S0-frozen signatures without touching those files.
- W6 consumes the S0-frozen `ToolBridgeOptions` shape without blocking on W4.
- W7 and W8/W9 write separate test files.
- Main exclusively edits `src/guardian/types.ts` for the entire build.

## 5. Communication topology

### Default: hub-and-spoke

Main is the only coordination hub and owns authoritative contracts, todo state,
validation, commits, and merge decisions. Each worker receives one complete,
bounded task and reports only to Main. Routine progress, local choices, and
completion summaries are direct rather than broadcast.

### Directed peer IRC

Use direct peer messages only for producer-to-consumer interface questions:

- W1 Fable ↔ W8 Opus: transcript cursor/mode and prompt/result types;
- W2 Sol ↔ W3/W4/W5/W6: grant and child-context contracts;
- W7 Fable ↔ W8/W9 Opus: tool factory, dynamic capability set, and reuse-key
  inputs;
- W9 Opus → Main W10: manager lifecycle, reset, and finalization contract; and
- any worker → Main for proposed additions to `src/guardian/types.ts`.

W8 and W9 use the same persistent Opus agent rather than an IRC handoff.

### Broadcast IRC

Broadcast only when one settled fact affects at least three active workers:

1. S0 contract and file-ownership freeze;
2. a supervisor-approved shared-interface change;
3. a barrier failure demonstrated to cross at least three slices;
4. the pre-W10 integration freeze;
5. the post-W10 production-diff freeze that starts W11 and R2; and
6. the pre-B3 proof freeze.

Never broadcast raw logs, speculative diagnoses, or routine completion.

## 6. Context and summarization protocol

1. **Stable contract artifact.** Main writes one contract artifact containing
   literal interfaces, invariants, file ownership, and focused gates. Workers
   reference it rather than receiving the full authoritative plan inline.
2. **Scoped source packs.** Every assignment names exact plan sections, current
   OMP symbols, Codex anchors, owned files, non-goals, and acceptance criteria.
3. **Bounded handoffs.** Worker handoffs are at most 1,500 words and contain
   changed files/symbols, contracts implemented, tests added, assumptions or
   deviations, unresolved failures, and source anchors. Full logs spill to
   artifacts. W7 and W9 may attach signatures-only interface appendices outside
   the word cap.
4. **Wave summaries.** After B1, B2, W10, and B3, Main replaces accumulated
   worker detail with a wave summary. Only the latest summary and unresolved
   findings remain active.
5. **Supervisor ceiling.** Compact whenever Main's active context approaches
   120k tokens. Open full worker histories only for failure triage.
6. **Persistent lanes.** Reuse Fable for W1 → W7 and Opus for W8 → W9. Both
   write checkpoint handoffs at their transitions and remain parked through B3
   so accepted adversarial findings can return to warm owners.
7. **Cache-aware prompts.** Keep the common context prefix byte-stable across a
   batch and place job-specific instructions last.
8. **Centralized validation.** Workers write focused tests but run none while
   overlapping. Main runs each command once at barriers and routes exact
   failures back to the owner.
9. **Kimi batching.** Send R2 one complete accepted production diff, plan, proof
   summary, and question set. Avoid interactive PAYG ping-pong except for
   contested high-severity findings.

## 7. Quota-aware dispatch policy

Provider quota is shared with other projects and interactive use. Available
capacity is not a budget for this project to consume. The model assignments in
this plan are sticky defaults, but Main must re-evaluate each new wave before
dispatch rather than assuming the planning-time snapshot still applies.

### Checkpoints

Recheck quota immediately before:

1. the initial W1/W2 kickoff;
2. the W3–W8 fan-out after W2 and G1;
3. W10 after B1 and B2;
4. the post-W10 W11/R2 kickoff;
5. the post-B3 W12/R3 kickoff; and
6. any replacement dispatch after a provider rate-limit or availability error.

At every checkpoint:

- run `omp usage` for all authenticated provider windows;
- when new Codex work is proposed, also run
  `codexbar usage --provider codex --json` because `omp usage` may omit the
  reinstated five-hour Codex window;
- record used percentage, reset time, and data confidence for the shortest and
  weekly windows in the wave summary;
- treat a missing or `null` short-window value as unknown, never as unused; and
- compare the proposed worker count and effort with the need to preserve quota
  for unrelated projects and interactive sessions.

Use 35% remaining in the shortest reported window and 25% remaining in a
weekly window as working reserve targets, not entitlements for this project.
If the proposed wave could cross either reserve, adjust in this order:

1. stagger new same-provider workers or reduce their concurrency;
2. delay non-critical work until the relevant reset;
3. move only not-yet-started, low-context mechanical work to an already
   suitable provider lane; then
4. lower effort only for non-security-critical work whose acceptance contract
   remains fully covered.

Do not interrupt or swap an active worker merely because another provider has
more quota. Preserve the Fable W1→W7 and Opus W8→W9 persistent lanes unless
their provider is unavailable or rate-limited beyond the checkpoint. Avoid
reassigning a job for small quota movements that do not threaten a reserve:
cache reuse, accumulated context, and ownership continuity outweigh marginal
capacity differences.

When Codex's five-hour value remains unknown, cap a new wave at two concurrent
Codex workers and reserve Sol xhigh capacity for W2, W10, B3, and B4. Main
records the observed quota and any allocation decision—including “no
change”—before dispatch.

## 8. Model allocation rationale

- **OpenAI owns the Sol-led critical path, not an unconditional volume pool.**
  Its weekly and reinstated five-hour windows are rechecked under §7 before
  every major kickoff. Sol handles supervision, the security-critical wrapper
  worker, and cutover; Luna handles low-risk mechanical propagation; Terra
  handles shared bridge surfaces and regression integration. New Codex work is
  staggered when the short-window value is constrained or unknown.
- **Opus xhigh owns one cohesive hard subsystem.** Its exact xhigh Agentic score
  was strongest among the selected effort records, and its 1M context avoids a
  lossy handoff across reviewer lifecycle and concurrency state.
- **Fable owns two sequential specification-heavy jobs.** They reuse Guardian
  review context and the separate Fable quota. Exact effort benchmark
  equivalence is unavailable, so Fable is not used as an undifferentiated
  volume lane.
- **Kimi runs one asynchronous, full-bundle review.** Its directional scores are
  strong, but 144.34s TTFT, 33.28 tok/s output, and PAYG status make it
  unsuitable for the interactive critical path or repeated partial-diff
  reviews.
- **Sonnet handles bounded post-proof prose.** Its current exact high-effort AA
  evaluations are unpublished, so it receives no safety-critical production
  slice.
- **Haiku is unused** because no current AA record supports it and Luna has
  stronger cheap-volume evidence. **GLM and DeepSeek are unused** because they
  are unauthorized PAYG lanes for this workload and add no required capability.

## 9. Rejected alternatives

- **Opus as Main:** rejected because Sol has materially better coordination
  latency and sufficient context under compaction. Quota is now handled by the
  checkpoint policy rather than assumed from the planning snapshot.
- **Main absorbs W2:** rejected to preserve implementer/validator independence
  at B1 and keep the hub responsive. Literal S0 signatures address handoff risk.
- **Split W7:** rejected because the inspection factory and containment wrapper
  form one security boundary. W7 instead moves to xhigh and receives an
  independent Kimi review.
- **Split W8/W9 across agents:** rejected because same-file state-machine
  continuity outweighs a second implementation handoff. Main and Kimi provide
  independent review.
- **Separate Kimi reviews at B1 and B2:** rejected because PAYG cost and high
  latency provide little value on partial diffs. R2 runs once, security-first,
  in parallel with W11.
- **Early W3–W6 start against interface-only contracts:** rejected because the
  rework risk exceeds the latency saved on inexpensive jobs.
- **Broadcast-heavy coordination:** rejected because status chatter increases
  context contamination without resolving shared contracts.

## 10. Completion contract

The work is complete only when all seven authoritative-plan commits have landed
in order, every focused test group and acceptance-matrix row has evidence, the
Kimi findings have been reconciled, documentation reflects the shipped
behavior, policy and LICENSE assets remain byte-identical, and the owner has an
interactive-smoke checklist. No implementation phase or passing narrow test is
a delivery boundary.
