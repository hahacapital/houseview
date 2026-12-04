# Runner probe (plan 6 F2 Step 0, recorded 2026-12-04)

Versions: `codex --version` → `codex-cli 0.173.0`; `claude --version` → `2.1.335 (Claude Code)`.
Only `--help` / `--version` output and `strings` on the codex binary were read. No model call, no login check, no MCP server started.

## codex

- Structured output: `codex exec --output-schema <FILE>` ("Path to a JSON Schema file describing the model's final response shape"). The flag is also accepted by `codex exec resume`. The answer is the final `agent_message` text, which the runner parses as JSON and checks against the zod schema.
- Resume: `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]`. SESSION_ID is the UUID from `thread.started.thread_id` (PROBE.md), or a thread name. `--last` picks the newest session.
  - `resume` accepts: `-c`, `--enable`/`--disable`, `--json`, `--output-schema`, `--skip-git-repo-check`, `--ignore-user-config`, `--ignore-rules`, `-m`, `--ephemeral`, `-o`.
  - It does **not** accept `--sandbox`/`-s` or `-C`/`--cd`. The runner passes `-c sandbox_mode="read-only"` (a config key: `sandbox_mode` appears in the binary) and runs in the spawn cwd. For a resume, that cwd is the work dir of the attempt that owns the session.
  - The runner writes `-- <SESSION_ID> <PROMPT>` after the options. UNVERIFIED: that clap takes `--` before the two positionals of `resume`. Check this with the first `selfcheck --live` or G's `needs_input` work.
  - A first run that will be resumed must not use `--ephemeral` ("Run without persisting session files to disk"). The runner never passes it, so codex session files persist under `CODEX_HOME`.
- New flags since plan 4: `--ignore-rules` ("Do not load user or project execpolicy `.rules` files"). The runner adds it, in both forms.
- MCP server config keys found in the binary (`strings`): `enabled_tools`, `disabled_tools`, `default_tools_approval_mode`, `tool_timeout_sec`, `env_vars`. The runner sets `mcp_servers.houseview.enabled_tools` to the scope's tools, so main-only tools are not listed to codex at all. That is defence in depth: the token still refuses them.
- Token in the command line: codex takes the MCP server's env only as `-c mcp_servers.houseview.env={...}`, so `HOUSEVIEW_TOKEN` appears in `/proc/<pid>/cmdline`. `env_vars` (forward named variables from the parent env) exists in the binary, but its exact semantics are unverified. A wrong guess would start the shim **without** a token, which means main-agent rights. So the runner keeps the token in `env={...}`. Exposure is limited: the daemon socket is 0600 inside a 0700 dir, the token lives for the wall clock plus 5 minutes, and it is revoked when the attempt ends. Revisit once `env_vars` is verified.

## claude

- `--json-schema <schema>` takes the schema text inline ("only works with --print"). With `--output-format json` the structured output is the top-level `structured_output` (PROBE.md, judge). With `stream-json`, the runner reads `structured_output` from the `result` event. If it is missing there, the runner falls back to parsing `result.result` as JSON. UNVERIFIED for stream-json.
- `-r, --resume [value]` resumes by session ID or name. `--session-id <uuid>` and `--fork-session` exist too.
- `--no-session-persistence`: sessions "can't be resumed". The runner does not pass it (G and H2 resume sessions).
- `--system-prompt-snapshot` (default on): the system prompt, `--append-system-prompt` included, is recorded on the first request, and "every later request and resume sends the record as-is, even when a later launch passes different text". A resumed run therefore keeps the skill text from its first attempt. Passing it again is harmless.
- `--tools ""`, `--allowedTools`/`--disallowedTools` (comma or space separated), `--setting-sources`, `--strict-mcp-config`, `--permission-mode`, `--max-budget-usd` are present as in PROBE.md. `--max-turns` is not in `--help` but was accepted in the plan 4 probe; the evals still pass it.
- Session id: `session_id` on `system/init` and on `result` (PROBE.md).
- Claude stores sessions per project directory. UNVERIFIED: whether `--resume <id>` finds a session started in another cwd. To be safe, the runner resumes in the work dir of the attempt that owns the session.
