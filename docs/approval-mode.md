# Tool approval mode

Tool approval has two independent inputs:

1. **Tool declaration** — every tool may declare an `approval` tier:
   - `read`: reads data or updates UI-only session metadata.
   - `write`: mutates workspace/session state but does not execute arbitrary code.
   - `exec`: executes code, shells out, drives a browser, spawns agents, or performs similarly broad actions.
2. **User policy** — `tools.approval.<toolName>: allow | deny | prompt` overrides the mode for that tool unless a non-yolo safety override forces a prompt.

Tools without an `approval` declaration are treated as `exec`. This is the safe default for unknown custom tools. MCP server tools declare `write`.

## Root modes

Configure `tools.approvalMode` in `/settings`, select it with `/guardian`, or
pass `--approval-mode` for one process. The mode creates the normal omp
authorization boundary; Guardian changes who answers at that boundary.

| Mode | Auto-approves | Normal interactive omp | Headless without a reviewer | Headless with Guardian configured |
| --- | --- | --- | --- | --- |
| `write` | `read`, `write` | Ask the human for `exec`. | Block `exec` because no UI can answer. | Guardian reviews `exec`. |
| `ask` | `read` | Ask the human for `write` and `exec`. | Block `write` and `exec` because no UI can answer. | Guardian reviews `write` and `exec`. |
| `approve-for-me` | `read` | Guardian reviews `write` and `exec`, replacing the human prompt. | Guardian is explicitly requested; reviewer failure blocks the call. | Guardian reviews `write` and `exec`. |
| `yolo` (default) | `read`, `write`, `exec` | Execute every tier without ordinary approval. | Execute every tier unattended. | Guardian is normally idle because no escalation exists. |

“Guardian configured” means an explicit `modelRoles.guardian` is set or the
authenticated Codex default reviewer is available. Write and Ask retain
normal omp's human approval semantics in an interactive session. In a headless
session, the same escalation would otherwise block because print mode, the SDK,
and CI have no human prompt surface. Routing that escalation to Guardian
preserves the checkpoint, produces a durable verdict, and fails the individual
call closed if review cannot complete.

That is materially different from Yolo. Yolo removes the checkpoint and
automatically executes all three tiers; merely configuring a Guardian model does
not make Yolo review those calls. **Approve for me** instead uses the same
write/exec boundary as **Ask** and explicitly chooses Guardian as reviewer on
interactive and headless surfaces.

`--auto-approve` and `--yolo` force `tools.approvalMode: yolo` for the session.

## Guardian automatic review

Guardian runs a session-scoped reviewer `Agent` from the existing outer tool
wrapper. The reviewer may call bounded local `read`, `grep`, and `glob` tools
before terminating the review with exactly one `guardian_verdict` call. An
allow continues the normal approved path; a denial or reviewer failure
returns a blocking tool error. It never runs for a call already allowed by
the active mode, `tools.approval.<tool>`, or an inherited approval grant
covering the same or a lower tier within the currently authorized root
action tree.

There is one user-facing root selector, not a separate Guardian toggle:

- `/settings` persists **Write**, **Ask**, **Approve for me**, or **Yolo**.
- `/guardian` opens the same four-choice picker and changes only the running
  session.
- `/guardian status` reports that same active root approval mode.

Selecting **Approve for me** takes effect immediately. A Guardian allow replaces
the human prompt for that call and adds a visible `Auto-reviewer approved ...
this time` transcript card.

Headless Write/Ask sessions automatically delegate an escalation when
`modelRoles.guardian` is configured or authenticated Codex is available. This
keeps print mode, the SDK, and CI usable without adding a second root control.
The internal advanced setting `guardian.mode: off` disables only this implicit
headless fallback; explicit `tools.approvalMode: approve-for-me` still means
Guardian.

The default reviewer is `openai-codex/codex-auto-review`. Override it with a
qualified model selector:

```yaml
modelRoles:
  guardian: anthropic/claude-sonnet-4-5
```

An explicit override wins whenever it resolves. If either that override or the
default reviewer is missing, an interactive session asks whether to assign the
exact current primary model to `modelRoles.guardian` for this session or switch
to **Ask** and show the normal human approval prompt. Cancellation chooses Ask.
No substitution occurs without that decision. Reviews use low reasoning effort
when the selected model supports it, otherwise that model's default effort.

### Failure posture

Every automatic approval, interactive reviewer substitution, denial, and
reviewer failure is visible and recorded. Infrastructure failures block one
action but do not terminate the session.

| State | Behavior |
| --- | --- |
| Headless Write/Ask, no explicit Guardian role, no authenticated Codex | No reviewer is configured; the approval remains blocked because no interactive UI exists. |
| Default or explicit reviewer cannot be resolved, interactive UI available | Prompt once to use the exact current primary model as the session's Guardian reviewer or switch the session to Ask. The Ask choice sends the pending action to the normal human prompt. |
| Default or explicit reviewer cannot be resolved, no interactive UI | Block that action with a `no-model` reviewer error. Never substitute the primary model. |
| Missing API key, timeout, provider error, or malformed verdict | Block that action as reviewer unavailable; the primary turn may choose another action. |
| Model denial | Block that action and record the denial. |
| Three consecutive denials, or ten denials among the last fifty reviews | Interrupt that agent's run and append a `guardian-breaker` audit entry. |

Allows and reviewer failures reset the consecutive-denial count; only model
denials advance the breaker. There is no separate runtime-failure breaker.

### Human appeal

`/auto-review` lists reachable Guardian denials on the current session branch.
Selecting one sends a visible user-attributed request for the agent to retry
that exact action and arms one elevated re-review. It does not execute the tool,
does not bypass Guardian, and cannot authorize a different action. The retry
still runs through policy, provider safety, and a fresh Guardian verdict.

### Coverage and evidence

Guardian runs at the outermost model-issued approval wrapper, matching the
human approval boundary. An already-authorized root action carries a
bounded, tier-scoped approval grant (`ToolApprovalGrant`); its own nested
dispatches — an approved `xd://` write, an eval bridge call, or any other
wrapped nested tool inside that same root action tree — may inherit that
grant only for a generic same-or-lower-tier prompt. The grant never
suppresses an explicit per-tool prompt, a tool `override`, a hard deny, or a
provider safety check, and it never covers a later, unrelated root action.
The first 64 covered descendant call ids plus an overflow count are recorded
to a durable `guardian-approval-coverage` entry, never injected into the
primary model's context. `xd://` dispatch and the JavaScript/Python/Ruby/Julia
eval bridges now derive this context explicitly; nested dispatch that lacks a
trusted parent context fails closed instead of falling back to `yolo`.
`tools.approval.<tool>: deny` is checked first. Provider
`pending_safety_checks` also stay ahead of Guardian: only a human can
acknowledge them, and they fail closed without a UI.

The reviewer is a session-scoped `Agent`, not a single stateless call. Its
evidence is an entry-shaped session transcript — first and latest user turns
anchored, the remainder filled newest-first under independent
10,000-approximate-token message and tool budgets (2,000/1,000 tokens per
entry, at most 40 recent non-user entries) — plus the resolved tool name, a
bounded argument rendering bound to the complete action by its exact hash, the
approval mode, and the escalation reason, with the action placed last. It may
also call bounded `read`, `grep`, and `glob` tools to inspect
local state inside the session's cwd, its configured additional
directories, and the action's own explicit path arguments before
terminating the review with exactly one `guardian_verdict` call; see the
[README](../README.md#local-inspection-is-bounded-not-a-full-sandbox) for
the exact boundary and its Codex-parity limitations. A first review in a
session builds the reviewer from scratch and sends the full transcript
(`transcriptMode: full`); a later review in the same session reuses that
warm reviewer and its provider-session/prompt-cache identity, sending only
the transcript delta (`delta`), unless a history rewrite or context-pressure
re-prime forces a fresh full resync (`resync`). A concurrent approval that
finds the warm reviewer busy runs against a short-lived fork of its last
committed state instead of serializing behind it or mutating it. The whole
review — every provider turn, inspection call, and forced-verdict correction
— shares one 90-second deadline. Transcript, inspection results, and action
text are all untrusted evidence; subagent instructions are identified as
parent-agent-authored. Secret masking is applied when the session has an
obfuscator.

Every review appends a durable `guardian-verdict` custom entry to session
JSONL: the review/action ids and hash, outcome, risk, authorization,
rationale, the exact `provider/id` dialed, timing, provider-turn and outer
review-attempt counts, review-session kind (`trunk-new` / `trunk-reused` /
`ephemeral`), transcript mode, transcript/action truncation flags, inspection
call count and a bounded masked inspection trace, and whether an appeal was
consumed. Breaker trips append `guardian-breaker`. Visible allow and
interactively confirmed reviewer-selection cards survive transcript reload
but are excluded from the primary model's context.

Guardian's vendored Codex policy describes a tool-equipped investigation
loop; this reviewer now matches that shape within the boundary above. It
still cannot inspect external network state or use vision, and a review that
exhausts its inspection-call, provider-turn, or deadline ceiling decides from
the evidence already gathered rather than blocking indefinitely.

### Subagents

`guardian.subagents` controls headless child sessions. It defaults to `auto`,
which follows the root approval mode so that choosing Approve for me does not
leave spawned children unreviewed:

| Value | Child behavior |
| --- | --- |
| `auto` (default) | Follow the root: `approve-for-me` guards children as `ask`; any other root mode leaves them at `yolo`. |
| `off` | Always preserve legacy `yolo` subagent behavior. |
| `write` | Auto-approve `read`/`write`; send `exec` escalations to the child's Guardian. |
| `ask` | Auto-approve `read`; send `write` and `exec` escalations to the child's Guardian. |

`auto` is resolved once by the spawning root and the concrete result is stamped
into the child's settings snapshot, so children and grandchildren inherit a real
mode rather than re-resolving `auto` against their own (non-root) approval mode.

`/guardian subagents <auto|off|write|ask>` changes this setting for children created
later in the running session. It never changes the root approval mode or rewrites
the persisted default. Config sets `guardian.subagents` for new sessions;
`/settings` edits that default persistently. Each child gets its own gate, audit
trail, appeal state, and denial breaker. The settings snapshot, including
`modelRoles.guardian`, propagates to children and grandchildren; verdicts remain
in each agent's own JSONL.

## User overrides

`tools.approval` is honored in every mode:

```yaml
tools:
  approvalMode: write
  approval:
    bash: prompt
    read: allow
    mcp__filesystem__delete: deny
```

Resolution per tool call:

1. Compute the tool's approval decision from `tool.approval(args)`; omitted means `exec`.
2. Normalize `tools.approval.<tool>` if present; invalid values are ignored.
3. In `yolo` mode, the user policy is used when present; otherwise the call is allowed. Safety `override` reasons do not force a prompt in `yolo`.
4. In non-yolo modes, if the tool sets `override: true`, `deny` is blocked and all other cases prompt, even if user policy says `allow`.
5. Otherwise, a valid user policy wins.
6. Otherwise, the active mode auto-approves or prompts by tier.

## Safety overrides

A tool can force a prompt with object-form approval:

```ts
approval: { tier: "exec", override: true, reason: "Critical pattern detected" }
```

`bash` uses this for critical destructive patterns such as `rm -rf /`, fork bombs, remote-fetch-then-execute, writes to `/etc/passwd`, and host shutdown commands. These surface as `reason` in the approval prompt, but in `yolo` mode they are auto-approved unless a user policy for the tool is set to `prompt` or `deny`.

### Native computer safety checks

The disabled-by-default [`computer` tool](./computer-use.md) chooses its tier from the complete ordered batch:

- batches containing only `screenshot` and `wait` use `read`;
- any pointer or keyboard action uses `exec`;
- missing or malformed actions conservatively use `exec`.

Provider safety checks use a stronger gate than ordinary tool approval. Resolution order:

1. `tools.approval.computer: deny` blocks the call immediately.
2. Otherwise, any OpenAI `pending_safety_checks` force an interactive Approve/Deny prompt.
3. `yolo`, `--auto-approve`, per-tool `allow`, and prior xdev approval never acknowledge a provider check.
4. A headless session or unavailable UI fails closed.
5. Explicit approval is recorded only for that call; the result returns the same checks as `acknowledged_safety_checks`.
6. The executor checks the approval marker again before native input.

Provider approval does not authorize the underlying real-world action. On-screen text is untrusted and cannot override direct user instructions. Consequential actions still require point-of-risk confirmation of the exact target, scope, and values unless the user's direct message already authorized them.

## Per-tool prompt details

Tools can add approval-prompt body lines with `formatApprovalDetails(args)`. The standard prompt includes:

- `Allow tool: <name>`
- `Origin: MCP server tool` for unannotated `mcp__...` tools
- `Reason: <reason>` when the tool decision supplies one
- tool-specific details such as command, path, code, browser action, or subagent assignment

## Defining approval on tools

Built-in and custom tools share the same shape:

```ts
export type ToolTier = "read" | "write" | "exec";
export type ToolApprovalDecision = ToolTier | { tier: ToolTier; reason?: string; override?: boolean };
export type ToolApproval = ToolApprovalDecision | ((args: unknown) => ToolApprovalDecision);

approval?: ToolApproval;
formatApprovalDetails?: (args: unknown) => string | string[] | undefined;
```

Examples:

```ts
approval: "read";

approval: (args) => (LSP_READONLY_ACTIONS.has(args.action) ? "read" : "write");

approval: (args) =>
  isCritical(args.command)
    ? { tier: "exec", override: true, reason: "Critical pattern detected" }
    : "exec";
```

## ACP sessions

ACP (`omp acp`) uses the same settings resolver as normal OMP launches. Global `~/.omp/agent/config.yml` applies, project config for the ACP session `cwd` applies, and any `--config <file>` overlays passed to the ACP server process apply to sessions created by that process.

To auto-approve ACP tool calls, set the mode in global or project config:

```yaml
tools:
  approvalMode: yolo
```

Or launch the ACP server with a runtime override or a one-process config overlay:

```bash
omp acp --yolo
omp acp --auto-approve
omp acp --approval-mode yolo
omp acp --config ./acp-yolo.yml   # file contains tools.approvalMode: yolo
```

Precedence is the normal settings precedence: runtime flags (`--approval-mode`, `--auto-approve`, `--yolo`) override `--config` overlays, which override project config, which overrides global config. ACP does not currently define a `session/new`, `session/load`, or `session/resume` approval-policy field, so ACP clients that need per-session yolo should launch a separate `omp acp` process with one of the flags above or with a session-specific `--config` overlay.

`tools.approvalMode: yolo` fully applies to ACP when it is explicitly configured or supplied by a runtime flag. It skips OMP's approval prompts and also skips the ACP client permission gate for `bash`, `edit`, `delete`, and `move` unless `tools.approval.<tool>` is `prompt` or `deny`. The schema default is `yolo`, but default-config ACP sessions still keep the client permission gate; set `tools.approvalMode: yolo` explicitly when the client wants unattended execution.

When ACP approval is required, OMP routes it through the ACP client instead of the terminal TUI. Client-gated `bash`, `edit`, `delete`, and `move` calls use ACP `session/request_permission`; generic approval prompts use form elicitation when the client advertises `elicitation.form`. A rejected, cancelled, or unsupported prompt rejects/cancels the tool call; OMP does not silently allow it.

## Legacy subagent boundary

The `guardian.subagents` setting above replaces the unconditional legacy rule.
Only `off` — or `auto` under a non-`approve-for-me` root — creates subagents with
`tools.approvalMode: yolo`. Every other resolution gives each child a real
approval mode and its own Guardian gate; user `tools.approval.<tool>` policies
continue to apply in every arm.
