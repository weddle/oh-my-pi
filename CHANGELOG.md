# Changelog

The Guardian fork's changelog. Entries are anchored to commits, newest first —
the fork has no release versions and does not currently intend to add them.

Two conventions:

- **Every entry names the commit that introduced it.** `git show <hash>` is the
  authoritative detail; this file is the narrative index.
- **The upstream base is tracked here.** Each rebase or upstream merge gets its
  own entry recording the new upstream commit (and tag when one exists), under
  the fork commit that performed it. The current base is always the newest
  such entry.

**Current upstream base:** [`4df68d604`](https://github.com/can1357/oh-my-pi/commit/4df68d604)
(tag `v17.2.1`, [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi)),
merged in `184c2d1b7` (2026-07-30).

Upstream's own release history lives in
[`packages/coding-agent/CHANGELOG.md`](packages/coding-agent/CHANGELOG.md),
which this fork leaves untouched to keep rebases clean.

---

## `b988f7845` — 2026-08-01 — Codex-parity verdict capture

Verdict audits now carry a typed `action` payload (command / file-write /
file-edit / device / task-dispatch / eval / process, masked and bounded — the
machine-analyzable analog of Codex's `GuardianAssessmentAction`), lifecycle
timestamps (`startedAtMs` / `completedAtMs`), reviewer time-to-first-token,
and per-review spend (`usage` with input/output/cache buckets, reasoning
tokens when the provider reports them, and cost) accumulated across every
provider turn including rolled-back attempts and forced-verdict corrections.
Purely additive entry fields; older sessions load unchanged.

## `eab96a0bd` — 2026-08-01 — Hardening and CLI surface refresh

The startup posture probe and the status-line guardian segment are
best-effort (partial session mocks and embedders must never throw); the
welcome guardian line compacts to its column instead of widening it; CLI flag
tables keep the lean entry graph via type-checked literal enums; completions
drift expectations cover `--guardian` and the upstream mode values; local
`gomp` build script (`scripts/build-local-gomp.ts`).

## `ebaf2772b` — 2026-08-01 — Guardian UX surfaces

`/guardian` now owns only the Guardian axis (`on` / `headless` / `off` /
`status` / `model` / `subagents` / `appeal`, with one-release legacy
root-mode aliases); `/guardian status` prints the full computed posture.
Added a first-class `guardian` status-line segment (shield states for on /
headless / off / degraded / unavailable, plus a guarded-subagents marker), a
Guardian line in the welcome banner, and startup config warnings for
migrations, an unresolvable reviewer, and the headless
always-ask-with-no-reviewer trap. The reviewer-missing decline path now turns
the reviewer off on Guardian's own axis instead of writing
`tools.approvalMode`.

## `08d7eccaf` — 2026-08-01 — Guardian axis split

`tools.approvalMode` reverts to the upstream enum (`always-ask` / `write` /
`yolo`); Guardian activation moves to the fork-only `guardian.reviewer`
(`always` / `headless` / `off`, default `always`). An active reviewer lifts a
`yolo` escalation shape to `always-ask` at the wrapper without rewriting the
stored mode, so one shared config serves upstream and Guardian binaries.
Legacy `ask` / `approve-for-me` values and the hidden `guardian.mode` migrate
at settings load with visible notes. Subagents are stamped with a concrete
`guardian.reviewer` + upstream-valued approval mode, collapsing gate
enablement to one rule per surface. Adds `--guardian`, exported
`resolveGuardianReviewer`, and the shared `GuardianPosture` module.

## `9542fa75d` — 2026-07-31 — Bazel module lock refresh

Build-only chore.

## `2b4db6272` — 2026-07-31 — Reviewer inspects session-local artifacts

Guardian's bounded inspection toolset can read artifacts belonging to the
session under review.

## `261d8d14f` — 2026-07-31 — Guard approve-for-me subagents by default

`guardian.subagents: auto` follows the root so children are not silently
yolo. Superseded by the axis split (`08d7eccaf`), which resolves `auto`
against `guardian.reviewer` instead of the mode string.

## `d6e8fa5aa` — 2026-07-31 — Honor configured reviewer fallbacks

A missing reviewer consults its explicitly configured
`retry.fallbackChains` entry before failing closed.

## `a3a4df2f8` — 2026-07-30 — Guardian licensing and fork identity

Documented the Guardian module as a source-guided Apache-2.0 adaptation of
OpenAI Codex (commit `4d1f66b`), with the verbatim/adapted inventory,
package-level license and attribution files, embedded license texts behind
`omp licenses`, and fork-labeled welcome/splash screens.

## `184c2d1b7` — 2026-07-30 — **Upstream base: v17.2.1**

Merged upstream [`4df68d604`](https://github.com/can1357/oh-my-pi/commit/4df68d604)
(tag `v17.2.1`) into the Guardian branch, preserving Guardian approval
ordering, nested authorization grants, warm reviewer state, session controls,
and fork-safe update behavior while adopting the current extension, session,
tool-context, and TUI contracts.

## Earlier — Guardian foundation (pre-v17.2.1 base)

The pre-merge history (see `git log 184c2d1b7^1`) landed the Guardian
reviewer itself: the approval gate with durable `guardian-verdict` /
`guardian-approval-coverage` / `guardian-breaker` audit entries, the warm
trunk reviewer runtime with bounded masked inspection tools and contention
forks, exact-action `/auto-review` appeals, Codex-parity denial breakers,
`guardian.subagents` controls, the tier-bounded `ToolApprovalGrant`
descendant coverage, disabled core self-update (`omp update` fails closed;
source-managed), and the interactive missing-reviewer fallback prompt.
