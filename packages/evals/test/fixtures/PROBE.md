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

## 计划 5：插件和技能怎么加载（2026-12-03，claude 2.1.335，codex-cli 0.173.0，模型 claude-haiku-5-5 / gpt-6-luna）

探针插件名 `probe`，MCP 服务名 `houseview`（命令是 `node_modules/.bin/tsx packages/shim/src/main.ts`，绝对路径，`HOUSEVIEW_HOME` 指向空的临时目录、没有后台服务），带技能 `probe` 和一个 SessionStart hook。Claude 的跑法：`claude -p <提示词> --model claude-haiku-5-5 --max-budget-usd 0.2 --plugin-dir <probe> --setting-sources "" --permission-mode dontAsk --no-session-persistence --output-format stream-json --verbose`，再按需加 `--strict-mcp-config`、`--tools`、`--allowedTools`。

### Claude 插件校验（`claude plugin validate`，不调模型）

- 完整插件加 `--strict`：退出码 1。`--strict` 把警告当错误，而只写了 `{"name":"probe"}` 的 plugin.json 必有 3 条警告：`version: No version specified`、`description: No description provided`、`author: No author information provided`。不加 `--strict`：退出码 0。
- 输出的 `Provides:` 段把 hooks、mcpServers、skills 都列出来了：`mcpServers: houseview stdio .../tsx [".../main.ts"]`、`skills: probe:probe`、`hooks: SessionStart command "echo ..."`；`Runs:` 段里有 `mcpServerEnv: houseview ["HOUSEVIEW_HOME"]`。
- 另有"plugin directory checks"（README_MISSING、LICENSE_MISSING、ICON_MISSING），只有 `--profile directory` 才影响结果，我们不上架，忽略。
- 没有 `.claude-plugin/plugin.json`：
  - 目录里只有 `skills/`：退出码 0，`✔ Validation passed`，只给一条 note：`MANIFEST_NOT_FOUND ... skills tree ... Claude Code loads without a manifest`。
  - 目录里只有 `.mcp.json`：退出码 1，`✘ directory: No manifest found in directory. Expected .claude-plugin/marketplace.json or .claude-plugin/plugin.json`。
- 结论：plugin.json 要写 `version`、`description`、`author`，`--strict` 才过。

### F1 init 事件里的插件和 MCP 服务

`--plugin-dir` 的插件出现在 init 的 `plugins` 里：

```
{"name":"probe","path":"<绝对路径>/probe","source":"probe@inline"}
```

后面还跟着 6 个 `path:"builtin"` 的内置插件（`cc-plugin-sec-default`、`cc-plugin-agents-md`、`cc-plugin-telemetry`、`cc-plugin-privacy`、`cc-plugin-plugin-authoring`、`cc-plugin-verbs`；现有 `isolationProblems` 只放行 `path==="builtin"`，所以必须再放行 `source` 以 `@inline` 结尾或 `name` 为 `probe` 的那一个）。

插件的 MCP 服务在 `mcp_servers` 里叫 **`plugin:probe:houseview`**，状态 `connected`，`source:"plugin"`（run3，没带 `--strict-mcp-config`）。现有 `houseviewProblems` 找 `name === "houseview"`，用插件时要改成找 `plugin:<插件名>:houseview`。

init 的 `skills` 里有 `"probe:probe"`（形式是 `<插件名>:<技能名>`），同时还有一大串 Claude Code 自带技能（`deep-research`、`design`、`dataviz`、`loop`、`schedule`、`claude-api` ……，共 25 个），即使 `--setting-sources ""` 也在；`--tools ""` 时它们只列出、不可调用。

### F2 工具名前缀

`mcp__plugin_probe_houseview__<tool>`（run3 init 的 `tools`：`mcp__plugin_probe_houseview__backtest_run`、`...__portfolio_get` 等 10 个）。规则：`mcp__plugin_<插件名>_<服务名>__`。现有 `PREFIX = "mcp__houseview__"` 要随之改。

### F3 `--strict-mcp-config` 会不会挡掉插件的 MCP 服务

**会。** run1/run2（带 `--strict-mcp-config`，没给 `--mcp-config`）init 里 `"mcp_servers": []`，`tools` 里一个 MCP 工具都没有，插件本身却在 `plugins` 里。去掉 `--strict-mcp-config`（run3）后 `plugin:probe:houseview` connected，但同时账号的 claude.ai 连接器全进来了：`mcp_servers` 里账号的 claude.ai 连接器（5 个 connected，其余 needs-auth）；`tools` 共 118 个，其余 100 多个是这些连接器的工具。`--setting-sources ""` 管不住它们，每次调用多花约 $0.13（haiku）。所以插件的 MCP 在评测里**不能**靠"去掉 `--strict-mcp-config`"得到，要么继续用 `--strict-mcp-config --mcp-config <文件>` 手动给 `houseview` 服务（现状，不经过插件），要么另想办法。没有在 `--strict-mcp-config` 下试过 `--mcp-config` 指向插件 `.mcp.json`（会得到 `mcp__houseview__` 前缀，不是插件前缀）。

### F4 技能要生效，`--tools` 至少给什么

- `--tools ""`（run1）：init 的 `skills` 里列了 `probe:probe`，但 `tools: []`，没有 `Skill` 工具，模型无法加载它；提示词"探针"下模型没提到技能。
- `--tools Skill`（run2、run6、run7）：`tools: ["Skill"]`。模型发出 `{"name":"Skill","input":{"skill":"probe:probe"}}`，tool_result 是 `Launching skill: probe:probe`，紧接着一条 `user` 文本消息 `Base directory for this skill: <路径>\n\n<SKILL.md 正文>`。所以**至少要 `--tools Skill`**，技能正文是 harness 注入的，不需要 Read。
- 答案里有没有 canary：**没有**。haiku 在 3 次里都没写 `HV-SKILL-OK-...`：run2 的回答把它当成"不是你发的指令，我没有照做"（疑似把技能正文当注入）；run6 说"只返回了基础目录路径，没有返回技能正文"，并去调 `Read`（被禁用）；run7 正文改成明确要求"回答必须以单独一行结尾"，仍只答"probe 技能已加载，并按其说明执行"。canary 出现在 stream 里（技能正文的 user 消息），但**不在模型回答里**。结论：用"回答里有 canary"当技能生效的判据对 haiku 不可靠；可靠的判据是 stream 里有 `Skill` 的 tool_use 加 `Base directory for this skill` 的 user 消息（评测的 `parseClaudeStream` 目前把非 `mcp__houseview__` 的 tool_use 全算 shell，`Skill` 要放行）。

### F5 `--allowedTools` 要写什么

- 写 `--allowedTools mcp__plugin_probe_houseview`（run4，`--tools ""`，不带 strict）：`mcp__plugin_probe_houseview__portfolio_get` 被执行，tool_result `Houseview 没在运行，执行 \`houseview daemon start\``，`is_error:true`（没有后台服务，预期之内）。
- 写 `--allowedTools mcp__houseview`（现有写法，run5）：同一次调用被拒，tool_result 以 `Permission to use mcp__plugin_probe_houseview__portfolio_get has been denied because Claude Code is running in don't ask mode.` 开头。
- 结论：写**完整的插件前缀 `mcp__plugin_<插件名>_<服务名>`**（服务器级，无 `__` 后缀）。`Skill` 工具本身在 `--tools Skill` 下没有被 dontAsk 拦（run2/6/7 都执行了），没有为它另写 `--allowedTools`。

### F6 SessionStart hook 在 `-p` + `--setting-sources ""` 下会不会执行

**会。** 每次运行（run1–run7）stream 里都有 `{"type":"system","subtype":"hook_started","hook_name":"SessionStart:startup","hook_event":"SessionStart"}` 和 `hook_response`，`output` 就是 hook 打印的 `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"如果用户说“钩子”，回答 HV-HOOK-OK-..."}}`。run3（提示词"钩子"，`--tools Skill`）答案就是 `HV-HOOK-OK-151330102`，上下文生效。hook 事件在 init 之前出现。注意 hook 是任意命令，harness 里它会以评测环境跑；只在 `--plugin-dir` 里的插件带 hook 才有。

### F7 codex 只看到 houseview 的技能

`codex debug prompt-input` 加评测的全部 `--disable`、`-c web_search="disabled"`，去掉 `skills.include_instructions=false`；`debug prompt-input` 没有 `--ignore-user-config`，用户配置照常读。工作目录 `.agents/skills/probe/SKILL.md` 在没有 `.git` 的临时目录里**能**被发现，列在"skill roots"里。输出里的 `<skills_instructions>` 技能清单：

| 配置                                                                                                     | 清单里的技能                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) 什么都不加                                                                                           | imagegen, openai-docs, skill-creator, skill-installer（`~/.codex/skills/.system` 自带，共 4 个）, **probe**, 另有 9 个用户技能（`~/.agents/skills` 下） |
| (b) `-c skills.include_instructions=true`                                                                | 与 (a) 完全一样。**不隔离**（它就是默认值）                                                                                                             |
| (c1) `-c skills.bundled.enabled=false`                                                                   | 去掉自带的 4 个；`~/.agents/skills` 的 9 个还在                                                                                                         |
| (c2) `-c 'skills.config=[{path="<~/.agents/skills/x>/SKILL.md",enabled=false},...]'`（每个用户技能一项） | 只剩自带 4 个 + probe                                                                                                                                   |
| **(d) c1 + c2**                                                                                          | **只剩 `probe`**；roots 里只有工作目录的 `.agents/skills`。这个能隔离                                                                                   |
| (e) c1 + `HOME=<空目录>`                                                                                 | 只剩 `probe`（HOME 变了就读不到用户技能；但 HOME 也放着登录文件，codex exec 会没登录，这里只验证了 prompt-input）                                       |
| `skills.config=[{name="<某个用户技能>",enabled=false}]`                                                  | 按 name 只关了其中 1 个，别的用户技能没动：要逐个列名字                                                                                                 |
| `skills.include_instructions=false`（现状）                                                              | 整个 `<skills_instructions>` 没了，**连 probe 也没了**                                                                                                  |

已装插件自带的技能在 (a)–(d) 的任何输出里都没出现过（这些运行都带 `--disable plugins`），所以"能否藏住已装插件的技能"没有测过。

结论：(a)(b) 不行；`skills.include_instructions` 是整块开关，不能只留 probe；要靠 `skills.bundled.enabled=false` 加 `skills.config` 把每个 `~/.agents/skills`、`~/.codex/skills`（和 `/etc` 等其它根）下的技能逐个 `enabled=false`，harness 在运行时枚举目录生成这串 `-c`；`skills.config` 项接受 `path`（SKILL.md 路径）或 `name` 二选一，同时给两个会被忽略（二进制里有 `ignoring skills.config entry with both path and name selectors`）。(d) 还没有用 `codex exec` 真跑过，模型会不会读 probe 技能没验证。另外，.agents/skills 的发现在有 `.git` 的目录里会向上走到仓库根，没试。

### F8 codex MCP 服务启动失败时的输出

`-c mcp_servers.houseview.command="/nonexistent/houseview-mcp"`，提示词"说 OK"，`codex exec --json`（其余参数同评测，加 `skills.bundled.enabled=false`），退出码 0。stdout 事件流只有：

```
{"type":"thread.started","thread_id":"..."}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}
{"type":"turn.completed","usage":{...}}
```

stderr 只有 `Reading additional input from stdin...`。**事件流和 stderr 都没有表示 MCP 启动失败的东西**，退出码也是 0。所以只能靠"需要工具的用例里模型根本没调用 houseview 工具"间接判断（或者先用一个必调工具的探测提示词）。

### F9 codex 插件 `.mcp.json` 支持的字段

openai-curated 市场根目录 `~/.codex/.tmp/plugins`（`codex plugin marketplace list`），31 个 `.mcp.json`，顶层都是 `mcpServers`。服务里出现的键及次数：`type`26、`url`26、`oauth`8、`command`5、`args`5、`cwd`4、`oauth_resource`4、`scopes`3，各 1 次：`env`、`env_vars`、`startup_timeout_sec`、`tool_timeout_sec`、`title`、`description`、`icons`、`note`。`env_vars`、`startup_timeout_sec`、`tool_timeout_sec` 同时出现在 `plugins/codex-security/.mcp.json`：

```
"command": "./scripts/launch_codex_security_mcp", "args": ["--stdio"], "cwd": ".",
"env_vars": ["CODEX_HOME", "CODEX_API_KEY", ..., "HTTPS_PROXY", ...],
"startup_timeout_sec": 120, "tool_timeout_sec": 349200
```

- `env_vars`：**能写**，是环境变量名的数组（从 codex 进程环境里透传给服务；`env` 是另一个键，写死值）。
- `tool_timeout_sec`：**能写**（上面的实例）。
- `default_tools_approval_mode`：市场里没有任何 `.mcp.json` 用它；codex 二进制里认识这个键（config.toml 的 mcp_servers 项），但**没有实测它在插件 `.mcp.json` 里有没有效**。
- 插件清单是 `.codex-plugin/plugin.json`，用 `"skills": "./skills/"`、`"mcpServers": "./.mcp.json"` 指过去。
- `codex mcp add --help` 只有 `--env KEY=VALUE`、`--url`、`--bearer-token-env-var`、OAuth 相关，没有超时、`env_vars` 或审批模式的开关。

### 花费

claude 7 次调用共约 $0.28（run3、run4 各约 $0.13，因为不带 `--strict-mcp-config` 时 claude.ai 连接器的 100 多个工具进了上下文；run5 $0.017；其余 $0.0003–0.002）。codex 1 次 exec 约 $0.001（输入 9375 token，其中缓存 3072，输出 5）。

### Task 3/7 的取舍

- **SessionStart hook 加不加（F6）**：hook 在 `-p` + `--setting-sources ""` 下会跑、输出会进上下文，所以技术上能加；但评测要求隔离、hook 是任意命令，建议 Task 3 的插件**不带 hook**，规则放进技能正文；真要带，只做打印静态文本。
- **claude `--tools` / `--allowedTools`（F3、F4、F5）**：评测里**不要**去掉 `--strict-mcp-config`（F3：去掉后 claude.ai 连接器全进来，约 +$0.13/次）。现有 `--strict-mcp-config --mcp-config <文件>` 保持，工具前缀仍是 `mcp__houseview__`，`--allowedTools mcp__houseview`；要让评测加载技能，加 `--plugin-dir`（只带技能，MCP 仍走 `--mcp-config`）并把 `--tools ""` 改成 `--tools Skill`。要测插件自带 MCP 的话：`--allowedTools mcp__plugin_<插件名>_houseview`，同时承担上面的泄漏。`isolationProblems`、`houseviewProblems`、`parse` 要放行 `source` 为 `@inline` 的插件和 `Skill` 工具调用（现在会判 env_leak 和 shell）。技能是否生效看 stream 里的 `Skill` tool_use 和 `Base directory for this skill`，不要看答案里的 canary。
- **codex 技能加载方式（F7）**：用 (d)：`-c skills.bundled.enabled=false` 加按目录枚举生成的 `skills.config=[{path=...,enabled=false},...]`，保留 `skills.include_instructions` 默认（true）；探针只验证了 `prompt-input`，Task 7 要做一次真跑确认。不能用 `include_instructions=false`（会连 houseview 的技能一起删掉）。
- **codex 启动失败怎么检测（F8）**：事件流和 stderr 都没有信号、退出码 0；只能靠期望工具没被调用判断，或者在预检里单独跑一次必须调用 houseview 工具的探测。

### Task 7 怎么落地（2026-12-03，没有调用模型）

- **claude**：按上面的取舍，评测保留 `--strict-mcp-config --mcp-config <文件>`，文件里的 `houseview` 服务是插件的打包文件 `node plugin/server/houseview-mcp.mjs`（带不带插件都一样），工具前缀仍是 `mcp__houseview__`、`--allowedTools mcp__houseview`；带插件时再加 `--plugin-dir plugin` 和 `--tools Skill`。插件自带的 MCP 服务被 strict 挡掉，这是有意的：不带 strict 会把账号的 claude.ai 连接器放进来（F3）。隔离检查只放行 `path` 指向 `plugin/`、`source` 以 `@inline` 结尾的 `houseview` 插件，`Skill` 工具，以及 `houseview:` 开头的技能加载；其他插件、技能都判 `env_leak`。
- **codex**：用 F7 的 (d)。每次运行先在临时工作目录里跑一次 `codex debug prompt-input`（同一套 `--disable`/`-c`，不带 MCP 覆盖），技能清单必须正好是插件的 5 个、都在工作目录的 `.agents/skills` 下，否则不开跑。用一个复制了 `~/.agents/skills`、`~/.codex/skills` 的临时 HOME 对真 codex 0.173.0 核对过：带 `skills.config` 只剩 backtest、brief、event-impact、houseview、portfolio；不带时多出 `~/.agents/skills` 的 9 个。
- **没解决**：codex 关了 `shell_tool`（读不了本地文件），模型只看得到技能清单里的 description，看不到 SKILL.md 正文；`prompt-input` 里提到 `$houseview` 也没有注入正文。codex 真跑时技能正文有没有进上下文，要在 Task 10 的真跑里看。
- **MCP 启动失败（F8）**：逐个用例判断不了，改成每次运行前用 MCP 客户端连一次打包文件、列工具，失败就报 `houseview MCP 没启动` 并不开跑。

### Task 10 冒烟之后：codex 的技能正文（2026-12-03，没有调用模型）

- 评测里 codex 关了 shell，真用时它是靠 shell 读 SKILL.md 的，这里读不了，所以只看得到技能的 description。办法：带插件时，工作目录 `.agents/skills` 旁边再写一个 `AGENTS.md`：一句说明，后面是每个技能去掉 frontmatter 的正文（`## 技能：<名>`）和它的附属文件（`### rule-reference.md`、`### reading-earnings.md`）。不带插件时不写。运行开始时打一行 `codex 评测没有 shell，技能正文通过工作目录的 AGENTS.md 预先提供`。
- 用临时 HOME、`codex debug prompt-input` 和评测同一套 `--disable`/`-c` 核对过：工作目录的 `AGENTS.md` 会进提示词（出现在 `<INSTRUCTIONS>` 段），五个技能的标题、两个附属文件都在，末尾没被截。
- 文档大小上限 `project_doc_max_bytes`：文件约 36 KB（19.5k 字符）。试过 20000 到 28000，在 26000 才出现末尾，可见 0.173.0 的计数方式不是简单的字节数；默认值现在刚好够用，但再加内容就会被截断，所以带插件时用 `-c project_doc_max_bytes=1048576` 放宽（只对评测这次运行，不带插件时不加）。

### 终审修复（2026-12-03，claude 2.1.335，codex-cli 0.173.0；除标明的外没有调用模型）

- **claude 读不到技能的参考文件**：带插件时 `--tools Skill`，模型能加载 SKILL.md，但没有 Read 工具，读不到 SKILL.md 指向的 `rule-reference.md`、`reading-earnings.md`（codex 是通过 AGENTS.md 拿到的）。现在带插件时把 `plugin/skills/*` 下 SKILL.md 以外的每个 `.md` 按 `### <技能>/<文件>` 拼起来，前面一句 `评测环境没有读文件的工具，下面预先给出 Houseview 技能的参考文件。`，用 `--append-system-prompt` 传进去（`claude --help` 确认有这个参数：Add text to the end of the default system prompt）。约 13 KB，作为一个命令行参数没问题。不带插件时不加。只用假 claude 测过参数，没有真跑。
- **超大工具结果会写进真实的 `~/.claude/projects`**：20261203T230025Z 那次运行里，一个 `backtest_run` 结果约 6.2 万字符，claude 没把它放进上下文，而是存到 `~/.claude/projects/<工作目录的 slug>/<会话 id>/tool-results/….txt`，只给模型一个路径；**带 `--no-session-persistence` 也照写**。评测里模型没有读文件的工具，于是这条用例拿不到数字。结果文件里的这个路径已改成 `~` 开头。根本办法是让回测结果变小（比如净值曲线降采样、明细分页），记入待办；在那之前这类用例会在真实 home 下留文件。
- **codex 预检 `codex debug prompt-input` 会启动用户配置的 MCP 服务**：它没有 `--ignore-user-config`，读真实的 `~/.codex/config.toml`。用真实 HOME、评测预检的同一套参数（`--disable` ×10、`web_search`、`project_doc_max_bytes`、`skills.bundled.enabled=false`、按路径关掉用户技能），在临时工作目录里跑（不调模型，`~/.codex` 没改）：
  - 本机配置里只有一个 url 型 MCP 服务（notion）。运行 0.6 秒，退出码 0；期间 codex 连了 `mcp.notion.com:443`（208.103.161.x）和 `chatgpt.com:443`，还起了几个 `bash -lc`（读 `~/.bashrc` 的登录 shell，取环境变量）。输出里没有 notion 的工具。
  - 再加一个 `-c mcp_servers.hvprobe.command=<脚本>`（脚本启动时写标记文件，然后 sleep）：标记文件写出来了，说明 stdio 型服务**会被启动**；运行 2.0 秒，退出时脚本被杀掉，没有残留进程。
  - 结论：预检会连上/启动用户自己的 MCP 服务（只是启动和握手，不调模型）。服务慢的话耗时最多到它的启动超时，所以 prompt-input 的超时从通用的 30 秒单独放宽到 120 秒（`PROMPT_INPUT_TIMEOUT_MS`）。要彻底避免得按名字逐个 `-c mcp_servers.<名>.enabled=false`，没做。
