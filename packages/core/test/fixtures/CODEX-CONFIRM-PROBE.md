# Codex 能否对单个 MCP 工具设"每次询问"——探测记录（计划 6 Task B3 Step 0）

日期：2026-12-03　Codex 版本：`codex-cli 0.173.0`（linux x86_64 musl 独立版）

## 结论：支持

Codex 的 `config.toml` 有 MCP 工具级别的审批设置，可以只让 `config_apply`、`config_undo`、`vault_delete` 每次询问，其他工具直接执行。所以 `CLIENTS_WITHOUT_TOOL_CONFIRM` 为空（`packages/core/src/config/apply.ts`），Codex 和 Claude Code 一样靠 harness 弹窗确认；Telegram 确认按钮只是留给以后发现做不到按工具询问的客户端的兜底（代码和测试都在，名单为空时不会走到）。

## 配置写法（交给计划 5 的 Codex 安装）

```toml
[mcp_servers.houseview]
command = "..."            # 薄壳
args = ["..."]
default_tools_approval_mode = "approve"   # 其余 Houseview 工具直接执行

[mcp_servers.houseview.tools.config_apply]
approval_mode = "prompt"
[mcp_servers.houseview.tools.config_undo]
approval_mode = "prompt"
[mcp_servers.houseview.tools.vault_delete]
approval_mode = "prompt"
```

- 取值只有四个：`auto`、`prompt`、`writes`、`approve`（写错时 Codex 报 ``unknown variant `bogus`, expected one of `auto`, `prompt`, `writes`, `approve` in `mcp_servers.fake.tools.danger.approval_mode` ``，并拒绝启动——不会像 `-c` 的拼写错误那样被静默忽略）。
- 工具名列表从 `TOOLS_NEEDING_CONFIRM()`（`@houseview/protocol`）生成，不要手写。
- `default_tools_approval_mode` 不写时用 Codex 的默认值（`auto`），本次没有测它对 Houseview 只读工具的行为；安装时显式写 `approve` 最稳。

## 怎么测的

1. `codex mcp --help`、`codex exec --help` 没有提到工具级审批；从二进制的配置结构里找到 `default_tools_approval_mode` 和 `McpServerToolConfig.approval_mode`，再用错误取值逼出合法取值（见上）。
2. 临时 `CODEX_HOME`（只含上面的配置和复制进去的登录文件，测完删掉）挂一个假的 stdio MCP 服务器，两个工具：`safe_echo`（`approve`）和 `danger_apply`（`prompt`）。服务器把 `initialize` 和每次 `tools/call` 写进日志文件。
3. `codex exec --json --ephemeral --skip-git-repo-check --disable apps --disable browser_use --disable computer_use -c 'web_search="disabled"' -s read-only "...先调 safe_echo，再调 danger_apply..."`：
   - `safe_echo`：`status: completed`，服务器收到调用；
   - `danger_apply`：`status: failed`，`error.message = "MCP tool call requires approval, but approval policy is never"`，**服务器没有收到调用**。
   - 即 `exec`（非交互）下需要批准的工具直接失败，符合计划里的预期；交互模式没有实测（这台机器没有 tmux/expect 可以驱动 TUI），依据是同一个审批路径的报错信息（"requires approval, but approval policy is never"），交互模式的审批策略不是 never 时会走弹窗。计划 5 装好后请在交互模式里手动点一次确认。
4. 同样的配置加 `--dangerously-bypass-approvals-and-sandbox`：`danger_apply` 直接执行（服务器收到调用）。**用户用 yolo/绕过审批模式跑 Codex 时，`prompt` 不起作用**——和 Claude Code 的跳过权限模式一样，daemon 分辨不出来；`houseview-config` skill 里仍要求 agent 先拿到用户的明确确认再调 `config_apply`。
5. 花费：两次 `exec`，共约 7.7 万输入 token（大部分命中缓存）、217 输出 token，走 ChatGPT 订阅额度；按 API 价估算低于 0.1 美元。

## Codex 的 `clientInfo.name`

```json
{ "name": "codex-mcp-client", "title": "Codex", "version": "0.173.0" }
```

薄壳把 `name` 转给 daemon（`caller.client`）。如果以后要把 Codex 加进 `CLIENTS_WITHOUT_TOOL_CONFIRM`，填 `"codex-mcp-client"`。
