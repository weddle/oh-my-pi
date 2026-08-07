<p align="center">
  <img src="assets/guardian-hero.webp" alt="gomp — Guardian of my pi" title="gomp — Guardian of my pi">
</p>

<h1 align="center">gomp — Guardian of my pi</h1>

<p align="center">
  <strong>A personal fork of <a href="https://github.com/can1357/oh-my-pi">Oh My Pi (omp)</a> with model-based approval review.</strong>
</p>

<p align="center">
  <a href="https://github.com/weddle/oh-my-pi/branches"><img src="https://img.shields.io/badge/fork-Guardian-8250DF?style=flat&colorA=222222" alt="gomp Guardian fork"></a>
  <a href="https://github.com/weddle/oh-my-pi/actions"><img src="https://img.shields.io/github/actions/workflow/status/weddle/oh-my-pi/ci.yml?style=flat&colorA=222222&colorB=3FB950" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/weddle/oh-my-pi?style=flat&colorA=222222&colorB=58A6FF" alt="License"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&colorA=222222&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/Rust-DEA584?style=flat&colorA=222222&logo=rust&logoColor=white" alt="Rust"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f472b6?style=flat&colorA=222222" alt="Bun"></a>
</p>

**gomp** — "Guardian of my pi" — is a personal fork of
[Oh My Pi (`omp`)](https://github.com/can1357/oh-my-pi) by
[Can Bölük](https://github.com/can1357) that adds one thing: **Guardian**, a
model-based approval reviewer that can answer tool-call escalations in place of
the human at the keyboard.

**Everything omp itself does is documented in
[README-omp.md](README-omp.md)** — the full upstream README at our pinned base,
carried verbatim. This README covers only what gomp adds and changes. The
binary is `gomp`, but the configuration and session directory is still `~/.omp`:
see [Compatibility with omp](#compatibility-with-omp).

**Not affiliated with Oh My Pi.** This repository is not an official release of
Oh My Pi or of OpenAI Codex. The official omp packages and installers at
[`omp.sh`](https://omp.sh) do **not** include this fork's Guardian changes, and
neither the upstream omp/Pi maintainers nor OpenAI endorse or sponsor it.

**60+** providers · **31** built-in tools · **14** lsp ops · **28** dap ops · **~80k** lines of Rust core.

> [!WARNING]
> **Guardian is still being tested. Use it at your own risk.** Guardian is an
> approval reviewer, not a sandbox or security boundary. A mistaken approval
> can permit a destructive tool call to run. Review the configuration and
> durable audit trail before relying on it for unattended work. Feedback and
> reproducible issue reports are welcome.

## What gomp is

gomp is a substantial, independently maintained fork of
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
**current upstream base** — presently `8baa3300b` (upstream tag `v17.2.3`) —
and gains a new base entry at every future rebase. The working branch is
`guardian-omp`.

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
`gomp licenses` (or `gomp license`) to print them, including from a standalone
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

> **Alpine / musl:** the prebuilt musl binary links `libstdc++`/`libgcc` dynamically, which stock Alpine does not ship. Install them first: `apk add libstdc++ libgcc`.

**Homebrew**

```sh
brew install can1357/tap/omp
```

**Bun (recommended)**

```sh
bun install -g @oh-my-pi/pi-coding-agent
```

**Windows (PowerShell)**

```powershell
irm https://omp.sh/install.ps1 | iex
```

**Pinned versions (mise)**

```sh
mise use -g github:can1357/oh-my-pi
```

macOS · Linux · Windows · bun ≥ 1.3.14

### Shell completions

`omp` generates its own completion scripts for **bash**, **zsh**, and **fish** from the live command/flag metadata, so they never drift from the actual CLI. Subcommands, flags, and enum values complete statically; model names (`--model`, `--smol`, `--slow`, `--plan`) resolve against the bundled model catalog and `--resume` against your on-disk sessions.

```sh
# zsh — add to ~/.zshrc (or write the output into a file on your $fpath)
eval "$(omp completions zsh)"

# bash — add to ~/.bashrc
eval "$(omp completions bash)"

# fish
omp completions fish > ~/.config/fish/completions/omp.fish
```

## Every tool, _benchmaxxed_.

Edits that land on the first attempt. Reads that summarize files instead of dumping their content. Searches that return instantly. Pick any model — omp will get it right.

| model            | metric       | what                                                                  |
| ---------------- | ------------ | --------------------------------------------------------------------- |
| Grok Code Fast 1 | 6.7% → 68.3% | Tenfold lift the moment the edit format stops eating the model alive. |
| Gemini 3 Flash   | +5 pp        | Over str_replace — beats Google's own best attempt at the format.     |
| Grok 4 Fast      | −61% tokens  | Output collapses once the retry loop on bad diffs disappears.         |
| MiniMax          | 2.1×         | Pass rate more than doubles. Same weights, same prompt.               |

- `read` : summarized snippets · ideal defaults · selector hit rate
- `grep` : fastest in the west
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

web_search chains twenty-three ranked providers and hands whatever URLs it finds straight to read. Arxiv PDFs, GitHub pages, Stack Overflow threads come back as structured markdown with anchors intact — the same tool surface you use on local files. Cite, follow, quote, never lose where you came from.

![omp TUI: web_search returns 10 ranked Perplexity sources for inference-time compute scaling, the agent picks an arxiv paper, calls read https://arxiv.org/pdf/2604.10739v1, and summarizes the paper's headline result with real numbers.](https://omp.sh/clips/web-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/web.mp4)_

### 09 · Unapologetically native. Even on Windows.

Other agents shell out to rg, grep, find, and bash. On many machines those binaries don't exist, and on the ones where they do, every call costs a fork-exec round-trip. omp links the real implementations into the process. ripgrep, glob, find: in-process. brush is the bash — with sessions that survive across calls, and 46 vendored coreutils (ls, sed, sort, xargs, even jq via jaq) that run as in-process builtins, zero fork/exec. The same omp binary runs on macOS, Linux, and Windows — no WSL bridge.

### 10 · Code review with priorities and a verdict

Get a clear verdict on whether the change ships, with every issue ranked P0 through P3 and scored for confidence. /review spawns dedicated reviewer subagents that sweep branches, single commits, or uncommitted work in parallel. You tackle what blocks release first; nothing important hides in a wall of prose.

### 11 · Hashline: edit by content hash

Perfect edits, fewer tokens. The model points at anchors instead of retyping the lines it wants to change, so whitespace battles and string-not-found loops just stop happening. Edit a stale file and the anchors diverge — we reject the patch before it corrupts anything. Grok 4 Fast spends 61% fewer output tokens on the same work.

### 12 · GitHub is just another filesystem

Other harnesses bolt on gh_issue_view, gh_pr_view, gh_search — each with its own parameters the agent has to learn and you have to debug. We skipped that. read already handles paths; PRs are paths. One interface to teach the model, one surface to keep correct.

### 13 · Memory the agent curates

The agent remembers your codebase between sessions. It writes facts mid-run with retain, captures reusable lessons with learn, pulls them back with recall, and compresses each session into a mental model that loads on the first turn of the next one. Pick the engine with `memory.backend` — local, Hindsight, or Mnemopi. Project-scoped by default, so what it learns about this repo stays with this repo.

### 14 · ACP: editor-drivable agent

Run omp inside Zed and you get the same agent you drive from the terminal — reading the buffer you're actually looking at, writing through the editor's save path, spawning shells in the editor's terminal. Destructive tools pause for a permission prompt you can answer once and forget. No bridge, no plugin, no second brain to keep in sync.

### 15 · Inherits what your other tools already wrote

Every other agent ships an importer and expects you to convert. omp reads the eight formats already on disk in their native shape — Cursor MDC, Cline .clinerules, Codex AGENTS.md, Copilot applyTo, and the rest. No migration script, no YAML-to-TOML port, no "supported subset" footnotes. The config your team wrote last quarter still works tonight.

### 16 · omp commit: atomic splits, validated messages

omp reads the working tree through git_overview, git_file_diff, and git_hunk, then splits unrelated changes into atomic commits ordered by their dependencies. Cycles are rejected before anything is written. Source files score above tests, docs, and configs, so the headline commit is the one that matters. Lock files are excluded from analysis entirely.

### 17 · Read PRs. _Walk skills._ Pull JSON out of subagents.

Sixteen internal schemes — `pr://`, `issue://`, `agent://`, `skill://`, `ssh://`, and the rest — resolve transparently inside every FS-shaped tool the agent already calls. `read pr://1428` returns the same shape as `read src/foo.ts`. `grep` walks a diff like a directory. `agent://<id>/findings.0.path` pulls a field out of a subagent's output by path.

![omp TUI reading pr://can1357/oh-my-pi/1063 and then /diff/1, showing hunk headers, added lines, and a [MODIFIED] (+12 -0) summary.](https://omp.sh/captures/pr.webp)

### 18 · Conflict resolution, made easy.

Each merge conflict becomes one URL. The agent writes `@theirs`, `@ours`, or `@base` to `conflict://N` and the file resolves cleanly. Bulk form: `conflict://*`.

![omp TUI: ✓ Read src/session.ts (⚠ 1 conflict), then ✓ Write conflict://1 · 1 line with content @theirs, then a confirmation 'Resolved.'](https://omp.sh/clips/conflict-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/conflict.mp4)_

### 19 · Preview, then accept.

`ast_edit` returns a _(proposed)_ card with the replacement count. The change is staged. The agent writes a one-line reason to `xd://resolve`; the TUI turns it into an **Accept** card and the disk move happens — atomic, all or nothing.

![omp TUI: ✓ AST Edit: console.log($X) (proposed) 3 replacements · 1 file, then ✓ Accept: 3 replacements in 1 file (AST Edit), followed by 'Applied 3 replacements in src/auth.ts.'](https://omp.sh/clips/codemod-poster.webp)

_[Watch the capture ↗](https://omp.sh/clips/codemod.mp4)_

### 20 · Drives a _real browser_. _Or your Slack?_

Stealth's on by default, so pages see a normal user instead of a headless bot. The same API drives any Electron app in place — point it at Slack and the agent reads your DMs the way it reads the web. Or skip the sandbox entirely: the browser relay extension lets the agent adopt the Chrome tabs you already have open, without stealing focus.

![omp TUI driving the browser tool against DuckDuckGo](https://omp.sh/captures/browser.webp)

### 21 · Hands on the desktop itself

`computer` runs persistent JavaScript against the real host: enumerate windows and displays, capture screenshots, send native input, walk the OS accessibility tree, touch the clipboard. Not the browser tool, no DOM — the same desktop you're looking at.

## Whatever the task needs, _it's already in the box_.

31 tools live in the same namespace as `read` and `bash`. Pin the active set with `--tools read,edit,bash,…`; rarely used discoverable tools stay behind `xd://` devices. `read xd://` lists them, and `write xd://<tool>` runs one when `tools.xdev` is enabled.

**Files & search**

- `read` — files, dirs, archives, SQLite, PDFs, notebooks, URLs, remote `ssh://` paths, and internal `://` schemes through one path.
- `write` — create or overwrite a file, archive entry, or SQLite row.
- `edit` — hashline patches with content-hash anchors and stale-anchor recovery.
- `ast_edit` — structural rewrites previewed before apply, via ast-grep.
- `ast_grep` — structural code queries over 50+ tree-sitter grammars.
- `grep` — regex over files, globs, and internal URLs.
- `glob` — glob-based path lookup; reach for `grep` when you need content matches.

**Runtime**

- `bash` — workspace shell with 46 in-process coreutils, optional PTY, and background-job dispatch.
- `eval` — persistent Python and JavaScript cells with shared prelude and tool re-entry.

**Code intelligence**

- `lsp` — diagnostics, navigation, symbols, renames, code actions, raw requests.
- `debug` — drive a DAP session — breakpoints, stepping, threads, stack, variables.
- `security_scan` — plan and run native security reviews; drives Codex Security cloud scans.

**Coordination**

- `task` — fan out subagents in parallel, optionally workspace-isolated.
- `hub` — message live agents, wait on or cancel background jobs, and supervise long-running processes.
- `todo` — ordered mutations over the session todo list with phase tracking.
- `ask` — structured follow-up questions for interactive runs.

**Desktop & web**

- `browser` — Puppeteer tabs over headless Chromium, CDP-attached apps, or your own Chrome via the relay.
- `computer` — persistent JS against the host desktop: windows, screenshots, native input, AX tree, clipboard.
- `web_search` — one query across configured providers, returning answer plus citations.
- `github` — GitHub CLI ops — repo, PR, issues, code search, Actions run-watch.
- `generate_image` — generate or edit raster images via Gemini, GPT, or xAI Grok image models.
- `inspect_image` — vision-model analysis of a local image file.
- `tts` — text-to-speech via xAI Grok Voice — five built-in voices, WAV or MP3.

**Memory & skills**

- `checkpoint` — mark conversation state for a later collapse-and-report.
- `rewind` — prune exploratory context, keep a concise report.
- `retain` — queue durable facts into the active memory bank.
- `recall` — search the memory bank for raw memories.
- `reflect` — synthesize an answer over the bank.
- `memory_edit` — update, forget, or invalidate stored memories by id.
- `learn` — capture a reusable lesson; optionally promote it into a managed skill.
- `manage_skill` — create, update, or delete an isolated managed skill.

Setting-gated, off by default: `github`, `security_scan`, `generate_image`, `tts`, `checkpoint`, `rewind`, and the memory tools (`retain`/`recall`/`reflect`/`memory_edit`, per `memory.backend`). `inspect_image` activates automatically when the active model can't see.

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

## Sixty-plus providers, a thousand models, _one /model away_.

Ten roles route work by intent. `default` for normal turns. `smol` for cheap subagent fan-out. `slow` for deep reasoning. `plan` for plan mode. `commit` for changelogs. Plus `vision`, `designer`, `task`, `advisor`, and `tiny` for their namesakes. Override at launch with `--smol`, `--slow`, or `--plan`; cycle through the configured models for the active role with `Ctrl+P`. Swap the active model mid-session with the `/model` slash command.

Auth tags below: `oauth` signs in with your provider account, `plan` routes through a coding-plan subscription, `local` runs against a local server with the key optional.

### Frontier APIs

Direct APIs and gateways. Mix providers per role.

Anthropic `oauth` · OpenAI · OpenAI Codex `oauth` · Google Gemini · Google Vertex · Google Antigravity `oauth` · xAI · SuperGrok `oauth` · DeepSeek · Mistral · Groq · Cerebras · Fireworks · Together · Baseten · Hugging Face · NVIDIA · Meta · Amazon Bedrock · Azure OpenAI · SiliconFlow · GMI Cloud · CoreWeave · Sakana AI · OpenRouter · Synthetic · Vercel AI Gateway · Cloudflare AI Gateway · Wafer Serverless

### Coding plans

Subscription-routed. `/login` attaches the session.

Cursor `oauth` · GitHub Copilot `oauth` · GitLab Duo · Devin `oauth` · Kimi Code `plan` · Moonshot · MiniMax Coding Plan `plan` · MiniMax Coding Plan CN `plan` · Alibaba Coding Plan `plan` · Qwen Portal `oauth` · Z.AI / GLM Coding Plan `plan` · Zhipu Coding Plan `plan` · Xiaomi MiMo · Qianfan · Umans `plan` · NanoGPT · Novita · Venice · Kilo · ZenMux · OpenCode Go · OpenCode Zen

### Run it yourself

OpenAI-compatible `/v1/models`. Local instances skip the key.

Ollama `local` · Ollama Cloud · LM Studio `local` · llama.cpp `local` · vLLM `local` · LiteLLM

### Custom OpenAI-compatible providers

Define custom providers in `~/.omp/agent/models.yml`:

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
> gomp's Guardian reviewer can call `read`, `grep`, and `glob` before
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
serves an upstream `omp` and `gomp` side by side.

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

- **Custom providers** — Declare anything that speaks `openai-completions`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `anthropic-messages`, `bedrock-converse-stream`, `google-generative-ai`, `google-gemini-cli`, or `google-vertex` in `~/.omp/agent/models.yml`.
- **Fallback chains** — Per-role or per-model chains under `retry.fallbackChains`. When the primary throws 429s or hits a quota wall, the next entry takes the rest of the turn — restored on cooldown.
- **Path-scoped models** — Scope `enabledModels` and `disabledProviders` entries to a `path:` prefix to pin a different model set on one repo without touching the global config. Scoped entries cover the path and everything under it.
- **Round-robin credentials** — Stack API keys per provider and the runtime rotates with session affinity and per-credential backoff. Useful when one key would burn its quota by lunch.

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

## Twenty-three backends. _One tool the agent already knows_.

`web_search` is built in, not bolted on. `auto` walks a twenty-three-provider chain; pin one by name if you already pay for it. Behind every hit, site-aware extraction turns GitHub, registries, arXiv, Stack Overflow, and docs into structured markdown — anchors and link targets survive.

See [`docs/approval-mode.md`](docs/approval-mode.md) for the complete failure
posture, audit schema, coverage boundaries, and appeal semantics.

## Compatibility with omp

gomp strives for **full backwards compatibility with omp configs and
sessions**. Only the user-visible name changed: the binary, the help usage,
the completions, and the welcome banner say `gomp`, while every on-disk
contract stays on the `omp` name.

Twenty-three backends. Pin one, or let `auto` walk the chain in order.

| provider     | auth                                      |
| ------------ | ----------------------------------------- |
| `auto`       | chain                                     |
| `perplexity` | `PERPLEXITY_API_KEY` (anonymous fallback) |
| `gemini`     | oauth                                     |
| `anthropic`  | oauth                                     |
| `codex`      | oauth                                     |
| `xai`        | oauth or `XAI_API_KEY`                    |
| `zai`        | `ZAI_API_KEY`                             |
| `exa`        | `EXA_API_KEY` (or mcp)                    |
| `tinyfish`   | `TINYFISH_API_KEY`                        |
| `jina`       | `JINA_API_KEY`                            |
| `kagi`       | `KAGI_API_KEY`                            |
| `tavily`     | `TAVILY_API_KEY`                          |
| `firecrawl`  | `FIRECRAWL_API_KEY` (keyless fallback)    |
| `brave`      | `BRAVE_API_KEY`                           |
| `kimi`       | `/login kimi-code` or search key          |
| `parallel`   | `PARALLEL_API_KEY`                        |
| `synthetic`  | `SYNTHETIC_API_KEY`                       |
| `searxng`    | self-hosted                               |
| `duckduckgo` | no key                                    |
| `startpage`  | no key                                    |
| `google`     | no key (browser)                          |
| `ecosia`     | no key (browser)                          |
| `mojeek`     | no key (browser)                          |
| `public`     | no key (all of the above, consolidated)   |

| Surface | Location | Status |
| --- | --- | --- |
| Agent directory | `~/.omp/agent/` (or the XDG layout, `$XDG_DATA_HOME/omp/…`) | Unchanged |
| Global and project config | `~/.omp/agent/config.yml`, project `config.yml` | Unchanged |
| Model overrides | `~/.omp/agent/models.yml` | Unchanged |
| Sessions and rollouts | `~/.omp/agent/sessions/` JSONL | Unchanged format |
| Logs | `~/.omp/logs/omp.<date>.<pid>.log`, `omp-debug.log`, `omp-crash.log` | Unchanged |

That split is deliberate in the source: `APP_NAME` in
[`packages/utils/src/dirs.ts`](packages/utils/src/dirs.ts) remains `"omp"`
because it names the path contract, and the new `CLI_NAME` (`"gomp"`) beside it
names the binary. So one config directory serves both binaries side by side:
an upstream `omp` on the same machine keeps the configuration and sessions it
always had, and gomp resumes sessions upstream wrote. Everything Guardian adds
is *additive* — new keys in namespaces upstream ignores, new custom session
entries upstream skips.

### Config syntax additions

| Key | Values (default) | What it does | An upstream `omp` reading the same file |
| --- | --- | --- | --- |
| `guardian.reviewer` | `always` \| `headless` \| `off` (`always`) | Who answers an escalation: Guardian, or the human. | Unknown top-level namespace — ignored. |
| `guardian.subagents` | `auto` \| `off` \| `write` \| `ask` (`auto`) | How child sessions spawned by `task` are guarded. | Ignored (same namespace). |
| `modelRoles.guardian` | any model selector, e.g. `openai-codex/codex-auto-review` | Which model reviews escalations. | Unknown role in a known map — ignored; other roles unaffected. |
| `retry.fallbackChains.<reviewer>` | upstream syntax, no extension | Reviewer fallback when the primary reviewer is unavailable. | Plain upstream key; behaves as upstream defines. |
| legacy `tools.approvalMode: approve-for-me` | migrates at load to `always-ask` + `guardian.reviewer: always` | Pre-split fork value. | Would be an invalid enum upstream; gomp rewrites it to an upstream-valid one. |
| legacy `tools.approvalMode: ask` | migrates at load to `always-ask` | Pre-split fork value. | Same — the stored value ends up upstream-valid. |
| legacy `guardian.mode` | migrates at load to `guardian.reviewer: headless` \| `off` | Hidden pre-split key. | Ignored (fork namespace). |

`tools.approvalMode` is the one shared key Guardian consults, and gomp never
stores a fork-only value in it: after migration the stored mode is always the
upstream enum (`always-ask` | `write` | `yolo`). When a reviewer is active, the
`yolo` escalation shape is lifted to `always-ask` in memory at the approval
wrapper — never on disk.

### Session and rollout additions

| Entry | Kind | Records | An upstream `omp` loading the same session |
| --- | --- | --- | --- |
| `guardian-verdict` | custom entry (`type: "custom"`) | One durable audit per review: outcome, risk, rationale, action hash, reviewer model, timing, spend, inspection trace. | Preserved verbatim, never in model context. |
| `guardian-approval-coverage` | custom entry | Which descendant call ids a prior approval grant covered (first 64 plus an overflow count). | Preserved verbatim, never in model context. |
| `guardian-breaker` | custom entry | A tripped denial breaker. | Preserved verbatim, never in model context. |
| `guardian-auto-approval` | display-only custom message | The visible card for each automatic approval. | Rendered as an ordinary custom message. |
| `guardian-model-degraded` | display-only custom message | An interactively confirmed reviewer substitution. | Rendered as an ordinary custom message. |
| `guardian-appeal` | user-attributed custom message | The human's appeal of one denial (context for the primary agent; the gate honours only the armed action hash). | Rendered as an ordinary custom message. |

The `guardian-verdict` payload gained these fields in the Codex-parity pass;
all are optional, so older audits load unchanged and newer audits open fine in
any build:

- `action` — typed, masked, length-bounded action payload (command,
  file-write, file-edit, device, task-dispatch, eval, process) alongside the
  legacy `argsPreview` / `actionSummary` strings.
- `startedAtMs` / `completedAtMs` — review lifecycle timestamps.
- `timeToFirstTokenMs` — reviewer latency to its first stream event.
- `usage` — input/output/cache token buckets, `reasoningTokens` when the
  provider reports them, and `cost`, accumulated across every provider turn
  including rolled-back attempts and forced-verdict corrections.
- `inspectionTrace` — bounded, secret-masked evidence from the reviewer's
  `read`/`grep`/`glob` calls.

None of this breaks upstream, by upstream's own design: a `CustomEntry` is
omp's extension-owned record, identified by `customType`, explicitly excluded
from LLM context and left untouched when nothing recognizes it. Sessions
therefore remain mutually resumable — a gomp session opens in an upstream
`omp` with the Guardian audit trail intact but inert, and an upstream session
opens in gomp with nothing missing.


## Roughly **~80,000** lines of Rust, doing the work other harnesses shell out for.

Nine crates, one platform-tagged N-API addon. Search, shell, AST, highlight, PTY, desktop control, image decode, BPE counting — all in-process on the libuv pool. No fork/exec on the hot path. Another ~77k lines ride along vendored: the brush bash fork, a jq engine (jaq), and 46 uutils coreutils compiled straight into the shell.

- Crates: `pi-natives`, `pi-shell`, `pi-ast`, `pi-iso`, `pi-voice`, `pi-walker`, `pi-uu-grep`, `pi-uu-diff`, `pi-uutils-ctx`
- Platforms: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64` — x64 ships dual AVX2 and baseline binaries

Per crate, code lines only:

| Crate         | What it does                                                                           |   ~LoC |
| ------------- | -------------------------------------------------------------------------------------- | -----: |
| pi-shell      | Embedded bash engine · persistent sessions · in-process coreutils dispatch · minimizer | 38,000 |
| pi-natives    | The N-API surface — every module in the table below                                    | 25,000 |
| pi-walker     | Parallel ignore-aware walker + scan cache shared by grep · glob · workspace · shell    |  5,200 |
| pi-iso        | Workspace isolation · apfs · btrfs · zfs · reflink · overlayfs · projfs · rcopy        |  3,300 |
| pi-uu-grep    | ripgrep-backed grep, run as an in-process shell builtin                                |  3,300 |
| pi-ast        | tree-sitter + ast-grep matching, block resolution, structural summaries                |  2,900 |
| pi-voice      | Audio capture/playback · Opus · live WebRTC                                            |  1,000 |
| pi-uu-diff    | Structured diff builtin backed by similar                                              |    500 |
| pi-uutils-ctx | Thread-local stdio/cwd/env so builtins run concurrently without a fork                 |    300 |

Inside `pi-natives`, the per-module breakdown (glue and tests omitted):

| Module        | What it does                                                                      | Powered by                                |   ~LoC |
| ------------- | --------------------------------------------------------------------------------- | ----------------------------------------- | -----: |
| desktop       | Window/display enumeration · screenshot · native input · AX tree for `computer`   | xcap · enigo · OS AX FFI                  | 10,600 |
| grep          | Regex search · parallel/sequential · glob & type filters · fuzzy find             | grep-regex · grep-searcher                |  3,280 |
| text          | ANSI-aware width · truncation · column slicing · SGR-preserving wrap              | unicode-width · segmentation              |  2,070 |
| snapcompact   | Bitmap-frame rasterization + PNG encode for context compression                   | image · png                               |  1,760 |
| keys          | Kitty keyboard protocol with xterm fallback · PHF perfect-hash lookup             | phf                                       |  1,740 |
| ast           | ast-grep pattern matching and structural rewrites                                 | ast-grep-core                             |  1,510 |
| diff          | Structured file diffing for tools and previews                                    | in-tree                                   |  1,030 |
| pty           | Native PTY allocation for sudo · ssh interactive prompts                          | portable-pty                              |    630 |
| crash_handler | Native crash capture and reporting                                                | in-tree                                   |    610 |
| highlight     | Syntax highlighting · 11 semantic categories · 30+ aliases                        | syntect                                   |    550 |
| appearance    | Mode 2031 + native macOS dark/light via CoreFoundation FFI                        | core-foundation                           |    450 |
| task          | Blocking work on libuv thread pool · cancellation · timeout · profiling           | tokio · napi                              |    440 |
| glob          | Discovery with glob · type filters · mtime sort · gitignore respect               | ignore · globset                          |    430 |
| fd            | Filesystem walker for find-tool replacement                                       | ignore                                    |    385 |
| clipboard     | Text copy and image read from system clipboard · no xclip/pbcopy                  | arboard                                   |    370 |
| workspace     | Workspace walker with gitignore + AGENTS.md discovery in one pass                 | ignore                                    |    275 |
| power         | macOS power-assertion API for idle/system/display-sleep prevention                | IOKit FFI                                 |    270 |
| prof          | Circular buffer profiler with folded-stack and SVG flamegraph output              | inferno                                   |    240 |
| file_lock     | Cross-process advisory file locking                                               | in-tree                                   |    210 |
| ps            | Cross-platform process-tree kill and descendant listing                           | libc · libproc · CreateToolhelp32Snapshot |    195 |
| tokens        | O200k / Cl100k BPE token counting · both tables embedded                          | tiktoken-rs                               |     70 |
| html          | HTML to Markdown with optional content cleaning                                   | html-to-markdown-rs                       |     60 |
| sixel         | Terminal image rendering · decode PNG · JPEG · WebP · GIF · resize · SIXEL encode | icy_sixel · image                         |     55 |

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

| omp tool     | ACP route                           |
| ------------ | ----------------------------------- |
| `bash`       | `terminal/create + terminal/output` |
| `read`       | `fs/read_text_file`                 |
| `write`      | `fs/write_text_file`                |
| `edit, bash` | `session/request_permission`        |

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

## Philosophy

omp is a fork of [pi-mono](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner), extended with a batteries-included coding workflow.

Key ideas:

- Keep interactive terminal-first UX for real coding work
- Include practical built-ins (tools, sessions, branching, subagents, extensibility)
- Make advanced behavior configurable rather than hidden

---

## Development

### Getting started from source

Fresh clones need both workspace dependencies and the local Rust/N-API addon before the source CLI can start.

## Install gomp

gomp is distributed from source, not through omp's official installers or npm
package:

```sh
git clone --branch guardian-omp --single-branch https://github.com/weddle/oh-my-pi.git
cd oh-my-pi
bun setup
bun dev
```

`bun setup` installs the Bun workspaces, builds the local Rust/N-API addon, and
links the dev executable into Bun's global bin as **`gomp`**. It never installs
or overwrites an `omp`, so an upstream omp already on the machine keeps
working — and both share the same `~/.omp` configuration.

For a standalone compiled binary:

```sh
bun scripts/build-local-gomp.ts
# → packages/coding-agent/binaries/gomp-darwin-arm64
```

Fresh source builds require Bun 1.3.14. macOS, Linux, and Windows are inherited
upstream targets; Guardian has been exercised end-to-end on macOS, and the
other platforms have not yet received equivalent Guardian smoke coverage. The
local build script above targets the darwin-arm64 host only.

Configuration, sessions, and logs live in `~/.omp` regardless of the binary
name — see [Compatibility with omp](#compatibility-with-omp).

### Updating gomp

Guardian core updates are source-managed. `gomp update`, `gomp update --check`,
and `gomp update --force` intentionally exit nonzero rather than consult or
install an upstream release; `gomp update -l` still updates plugins. Startup
checks for upstream omp releases are disabled by default.

Update an existing checkout explicitly:


```sh
git pull --ff-only origin guardian-omp
bun setup
```

`bun setup` rebuilds the native addon and refreshes the linked `gomp`
executable. Architecture and contribution guidelines for the underlying
platform are in
[packages/coding-agent/DEVELOPMENT.md](packages/coding-agent/DEVELOPMENT.md).

## Monorepo Packages

| Package                                                                       | Description                                                                 |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **[@oh-my-pi/collab-web](packages/collab-web)**                               | Browser guest client, mock host, and local relay for collab live sessions   |
| **[@oh-my-pi/pi-ai](packages/ai)**                                            | Multi-provider LLM client with streaming and model/provider integration     |
| **[@oh-my-pi/pi-catalog](packages/catalog)**                                  | Model catalog: bundled model database, provider descriptors, and identity   |
| **[@oh-my-pi/pi-agent-core](packages/agent)**                                 | Agent runtime with tool calling and state management                        |
| **[@oh-my-pi/pi-coding-agent](packages/coding-agent)**                        | Interactive coding agent CLI and SDK                                        |
| **[@oh-my-pi/pi-tui](packages/tui)**                                          | Terminal UI library with differential rendering                             |
| **[@oh-my-pi/pi-natives](packages/natives)**                                  | N-API bindings for grep, shell, image, text, syntax highlighting, and more  |
| **[@oh-my-pi/omp-stats](packages/stats)**                                     | Local observability dashboard for AI usage statistics                       |
| **[@oh-my-pi/omptype](packages/omptype)**                                     | ArkType-compatible schema validation with lazy JIT compilation              |
| **[@oh-my-pi/pi-utils](packages/utils)**                                      | Shared utilities (logging, streams, dirs/env/process helpers)               |
| **[@oh-my-pi/pi-wire](packages/wire)**                                        | Shared collab live-session protocol types and relay constants               |
| **[@oh-my-pi/hashline](packages/hashline)**                                   | Line-anchored patch language and applier behind the `edit` tool             |
| **[@oh-my-pi/pi-mnemopi](packages/mnemopi)**                                  | Local SQLite memory engine for Oh My Pi agents                              |
| **[@oh-my-pi/snapcompact](packages/snapcompact)**                             | Bitmap-frame context compression package and SQuAD eval suite               |
| **[@oh-my-pi/browser-relay](packages/browser-relay)**                         | Chrome extension that lets the browser tool drive your existing tabs        |
| **[@oh-my-pi/pi-metaharness](packages/metaharness)**                          | Unified benchmark runners, Harbor run storage, REST/SSE API, live dashboard |
| **[@oh-my-pi/typescript-edit-benchmark](packages/typescript-edit-benchmark)** | Edit benchmark suite built on TypeScript source mutations                   |

### Rust Crates

| Crate                                              | Description                                                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **[pi-natives](crates/pi-natives)**                | Core Rust native addon (N-API `cdylib`) used by `@oh-my-pi/pi-natives`; aggregates the crates below |
| **[pi-shell](crates/pi-shell)**                    | Embedded shell / PTY / process management split out of `pi-natives` (wraps `brush-*`)               |
| **[pi-ast](crates/pi-ast)**                        | tree-sitter-based code summarizer and AST utilities (50+ language grammars)                         |
| **[pi-iso](crates/pi-iso)**                        | Task isolation backend resolver: APFS clones, btrfs/zfs reflinks, overlayfs, projfs, rcopy          |
| **[pi-voice](crates/pi-voice)**                    | Audio capture/playback, Opus codecs, and live WebRTC streaming primitives                           |
| **[pi-walker](crates/pi-walker)**                  | Parallel ignore-aware filesystem walker with the scan cache shared by grep, glob, and workspace     |
| **[pi-uu-grep](crates/pi-uu-grep)**                | ripgrep-library-backed grep executed as an in-process shell builtin                                 |
| **[pi-uu-diff](crates/pi-uu-diff)**                | Structured diff builtin backed by the similar crate                                                 |
| **[pi-uutils-ctx](crates/pi-uutils-ctx)**          | Thread-local stdio/cwd/env context so in-process builtins run concurrently                          |
| **[brush-core](crates/vendor/brush-core)**         | Vendored fork of [brush-shell](https://github.com/reubeno/brush) for embedded bash execution        |
| **[brush-builtins](crates/vendor/brush-builtins)** | Vendored bash builtins (cd, echo, test, printf, read, export, etc.)                                 |
| **[jaq](crates/vendor/jaq)**                       | Vendored jq-compatible JSON query engine, run as an in-process builtin                              |
| **uu-\* family** ([crates/vendor](crates/vendor))  | 46 vendored uutils coreutils (ls, sed, sort, xargs, …) executed in-process, no fork/exec            |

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

## Everything else is omp

Guardian is the whole delta. Providers and model routing, the tool surface,
LSP and debugger integration, hashline edits, subagents, collab, RPC and ACP,
the SDK, statusline and themes, memory, and extensibility are upstream Oh My
Pi's work and behave exactly as upstream documents them. Rather than restate
that material and slowly desync from it, this fork carries it verbatim:
[**README-omp.md**](README-omp.md) is upstream's README at the pinned base
`8baa3300b` (tag `v17.2.3`), regenerated at every rebase. For anything newer
than that base, see [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi)
and [omp.sh](https://omp.sh).

## Fork maintenance

This repository follows upstream Oh My Pi while keeping the Guardian delta
explicit and reviewable:

- `guardian-omp` is the only long-lived branch and carries Guardian; there is
  no local `main`. Upstream is tracked as a git remote, and rebases work
  directly off its refs.
- Guardian-specific policy assets retain their original Codex attribution.
- Upstream updates are integrated deliberately and reverified against the
  approval-ordering, audit, appeal, and subagent contracts before publication.
- Fork changes are recorded commit-anchored in [`CHANGELOG.md`](CHANGELOG.md);
  every rebase adds an entry there recording the new upstream base commit and
  regenerates [`README-omp.md`](README-omp.md) from it. Upstream's own release
  notes stay untouched in `packages/coding-agent/CHANGELOG.md` so rebases merge
  cleanly.

The current Guardian line began at omp `v17.1.6` and is verified through
upstream omp `v17.2.3` (`8baa3300b`). Compatibility with later upstream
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

_gomp: model-reviewed approvals for terminals that stay open._

- [gomp (this fork)](https://github.com/weddle/oh-my-pi)
- [Upstream README at our pinned base](README-omp.md)
- [Guardian documentation](docs/approval-mode.md)
- [Changelog](CHANGELOG.md)
- [Upstream Oh My Pi](https://github.com/can1357/oh-my-pi)
- [OpenAI Codex Guardian reference](https://github.com/openai/codex/tree/4d1f66b/codex-rs/core/src/guardian)
- [MIT license](LICENSE)
- [Apache-2.0 Guardian license](packages/coding-agent/LICENSE-APACHE)
- [Guardian attribution notice](packages/coding-agent/NOTICE)
