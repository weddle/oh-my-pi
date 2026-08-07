# @oh-my-pi/pi-coding-agent

Core implementation package for the `omp` coding agent in the `oh-my-pi` monorepo.

For installation, setup, provider configuration, model roles, slash commands, and full CLI reference, see:
- [Monorepo README (local)](../../README.md)
- [Guardian fork README (GitHub)](https://github.com/weddle/oh-my-pi#readme)

Package-specific references:
- [CHANGELOG](./CHANGELOG.md)
- [Guardian provenance and third-party notices](./NOTICE)
- [MIT license](./LICENSE-MIT)
- [Apache-2.0 license](./LICENSE-APACHE)
- [MCP configuration guide](../../docs/mcp-config.md)
- [MCP runtime lifecycle](../../docs/mcp-runtime-lifecycle.md)
- [MCP server/tool authoring](../../docs/mcp-server-tool-authoring.md)
- [DEVELOPMENT](./DEVELOPMENT.md)

## Guardian provenance

This fork includes a source-guided TypeScript adaptation of OpenAI Codex's
automatic approval reviewer, pinned for the port at Codex commit `4d1f66b`.
The Codex policy assets and several small prompt strings are retained verbatim;
the files under `src/guardian/` with Apache-2.0 headers substantially adapt the
review lifecycle, transcript selection, verdict, appeal, and denial-breaker
behavior for Oh My Pi.

This is not a clean-room implementation and is not an official OpenAI or
upstream Oh My Pi release. Public Codex history credits
[Charley Cunningham](https://github.com/charley-oai) with the foundational
Guardian flow, [Won Park](https://github.com/won-openai) with Auto-Review
serialization, appeals, and the rolling-window denial breaker,
[Dylan Hurd](https://github.com/dylan-hurd-oai) with the initial denial
short-circuit, [Jeff Harris](https://github.com/jeffsharris) with the reviewer
model route, [Ollie Mason](https://github.com/olliem-oai) with the policy-template
update copied by this fork, and [Celia Chen](https://github.com/celia-oai) with
provider-specific routing. The
[fork README](https://github.com/weddle/oh-my-pi#guardians-codex-provenance)
links the relevant merged pull requests.

See [NOTICE](./NOTICE) for the exact verbatim/adapted inventory, modification
notice, and source links.

## License

This package combines MIT-licensed Oh My Pi/Pi code with Apache-2.0 Guardian
material and declares `MIT AND Apache-2.0`. The applicable license follows the
file-level notices and inventory in [NOTICE](./NOTICE); copies are distributed
as [LICENSE-MIT](./LICENSE-MIT) and [LICENSE-APACHE](./LICENSE-APACHE), and are
embedded with the notice in standalone builds. Run `omp licenses` (or
`omp license`) to print the complete texts.

## Memory backends

The agent supports three mutually-exclusive memory backends, selected via the `memory.backend` setting (Settings → Memory tab, or `~/.omp/config.yml`):

- `off` (default) — no memory subsystem runs.
- `local` — existing rollout-summarisation pipeline; writes `memory_summary.md` and consolidated artifacts under the agent dir.
- `hindsight` — talks to a [Hindsight](https://hindsight.vectorize.io) server (Cloud or self-hosted Docker), retains transcripts every Nth user turn, recalls memories on the first turn of a session, and exposes `retain`, `recall`, and `reflect`.

### Hindsight quickstart

1. Run a Hindsight server (Cloud or `docker run -p 8888:8888 ghcr.io/vectorize-io/hindsight:latest`).
2. Set `memory.backend = "hindsight"` and `hindsight.apiUrl = "http://localhost:8888"` (or your Cloud URL).
3. Optional environment overrides (env wins over settings):
   - `HINDSIGHT_API_URL`, `HINDSIGHT_API_TOKEN` — connection
   - `HINDSIGHT_BANK_ID`, `HINDSIGHT_DYNAMIC_BANK_ID`, `HINDSIGHT_AGENT_NAME` — bank addressing
   - `HINDSIGHT_AUTO_RECALL`, `HINDSIGHT_AUTO_RETAIN`, `HINDSIGHT_RETAIN_MODE` — lifecycle
   - `HINDSIGHT_RECALL_BUDGET`, `HINDSIGHT_RECALL_MAX_TOKENS` — recall sizing
   - `HINDSIGHT_BANK_MISSION`, `HINDSIGHT_DEBUG`

Switching backends mid-session immediately replaces the live backend, memory tools, listeners, and system-prompt context. Existing users with `memories.enabled = true|false` are migrated to `memory.backend = "local"|"off"` exactly once on first launch; afterward, `memory.backend` is the sole runtime selector.
