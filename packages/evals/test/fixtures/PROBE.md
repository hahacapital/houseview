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
- Fix (now in codexArgs): `-c features.{apps,plugins,remote_plugin,hooks,tool_suggest,skill_search,browser_use,computer_use}=false -c skills.include_instructions=false -c web_search="disabled"`. All keys are validated by codex (a bad value or unknown feature exits 1). `codex debug prompt-input` (no model call) with these flags drops the `<skills_instructions>` block (user skills from `~/.agents/skills`, system skills, `mcp__codex_apps__*` tools list, `<recommended_plugins>`). Not yet confirmed by a model run that `codex_apps` tools and web search are gone from the tool list.
