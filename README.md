<p align="center">
  <img src="assets/guardian-hero.webp" alt="Oh My Pi Guardian Fork">
</p>

<h1 align="center">Oh My Pi — Guardian Fork</h1>

<p align="center">
  <strong>A personal fork of <a href="https://github.com/can1357/oh-my-pi">Oh My Pi</a> with model-based approval review.</strong>
</p>

<p align="center">
  <a href="https://github.com/weddle/oh-my-pi/branches"><img src="https://img.shields.io/badge/fork-Guardian-8250DF?style=flat&colorA=222222" alt="Guardian fork"></a>
  <a href="https://github.com/weddle/oh-my-pi/actions"><img src="https://img.shields.io/github/actions/workflow/status/weddle/oh-my-pi/ci.yml?style=flat&colorA=222222&colorB=3FB950" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/weddle/oh-my-pi?style=flat&colorA=222222&colorB=58A6FF" alt="License"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&colorA=222222&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/Rust-DEA584?style=flat&colorA=222222&logo=rust&logoColor=white" alt="Rust"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f472b6?style=flat&colorA=222222" alt="Bun"></a>
</p>

> [!WARNING]
> **Guardian is still being tested. Use it at your own risk.** Guardian is an
> approval reviewer, not a sandbox or security boundary. A mistaken approval
> can permit a destructive tool call to run. Review the configuration and
> durable audit trail before relying on it for unattended work. Feedback and
> reproducible issue reports are welcome.

## What this fork is

This is a substantial, independently maintained fork of
[`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi). It retains omp's
terminal agent, model providers, tools, SDK, RPC/ACP surfaces, and subagent
system, while adding **Guardian** as a second approval axis.

Normal omp policy still decides **when** a tool call requires authorization.
Guardian can decide **who** reviews that escalation: the human at the keyboard,
or a warm, session-scoped reviewer `Agent` with bounded local inspection
tools. Every automatic approval, reviewer selection, denial, and reviewer
failure is visible and written to the session audit log.

The fork tracks no release versions of its own. Changes are recorded
commit-anchored in [`CHANGELOG.md`](CHANGELOG.md), which also records the
**current upstream base** — presently `4df68d604` (upstream tag `v17.2.1`) —
and gains a new base entry at every future rebase. The working branch is
`feat/guardian-codex-gap-closure`.

This repository is not an official release of Oh My Pi or OpenAI Codex. The
official omp packages and installers at [`omp.sh`](https://omp.sh) do **not**
include this fork's Guardian changes.

## Guardian's Codex provenance

Guardian is a source-guided port of the open-source
[OpenAI Codex Guardian](https://github.com/openai/codex/tree/4d1f66b/codex-rs/core/src/guardian),
specifically Codex's `ApprovalsReviewer::AutoReview` behavior. It is not a
clean-room reimplementation and does not claim the Guardian design as original
work. Codex supplied the behavioral and source reference: one reviewer decision
per escalated action, visible automatic approvals, exact-action human appeals,
fail-closed reviewer errors, denial breakers, bounded review work, and reusable
reviewer context.

The following material is carried **verbatim** from Codex at `4d1f66b`:

- the complete Guardian policy and policy template under
  [`src/prompts/guardian/`](packages/coding-agent/src/prompts/guardian/);
- the warm-reviewer follow-up reminder in `src/guardian/review-session.ts`; and
- the empty-full, empty-delta, and omission strings in
  `src/guardian/transcript.ts`.

The TypeScript files with Apache-2.0 headers under `src/guardian/` are
**source-guided adaptations**, substantially modified for omp. They follow
Codex's prompt ordering, transcript budgets and selection, review deadline and
retry posture, warm reviewer/delta/fork lifecycle, verdict contract, appeals,
auditing, and denial accounting. Omp's root-bounded inspection wrappers are an
original, narrower substitute for Codex's OS-sandboxed read profile.

The surrounding approval wrapper, settings, session log, TUI, SDK, eval
bridges, and subagent propagation are implemented against omp's existing
architecture rather than copying Codex's Rust agent, session, sandbox, or
network-proxy architecture. The formal file-by-file inventory and modification
notice are in
[`packages/coding-agent/NOTICE`](packages/coding-agent/NOTICE).
Installed builds embed the complete notice and both license texts; run
`omp licenses` (or `omp license`) to print them, including from a standalone
release binary.

### Upstream Guardian credit

The public Codex history behind the implementation studied for this port
credits:

- [Charley Cunningham](https://github.com/charley-oai) for the foundational
  Guardian flow ([#13692](https://github.com/openai/codex/pull/13692)) and
  Smart Approvals integration
  ([#13860](https://github.com/openai/codex/pull/13860));
- [Won Park](https://github.com/won-openai) for the Auto-Review naming,
  serialization, exact-action appeal work, and rolling-window denial breaker
  ([#18021](https://github.com/openai/codex/pull/18021),
  [#18504](https://github.com/openai/codex/pull/18504),
  [#19056](https://github.com/openai/codex/pull/19056),
  [#19058](https://github.com/openai/codex/pull/19058),
  [#22110](https://github.com/openai/codex/pull/22110));
- [Dylan Hurd](https://github.com/dylan-hurd-oai) for the initial
  denial short-circuit
  ([#18890](https://github.com/openai/codex/pull/18890));
- [Jeff Harris](https://github.com/jeffsharris) for the
  `codex-auto-review` model route
  ([#18169](https://github.com/openai/codex/pull/18169));
- [Ollie Mason](https://github.com/olliem-oai) for the reviewer policy-template
  update copied by this fork
  ([#31480](https://github.com/openai/codex/pull/31480)); and
- [Celia Chen](https://github.com/celia-oai) for provider-specific reviewer
  model routing ([#22258](https://github.com/openai/codex/pull/22258)).

OpenAI and the Codex contributors retain credit for the original Guardian
design and source. This independent fork is not endorsed by OpenAI or the
upstream omp/Pi maintainers.

## How Guardian works

```mermaid
flowchart LR
    A[Model requests tool call] --> P{omp tool policy}
    P -->|allow| X[Execute]
    P -->|deny| B[Block]
    P -->|approval required| S{Provider safety check}
    S -->|pending| H[Human-only acknowledgement]
    S -->|clear| I{Covering grant from an already-approved root?}
    I -->|yes| X
    I -->|no| G{Guardian enabled here?}
    G -->|no| H2[Existing human or headless behavior]
    G -->|yes| M[Warm trunk reviewer, or ephemeral fork under contention]
    M --> R[read / grep / glob investigation]
    R --> V[guardian_verdict]
    V -->|allow| X
    V -->|deny or unavailable| B
```

Hard policy denies and provider safety checks stay ahead of Guardian. Guardian
never bypasses either. The reviewer is a session-scoped `Agent` that receives
a bounded transcript plus the exact resolved action as untrusted evidence,
secret-masked when the session has masking enabled, and may call `read`,
`grep`, and `glob` against the session's cwd, configured additional
directories, and the action's own explicit path arguments before terminating
with exactly one `guardian_verdict` call. The whole review — every provider
turn, inspection call, and forced-verdict correction — shares one 90-second
deadline. A first review in a session builds the reviewer from scratch and
sends the full transcript; a later review in the same session reuses that
warm reviewer and its provider-session identity, sending only the transcript
delta, unless a concurrent approval finds it busy, in which case a
short-lived fork reviews a snapshot of its last committed state without
mutating the trunk. An allow continues through the existing approved wrapper
path, including extension vetoes. A denial or reviewer failure blocks only
that action.

### Local inspection is bounded, not a full sandbox

> [!IMPORTANT]
> This fork's Guardian reviewer can call `read`, `grep`, and `glob` before
> deciding, matching Codex's tool-equipped investigation loop in shape. It
> remains narrower than Codex by design: Codex runs its reviewer inside an OS
> permission-profile sandbox with a managed network proxy, while this fork
> enforces the same read-only, local-only boundary in-process — confined to
> the session's cwd, any configured additional workspace directories, and the
> explicit path-valued arguments of the action under review. Remote URLs,
> internal URIs, and SSH targets are rejected using the real tools' own
> target parsers, not a scheme blacklist.

The reviewer sees a bounded rendering of the action's arguments, bound to the
complete canonical action by its SHA-256 fingerprint, and can choose to inspect
referenced local resources within its bounded roots — but that inspection is
not unlimited:

| Action awaiting approval | What this Guardian sees | What it does not see |
| --- | --- | --- |
| `eval` with JavaScript or Python supplied inline | The complete submitted code and the other `eval` arguments, plus any local file it chooses to `read`/`grep`/`glob` inside the session's roots. | Network responses, files outside those roots, and anything the code generates only at runtime. |
| `bash` with inline code, such as `python3 -c '…'` or a heredoc | The complete shell command, including the inline program, plus any local file it chooses to inspect inside the session's roots. | Files or network responses the command accesses at runtime that were not already on disk inside those roots. |
| `bash` executing `python3 goodorbad.py` | The complete command, working directory, timeout, and supplied environment arguments; it may `read` or `grep` `goodorbad.py` directly when the script resolves inside the session's roots. | The script's contents when it resolves outside those roots, when the `read`/`grep`/`glob` capability is disabled by `tools.approval`, or when the 12-call inspection ceiling is already spent. |
| `bash` executing an authored, downloaded, or pre-existing script | The command, bounded transcript context, and direct inspection of the script when it is inside the session's roots. | Content outside the session's roots, and any inspection beyond the review's 8-provider-turn / 12-inspection-call / 90-second ceilings. |

Approval of `python3 goodorbad.py` therefore means the reviewer had bounded
opportunity to inspect the script, the transcript, and the action arguments —
not that it necessarily exercised that opportunity within the shared
ceilings, or that the script sat inside its allowed roots. A denied
inspection tool or an out-of-root target narrows the evidence rather than
failing the whole review; the policy tells the reviewer to lean conservative
when it cannot verify local state, so this bound can still cause denials that
Codex's whole-filesystem sandbox could resolve.

### The two axes: approval mode and the Guardian reviewer

Two orthogonal settings decide what gets reviewed and by whom:

- **`tools.approvalMode`** (upstream-identical: `always-ask` | `write` |
  `yolo`, default `yolo`) decides *which tool tiers escalate* for approval.
- **`guardian.reviewer`** (fork-only: `always` | `headless` | `off`, default
  `always`) decides *who answers* an escalation — Guardian, or the human.

Because `guardian.*` is a namespace upstream omp ignores and
`tools.approvalMode` never carries a fork-only value, one shared config file
serves an upstream `omp` and this fork's binary side by side.

| `guardian.reviewer` | Interactive session | Headless session |
| --- | --- | --- |
| `always` (default) | Guardian reviews write- and exec-tier calls; reads stay automatic. | Same. |
| `headless` | Human prompts as configured by the approval mode. | Guardian reviews write/exec escalations. |
| `off` | The approval mode governs alone (human prompts). | Write/exec escalations fail closed with no one to answer. |

While the reviewer is active, a `yolo` escalation shape is lifted to
`always-ask` — so `yolo + Guardian on` is never a silent no-op — without ever
rewriting the stored mode; an explicit `write` mode keeps its shape (Guardian
reviews exec only). Turning the reviewer off restores the stored mode's
behavior by pure consequence. Guardian code never writes
`tools.approvalMode`.

If a configured reviewer cannot be resolved in an interactive session,
Guardian pauses before reviewing and offers two session-only choices: use the
exact current primary model as the Guardian reviewer, or turn the reviewer
off (the stored approval mode then governs, stated explicitly). It never
substitutes an arbitrary model without that choice. Headless sessions cannot
make this decision and fail the action closed with `no-model`.

`guardian.subagents` independently controls new child sessions:

| Value | Child behavior |
| --- | --- |
| `auto` (default) | Follow the root: an active reviewer guards children at `ask`; reviewer off leaves them at yolo. |
| `off` | Preserve omp's legacy unattended `yolo` behavior. |
| `write` | Review exec-tier calls such as `bash`, `eval`, `browser`, and nested `task`; ordinary writes stay fast. |
| `ask` | Review both write- and exec-tier child calls. |

Children are stamped with a concrete `guardian.reviewer` and approval mode at
spawn. Each root or child session owns its own reviewer gate, durable
verdicts, one-use appeal state, and denial breaker. Three consecutive model
denials—or ten denials among the last fifty reviews—interrupt that agent's
run.

### Configure and operate it

A Guardian build guards out of the box with an empty config: authenticated
Codex users get the default `openai-codex/codex-auto-review` reviewer. An
explicit qualified model override always wins and is never silently replaced:

```yaml
# Fork-only namespace; upstream omp ignores it, so this file can be shared.
guardian:
  reviewer: always        # always | headless | off
  # subagents: auto       # default; children of a guarded root are guarded

modelRoles:
  guardian: openai-codex/codex-auto-review

retry:
  fallbackChains:
    openai-codex/codex-auto-review:
      - openai-codex/gpt-5.6-luna   # reviewer fallback when the default is unavailable
```

Legacy configs migrate at load: `tools.approvalMode: approve-for-me` becomes
`always-ask` + `guardian.reviewer: always`, `ask` becomes `always-ask`, and
the old hidden `guardian.mode` becomes `reviewer: headless|off` — each with a
visible startup note.

Session controls:

- `/guardian [on|headless|off]` switches the reviewer for this session; bare
  `/guardian` opens the selector. `--guardian always|headless|off` does the
  same at launch.
- `/guardian status` prints the full posture: reviewer state, stored vs
  effective approval mode, subagents raw → resolved, and the reviewer model
  with its availability.
- `/guardian model [selector]` points `modelRoles.guardian` at a different
  reviewer for this session.
- `/guardian subagents <auto|off|write|ask>` changes how subsequently spawned
  children are configured.
- `/guardian appeal` (alias `/auto-review`) lists reachable denials and can
  arm one elevated re-review of the exact denied action. It never executes or
  bypasses review.
- The status line carries a shield segment (on / headless / off / degraded /
  reviewer-unavailable, plus a guarded-subagents marker), and the welcome
  banner states the posture at startup.

See [`docs/approval-mode.md`](docs/approval-mode.md) for the complete failure
posture, audit schema, coverage boundaries, and appeal semantics.

## Install this fork

This fork is currently distributed from source, not through omp's official
installers or npm package:

```sh
git clone --branch feat/guardian-codex-gap-closure --single-branch https://github.com/weddle/oh-my-pi.git
cd oh-my-pi
bun setup
bun dev
```

Fresh source builds require Bun 1.3.14 and the local Rust/N-API addon built by
`bun setup`. macOS, Linux, and Windows are inherited upstream targets. Guardian
has been exercised end-to-end on macOS; the other platforms have not yet
received equivalent Guardian smoke coverage.

### Updating this fork

Guardian core updates are source-managed. `omp update`, `omp update --check`,
and `omp update --force` intentionally exit nonzero rather than consult or
install an upstream release; `omp update -l` still updates plugins. Startup
checks for upstream omp releases are disabled by default.

Update an existing checkout explicitly:

```sh
git pull --ff-only origin feat/guardian-codex-gap-closure
bun setup
```

`bun setup` rebuilds the native addon and refreshes the linked `omp` executable.

## Verification

The Guardian change is covered by focused catalog, policy, prompt, transcript,
wrapper-ordering, session, slash-command, settings, appeal, subagent
inheritance, fan-out, and breaker tests. Real smoke scenarios exercise:

- interactive reviewer switching (`/guardian on`/`headless`/`off`) with live effect;
- visible approvals and exact-action denial appeals;
- no-reviewer, explicit non-Codex reviewer, broken-reviewer, and interactive
  reviewer-fallback paths;
- child and grandchild review plus terminal breaker abort; and
- the provider-safety boundary where Guardian must not be called.

Run the focused checks from the repository root:

```sh
bun --cwd=packages/coding-agent run check
bun test --parallel=1 packages/coding-agent/test/guardian
bun test --parallel=1 packages/catalog/test/codex-discovery.test.ts
```

For the broader upstream gates:

```sh
bun run check:ts
bun run ci:test:ts
bun run ci:test:smoke
```

## The upstream foundation

Guardian is the defining delta in this fork; the full omp platform described
below comes from upstream Oh My Pi.

## Every tool, _benchmaxxed_.

Edits that land on the first attempt. Reads that summarize files instead of dumping their content. Searches that return instantly. Pick any model — omp will get it right.

| model            | metric       | what                                                                  |
| ---------------- | ------------ | --------------------------------------------------------------------- |
| Grok Code Fast 1 | 6.7% → 68.3% | Tenfold lift the moment the edit format stops eating the model alive. |
| Gemini 3 Flash   | +5 pp        | Over str_replace — beats Google's own best attempt at the format.     |
| Grok 4 Fast      | −61% tokens  | Output collapses once the retry loop on bad diffs disappears.         |
| MiniMax          | 2.1×         | Pass rate more than doubles. Same weights, same prompt.               |

- `read` : summarized snippets · ideal defaults · selector hit rate
- `search` : fastest in the west
- `lsp` : everything your IDE knows, the agent knows
- `prompts` : adjusted relentlessly for each model

[Read the full post ↗](https://blog.can.ac/2026/02/12/the-harness-problem/)

## The Pi _you love_, with **batteries included**.

Originally built on [Mario Zechner](https://github.com/mariozechner)'s wonderful [Pi](https://github.com/badlogic/pi-mono), omp adds everything you're missing.

### 01 · Code execution w/ tool-calling

Most harnesses give the agent a Python sandbox and call it done. Ours runs persistent Python and a Bun worker, and either kernel can call back into the agent's own tools — read, search, task — over a loopback bridge. The agent loads a CSV with tool.read from inside Python, charts it from JavaScript, and never leaves the cell.

![omp TUI: a single eval session with `[1/2] pandas describe` (Python) printing a real DataFrame.describe() table, followed by `[2/2] top scorer` (JavaScript) running a reduce. Footer: 'Both kernels ran in one session.'](https://omp.sh/captures/eval.webp)

### 02 · LSP wired into every write

Ask for a rename and you get a rename. The call goes through workspace/willRenameFiles, so re-exports, barrel files, and aliased imports update before the file moves. Everything your IDE knows, the agent knows.

![omp TUI: `LSP references` returns five hits across three files for the symbol `formatBytes`, then `LSP rename` applies the change with edits to format.ts/report.ts/cli.ts, then a `Search formatBytes 0 matches` confirmation. Final line: 'Rename complete. Five edits across three files…'.](https://omp.sh/captures/lsp.webp)

_[Read the LSP config docs](docs/lsp-config.md)_

### 03 · Drives a real debugger

A C binary segfaults: the agent attaches lldb, steps to the bad pointer, reads the frame. A Go service hangs: it attaches dlv and walks the goroutines. A Python process is wedged: debugpy, pause, inspect, evaluate. Most agents are still sprinkling print statements.

![omp TUI: a live lldb-dap session against a native binary at /tmp/omp-native/demo. Adapter=lldb-dap, Status=stopped, Frame=xorshift32, Instruction pointer 0x10000055C, Location demo.c:6:10. Debug scopes and Debug variables cards show locals (x = 57351) and the agent confirms the math: x went from 7 → 57351 (= 7 ^ (7<<13)).](https://omp.sh/clips/dap-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/dap.mp4)_

### 04 · Time-traveling stream rules

Your rules sit dormant until the model goes off-script. A regex match aborts the stream mid-token, injects the rule as a system reminder, and retries from the same point. You get course-correction without paying context tax on every turn. Injections survive compaction, so the fix sticks.

![omp TUI: agent reading src.rs and about to write Box::leak when the request aborts (red `Error: Request was aborted`), an amber `⚠ Injecting rule: box-leak` card injects the rule body `Don't reach for Box::leak in production code paths`, and the agent then course-corrects by proposing `Arc<str>` and asking the user to confirm.](https://omp.sh/clips/ttsr-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/ttsr.mp4)_

### 05 · First-class subagents

Split a job across workers and get typed results back. task fans out into isolated worktrees, each worker runs its own tool surface, and the final yield is a schema-validated object the parent reads directly. No prose to parse, no merge conflicts between siblings, no orphaned edits.

![omp TUI showing `task` spawning two subagents `ComponentsExports` and `RoutesExports`, the constraints block requiring an IRC DM between peers, the per-subagent status cards with cost and duration, and a final Findings section listing both exports plus an honest 'IRC coordination note' about a one-sided handshake.](https://omp.sh/clips/irc-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/irc.mp4)_

### 06 · A second model, watching every turn.

Pair a reviewer model to the 'advisor' role and it reads every turn the main agent takes, injecting notes inline — a quiet aside, a concern, or a hard blocker. It runs on its own context and its own model, so it catches what the doer rushed past. The main agent sees the note and course-corrects, or tells you why it won't.

![omp TUI: /advisor status shows the advisor running on openai-codex/gpt-5.5; after the main agent scopes a catch to ENOENT instead of swallowing every error, an amber 'Advisor 1 note (concern)' card warns the fix no longer matches the user's literal acceptance criterion.](https://omp.sh/clips/advisor-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/advisor.mp4)_

### 07 · Hand someone the link, they're in.

/collab puts your live session on a relay and hands back a link — and a QR. A teammate joins from another terminal with omp join, or just opens it in a browser. Share read-write to pair on the same agent, or /collab view for a read-only link anyone can watch but no one can steer. Frames are sealed client-side; the relay never sees your keys.

![omp TUI: /collab view prints 'Collab session started!' with an omp join command, a my.omp.sh browser link, the note 'Anyone with this link can watch the session but cannot prompt the agent', and a large scannable QR code.](https://omp.sh/clips/collab-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/collab.mp4)_

### 08 · Read a pdf on arxiv, why not?

web_search chains eighteen ranked providers and hands whatever URLs it finds straight to read. Arxiv PDFs, GitHub pages, Stack Overflow threads come back as structured markdown with anchors intact — the same tool surface you use on local files. Cite, follow, quote, never lose where you came from.

![omp TUI: web_search returns 10 ranked Perplexity sources for inference-time compute scaling, the agent picks an arxiv paper, calls read https://arxiv.org/pdf/2604.10739v1, and summarizes the paper's headline result with real numbers.](https://omp.sh/clips/web-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/web.mp4)_

### 09 · Unapologetically native. Even on Windows.

Other agents shell out to rg, grep, find, and bash. On many machines those binaries don't exist, and on the ones where they do, every call costs a fork-exec round-trip. omp links the real implementations into the process. ripgrep, glob, find: in-process. brush is the bash, with sessions that survive across calls. The same omp binary runs on macOS, Linux, and Windows — no WSL bridge.

### 10 · Code review with priorities and a verdict

Get a clear verdict on whether the change ships, with every issue ranked P0 through P3 and scored for confidence. /review spawns dedicated reviewer subagents that sweep branches, single commits, or uncommitted work in parallel. You tackle what blocks release first; nothing important hides in a wall of prose.

### 11 · Hashline: edit by content hash

Perfect edits, fewer tokens. The model points at anchors instead of retyping the lines it wants to change, so whitespace battles and string-not-found loops just stop happening. Edit a stale file and the anchors diverge — we reject the patch before it corrupts anything. Grok 4 Fast spends 61% fewer output tokens on the same work.

### 12 · GitHub is just another filesystem

Other harnesses bolt on gh_issue_view, gh_pr_view, gh_search — each with its own parameters the agent has to learn and you have to debug. We skipped that. read already handles paths; PRs are paths. One interface to teach the model, one surface to keep correct.

### 13 · Hindsight: memory the agent curates

The agent remembers your codebase between sessions. It writes facts mid-run with retain, pulls them back with recall, and compresses each session into a mental model that loads on the first turn of the next one. Project-scoped by default, so what it learns about this repo stays with this repo.

### 14 · ACP: editor-drivable agent

Run omp inside Zed and you get the same agent you drive from the terminal — reading the buffer you're actually looking at, writing through the editor's save path, spawning shells in the editor's terminal. Destructive tools pause for a permission prompt you can answer once and forget. No bridge, no plugin, no second brain to keep in sync.

### 15 · Inherits what your other tools already wrote

Every other agent ships an importer and expects you to convert. omp reads the eight formats already on disk in their native shape — Cursor MDC, Cline .clinerules, Codex AGENTS.md, Copilot applyTo, and the rest. No migration script, no YAML-to-TOML port, no "supported subset" footnotes. The config your team wrote last quarter still works tonight.

### 16 · omp commit: atomic splits, validated messages

omp reads the working tree through git_overview, git_file_diff, and git_hunk, then splits unrelated changes into atomic commits ordered by their dependencies. Cycles are rejected before anything is written. Source files score above tests, docs, and configs, so the headline commit is the one that matters. Lock files are excluded from analysis entirely.

### 17 · Read PRs. _Walk skills._ Pull JSON out of subagents.

Twelve internal schemes — `pr://`, `issue://`, `agent://`, `skill://`, `rule://`, and the rest — resolve transparently inside every FS-shaped tool the agent already calls. `read pr://1428` returns the same shape as `read src/foo.ts`. `search` walks a diff like a directory. `agent://<id>/findings.0.path` pulls a field out of a subagent's output by path.

![omp TUI reading pr://can1357/oh-my-pi/1063 and then /diff/1, showing hunk headers, added lines, and a [MODIFIED] (+12 -0) summary.](https://omp.sh/captures/pr.webp)

### 18 · Conflict resolution, made easy.

Each merge conflict becomes one URL. The agent writes `@theirs`, `@ours`, or `@base` to `conflict://N` and the file resolves cleanly. Bulk form: `conflict://*`.

![omp TUI: ✓ Read src/session.ts (⚠ 1 conflict), then ✓ Write conflict://1 · 1 line with content @theirs, then a confirmation 'Resolved.'](https://omp.sh/clips/conflict-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/conflict.mp4)_

### 19 · Preview, then accept.

`ast_edit` returns a _(proposed)_ card with the replacement count. The change is staged. The agent calls `resolve` with a reason; the TUI turns it into an **Accept** card and the disk move happens — atomic, all or nothing.

![omp TUI: ✓ AST Edit: console.log($X) (proposed) 3 replacements · 1 file, then ✓ Accept: 3 replacements in 1 file (AST Edit), followed by 'Applied 3 replacements in src/auth.ts.'](https://omp.sh/clips/codemod-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/codemod.mp4)_

### 20 · Drives a _real browser_. _Or your Slack?_

Stealth's on by default, so pages see a normal user instead of a headless bot. The same API drives any Electron app in place — point it at Slack and the agent reads your DMs the way it reads the web.

![omp TUI driving the browser tool against DuckDuckGo](https://omp.sh/captures/browser.webp)

## Whatever the task needs, _it's already in the box_.

32 tools live in the same namespace as `read` and `bash`. Pin the active set with `--tools read,edit,bash,…`; rarely used discoverable tools stay behind `xd://` devices. `read xd://` lists them, and `write xd://<tool>` runs one when `tools.xdev` is enabled.

**Files & search**

- `read` — files, dirs, archives, SQLite, PDFs, notebooks, URLs, and internal `://` schemes through one path.
- `write` — create or overwrite a file, archive entry, or SQLite row.
- `edit` — hashline patches with content-hash anchors and stale-anchor recovery.
- `ast_edit` — structural rewrites previewed before apply, via ast-grep.
- `ast_grep` — structural code queries over 50+ tree-sitter grammars.
- `search` — regex over files, globs, and internal URLs.
- `find` — glob-based path lookup; reach for `search` when you need content matches.

**Runtime**

- `bash` — workspace shell, with optional PTY or background-job dispatch.
- `eval` — persistent Python and JavaScript cells with shared prelude and tool re-entry.
- `ssh` — one remote command against a configured host.

**Code intelligence**

- `lsp` — diagnostics, navigation, symbols, renames, code actions, raw requests.
- `debug` — drive a DAP session — breakpoints, stepping, threads, stack, variables.

**Coordination**

- `task` — fan out subagents in parallel, optionally workspace-isolated.
- `hub` — message live agents, wait on or cancel background jobs, and supervise long-running processes.
- `todo` — ordered mutations over the session todo list with phase tracking.
- `ask` — structured follow-up questions for interactive runs.

**Outside the box**

- `browser` — Puppeteer tabs over headless Chromium or CDP-attached apps.
- `web_search` — one query across configured providers, returning answer plus citations.
- `github` — GitHub CLI ops — repo, PR, issues, code search, Actions run-watch.
- `generate_image` — generate or edit raster images via Gemini, GPT, or xAI Grok image models.
- `inspect_image` — vision-model analysis of a local image file.
- `tts` — text-to-speech via xAI Grok Voice — five built-in voices, WAV or MP3.

**Memory & state**

- `checkpoint` — mark conversation state for a later collapse-and-report.
- `rewind` — prune exploratory context, keep a concise report.
- `retain` — queue durable facts into the active Hindsight bank.
- `recall` — search the Hindsight bank for raw memories.
- `reflect` — ask Hindsight to synthesize an answer over the bank.

**Misc**

- `resolve` — apply or discard a queued preview action.

Setting-gated, off by default: `github`, `inspect_image`, `tts`, `checkpoint`, `rewind`, `retain`, `recall`, `reflect`. Flip them on once, scoped per project.

[Full reference →](https://omp.sh/docs/tools)

### Prompt controls

Three standalone, lowercase words opt a turn into specialized agent behavior:

- `ultrathink` — request careful multi-step reasoning and the highest supported automatic thinking effort.
- `orchestrate` — run substantial independent work through parallel subagents and verify each phase.
- `workflowz` — build a deterministic multi-subagent workflow with the active `task` tool.

They trigger only in prose, not inside code spans, fenced code blocks, XML/HTML sections, identifiers, or paths. See [Magic keywords](docs/magic-keywords.md) for exact matching rules and configuration.

### Session controls

Slash commands shift how a whole session runs:

- `/vibe` — enter [Vibe mode](docs/vibe-mode.md): act as a director driving persistent `fast`/`good` worker sessions with a `read`-only toolset.
- `/fresh` — reset the provider stream state (stale prompt cache, wedged stream) without changing the local transcript. See [Session operations](docs/session-operations-export-share-fork-resume.md#fresh).

## Forty-plus providers, hundreds of models, _one /model away_.

Roles route work by intent. `default` for normal turns. `smol` for cheap subagent fan-out. `slow` for deep reasoning. `plan` for plan mode. `commit` for changelogs. Override at launch with `--smol`, `--slow`, or `--plan`; cycle through the configured models for the active role with `Ctrl+P`. Swap the active model mid-session with the `/model` slash command.

Auth tags below: `oauth` signs in with your provider account, `plan` routes through a coding-plan subscription, `local` runs against a local server with the key optional.

### Frontier APIs

Direct APIs and gateways. Mix providers per role.

Anthropic `oauth` · OpenAI · OpenAI Codex `oauth` · Google Gemini · Google Antigravity `oauth` · xAI · Mistral · Groq · Cerebras · Fireworks · Together · Hugging Face · NVIDIA · OpenRouter · Synthetic · Vercel AI Gateway · Cloudflare AI Gateway · Wafer Serverless · Perplexity `oauth`

### Coding plans

Subscription-routed. `/login` attaches the session.

Cursor `oauth` · GitHub Copilot `oauth` · GitLab Duo · Kimi Code `plan` · Moonshot · MiniMax Coding Plan `plan` · MiniMax Coding Plan CN `plan` · Alibaba Coding Plan `plan` · Qwen Portal · Z.AI / GLM Coding Plan `plan` · Xiaomi MiMo · Qianfan · NanoGPT · Novita · Venice · Kilo · ZenMux · OpenCode Go · OpenCode Zen

### Run it yourself

OpenAI-compatible `/v1/models`. Local instances skip the key.

Ollama `local` · Ollama Cloud · LM Studio `local` · llama.cpp `local` · vLLM `local` · LiteLLM

### Custom OpenAI-compatible providers

Define custom providers in `~/.omp/agent/models.yml`:

```yaml
providers:
  spark:
    baseUrl: http://192.168.10.223:8000/v1
    api: openai-completions
    apiKey: dummy
    models:
      - id: minimax-m3
        name: MiniMax M3
        contextWindow: 100000
        maxTokens: 32000
```

Run `omp models spark` to verify discovery. Then run `omp setup` and choose the model in the default-model step, or open `/model` in a session and assign it to the `default` role.

To preconfigure the default without the picker, add the selector to `~/.omp/agent/config.yml`:

```yaml
modelRoles:
  default: spark/minimax-m3
```

### Four knobs that make routing useful

- **Custom providers** — Declare anything that speaks `openai-completions`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `anthropic-messages`, `google-generative-ai`, or `google-vertex` in `~/.omp/agent/models.yml`.
- **Fallback chains** — Per-role or per-model chains under `retry.fallbackChains`. When the primary throws 429s or hits a quota wall, the next entry takes the rest of the turn — restored on cooldown.
- **Path-scoped models** — Scope `enabledModels` and `disabledProviders` entries to a `path:` prefix to pin a different model set on one repo without touching the global config. Scoped entries cover the path and everything under it.
- **Round-robin credentials** — Stack API keys per provider and the runtime rotates with session affinity and per-credential backoff. Useful when one key would burn its quota by lunch.

Full provider & routing reference at [omp.sh/docs/providers](https://omp.sh/docs/providers).

## Twenty-five backends. _One tool the agent already knows_.

`web_search` is built in, not bolted on. `auto` walks a twenty-five-provider chain; pin one by name if you already pay for it. Behind every hit, site-aware extraction turns GitHub, registries, arXiv, Stack Overflow, and docs into structured markdown — anchors and link targets survive.

### Search providers

Twenty-five backends. Pin one, or let `auto` walk the chain in order.

| provider     | auth                   |
| ------------ | ---------------------- |
| `auto`       | chain                  |
| `perplexity` | `PERPLEXITY_API_KEY`   |
| `gemini`     | oauth                  |
| `anthropic`  | oauth                  |
| `codex`      | oauth                  |
| `xai`        | `XAI_API_KEY`          |
| `zai`        | `ZAI_API_KEY`          |
| `exa`        | `EXA_API_KEY` (or mcp) |
| `tinyfish`   | `TINYFISH_API_KEY`     |
| `jina`       | `JINA_API_KEY`         |
| `kagi`       | `KAGI_API_KEY`         |
| `tavily`     | `TAVILY_API_KEY`       |
| `firecrawl`  | `FIRECRAWL_API_KEY`    |
| `brave`      | `BRAVE_API_KEY`        |
| `kimi`       | `MOONSHOT_API_KEY`     |
| `parallel`   | `PARALLEL_API_KEY`     |
| `synthetic`  | `SYNTHETIC_API_KEY`    |
| `searxng`    | self-hosted            |
| `duckduckgo` | no key                 |
| `bing`       | no key                 |
| `yahoo`      | no key                 |
| `startpage`  | no key                 |
| `google`     | no key (browser)       |
| `ecosia`     | no key (browser)       |
| `mojeek`     | no key (browser)       |
| `public`     | no key (all of the above, consolidated) |

Exa also accepts a stored API key through `/login exa`; explicit keyless selection uses the public MCP fallback.

### Specialised handlers

The agent gets structured content, not stripped HTML.

- **Code hosts** — github, gitlab
- **Package registries** — npm, PyPI, crates.io, Hex, Hackage, NuGet, Maven, RubyGems, Packagist, pub.dev, Go packages
- **Research sources** — arxiv, semantic scholar
- **Forums** — stack overflow, reddit, hn
- **Docs** — mdn, readthedocs, docs.rs

Pages convert to markdown with link structure intact. The agent can cite, follow, and quote without losing anchors.

### Security databases

Vuln lookups answer with vendor data, not blog summaries.

- **NVD** — national vulnerability database
- **OSV** — open source vuln feed
- **CISA KEV** — known exploited vulns

[`web_search` reference ↗](https://omp.sh/docs/tools#web_search)

## Roughly **~55,000** lines of Rust, doing the work other harnesses shell out for.

Four crates, one platform-tagged N-API addon. Search, shell, AST, highlight, PTY, image decode, BPE counting — all in-process on the libuv pool. No fork/exec on the hot path.

- Crates: `pi-natives`, `pi-shell`, `pi-ast`, `pi-iso`
- Platforms: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`

The table below is a per-module breakdown that intentionally omits glue and tests.

| Module     | What it does                                                                         | Powered by                                |  ~LoC |
| ---------- | ------------------------------------------------------------------------------------ | ----------------------------------------- | ----: |
| shell      | Embedded bash · persistent sessions · timeout/abort · custom builtins                | brush-shell (vendored)                    | 3,700 |
| grep       | Regex search · parallel/sequential · glob & type filters · fuzzy find                | grep-regex · grep-searcher                | 1,900 |
| keys       | Kitty keyboard protocol with xterm fallback · PHF perfect-hash lookup                | phf                                       | 1,490 |
| text       | ANSI-aware width · truncation · column slicing · SGR-preserving wrap                 | unicode-width · segmentation              | 1,450 |
| summary    | Tree-sitter structural source summaries with elision controls                        | tree-sitter · ast-grep-core               | 1,040 |
| ast        | ast-grep pattern matching and structural rewrites                                    | ast-grep-core                             | 1,000 |
| fs_cache   | Mtime-keyed file cache shared by read · grep · lsp                                   | in-tree                                   |   840 |
| highlight  | Syntax highlighting · 11 semantic categories · 30+ aliases                           | syntect                                   |   470 |
| pty        | Native PTY allocation for sudo · ssh interactive prompts                             | portable-pty                              |   455 |
| glob       | Discovery with glob · type filters · mtime sort · gitignore respect                  | ignore · globset                          |   410 |
| workspace  | Workspace walker with gitignore + AGENTS.md discovery in one pass                    | ignore                                    |   385 |
| appearance | Mode 2031 + native macOS dark/light via CoreFoundation FFI                           | core-foundation                           |   270 |
| power      | macOS power-assertion API for idle/system/display-sleep prevention                   | IOKit FFI                                 |   270 |
| task       | Blocking work on libuv thread pool · cancellation · timeout · profiling              | tokio · napi                              |   260 |
| fd         | Filesystem walker for find-tool replacement                                          | ignore                                    |   250 |
| iso        | Workspace isolation shim · apfs · btrfs · zfs · reflink · overlayfs · projfs · rcopy | pi-iso (PAL)                              |   245 |
| prof       | Circular buffer profiler with folded-stack and SVG flamegraph output                 | inferno                                   |   240 |
| ps         | Cross-platform process-tree kill and descendant listing                              | libc · libproc · CreateToolhelp32Snapshot |   195 |
| clipboard  | Text copy and image read from system clipboard · no xclip/pbcopy                     | arboard                                   |    80 |
| tokens     | O200k / Cl100k BPE token counting · both tables embedded                             | tiktoken-rs                               |    65 |
| sixel      | Terminal image rendering · decode PNG · JPEG · WebP · GIF · resize · SIXEL encode    | icy_sixel · image                         |    55 |
| html       | HTML to Markdown with optional content cleaning                                      | html-to-markdown-rs                       |    50 |

## Four entry points: _interactive_, _one-shot_, RPC, and ACP.

Same engine, four wrappers. `omp` runs the TUI. `omp -p` answers a single prompt and exits. The Node SDK embeds the session in your process. `omp --mode rpc` and `omp acp` hand the wheel to another program over stdio.

### Interactive — when in doubt, the agent asks

The TUI is the default surface. Tool calls render as cards, edits preview before they land, and ambiguity routes through the `ask` tool — a structured option picker the agent can call mid-turn. The keyboard handles the rest.

The same prompt cards surface over ACP, so editors get the picker without writing one.

![omp TUI: the ask tool renders an option picker with three choices, a (Recommended) badge on the first, and 'up/down navigate · enter select · esc cancel' footer.](https://omp.sh/captures/ask.webp)

### SDK — embed in Node

`@oh-my-pi/pi-coding-agent`

Node and TypeScript hosts pull the engine in directly. The package exposes `ModelRegistry`, `SessionManager`, `createAgentSession`, and `discoverAuthStorage`; the session emits typed events you subscribe to.

```ts
import {
  ModelRegistry,
  SessionManager,
  createAgentSession,
  discoverAuthStorage,
} from "@oh-my-pi/pi-coding-agent";

const auth = await discoverAuthStorage();
const models = new ModelRegistry(auth);
await models.refresh();

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage: auth,
  modelRegistry: models,
});
await session.prompt("list .ts files");
```

### RPC — drive over stdio

`omp --mode rpc`

For non-Node embedders, or when you want process isolation. NDJSON commands in, response and event frames out. `--mode rpc-ui` adds tool cards, selectors, and dialogs as `extension_ui_request` frames the host must answer.

```
$ omp --mode rpc --no-session
> {"id":"r1","type":"prompt","message":"list .ts files"}
< {"id":"r1","type":"response", ...}
> {"id":"r2","type":"set_model","provider":"anthropic","modelId":"sonnet-4.5"}
> {"id":"r3","type":"abort"}
```

### ACP — speak to editors

`omp acp`

The [Agent Client Protocol](https://github.com/zed-industries/agent-client-protocol) over JSON-RPC. When the editor advertises capabilities, tool I/O routes through it and writes are gated by `session/request_permission`.

| omp tool                      | ACP route                           |
| ----------------------------- | ----------------------------------- |
| `bash`                        | `terminal/create + terminal/output` |
| `read`                        | `fs/read_text_file`                 |
| `write`                       | `fs/write_text_file`                |
| `edit, bash`                  | `session/request_permission`        |

Full reference: [omp.sh/docs/sdk](https://omp.sh/docs/sdk).

## A harness worth keeping is one you _don't_ outgrow.

Pick it up at **[omp.sh](https://omp.sh)**.

omp is a fork of [Pi](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner), rewritten as a coding-first surface: sessions, subagents, slash commands, extensions — all TypeScript, all MIT, all on [GitHub](https://github.com/can1357/oh-my-pi). Shape it from config, hook it from outside, or read the source when you need to.

### Primitives

An extension is a TypeScript module. Same tool API, same slash-command registry, same hotkey table, same TUI primitives the built-ins use. Nothing is reserved.

### Discovery

On first run omp inherits whatever is already on disk: rules, skills, and MCP servers from `.claude`, `.cursor`, `.windsurf`, `.gemini`, `.codex`, `.cline`, `.github/copilot`, and `.vscode`. No migration script.

### Extensibility

Ask omp to write the piece you're missing, then `/reload-plugins`. Keep it local, ship it in a `marketplace`, or publish it to npm.

## Fork maintenance

This repository follows upstream Oh My Pi while keeping the Guardian delta
explicit and reviewable:

- `main` is reserved for the upstream line.
- `feat/guardian-codex-gap-closure` is the working branch and carries Guardian.
- Guardian-specific policy assets retain their original Codex attribution.
- Upstream updates are integrated deliberately and reverified against the
  approval-ordering, audit, appeal, and subagent contracts before publication.
- Fork changes are recorded commit-anchored in [`CHANGELOG.md`](CHANGELOG.md);
  every rebase adds an entry there recording the new upstream base commit.
  Upstream's own release notes stay untouched in
  `packages/coding-agent/CHANGELOG.md` so rebases merge cleanly.

The current Guardian line began at omp `v17.1.6` and is verified through
upstream omp `v17.2.1` (`4df68d604384`). Compatibility with later upstream
changes should not be assumed until they are integrated and pass the fork's
verification suite.

## Upstream philosophy

omp is itself a fork of [pi-mono](https://github.com/badlogic/pi-mono) by
[Mario Zechner](https://github.com/mariozechner), extended by
[Can Bölük](https://github.com/can1357) with a batteries-included coding
workflow.

Key upstream ideas retained here:

- Keep interactive terminal-first UX for real coding work.
- Include practical built-ins: tools, sessions, branching, subagents, and
  extensibility.
- Make advanced behavior configurable rather than hidden.

---

## Development

### Getting started from source

Fresh clones need both workspace dependencies and the local Rust/N-API addon before the source CLI can start.

```sh
bun setup
bun dev
```

`bun setup` installs Bun workspaces and builds `@oh-my-pi/pi-natives`. Re-run `bun run build:native` after changing Rust crates or `packages/natives`.

For a non-interactive smoke check:

```sh
bun dev -- --version
```

### Debug Command

`/debug` opens tools for debugging, reporting, and profiling.

For architecture and contribution guidelines, see [packages/coding-agent/DEVELOPMENT.md](packages/coding-agent/DEVELOPMENT.md).

---

## Monorepo Packages

| Package                                                   | Description                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------------- |
| **[@oh-my-pi/collab-web](packages/collab-web)**           | Browser guest client, mock host, and local relay for collab live sessions  |
| **[@oh-my-pi/pi-ai](packages/ai)**                        | Multi-provider LLM client with streaming and model/provider integration    |
| **[@oh-my-pi/pi-catalog](packages/catalog)**              | Model catalog: bundled model database, provider descriptors, and identity  |
| **[@oh-my-pi/pi-agent-core](packages/agent)**             | Agent runtime with tool calling and state management                       |
| **[@oh-my-pi/pi-coding-agent](packages/coding-agent)**    | Interactive coding agent CLI and SDK                                       |
| **[@oh-my-pi/pi-tui](packages/tui)**                      | Terminal UI library with differential rendering                            |
| **[@oh-my-pi/pi-natives](packages/natives)**              | N-API bindings for grep, shell, image, text, syntax highlighting, and more |
| **[@oh-my-pi/omp-stats](packages/stats)**                 | Local observability dashboard for AI usage statistics                      |
| **[@oh-my-pi/pi-utils](packages/utils)**                  | Shared utilities (logging, streams, dirs/env/process helpers)              |
| **[@oh-my-pi/pi-wire](packages/wire)**                    | Shared collab live-session protocol types and relay constants              |
| **[@oh-my-pi/hashline](packages/hashline)**               | Line-anchored patch language and applier behind the `edit` tool            |
| **[@oh-my-pi/pi-mnemopi](packages/mnemopi)**              | Local SQLite memory engine for Oh My Pi agents                             |
| **[@oh-my-pi/snapcompact](packages/snapcompact)**         | Bitmap-frame context compression package and SQuAD eval suite              |
| **[@oh-my-pi/swarm-extension](packages/swarm-extension)** | Swarm orchestration extension package                                      |

### Rust Crates

| Crate                                              | Description                                                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **[pi-natives](crates/pi-natives)**                | Core Rust native addon (N-API `cdylib`) used by `@oh-my-pi/pi-natives`; aggregates the crates below |
| **[pi-shell](crates/pi-shell)**                    | Embedded shell / PTY / process management split out of `pi-natives` (wraps `brush-*`)               |
| **[pi-ast](crates/pi-ast)**                        | tree-sitter-based code summarizer and AST utilities (50+ language grammars)                         |
| **[pi-iso](crates/pi-iso)**                        | Task isolation backend resolver: APFS clones, btrfs/zfs reflinks, overlayfs, projfs, rcopy          |
| **[brush-core](crates/vendor/brush-core)**         | Vendored fork of [brush-shell](https://github.com/reubeno/brush) for embedded bash execution        |
| **[brush-builtins](crates/vendor/brush-builtins)** | Vendored bash builtins (cd, echo, test, printf, read, export, etc.)                                 |

## Feedback and contributing

Feedback, failure reports, and focused contributions about Guardian are
welcome in this fork's
[issue tracker](https://github.com/weddle/oh-my-pi/issues). Useful reports
include the active Guardian settings, surface (TUI, print, SDK, CI, or
subagent), reviewer selector, redacted action, expected result, actual result,
and the relevant `guardian-verdict` or `guardian-breaker` record.

Please report behavior inherited unchanged from omp to the
[upstream project](https://github.com/can1357/oh-my-pi). Contributions to this
fork must preserve the hard approval boundaries, visible decision trail,
source attribution, and focused verification described above.

---

## License

This repository is primarily MIT-licensed. The source-guided Guardian
adaptation and verbatim Codex material are distributed under Apache-2.0; the
`@oh-my-pi/pi-coding-agent` package therefore declares
`MIT AND Apache-2.0`. See the repository [NOTICE](NOTICE), the package
[NOTICE](packages/coding-agent/NOTICE), [MIT license](LICENSE), and
[Apache-2.0 license](packages/coding-agent/LICENSE-APACHE).

© 2025 Mario Zechner  
© 2025-2026 Can Bölük

_Guardian fork: model-reviewed approvals for terminals that stay open._

- [Guardian fork](https://github.com/weddle/oh-my-pi)
- [Guardian documentation](docs/approval-mode.md)
- [Changelog](CHANGELOG.md)
- [Upstream Oh My Pi](https://github.com/can1357/oh-my-pi)
- [OpenAI Codex Guardian reference](https://github.com/openai/codex/tree/4d1f66b/codex-rs/core/src/guardian)
- [MIT license](LICENSE)
- [Apache-2.0 Guardian license](packages/coding-agent/LICENSE-APACHE)
- [Guardian attribution notice](packages/coding-agent/NOTICE)
