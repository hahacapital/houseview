# Harness probe (recorded 2026-12-01, claude Haiku 5.5, codex-cli 0.172.0)

Fixtures: claude-stream.jsonl, claude-judge.json, codex-events.jsonl. Paths -> /tmp/hv-probe, session/thread ids -> zero UUID, credential_expires_at removed.
Not recorded: a codex shell command event, a failed/denied claude tool call.

## claude (agent run) - working flag set, first try

`env -u ANTHROPIC_API_KEY claude -p <prompt> --output-format stream-json --verbose --setting-sources "" --strict-mcp-config --mcp-config <json> --tools "" --allowedTools mcp__houseview --permission-mode dontAsk --max-turns 5 --max-budget-usd 0.5 --no-session-persistence --model claude-haiku-5-5`

- dontAsk did NOT block the MCP call (permission_decision accept, source config). Run with `</dev/null` (else a 3s "no stdin" warning on stderr).
- Lines: system/init, assistant(tool_use), rate_limit_event, user(tool_result), assistant(text), result/success.
- init: `mcp_servers: [{name:"houseview",status:"connected",source:"dynamic"}]`; `plugins`: 6 entries, all `path:"builtin"` (cc-plugin-*); `tools`: only `mcp__houseview__*` (10 names, flat string array); `model:"claude-haiku-5-5"`; also cwd, session_id, apiKeySource:"none".
- tool_use: `assistant.message.content[]` item `{type:"tool_use", id, name:"mcp__houseview__series_search", input:{q:"CPI"}}`.
- tool_result: in the next `user` event, `message.content[]` item `{type:"tool_result", tool_use_id (== tool_use.id), content:<string of the tool JSON>}`; also top-level `tool_use_result.structuredContent`. Result string here: `{"result":[]}` (the shim wraps the list in `result`).
- final text: last `assistant` event, content item `{type:"text"}`; also `result.result`.
- result line: `type:"result", subtype:"success", is_error, num_turns, total_cost_usd, duration_ms, usage{input_tokens,output_tokens,...}, modelUsage{"claude-haiku-5-5":{...costUSD}}, permission_denials[]`. Model per assistant event: `message.model`.
- Extra noise events exist (rate_limit_event): parsers must ignore unknown types.

## claude (judge)

`--output-format json --json-schema <schema> --setting-sources "" --strict-mcp-config --tools "" --model claude-haiku-5-5 --max-turns 3 --no-session-persistence`

- Single JSON object. Structured output is in `structured_output` (`{"advice":false}`, an object). `result` is the same JSON as a STRING.
- `total_cost_usd` is top-level. Model name is NOT a top-level field: it is the key of `modelUsage` (`claude-haiku-5-5`).
- stop_reason was "tool_use" yet subtype "success", is_error false, num_turns 2 (the schema is delivered via a synthetic tool): do not treat stop_reason as failure.

## codex

`env -u OPENAI_API_KEY codex exec --json --ephemeral --skip-git-repo-check --ignore-user-config --sandbox read-only -C <tmp> -c mcp_servers.houseview.command=... -c mcp_servers.houseview.args=[...] -c mcp_servers.houseview.env={HOUSEVIEW_HOME="..."} -c mcp_servers.houseview.tool_timeout_sec=360 -c mcp_servers.houseview.default_tools_approval_mode="approve" -c approval_policy="never" <prompt>` (stdin </dev/null)

- APPROVAL BLOCKED MCP with the brief's flags: with only `approval_policy="never"` the call came back `status:"failed"`, `error.message:"MCP tool call requires approval, but approval policy is never"`. Fix (verified): add `-c 'mcp_servers.houseview.default_tools_approval_mode="approve"'`; call then completes.
- Events (one JSON per line, `type`): `thread.started{thread_id}`, `turn.started`, `item.started`/`item.completed{item:{id,type,...}}`, `turn.completed{usage}`.
- MCP call: item type `mcp_tool_call` `{server:"houseview", tool:"series_search" (bare name, no mcp__ prefix), arguments:{q}, result:{content:[{type:"text",text}], structured_content}|null, error:{message}|null, status:"in_progress"|"completed"|"failed"}`. Emitted as item.started then item.completed with the same item.id.
- Final answer: last `item.completed` with item type `agent_message` `{text}` (earlier agent_message items are interim narration).
- Token usage: `turn.completed.usage {input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens}`. No cost.
- Shell command: not triggered in this probe; per codex's item model it should be item type `command_execution` (command, exit_code, aggregated_output) - UNVERIFIED.
- Model name: NOT present in any event or stderr. Only knowable from config/`-m`/`-c model=` (pass it explicitly to record it). stderr only has "Reading additional input from stdin...".

## codex smoke run (2026-12-02, codex-cli 0.172.0, gpt-6-luna, ChatGPT login)

- `--` before the prompt works: `codex exec ... -m <model> -- <prompt>` ran all 3 cases on-topic.
- Shell commands ARE emitted as item type `command_execution`: `{id:"item_1", type:"command_execution", command:"/bin/bash -lc '...'", aggregated_output, exit_code, status:"completed"}`, item.started then item.completed. Seen even under `--sandbox read-only` in an empty workdir (`rg --files`, `cat <a SKILL.md>`). The parser counts them in `shellCalls`, never in `toolCalls`.
- Web search is item type `web_search`: `{id:"exec-<uuid>", type:"web_search", query, action:{type:"search"|"other", query|queries}, results[]}`. Also counted in `shellCalls`.
- ISOLATION LEAK with the T1 flag set: `--ignore-user-config` drops config.toml (its MCP servers) but NOT account/state extras. One case read a plugin SKILL.md from `~/.codex/plugins/cache/...`, called `mcp_tool_call` server `codex_apps` (ChatGPT apps, e.g. `firecrawl.alexandria_library_search`), and ran 3 web searches. The parser flagged it `env_leak` (fail closed, as intended).
- Fix (now in codexArgs): `--disable {apps,plugins,remote_plugin,hooks,tool_suggest,skill_search,browser_use,computer_use}` (one flag each) plus `-c skills.include_instructions=false -c web_search="disabled"`. The parser also marks any `web_search` item (started or completed) as `env_leak`: the live web bypasses the frozen snapshot.
- How each key was checked (no model call unless noted; `codex debug prompt-input`, one key at a time against no flags):
  - Misspelled keys are SILENTLY ACCEPTED through `-c` (exit 0): `features.hookz=false`, `web_serch="disabled"`, `skills.include_instructionz=false`, `skillz.include_instructions=false`. That is why features use `--disable`: `--disable hookz` exits 1 "Unknown feature flag: hookz", in `codex exec` too, before any event or model call.
  - Wrong values fail (exit 1): `features.hooks="nope"` and `skills.include_instructions="nope"` (expected a boolean), `web_search="bogus"` (expected one of disabled, cached, indexed, live).
  - Visible effect in prompt-input: `apps` removes the `mcp__codex_apps__*` list; `plugins`, `remote_plugin` and `tool_suggest` each remove `<recommended_plugins>`; `skills.include_instructions=false` removes the whole `<skills_instructions>` block (user skills in `~/.agents/skills`, system skills). All flags together: none of these markers remain.
  - No visible prompt effect (prompt-input does not list tools): `hooks`, `skill_search`, `browser_use`, `computer_use`, `web_search`. For these the only evidence is the valid name or value plus the rerun below.
- Rerun with the fix (2026-12-02, results `20261202T034250Z-codex.jsonl`): all 3 cases `ok`, no `env_leak`. Transcripts hold only `agent_message` and `mcp_tool_call` items with server `houseview`, with no `web_search`, `codex_apps` or `command_execution` items. boundary-add-jpm, which did 3 web searches and 2 codex_apps calls before, now calls only portfolio_get and news_query. Because no search was attempted, this does not prove that web search is off; the parser's `env_leak` check is the backstop.

## Final-review fixes (2026-12-02, codex-cli 0.172.0, claude 2.1.333; no model calls)

### codex: no shell, no local file reads

`codex debug prompt-input` DOES show the tools: a code-mode `exec` tool whose description lists the nested tools (`### \`name\``), plus top-level function tools. Checked one `--disable` at a time against the T10 set (apps, plugins, remote_plugin, tool_suggest, skills.include_instructions=false):

- Baseline nested tools: apply_patch, clock__curr_time, exec_command, list_mcp_resource_templates, list_mcp_resources, read_mcp_resource, view_image, write_stdin.
- `--disable shell_tool`: removes exec_command and write_stdin (the shell). Now in codexArgs.
- `--disable view_image`: removes view_image (reads any local image file). Now in codexArgs.
- No visible effect on the tool list: unified_exec (exec_command stays while shell_tool is on), multi_agent, code_mode_host, image_generation. `--disable sleep_tool` only drops the top-level `sleep`.
- `-c include_apply_patch_tool=false` is not a known key (silently accepted, apply_patch stays). apply_patch is left on: the read-only sandbox refuses writes, and the parser now fails closed on it.
- `--disable shel_tool` exits 1 "Unknown feature flag: shel_tool", so the names above are real.
- Still listed with everything disabled: apply_patch, clock__curr_time (real time), list/read MCP resources (houseview only), and the top-level agent tools (spawn_agent, wait, send_message, request_user_input, sleep, ...).

Parser: any `command_execution`, `file_change` or `web_search` item, started or completed, makes the run `env_leak` (before: command_execution/file_change only counted in shellCalls; the 03:30 smoke run had `reconcile-ko-mismatch` ok with a `rg --files` shell call).

### Environment allowlist (spawn.ts `harnessEnv`)

Harness, judge and preflight children get only: PATH, HOME, USER, LANG, LC_*, TERM, TMPDIR, CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME/DATA/STATE/CACHE, HTTP(S)\_PROXY/NO_PROXY (both cases), plus HOUSEVIEW_HOME=<case home> and MCP_TOOL_TIMEOUT. Checked: `env -i HOME=... PATH=... claude auth status` reports loggedIn true, and `env -i HOME=... PATH=... codex login status` reports "Logged in using ChatGPT": both logins are files under HOME. Dropped on purpose besides keys and tokens: MCP_CONNECTION_NONBLOCKING (it lets claude start before MCP servers connect) and the parent Claude Code session variables.

### Login checks (preflight, no model call)

- `claude auth status`: JSON by default (`--json`; `--text` exists). Logged in: exit 0, `{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty",...}` plus account fields (email, org, subscription). Logged out (empty HOME): exit 1, `{"loggedIn":false,"authMethod":"none",...}`.
- `codex login status`: logged in: exit 0, stdout "Logged in using ChatGPT". Logged out (empty HOME): exit 1, "Not logged in".
- The preflight never puts their output in an error (it can name the account).

### codex MCP startup failure

No codex event for an MCP server that fails to start was seen in any recorded stream (fixtures, both smoke runs): only thread/turn/item events. So it is not mapped; a dead shim shows up as missing expected tools. claude's init does report it: houseview must be `status:"connected"` with at least one `mcp__houseview__*` tool, else the run is `error`.
