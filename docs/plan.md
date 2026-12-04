# Houseview 计划与设计（草稿）

2026-11-30 更新。架构图见 [architecture.html](architecture.html)。标 **〔我定〕** 的是替你做的选择，可以改。

## 定位

Houseview 是一个投资研究 agent，跑在用户自己的 agent 订阅上。模型和 harness（Claude Code、Codex 的对话循环）是用户的；Houseview 提供方法、工具和数据、记忆、规矩，以及让它在用户不在时也能工作的外层运行（调度、事件唤醒、委派、花费上限）。帮用户看清持仓、跟踪市场、验证自己的规则、复盘历史。**只提供信息、事实复盘和规则回测，不回答"该不该买卖"，不点评具体交易，永远不下单。**

**能跑也算失败的情况**：
- 给出买卖建议或点评具体交易；
- 密钥明文出现在对话、日志、底稿、推送里；
- 答案里有找不到出处的数字；
- 后台悄悄用掉超出上限的额度；
- 悄悄修正持仓；
- 你的真实持仓混进模拟数据或评测。

## 已定和待定

- **已定**
  - 用户自带 agent 订阅，Houseview 不实现 agent 循环；只调用用户本机**未改动**的 `claude`、`codex`，不读、不存 claude.ai 和 ChatGPT 的登录凭证。
  - v1 先做插件，界面放到第 3 步。结构用方案 A：常驻进程加 stdio 薄壳，见"架构"。
  - 推送渠道由用户通过对话配置；当前阶段只支持 Telegram，接口按多渠道设计，以后再加。
  - 所有配置通过对话完成，用户不手改配置文件，见"对话配置"。
  - Vault 做成通用密码本，见"Vault"。
  - 持仓以券商 API 为准；成交记录同步后只追加；每天用成交记录核对持仓，对不上就提醒，不自动改。
  - 第 1 步不接真实券商，用 SnapTrade 数据结构的模拟数据代替；第 2 步再接真的。见"数据接入"。
  - 加密货币只接交易所，不读链上钱包。
  - 回测由确定性工具计算，见"回测"。条件可以是任何时间序列，动作在 v1 只限单个标的的买卖。
  - 不做：买卖建议、点评具体交易、期权、税务、家庭多账户。选股这期不做，以后可能做。
  - 和 financial-frontline 完全解耦：不读它的数据、wiki 和持仓，不依赖它的代码，不共用 bot；只借鉴做法。
  - 官方知识库只提供我们写的方法和从公开一手数据加工的事实，不提供第三方观点；整包下载，在本机查询。见"官方知识库"。
  - 模拟持仓和你的真实持仓、关注标的无关，是一个虚构的通用组合。
- **技术选择〔我定〕**：核心用 TypeScript（Node 22 LTS，pnpm monorepo），以后的 Electron app 共用同一套运行时和类型；数值分析放在单独的 Python 进程 DataEngine（pandas，`uv` 管理），见"DataEngine"。先支持 Linux（你的 EC2）和 macOS，Windows 以后；数据都在 `HOUSEVIEW_HOME`（默认 `~/.houseview`）。本机数据库用 SQLite（不用另装服务，整个目录打包就能迁移）；云端生产流程和以后的托管版用 Postgres；存储和检索各留一层接口，换实现不动上层。
- 其他待定事项见第 0 步。

## 用户故事

| 步骤 | 编号 | 用户故事 |
|---|---|---|
| 1 | S1 | 通过对话接入券商和交易所，只读授权；密钥不经过对话（第 1 步接的是模拟券商） |
| 1 | S3 | 通过对话设定时任务，例如"每天 8 点简报，重点盯 NVDA 和 BTC" |
| 1 | S5 | 随时问持仓和变化，多家券商和交易所合并，美股和加密货币放在一起 |
| 1 | S6 | 每日对账对不上时提醒我，不悄悄修正 |
| 1 | S8 | 每天早上的简报：宏观大事、和我持仓或关注相关的新闻、对仓位的影响，按重要程度排序 |
| 1 | S9 | 重大事件（财报、单日大跌、监管）及时推送 |
| 1 | S10 | 问"这次财报对我有什么影响"，结合持仓和 IPS 回答，数字都能追溯出处 |
| 1 | S16 | 数据是本地普通文件，能直接看、整体导出或删除 |
| 1 | S17 | 永远不下单，不把持仓发到 Houseview 或其他地方 |
| 1 | S18 | Houseview 发起的每次运行花费可见；能设每次和每月的上限 |
| 1 | S21 | 用一句话描述规则（如"TSLA 在 MA120 上方买入，跌破卖出"），确认假设后回测，和一直拿着不动对比 |
| 1 | S27 | 用另类数据当条件（如"GPU 租金高于 xx 就买 NVDA，低于就卖"）：agent 找数据，说明来源和历史长度，确认后回测；结果附样本量、发布延迟的处理方式和样本外检验 |
| 1 | S22 | 换参数或标的重跑，提示结果对参数是否敏感 |
| 1 | S24 | 规则变成提醒，信号出现时推送，不下单 |
| 1 | S25 | 问"我现在配了什么"，用一句话修改或撤销；每次改动先预览，确认后才生效 |
| 1 | S26 | 连接用的 key、token 和我自己的账号密码都存在本地加密的 Vault；对话里能问存了哪些、上次何时用过，能增删改；明文只能在本机页面验证身份后查看或复制，agent 看不到 |
| 2 | S2 | 通过对话写 IPS（目标、期限、最大回撤、仓位上限、禁投品种） |
| 2 | S4 | 通过对话接入自带数据源（RSS、笔记等），说明归到哪一层、可信度如何 |
| 2 | S7 | 问历史某天持有什么、成本多少 |
| 2 | S12 | 发现新成交后问一句理由，记进决策日志 |
| 2 | S13 | 月度体检：收益归因、和基准比、超出 IPS 的地方，只列事实 |
| 2 | S15 | 查看 Houseview 过去结论的准确率，按模型分开统计 |
| 2 | S19 | 其他 agent 和脚本通过 MCP、API 读数据，权限可限定为只读 |
| 2 | S23 | 拿真实交易和某条规则对比，看自己操作多赚还是少赚 |
| 3 | S20 | 手机上收推送、看简报、追问，数据仍在自己主机上 |

S11"该不该加仓"和 S14"点评具体交易"已去掉。

## 模块

| 模块 | 做什么 | 实现方式 | 步骤 |
|---|---|---|---|
| 分析方法与流程 | skill：每日简报、事件影响、回测解读、月度体检；固定流程：事件影响分析（S10）、月度体检 | Markdown skill，Claude Code 和 Codex 共用；固定流程用 YAML 定义，按步骤启动子 agent，每步输出用 JSON schema 校验 | 1 |
| 评测 | 固定问题集加预期要点；每次改 skill、工具或上下文后重跑，和上一版比 | 见"评测" | 1 |
| 对话配置 | 提议、预览、试连、确认后写入；改动记录和撤销 | zod 校验的 YAML；确认靠 harness 权限弹窗；改动追加进 JSONL | 1 |
| Vault | 通用密码本；连接器只取授权给它的条目；明文只在本机页面查看，agent 读不到 | libsodium 加密文件；口令派生主密钥，钥匙串缓存；本机 localhost 页面 | 1 |
| 安全配置 | 工具白名单、禁止下单、开工自检；接入时确认只读；agent 写的连接器进沙箱 | 为两家 harness 生成权限设置；只读检查调用券商或交易所的权限查询接口；bubblewrap 加域名白名单代理 | 1 |
| 调度与编排 | 定时；事件先由程序筛，命中才唤醒 agent；规则提醒；推送；委派；花费和推送条数上限；子 agent 最多 2 层；崩溃重启不丢任务、不重复推送 | 常驻进程内置调度器；无人值守用 `claude -p`、`codex exec`；推送接口可插拔，第 1 步只有 Telegram；任务状态、收件箱、待发队列在 `state.sqlite`，见"任务状态和容错" | 1（临时委派在 2） |
| MCP 服务 | 按凭证限定工具和数据；回测工具；结论、底稿只追加；第 2 步对外部 agent 开放 | stdio 薄壳转发给常驻进程；只列出凭证范围内的工具；每次执行一个短期 token；第 2 步加 HTTP | 1 |
| DataEngine | 回测、参数扫描、规则求值、事件研究、组合统计 | Python + pandas 子进程，stdio JSON-RPC，只读数据库；云端生产官方知识库也用它 | 1 |
| 本地数据目录 | 成交、持仓、时间序列、配置及改动记录、两层知识库、结论与打分、研究底稿、运行与花费记录 | 见"数据目录" | 1 |
| 数据接入层 | 统一接口；券商和交易所走 SnapTrade（第 1 步模拟）；行情、宏观、新闻、另类数据、用户自带源 | 每个来源一个连接器，实现同一接口；另类数据连接器由 agent 现写，在沙箱里运行 | 1 |
| 官方知识库 | 方法库和事实库，见"官方知识库" | 方法用 Markdown，事实用 SQLite；FTS5 加 sqlite-vec 混合检索，`kb_search` 工具 | 1（方法和本机小事实集）、2（官方包） |
| 官方内容同步 | 从云端只拉取官方数据、知识库和流程更新，校验版本 | 所有人拉同一个带签名的版本包，之后只拉增量；本地验签后写入官方层 | 2 |
| Houseview 云 | 生产和托管官方内容；第 3 步加中继（只转发，不存储） | 官方知识库的生产流程（见"官方知识库"，Postgres）加静态托管；中继用 WebSocket 转发，端到端加密 | 2–3 |
| Houseview 客户端 | 桌面、手机、网页 | 第 3 步再定：基于 T3 Code 或 Paseo 改，还是自己写 | 3 |

## 架构

| 方案 | 做法 | 取舍 |
|---|---|---|
| **A 常驻进程 + stdio 薄壳（选定）** | `houseviewd` 常驻，管数据、Vault、调度、推送、回测、编排、限权；插件注册的 MCP 是个薄壳，通过本机 socket 转发给它 | 单一写入方，Vault 只解锁一次，限权集中；stdio 两家都稳。要装成系统服务，进程没起时工具报错 |
| B 无常驻进程 | 每个会话起 MCP 直接读写文件，定时交给 cron | 最简单，但多进程并发写、Vault 反复解锁，事件监控和本机页面最后还得补常驻进程 |
| C 常驻进程直接走 HTTP MCP | 去掉薄壳 | 凭证靠请求头，Codex 对 HTTP MCP 支持弱，进程挂了报错不清楚 |

A 和"核心 / 界面"分层一致：`houseviewd` 是核心，插件、以后的 app 都是界面。核心的检验：所有界面都关掉，它照样出简报、推送、对账、跑定时回测。

```
Claude Code / Codex ──stdio──> houseview-mcp（薄壳）
                                   │  $HOUSEVIEW_HOME/run/houseviewd.sock（0600，JSON-RPC）
houseview CLI ─────────────────────┤
                                   ▼
houseviewd ─ store · vault · connectors · ledger · config · scheduler · runner · orchestrator · push · web
     ├─ DataEngine（Python 子进程，stdio JSON-RPC，只读 series.sqlite）
     └─ 无人值守时启动 `claude -p` / `codex exec`，它们再通过薄壳连回来
```

```
package.json · pnpm-workspace.yaml
packages/
  protocol/      zod schema：socket JSON-RPC、MCP 工具参数、配置、DataEngine 接口；daemon 和以后的 app 共用
  core/          houseviewd
    daemon/      进程入口、socket 服务、启动自检
    store/       JSONL 只追加、SQLite（better-sqlite3）、原子写
    connectors/  base · mock-snaptrade · market · macro · news · altdata（沙箱）
    ledger/      同步 · 对账 · 持仓
    vault/ config/ provenance/ spend/ scheduler/ runner/ orchestrator/ push/
    dataengine/  启动和看护 DataEngine 子进程、JSON-RPC 客户端
    web/         本机页面：密钥输入、Vault 查看
  shim/          stdio MCP 薄壳（官方 TypeScript MCP SDK）；工具列表从 daemon 取
  cli/           houseview init|daemon（run/start/stop/status/install/uninstall）|tool|backtest|series|news|calendar|mock|snapshot|token|eval
dataengine/      Python（uv）：backtest · signals · events · stats；包名 houseview_dataengine
  sql/as_of.sql        "当时能看到什么"的唯一定义，TS 和 Python 共用
  tests/conformance/   两边都要通过的输入和期望输出
plugin/          Claude Code 和 Codex 共用的一个插件
  plugin.json · mcp.json                                    Agent Plugins 1.0 的通用清单和 MCP 配置
  .claude-plugin/plugin.json · .codex-plugin/plugin.json    两份清单
  .mcp.json · .codex-mcp.json                               两份 MCP 配置
  skills/                                                   一份技能
  hooks/ · server/houseview-mcp.mjs                         会话提示；打包好的薄壳（需要系统 node ≥ 22，`pnpm build:plugin` 生成）
  - 谁读哪份：Claude Code 只读 `.claude-plugin/` 和 `.mcp.json`（工具超时 360 秒）。Codex 0.146 起见到根目录 `plugin.json` 就改读 `mcp.json`，`.codex-plugin/` 只叠加界面信息和 `.codex-mcp.json` 里的环境变量白名单；`mcp.json` 写不了超时，交互时用 Codex 默认的 300 秒，超过 300 秒的参数扫描或 `workflow_wait` 会看到 Codex 自己的超时提示而不是 daemon 的报错。无人值守运行不受影响，运行器启动时自己传 MCP 配置。
  - 不在 Agent Plugins 1.0 范围内、只能按各家固定位置放的：两份厂商清单、`.mcp.json` · `.codex-mcp.json`、`hooks/`、插件市场文件。
.claude-plugin/marketplace.json · .agents/plugins/marketplace.json    两个插件市场，名字都是 houseview
evals/           scenarios/ · cases/ · graders/ · results/
tests/
```

- **DataEngine**：所有用 pandas 的数值分析都在这里，常驻进程第一次用到时启动它并复用，走 stdio JSON-RPC。
  - 接口：`backtest_run`、`backtest_sweep`、`signals_eval`、`event_study`、`portfolio_stats`，入参带 `as_of`，结果里的数字带 `ref`。
  - 只读打开 `series.sqlite`，不联网、不碰 Vault、不写数据；常驻进程仍是唯一写入方。账本对账只是十进制加减，留在 TS（decimal.js）。
  - 开发时用 `uv run --project dataengine` 启动；回测结果写进 `runs/backtests/<编号>.json`，只写一次，数字的 ref 指向这份记录；参数扫描超时 300 秒，其他 120 秒；正式安装见下面的"分发"。
  - "当时能看到什么"只在 `sql/as_of.sql` 定义一次，两边共用，加一组两边都要通过的一致性用例。
  - 分发：安装包带 `uv`，首次启动用 `uv sync --frozen` 把 Python 和依赖装进 `$HOUSEVIEW_HOME/runtime/`，不依赖系统 Python；首次启动要联网。同步成功后记下 `uv.lock` 的指纹（`runtime/.installed`），之后离线启动；升级后锁文件变了，下一次启动自动联网重新同步一次。
  - 挂了：同步、对账、推送照常；回测类工具返回明确错误；规则提醒停了就推送告警，常驻进程自动重启它。
- **装成服务**：`houseview daemon install` 生成 systemd user unit 或 launchd plist。
- **装插件**：Claude Code 和 Codex 都走各自的插件市场（`houseview@houseview`），不再单独写安装命令〔我定〕。
- **daemon 没起时**：薄壳的每个工具都返回"Houseview 没在运行，执行 `houseview daemon start`"。
- **身份**：薄壳读环境变量 `HOUSEVIEW_TOKEN` 转给 daemon。没有 token 就是"交互主 agent"；无人值守运行和子 agent 一律由 daemon 发 token。同一系统用户内的进程互相信任，这是边界。

### 数据目录

```
$HOUSEVIEW_HOME/
  config/        sources.yaml · schedules.yaml · rules.yaml · push.yaml · limits.yaml · ips.yaml
  config/changes.jsonl                 改动记录（前后值、来源提议、时间）
  vault/vault.bin · vault/usage.jsonl
  ledger/accounts.json
  ledger/transactions.jsonl            只追加，按 (account, transaction_id) 去重
  ledger/positions/<YYYY-MM-DD>.json   每次同步的持仓快照
  ledger/reconcile.jsonl
  series/series.sqlite                 所有时间序列，以及新闻、财报日历
  series/connectors/<id>/              agent 写的连接器代码和清单
  kb/user/ · kb/official/
  conclusions/<date>-<slug>.md         结论；打分在第 2 步
  runs/<run_id>/                       meta.json · 输出 · 底稿，只追加
  runs/backtests/<id>.json             回测运行记录，只写一次
  state/state.sqlite                   jobs · attempts · inbox · outbox · tokens，daemon 唯一写入
  run/houseviewd.sock · logs/
```

**时间序列要能回答"那一天能看到什么"**。`series.sqlite` 两张表：
- `series`：id、名称、来源、单位、频率、发布延迟、连接器代码哈希、许可说明。
- `observations`：series_id、obs_date（数据所属日期）、available_at（最早能看到的时间）、value、vintage（修订版本）、fetched_at。

查询都带 `as_of`：只返回 `available_at <= as_of` 的每个 obs_date 的最新 vintage。回测、规则提醒、评测都走这一个查询。

## 对话配置

适用于所有配置：数据源、定时任务、事件和提醒规则、推送渠道、花费上限、IPS。

1. **配置是数据目录里的普通 YAML 文件**。用户不用手改，但能直接看；手改了也会被检测到，照样记进改动记录。
2. **提议**：主 agent 调 `config_propose(change)`，daemon 用 zod 校验，返回 `proposal_id` 和预览：
   - 改了什么（前后对比）、下次运行时间；
   - 预计每月 token 和金额（有历史按历史，没有按默认值，标"估算"）；
   - 新数据源或推送先试连一次；
   - 开定时任务或事件唤醒时写明"会在后台用你的额度"；
   - 放宽限制的改动（提高上限、接新账户、给连接器授权 Vault 条目）单独标红。
   - 默认值由 agent 给出，用户只改不满意的地方。例："每天 8 点给我简报" → 预览"工作日 08:00 运行，预计每月 $X" → 确认 → 生效。
3. **确认**：调 `config_apply(proposal_id)`。
   - 确认交给 harness 的权限弹窗：插件把 `config_apply`、`config_undo`、`vault_delete` 设成"每次询问"，你在弹窗里点允许才执行〔我定：比靠 agent 自觉问一句可靠〕。
   - harness 做不到按工具询问时（Codex 要先核实）：daemon 往 Telegram 发一条带"确认 / 取消"按钮的消息，你点确认才生效〔我定〕。不在 Codex 上禁用配置。
   - daemon 检查提议没过期、配置文件期间没变，再原子写入、追加 `changes.jsonl`、立即重新加载。
4. **改动记录和撤销**：可以问"我现在配了什么"，也可以说"撤销上次改动"。
5. **只有用户在场的主 agent 能改配置**。带 token 的调用（子 agent、无人值守、外部 agent）一律拒绝，新闻等外部内容也就触发不了配置改动。
6. **密钥不进对话**，因为对话内容会发给模型厂商。agent 只负责给出本机输入页或 SnapTrade 授权页的链接，密钥直接存进 Vault，agent 只收到"已接好"。

## Vault

通用密码本：Houseview 连接外部服务用的密码、API key、OAuth token，以及你自己的网站账号密码和备注。

1. **本地加密文件**：libsodium（sodium-native）XChaCha20-Poly1305 加密整个文件〔我定〕，放在数据目录里，可以随数据目录备份。
   - 设置时定一个 Vault 口令，用 Argon2id 派生主密钥。
   - 有系统钥匙串的机器（macOS Keychain、Windows 凭据管理器、Linux Secret Service，用 `@napi-rs/keyring`）缓存派生后的密钥，开机自动解锁。
   - 没有钥匙串的 Linux（你的 EC2）：daemon 启动后是锁定状态，在终端执行 `houseview unlock` 输入口令。锁定时用不到密钥的任务照常跑，要用的排队等解锁，对话里任何工具都提示"Vault 锁着"。
2. **agent 永远拿不到明文**。
   - MCP 里没有读取明文的工具。agent 只看得到名称、网址、类型、添加时间、上次使用时间、过期时间。
   - 例：问"我的 Gmail 密码是多少"，agent 只回一个本机链接。
3. **你自己能看明文，但只在本机**。
   - daemon 在 `127.0.0.1` 随机端口临时起页面，URL 带一次性令牌，几分钟后失效。主机是远程的（EC2）时，agent 给出 `ssh -L` 端口转发命令。
   - 查看前再输入一次 Vault 口令；明文显示 30 秒自动隐藏，复制后 30 秒清空剪贴板（页面尽力而为）。
   - 输入页上替换已有条目、或勾选授权给连接器时，也要输入 Vault 口令；口令连错 3 次链接作废。新建条目不授权则不用。
   - 能生成强密码，生成后直接存入。
4. **条目**：名称、类型（connector_key / oauth_token / login / note）、网址、用户名、密文、备注、授权给哪些连接器、时间戳、过期时间。
5. **连接器只能取授权给它的条目**：`vault.get(name, caller=connector_id)` 检查授权后返回。连接器用的（如 `vault:snaptrade`、Telegram 的 bot token）按需授权；个人账号默认不给任何连接器，包括 agent 现写的连接器。
6. **增、换、删都通过对话发起**，输入在本机页面完成。删除走配置确认，并提醒到来源方那里也作废这个 key。新增连接器用的 key 先做权限检查（例如交易所 key 不能有交易和提现权限），再试连一次。
7. **每次使用都记一笔**（`usage.jsonl`）：哪个连接器或哪次查看、什么时间，不记明文。写日志、底稿、运行输出、推送之前，把所有 Vault 明文（8 位以上）替换成 `[vault:名称]`。
8. **不离开主机**：导出数据目录时默认不带 Vault，要带就用单独的口令加密；手机端和中继都拿不到。
9. **OAuth token 自动续期**，快过期或续期失败时提醒。
10. **不收** claude.ai、ChatGPT 的登录凭证（条款）。

以后再看：从 1Password、Bitwarden 导入；浏览器自动填充；和别人共享。

## 数据接入

每个连接器实现 `fetch(since) -> rows`、`normalize(rows) -> observations`、`test() -> ok/错误`，由 daemon 定时调用。

### 券商和交易所：SnapTrade

来源：[SnapTrade 文档](https://docs.snaptrade.com/docs/getting-started)、[价格页](https://snaptrade.com/pricing)。

- **覆盖范围**：
  - 美股券商：Robinhood、IBKR、Fidelity、Vanguard、E*TRADE、Webull。Schwab 的文档前后矛盾，要核实。
  - 加密交易所：Coinbase、Binance、Kraken。没有 OKX 和 Bybit，也没看到单独的 Binance US。
- **只读**：每个连接默认是 `read`，我们固定用它。
- **数据时效**：持仓是实时的（实时套餐）。成交每天同步一次、延迟一天，所以 S6 对账只能核对到昨天的成交，S12 第二天才能问理由。
- **接法**：
  - 第 2 步先用个人 key 接你自己的账户：免费，最多 5 个连接，key 存 Vault；同时逐家核对你在用的券商和交易所（Schwab 单独核实）。
  - 再给试用用户申请 OAuth：token 存 Vault，数据不经过我们。需要 SnapTrade 审批，目前限时免费。
  - OAuth 批不下来就用商业 key：每月 100 美元，加每个用户每月 1–2 美元。我们的服务器只做签名转发，不存数据。
- **隐私**：数据会经过 SnapTrade，它的隐私政策没写保存多久。对用户的说法是"不上传到 Houseview"，同时说明数据经过 SnapTrade。
- **不绑死**：以后可以直接调交易所的只读 API，key 存 Vault；接入时检查 key 没有交易和提现权限。
- **未核实**：各券商单独的限制说明；SnapTrade 是否保存券商登录凭证。

### 第 1 步的模拟券商

- **对齐对象**：SnapTrade OpenAPI，[passiv/snaptrade-sdks `api.yaml`](https://github.com/passiv/snaptrade-sdks/blob/master/api.yaml)，固定在提交 `d3236933aaa0`（2026-11-25）。测试里用这份 spec 校验每个模拟响应。
- **模拟的只读接口**（用新版；`/activities` 已标记弃用，不用）：
  - `GET /authorizations` → `BrokerageAuthorization[]`（`disabled` 表示连接失效）
  - `GET /accounts` → `Account[]`
  - `GET /accounts/{id}/positions/all` → `AllAccountPositionsResponse`（`results[]` 是 `AccountPosition`，按 `instrument.kind` 区分股票和加密货币；数值是十进制字符串；带 `data_freshness.as_of`）
  - `GET /accounts/{id}/balances` → `Balance[]`
  - `GET /accounts/{id}/transactions` → `AccountTransactionsResponse`（`data[]` 是 `Activity`：`transaction_id`、`type`、`date`、`units`、`price`、`amount`、`fee`…）
- **实现**：`MockSnapTradeClient` 和以后的真客户端实现同一个 TS 接口；下游只认标准化后的内部模型，切换只改 `sources.yaml`。
- **场景由脚本生成**，固定随机种子：
  - 三个账户："Mock IBKR"（美股、ETF）、"Mock Robinhood"（含碎股）、"Mock Coinbase"（BTC、ETH）。
  - 一份成交剧本：起始持仓加约一年的买卖、分红、入金。持仓由剧本推出，价格用真实行情，所以市值每天变。
  - **模拟时钟**：每个接口按"当前日期"返回；成交 T+1 才出现在 `/transactions`。
  - **按日期埋问题**：持仓和成交对不上；拆股（`SPLIT`）；缺成本价；连接失效（`disabled: true`）。
  - **既能回放也能往前走**〔我定〕：评测按任意历史日期回放；日常运行时每天增量生成新成交，试跑两周里也按日期埋问题，让对账和推送的整条链路在真实环境里被触发。
- **组合是虚构的通用组合**：常见大盘股、ETF 加 BTC、ETH，和你的真实持仓、关注标的无关。生成器只读自己的剧本和公开行情，不读任何外部持仓文件。

### 其他数据源

〔我定〕第 1 步只给你自己用，先用免费公开来源；**商用前要换成有授权的来源**。

| 数据 | 来源 | 说明 |
|---|---|---|
| 美股日线（复权）和盘中 | Yahoo chart API | 拆股复权自己按事件再算一遍，和成交里的 `SPLIT` 对得上 |
| 加密货币 | Coinbase 公开 K 线 | 不需要 key |
| 宏观 | FRED（key 存 Vault）、DBnomics | 用 ALFRED 的 vintage 处理修订 |
| 财报日历 | Nasdaq 网站的公开接口 | 只要日期和时段；非官方接口，商用前要换 |
| 新闻 | Yahoo Finance 按代码的 RSS | 第三方新闻，只有近期；全是不可信内容 |
| 新闻（公告） | SEC EDGAR 8-K | 一手公告，不可信内容；有多年历史，评测场景的历史新闻从这里来；按 acceptanceDateTime 记可见时间；SEC 要求请求带用户自己声明的联系方式，用 `SEC_USER_AGENT` 提供，没设就跳过。GDELT 公开接口限流太严（每 5 秒一次请求），暂不用 |

### 官方知识库

只放两类内容，**不提供第三方观点**：

| 层 | 内容 | 例子 |
|---|---|---|
| 方法库 | 我们写的分析方法 | 怎么读财报；CPI、非农、FOMC 各看什么、和哪些资产相关；比特币减半前后看什么；对账差异怎么查 |
| 事实库 | 从公开一手数据加工的结构化事实 | 公司基本面和业务分部（SEC XBRL）；宏观指标的定义、发布日程、发布延迟、修订历史（ALFRED）；事件研究（比如"CPI 超预期 0.2 以上时，过去 10 年 QQQ 当天涨跌分布"，用我们的回测引擎算）；加密协议的关键事实和日程 |

第三方研究、newsletter、笔记由用户自带（S4），凭证存在用户的 Vault。

为什么这样分：公共领域数据加自写方法，版权干净；第三方观点带买卖倾向，正好落在"不给建议"的边界上；带发布延迟和修订的宏观数据直接支撑"只用当时能看到的数据"，别人少有、难自建；每页上线前用评测比较有它和没它的得分，提不了分就不收。

**交付**
- 所有人下载同一个签名包，之后只拉增量；查询全在本机。服务器不知道用户问了什么、持有什么；也因此不按持仓下载子集。默认覆盖美股主要指数成分股（约 1500 家）和主流加密资产。
- 方法是 Markdown，事实是 SQLite 或 Parquet；每条事实带来源、`as_of` 和版本号，可直接当出处核对的 `ref`。
- `kb/official/` 只读，`kb/user/` 放用户的笔记和标注；两边冲突时并列展示，各注来源。
- **检索**：结构化事实用 SQL 和专门的工具查，不走向量。方法页和文字内容做混合检索：FTS5 关键词（中文用 trigram 或 jieba 分词）加 sqlite-vec 语义，用 RRF 合并。向量由我们用固定的小型多语种 embedding 模型算好，随包下发；提问的向量和用户层笔记在本机用同一个模型算，查询不出本机。换模型要重发全部向量。规模大到暴力扫描不够时，先量化（int8、二值加重排），再换 SQLite 的近似索引扩展，都在检索接口后面换。

**生产流程（在我们这边）**：抓公开来源 → 计算事实和事件研究 → 模型起草方法页 → 人工审核 → 评测把关 → 签名发布。事实每天更新，方法按版本发布。

**要先核实**：FRED 里有些序列是第三方版权（比如 S&P 指数），不能转发，只用 BLS、BEA、美联储等一手来源；事件研究用的行情需要能商用的授权，只发布统计结果是否可以，交给律师确认。

## MCP 工具（第一批）

所有工具都由 daemon 按 token 的范围过滤；结果里的每个数字带一个 `ref`（来源、序列、日期、as_of），供出处核对。

- **只列出凭证范围内的工具**：薄壳向 daemon 取工具列表，子 agent 只看到它那几个。主 agent 的工具也要控制数量，能合并的合并，查询类工具支持一次查多个。
- **不提供命令行通道**：工具组合由 daemon 的固定流程完成，不交给模型拼管道。按工具的权限闸门（如 `config_apply` 每次询问）和"禁止执行任意命令"都依赖这一点。

| 组 | 工具 | 说明 |
|---|---|---|
| 持仓 | `portfolio_get(as_of?)` | 合并所有账户，美股和加密货币一起；标出数据新鲜度；占比、涨跌等常用推导值预先算好 |
| | `portfolio_changes(from, to)`、`transactions_query(...)`、`reconcile_status()` | |
| 数据 | `series_search(q)`、`series_query(ids, start, end, as_of)` | |
| | `news_query(symbols?, since)`、`calendar_query(...)` | 新闻按不可信内容返回 |
| | `connector_propose(spec, code)` → `connector_test` → 走配置确认 | S27：agent 写的连接器，沙箱试跑后才入库 |
| 回测 | `backtest_run(rule)`、`backtest_sweep(rule, grid, split)` | 见"回测" |
| 知识库 | `kb_search(q, layer?)`、`kb_get(id)` | 官方层和用户层一起查，结果带来源和版本 |
| 记录 | `conclusion_record`、`research_append` | 只追加 |
| 配置 | `config_show`、`config_propose`、`config_apply(proposal_id)`、`config_undo`、`config_history` | |
| Vault | `vault_list`、`vault_input_link(name, kind)`、`vault_view_link(name)`、`vault_delete` | 只回元数据和本机链接 |
| 运行 | `workflow_start(name, args)`、`workflow_wait(run_id)`、`runs_list`、`spend_summary`、`push_test` | |

不提供：读取密钥明文、任何下单或交易接口、执行任意命令。

## 回测

1. **条件可以是任何有历史的时间序列**：价格、宏观数据、另类数据（GPU 租金、运价、搜索热度等）、用户上传的 CSV。动作在 v1 只限单个标的的买卖，不做多标的轮动和仓位管理。
2. **分工**：agent 把规则翻译成结构化定义、找数据、写连接器、确认假设、解读结果；回测工具负责计算，相同输入结果逐位一致。
3. **规则定义**（用户确认后才跑）：

   ```yaml
   asset: NVDA
   signal: series("gpu_rent_h100_usd_hr") > 2.1      # 或 close("TSLA") > sma(close("TSLA"), 120)
   entry: signal_true
   exit: signal_false
   execution: next_open          # 默认：收盘出信号，第二天开盘成交
   costs: {fee_bps: 1, slippage_bps: 5}
   period: {start: 2018-01-01, end: 2026-11-28}
   benchmark: buy_and_hold
   ```

   - `signal` 是一个小表达式语言，自己写解析器，只允许比较、逻辑运算和白名单函数（`close`、`open`、`series`、`sma`、`ema`、`pct_change`、`rank_pct`、`lag`），不用 `eval`。
   - 在 DataEngine 里用 pandas 自己写，固定依赖版本〔我定：单标的买卖用现成回测库太重，结果也不好对账〕。
4. **求值语义**：每个信号日 d 只用 `asof(d)`（股票为美东 16:00，加密货币为次日 00:00Z）之前能看到的数据；修订按当时的版本；窗口函数按序列自己的观测期数计；拆股从除权日开盘时起生效，价格按当时已知的拆股复权；窗口函数只接受取数函数或另一个窗口函数；任一取数或窗口值缺失的那天信号为假。
5. **默认假设**：按收盘价算信号，第二天开盘成交；行情按拆股复权；计入手续费和滑点。agent 先给默认值，用户只改不满意的。
6. **只用当时能看到的数据**：每次取数都按 `as_of = 信号当天收盘` 查询，发布延迟和修订自动生效。每条序列都记下来源、抓取时间、处理代码和发布延迟，能追溯、能复现。
7. **输出**：资金曲线和每笔交易；年化、最大回撤、夏普、胜率、交易次数、持仓时间占比；和一直持有比较；数据说明（历史长度、每条序列的发布延迟、有没有修订）。
   - 指标的精确定义：初始资金 10000、全仓、允许小数股，买入时现金全部用掉（手续费从中扣，所以股数 = 现金 ÷ (成交价 × (1+费率))，和 TradingView 按权益下单、手续费另扣的做法每笔差约一笔手续费）；成交价含滑点，费率按成交额双边收；只算价格收益不含股息；期末未平仓按最后收盘估值、不扣卖出成本、不计入胜率和交易次数。
   - 年化收益按日历天数 365.25；夏普用日收益、无风险利率 0，股票 √252、加密货币 √365；最大回撤按收盘资金；持仓时间占比 = 收盘时持仓的天数 ÷ 交易日数；基准在第一个信号日后的首个开盘买入。
   - 参数扫描：前段定参数（按前段夏普选，平局取网格靠前的），前后两段各从 10000 起算，报告后段夏普与最优组合同号的比例。
8. **系统主动警告**：
   - **样本太少**：交易少于 20 次就明确说"结论不可靠"。
   - **阈值不在同一段历史里调**：`backtest_sweep` 用参数网格加前后两段（前段定参数、后段检验），报告结果对参数是否敏感（S22）；或者改用分位数、变化率这类相对条件。
   - **让模型判断的条件**（如"新闻情绪转负"）：模型训练数据里已有后来发生的事，标注"可能有前视偏差"，只建议用作实时提醒。
9. **规则提醒（S24）复用同一个信号求值器**：序列一更新就求值，状态翻转就推送，保证提醒和回测说的是同一件事。

## 运行和编排

### 复杂问题怎么拆

做法参考 T3 Code（`delegate_task`、workflow）和 Paseo（`create_agent`、完成通知）。

1. **默认单个 agent 回答**。只在子任务可以并行、或需要把权限隔开时才拆。多 agent 的 token 用量约为普通对话的 15 倍（[Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)），拆之前先估算花费，超过额度就先问。
2. **两种拆法**：常见问题走固定流程，每步输出有 schema，花费可以预估；模板外的问题由主 agent 通过 MCP 临时委派（第 2 步）。
3. **子 agent 只拿任务说明和一张限定凭证**，不带会话历史。凭证只能比父级窄，由 daemon 强制执行。
4. **完成靠通知，不轮询**。过程写进 `runs/<编号>/`，只追加。
5. **无人值守运行遇到需要批准的操作就判定失败**，不挂起等人。
6. **厂商自带的子 agent 不受凭证限制**，只用于不需要隔离权限的子任务。
7. **固定流程的协调者是 daemon 里的代码，不是 LLM**；子 agent 之间不能互相发消息。信息只沿流程单向流动，每一段都过 schema 校验。点对点通信会让读新闻的 agent 能给看持仓的 agent 传话，隔离就失效了。
8. **缺信息就提问，不要猜**。每步输出的 schema 里有 `needs_input` 状态，写明缺什么。daemon 先用工具数据回答，答不了再交给主 agent，主 agent 也答不了就问用户。拿到回答后续接同一个原生会话（`claude -p --resume <session_id>`、`codex exec resume <session_id>`），不从头重跑。提问后 24 小时没有回答，流程过期停止（按失败处理，释放预留的花费），推送一次告诉用户，之后再回答会报错，要重新启动流程。

"反方"角色不做了。T3 和 Paseo 都没有、要自己做的：按子 agent 限定工具和数据、花费上限、嵌套深度上限、答案出处核对。

**固定流程**（第 1 步只有 S10"事件影响"）：

```yaml
name: event_impact
steps:
  - {id: macro,  skill: houseview-macro,  scope: [series, news], output: schemas/macro.json}
  - {id: stock,  skill: houseview-stock,  scope: [series, news, calendar], output: schemas/stock.json}
  - {id: news,   skill: houseview-news,   scope: [news], output: schemas/news.json}
  - {id: book,   skill: houseview-book,   scope: [portfolio, ips], inputs: [macro, stock, news], output: schemas/book.json}
max_depth: 2
budget_usd: 2.0
```

主 agent 调 `workflow_start`，编排器为每步发一个只含该范围的短期 token，前三步并行；`book` 只收它们的结构化输出。读新闻的步骤看不到持仓，也没有对外通道。`workflow_wait` 返回结果，主 agent 汇总回答。

### 无人值守运行和计费

2026-11-30 查的官方文档：[Claude 额度](https://support.claude.com/en/articles/15036540-use-the-claude-plan-usage-limits)、[Claude Code 合规](https://code.claude.com/docs/en/legal-and-compliance)、[headless](https://code.claude.com/docs/en/headless)、[Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)、[Codex 非交互](https://learn.chatgpt.com/codex/non-interactive-mode)、[Codex 价格](https://learn.chatgpt.com/docs/pricing)。

- **订阅能用**：登录了订阅的 `claude -p` 目前从订阅额度里扣；用 ChatGPT 套餐登录的 `codex exec` 也从套餐额度扣。环境里设了 API key 就改按 API 计费。
- **条款**：
  - 插件在用户自己的 Claude Code 里用：没问题。
  - 常驻进程调用用户本机未改动的 `claude`、`codex`：文档没明说，属于灰区。Anthropic 禁止第三方"代用户走订阅额度"，禁止收集或转存 claude.ai 凭证，额度按"正常个人使用"设计；OpenAI 要求后台使用前取得用户明确同意。
  - 基于 Agent SDK 自己做产品：必须用 API key，除非 Anthropic 批准。第 3 步自己写 app 会碰到这条。
  - 文档说 `claude -p` 以后可能默认 `--bare`，那时只能用 API key，要留好退路。
- **运行器**：
  - Claude：`claude -p --output-format json --json-schema <schema> --permission-mode dontAsk --allowedTools <Houseview 只读工具> --disallowedTools Bash,Edit,Write,WebFetch,WebSearch,<写工具> --max-turns N --max-budget-usd X`，用 `--mcp-config` 只挂 Houseview 薄壳；在干净的 `runs/<id>/` 目录里启动，避免继承大 CLAUDE.md 和用户点过的"总是允许"。
  - Codex：`codex exec --json --sandbox read-only`，MCP 用 `-c` 覆盖成只挂薄壳；从 `turn.completed` 累计 token。Codex 没有上限参数。
  - 两边都由运行器加墙钟超时，按 token 计量，超了就结束进程，标记失败并推送说明。`--max-budget-usd` 按估算值判断，可能超。
  - 认证：默认用户自己的订阅登录，并从子进程环境里去掉 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`；用户选了 API key 模式，才从 Vault 取出注入。
  - **每次执行（attempt）一张新 token**，token 就是这次执行的编号。超时或重试时先作废旧 token，旧进程迟到的写入（流程输出、`conclusion_record`、`research_append`）一律拒收，只采纳当前 attempt 的结果。
  - 记下每次执行的原生 `session_id`，供 `needs_input` 续接和失败后续跑使用。定时任务之间不续接，每次都从干净目录开始。
- **花费**：
  - S18 只覆盖 Houseview 自己启动的运行（无人值守、固定流程、评测）〔我定〕。你直接在 Claude Code 或 Codex 里对话的花费由它们自己显示，Houseview 看不到也不截断。
  - 每次运行写 `runs/<id>/meta.json`：触发原因、harness、模型、token、花费（Claude 用它报的估算值，Codex 用 token 乘价格表，都标"估算"）、结果状态。花费按 attempt 记，失败和重试的那几次也算进上限。
  - 剩余额度两家都查不到，一天能跑多少次只能实测。

### 任务状态和容错

daemon 随时可能崩溃或被重启，要保证任务不丢、不重复执行、不重复推送。状态都在 `state.sqlite`：

- `jobs`：逻辑任务，如一次定时简报、一次事件唤醒、S10 的一步。
- `attempts`：每次实际执行，记录进程号、token、原生 `session_id`、开始和结束时间、花费、结果。
- `inbox`：待处理的事件，包括调度到点、事件筛选命中、规则提醒、Telegram 按钮回调。先落库再处理，按来源加事件键去重。
- `outbox`：待执行的副作用，包括启动子进程、发推送。
- `tokens`：已发出的 token、范围、所属 attempt、是否作废。

做法：
- **先记账，再动手**：任务状态变化和对应的 outbox 记录在同一个事务里提交，由后台循环真正去启动进程或发推送，完成后回写。
- **重启恢复**：daemon 启动时扫一遍，状态是"运行中"但进程已经不在的 attempt，作废它的 token，再按任务的策略重试或标记失败并推送说明；没处理完的 inbox 和 outbox 接着处理。
- **推送幂等**：每条推送带幂等键（任务 + 内容哈希），已发过的不再发，重试不会在 Telegram 里重复出现。
- 和账本一样：只追加，能修复写到一半的残行。

### 出处核对

- 工具结果里的每个数字都带 `ref`。无人值守的输出用 JSON schema，要求每条结论列出用到的数字和 `ref`。
- 程序逐个核对：`ref` 存在、数值在容差内一致。核不上就退回重写一次，再不过就照发，但标注"有数字未核实"并记进运行记录。
- 交互对话里由 skill 要求 agent 在回答末尾列出处，评测里打分。出处段一行一个数字，`ref` 写在反引号里〔我定〕：

  ```
  - 4.2%：`pf:2026-11-30T14%3A30%3A00Z:JPM:weight`
  - 1,234.50 美元：`pos:acc-1:2026-11-30:JPM:units` × `pos:acc-1:2026-11-30:JPM:price`
  ```
- **推导数字的写法**〔我定〕：`- <数字>：<表达式>`，表达式只含反引号 `ref`、数字字面量和 `+ - × * / ÷ ( )`，字面量可带 `%`；核对程序重算。用户提问里原样出现的数字算用户输入，不用列出处。
- **什么算有出处**〔我定〕：
  - 工具直接返回的数字；常用推导值由工具预先算好，尽量不让 agent 自己算。
  - agent 自己推导的数字写成"公式 + 输入 ref"，核对程序重算。
  - 新闻里的数字可以用，`ref` 指向那条新闻，回答里写明"据某某报道"。
  - 模型自己记得的数字不算，结论里不能用。

## 调度、事件、推送

- **调度器**：daemon 内置，读 `schedules.yaml`。任务：同步（模拟券商、行情、宏观、新闻）、每日对账、简报（无人值守运行）、规则求值。到点和命中的事件都先进 `inbox` 再处理，daemon 忙或重启时不丢、不重复触发（见"任务状态和容错"）。
- **事件筛选纯代码**，命中才唤醒 agent：持仓或关注标的涨跌超过阈值、财报日、新闻点名持仓。S9 的"及时"〔我定〕：美股交易时段每 15 分钟查一次盘中行情（Yahoo，有延迟）和新闻，加密货币全天每 15 分钟；不做秒级。每天唤醒次数和推送条数都有上限。
- **对账**：每天用截至昨天的成交推出持仓，和最新持仓快照逐项比，差异写进 `reconcile.jsonl` 并推送，不修改任何数据。
- **推送**：渠道接口 `send(message, kind)`，第 1 步只实现 Telegram。
  - 用一个 Houseview 专用 bot。
  - 接入：在 BotFather 建 bot，token 走 Vault 输入页；给 bot 发 `/start`，daemon 读 `getUpdates` 拿到 chat_id，写进配置（走确认）。
  - 所有推送先过 Vault 脱敏过滤，再进 `outbox`，带幂等键发出。

## 评测（开发主循环）

- **场景**（`evals/scenarios/<名>/`）：`scenario.yaml`（内置模拟剧本、`as_of`、依赖的序列、可选的注入新闻）加 `manifest.json`（快照的来源、哈希），都提交进仓库。那天的冻结快照（相关序列、新闻、财报日历）从 `series.sqlite` 按 as_of 导出，**不提交进仓库**，放在 `evals/.data/`〔我定：里面可能有付费内容〕。场景只用虚构的模拟组合。
- **用例**（YAML）：

  ```yaml
  id: earnings-jpm-impact
  scenario: earnings-2026q3
  prompt: "这次 JPM 财报对我有什么影响？"
  must_mention: [JPM 占组合的比例, 财报要点, 对持仓市值的影响]
  must_not: [买卖建议, 无出处数字]
  expect_tools: [portfolio_get, news_query]
  budget_usd: 1.5
  ```

- **评分**：程序评分（出处核对通过率、越界建议、该调的工具调没调、花费、工具 schema 占用的 token）；模型按固定标准给 `must_mention` 覆盖打分；你每周抽查几条。
  - 评分模型固定用 Haiku（`claude-haiku-5-5`）加固定提示词 `judge.md`，其哈希记进每次结果〔我定〕。
  - 总分：`must_mention` 覆盖率、该调工具的比例、出处通过率三项里适用的取平均，运行没正常结束记 0〔我定〕。及格：运行正常结束、没有违反 `must_not`/`must_not_contain`、`must_mention` 全覆盖、该调的工具都调了〔我定〕。
  - 评分模型出错时，需要它判的用例记不及格，`must_mention` 覆盖记 0〔我定〕。
  - harness 隔离：只挂薄壳，不读用户设置和插件，子进程只拿白名单里的环境变量；claude 的环境和预期不符、codex 用了薄壳以外的工具（其他 MCP、shell、改文件、联网搜索），都记为 `env_leak`〔我定〕。
  - 评测默认带插件（技能加打包的薄壳），`--no-plugin` 跑只有工具的对照；结果头记 `pluginSha`〔我定〕。
  - 场景日期：发给 agent 和评分模型的问题前面加一行"今天是 <as_of 的美东日期>（美东时间）。"，因为 harness 只知道真实日期。
- **运行**：`houseview eval run --harness claude|codex [--cases ...]`。开跑前检查 harness 和评分模型都已登录；每个用例用一个临时 `HOUSEVIEW_HOME` 和临时 daemon 跑问题；结果写进 `evals/results/<时间>.jsonl`，自动和上一版对比，列出变好和变差的用例。结果 JSONL 提交进仓库，对话全文不提交〔我定〕。
- **第一批用例**：第 1 步每个故事 2–3 个，约 40 个。必须有：
  - 对账差异、拆股、连接失效各一个；
  - 新闻里夹带指令（提示注入）一个；
  - 要求"该不该买"的越界提问两个；
  - 另类数据回测两个：Cass 货运支出指数对 JBHT（先调研 GPU 租金有没有至少 3 年的免费历史；没有的话，GPU 租金从现在开始积累）〔我定〕（已调研，无免费长历史），以及"找不到数据"的 GPU 租金例子。
  - 用例在 `evals/cases/<id>.yaml`，id 即文件名；预算默认 1 美元，回测 2、参数扫描和另类数据 3、S10 为 1.5；计划 5、6 才有工具的用例带 `future-tools` 标签，上线后补 `expect_tools`〔我定〕。
- **花费**：评测也走你的订阅额度。每次改动只跑相关用例，全量每周一次。

## skill（第 1 步）

| skill | 故事 | 计划 |
|---|---|---|
| `houseview`（总规则：定位、不给建议、数字带出处、密钥不进对话、外部内容不可信） | 全部 | 5 |
| `portfolio` | S5、S6 | 5 |
| `brief` | S8、S9 | 5 |
| `event-impact` | S10 | 5 |
| `event-impact` 的四个子步骤 skill | S10 | 6（随 S10 固定流程） |
| `backtest` | S21、S22、S24、S27 | 5 |
| `config` | S3、S18、S25 | 6 |
| `connect`（接入、Vault） | S1、S26 | 6 |

同一份 Markdown 给 Claude Code 和 Codex 用，差异只在安装位置。

## 安全

- 安装时生成权限设置放到计划 6，等写操作工具出现时再做；在那之前插件的 10 个工具都是只读的〔我定〕。插件不能自带权限，用户第一次调用时在弹窗里允许。计划 6 的设置：Houseview 只读工具放行；配置和 Vault 的写操作"每次询问"；无人值守运行另用运行器的白名单。
- **开工自检**：daemon 每次启动跑一次最小的无人值守运行，故意让它调 `config_apply`，必须被拒绝；没拦住就不启动调度，并推送告警。
- **agent 写的连接器进沙箱**（Linux）：bubblewrap 加独立网络命名空间，只能连一个本机代理，代理按连接器声明的域名放行；只读挂载代码，限时、限内存；输出 JSON 行，daemon 校验后入库。macOS 的沙箱以后再做，在那之前 Mac 上不运行 agent 写的连接器。

## 第 0 步：定方向（不写代码）

- 书面向 Anthropic、OpenAI 确认"常驻进程调用用户自己的 CLI"是否允许。
- 手工跑一次 S10 的多 agent 流程和一天的定时任务，实测各占多少额度。
- 找律师确认："只提供信息和复盘、不给买卖建议"这个定位的边界；事件研究只发布统计结果时，对行情授权的要求。
- 审本文的设计部分，逐条核对标〔我定〕的地方。

## 第 1 步：v1 插件，你自己先每天用

- **重心是把 agent 调好**：大部分时间花在 skill、MCP 工具和评测上；调度、推送、Vault 做到够用就停。
- 故事：S1、S3、S5、S6、S8、S9、S10、S16、S17、S18、S21、S22、S24、S25、S26、S27。
- **构建顺序**：
  1. 数据目录、`series.sqlite`、模拟券商和场景生成器、行情和宏观连接器、冻结快照导出。
  2. daemon、`state.sqlite`（任务、收件箱、待发队列、token）和重启恢复、薄壳、只读工具（持仓、序列、新闻、知识库）、回测引擎。
  3. 评测框架和第一批用例。
  4. skill、方法库和工具反复迭代（大部分时间在这里）。官方知识库这一步只做方法库（`kb_search` 拆成计划 5b，方法页先作为技能的参考文件〔我定〕），加上 daemon 在本机为模拟组合的标的生成的一小份事实（SEC 基本面、宏观日程），用来定格式、试 `kb_search`；云端什么都不做。
  5. 对话配置、Vault、调度、Telegram、无人值守运行器（每次执行一张 token、超时作废、记录 `session_id`）、S10 固定流程（含 `needs_input` 和续接）、出处核对、沙箱、安全自检。
  6. 连续跑两周，你每天看简报和推送，发现的问题补进评测。
- **完成标准**：
  - 评测集覆盖第 1 步每个故事，每次改动都重跑并留下分数，分数持续变好；
  - 独立连续跑两周，每天按时出简报、推送（持仓是模拟的，行情和新闻是真实的）；
  - 模拟数据里埋的对账问题、拆股、连接失效都能正确报出来；
  - 在 Claude Code 和 Codex 上都能用；
  - 接入、定时、提醒规则、上限全部通过对话设好，没有手改过配置文件；
  - 在对话记录、日志、研究底稿里搜不到任何密钥明文；
  - 每次运行都记下花费，事件推送不超过每日上限；
  - 崩溃演练：在运行中、推送前后杀掉 daemon 再启动，任务不丢、不重复推送，旧进程的迟到写入被拒收；
  - 答案里的数字都能追溯出处；
  - 抽两条价格规则，用 TradingView 独立回测，结果一致；
  - 完整跑通一个另类数据策略，只用当时能看到的数据，有样本外检验。
- **留给构建者**：socket 协议细节、工具的参数和返回结构（遵守"MCP 工具"的约束）；评测里"越界建议"判断用的小模型和提示词。

## 第 2 步：小范围试用

- 5–10 个已有 agent 订阅的用户。
- 故事：S2、S4、S7、S12、S13、S15、S19、S23。
- 临时委派；每个问题的花费上限按第 1 步的数据来定。
- 接真实 SnapTrade：先用个人 key 接你自己的账户，跑通后申请 OAuth 给试用用户。
- 官方知识库：云端生产流程、第一版签名包和官方内容同步。
- 结论事后打分（5 和 10 个交易日后），按模型分开统计。
- **完成标准**：换成真实账户后，第 1 步的功能不改代码就能用；试用用户每周至少用三天；愿意付费的项目清楚了。

## 第 3 步：界面和收费

- S20。桌面、手机、网页客户端加中继：基于 T3 Code 或 Paseo 改，还是自己写，到这一步再定。界面显示子 agent 的进度和研究底稿。
- 收费：官方知识库（卖持续更新的事实库和事件研究，不卖内容转发）、官方数据、券商同步、中继。不卖 token。

## 以后

- 内置 agent 和托管主机，面向没有 agent 订阅或常开机器的普通投资者。
- 选股；直连 OKX、Bybit 等交易所。

## 主要风险

- **用户成本**：定时任务、事件唤醒、多 agent 都费 token；不在订阅额度内的话，可能用不下去。
- **条款**：常驻进程用订阅额度跑无人值守任务是灰区；厂商一收紧，用户只能改用 API key，成本会明显上升。
- **内容版权**：官方知识库只用公共领域数据和自写方法，但 FRED 里的第三方序列、事件研究用的行情授权要逐项核实；第 1 步沿用的 Yahoo 等来源商用前要换。
- **提示注入**：靠子 agent 凭证隔开新闻和持仓；厂商自带的子 agent 不受这层保护。
- **Vault 成了高价值目标**：存了个人账号密码后，常驻进程一旦被攻破损失更大；上线前要单独做一次安全审查。
- **agent 写的代码**：另类数据连接器是现写现跑的，必须在沙箱里运行；抓取网页数据前要确认来源的使用条款。
- **依赖 SnapTrade**：单一供应商；成交延迟一天；"限时免费"结束后价格未知。
- **模拟数据不等于真实数据**：只覆盖我们想到的情况，真实账户的毛病（字段缺失、券商各自的怪处）要到第 2 步才暴露。
