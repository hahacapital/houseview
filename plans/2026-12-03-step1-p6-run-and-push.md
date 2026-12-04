# Houseview 第 1 步 · 计划 6：对话配置、Vault、调度推送、无人值守运行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 所有界面都关掉时，`houseviewd` 自己按时同步、对账、求值规则、出简报和事件推送（Telegram），无人值守运行的花费有上限、数字过出处核对、崩溃后不丢不重；接入、定时、提醒、上限、推送渠道全部通过对话配好，密钥只在 Vault 和本机页面里出现；agent 写的连接器只在沙箱里跑。

**Architecture:**
- **对话配置**（`core/src/config/`）：`config/*.yaml` 是唯一的配置来源，zod 校验。`config_propose` 生成提议（存 `state.sqlite` 的 `proposals` 表）和预览；`config_apply` 检查提议没过期、文件没变，原子写入、追加 `config/changes.jsonl`、通知各模块重新加载。配置类工具只给不带 token 的主 agent。
- **Vault**（`core/src/vault/`）：一个 XChaCha20-Poly1305 加密文件，Argon2id 从口令派生密钥；daemon 解锁后在内存里持有。连接器通过 `VaultSecretProvider.get(name, caller)` 取授权给它的条目。明文只在 daemon 起的 `127.0.0.1` 临时页面上、重新输入口令后显示。所有落盘和外发的文本先过 `Redactor`。
- **调度**（`core/src/scheduler/`）：daemon 内的定时器每分钟把到点的任务写进 `inbox`（按"任务 + 触发时刻"去重），inbox 处理器把它们变成 `jobs`。同步、对账、规则求值、事件筛选是 daemon 进程内的确定性任务；简报、事件唤醒、S10 固定流程是无人值守运行。
- **推送**（`core/src/push/`）：`PushChannel` 接口，第 1 步只实现 Telegram。推送先过脱敏，再写 `outbox`（幂等键 = 任务 + 内容哈希），由 dispatcher 发出。Telegram 的 `getUpdates` 长轮询把 `/start` 和按钮回调写进 `inbox`。
- **运行器**（`core/src/runner/`）：每个 attempt 一张 token（计划 2 的 `startAttempt` 已经这样做），outbox 的 `spawn` 行由运行器启动 `claude -p` 或 `codex exec`，进程在独立进程组里跑，stdout 写进 `runs/<job>/attempt-<n>.jsonl`。运行器负责墙钟超时、Codex 的 token 计量、记录原生 `session_id` 和花费，进程退出后在一个事务里结束 attempt。
- **固定流程**（`core/src/orchestrator/`）：S10 `event_impact` 由 daemon 代码协调，每步一个子 job、一张只含该步范围的 token；输出过 JSON schema；`needs_input` 时续接同一个原生会话。
- **出处核对**（`core/src/provenance/`）：无人值守输出里的每个数字都要有 `ref` 或"公式 + 输入 ref"，程序逐个复算；不过就续接会话重写一次，再不过就照发并标注。前提是 ref 不会漂移：持仓快照改成只追加、带版本。
- **沙箱连接器**（`core/src/sandbox/`）：Linux 上用 bubblewrap，独立网络命名空间，只能通过一个按声明域名放行的本机代理出网；macOS 上拒绝运行。

**Tech Stack:** 沿用计划 1–4（TypeScript strict、Node 22+、pnpm、zod 4、better-sqlite3、decimal.js、luxon、commander、vitest、msw、biome）。新增，用写计划时的最新版并锁定：`sodium-native@5.2.2`（XChaCha20-Poly1305、Argon2id、安全内存）、`@napi-rs/keyring@2.1.2`（放 `optionalDependencies`，装不上就当没有钥匙串）、`croner@11.0.1`（cron 表达式）。系统依赖：`bubblewrap`（Amazon Linux 2023 上是 `dnf install bubblewrap`，0.10.0）。

**Spec:** `docs/plan.md`。主要看：对话配置、Vault、MCP 工具（配置、Vault、运行三组）、运行和编排（复杂问题怎么拆第 3–8 条、固定流程、无人值守运行和计费、任务状态和容错、出处核对）、调度事件推送、安全、第 1 步构建顺序第 5 项和完成标准。

**范围：** 第 1 步构建顺序第 5 项，加上计划 1–4 留下的相关事项。
- 不在本计划：插件打包、Codex 安装、`houseview daemon install`、skill 主体、方法库和 `kb_search`、评测框架修补（都在计划 5）。本计划假设计划 5 的插件目录和 skill 已经存在，只新增 `houseview-config`、`houseview-connect` 两个 skill。
- 不在本计划：daemon 稳定性那一批（锁文件里的 pid 被别的活进程复用、队列总截止时间、按方法的 RPC 超时、dispatcher 的 `outboxDone` 在 try 里 / 单行超时 / `close()` 等卡住的 tick、socket 路径过长的报错），正在 `step1-daemon-stability` 分支上做。本计划在它合并后的 `OutboxDispatcher` 和 `recover()` 上加东西，见各任务的 Consumes。
- 第 1 步没有真实券商和交易所，所以 Vault 里"交易所 key 的权限检查"和"OAuth token 自动续期"本计划只留接口（`ConnectorKeyCheck`、`expiresAt` 提醒），不实现具体券商。
- 数据目录整体导出（S16 "整体导出"，导出时默认不带 Vault）不在本计划。

---

## 待确认〔我定〕

下面是写计划时新做的决定，`docs/plan.md` 里没有写到或写得不一样。实现前请主人逐条看；改了哪条，对应任务跟着改。

1. **持仓快照改成只追加、带版本**〔我定〕。`ledger/positions/<date>.json`（每次同步覆盖）改成 `ledger/positions/<date>.jsonl`，每次同步追加一行 `{syncedAt, snapshots}`。`pos`、`cash` 的 ref 加上版本：`pos:<acc>:<date>@<syncedAt>:<SYM>:<field>`；旧格式的 ref 仍能解析，指向当天最新版本，可能漂移。`chg` 的 ref 记下实际用到的两个时刻：`chg:<from>@<fromAsOf>:<to>@<toAsOf>:<SYM>:<field>`。`docs/plan.md` 数据目录一节和出处示例要跟着改（本计划不改 docs）。
2. **配置、Vault、连接器、运行四组工具永远只给主 agent**〔我定〕。分组 `config`、`vault`、`connectors`、`runs` 不能出现在任何 token 里（`token.issue` 和 `startAttempt` 直接拒绝），工具调用时再查一次。无人值守和子 agent 能拿到的新分组只有 `records`（`conclusion_record`、`research_append`）。
3. **`conclusion_record`、`research_append` 放在本计划**〔我定〕。backlog 没列，但"旧 attempt 的迟到写入被拒收"要有写工具才能验证。
4. **Codex 的确认方式先探测**〔我定〕。薄壳把 MCP `initialize` 里的 `clientInfo.name` 转给 daemon。Task B3 先实测 Codex 能不能对单个 MCP 工具设"每次询问"；能就和 Claude Code 一样靠 harness 弹窗；不能就对 Codex 来的 `config_apply`、`config_undo`、`vault_delete` 返回 `awaiting_confirmation`，daemon 往 Telegram 发带"确认 / 取消"按钮的消息，点了才生效（`docs/plan.md` 已有这个兜底，这里定的是怎么判断来源）。
5. **在本机输入页上授权给指定连接器**〔我定〕。`vault_input_link(name, kind, for_connector?)` 打开的页面上，带一个默认不勾的"允许 <连接器> 使用"复选框，你在本机页面上勾选即生效，不再走一次对话确认；其他授权（给已有条目加连接器）走 `config_propose` 的 `vault_grant`，标红。
6. **环境变量里的密钥继续能用**〔我定〕。`VaultSecretProvider` 先查 Vault，没有再查环境变量（开发、评测构建用），两种都记 `usage.jsonl`。正式使用时可以在 `limits.yaml` 里设 `env_secrets: false` 关掉。
7. **Telegram 推送"至少一次"，中断的那条重发时标"可能重复"**〔我定〕。Telegram 没有幂等键，HTTP 成功和回写数据库之间崩溃时，没法知道发没发出去。恢复时这类行（`sending` 状态的 push）重发一次，消息开头加"↻ 重发（可能重复）"；已经 `done` 的绝不重发。崩溃演练按这个口径验收。这和 `docs/plan.md` "不重复推送" 的字面要求有差距，要主人认可。
8. **上限的默认值**〔我定〕：每次无人值守运行 1 美元、墙钟 15 分钟、Codex 每次 40 万 token；每月 30 美元；每天事件唤醒 10 次、推送 20 条；提议 30 分钟过期。超过每日唤醒上限的事件改发一条不经 agent 的固定格式提醒（仍受推送条数上限）；超过推送上限的只记录，第二天简报开头写"昨天另有 N 条提醒未推送"。简报和确认按钮不计入推送条数上限。
9. **无人值守运行不加载用户的插件和设置，skill 正文由运行器注入**〔我定〕。claude 用 `--setting-sources "" --strict-mcp-config` 加 `--append-system-prompt <skill 正文>`；codex 把 skill 正文放在提示词前面。skill 文件从计划 5 的插件目录读，按文件哈希记进 `meta.json`。
10. **daemon 重启时杀掉旧的 harness 进程**〔我定〕。旧进程的 token 已经作废，留着只会白花额度。attempt 记录进程号和进程启动时间（Linux 读 `/proc/<pid>/stat`，macOS 用 `ps -o lstart`），两者都对上才认定是同一个进程，杀整个进程组，attempt 标 `stale`，job 按剩余次数重试。
11. **开工自检不花额度**〔我定〕。`docs/plan.md` 写的是"每次启动跑一次最小的无人值守运行"。改成：每次启动走真实的发 token 路径和真实的薄壳进程，用 MCP 客户端以无人值守 token 列工具、调 `config_apply`，必须看不到、调不动；同时检查运行器生成的参数里禁用了所有写工具和 Bash。真跑一次 harness 的版本做成 `houseview selfcheck --live`，两周试跑期间每周跑一次。理由：每次重启都花订阅额度，且 harness 没登录时 daemon 就起不来。
12. **`needs_input` 第 1 步不由 daemon 自动回答**〔我定，和 `docs/plan.md` 不同〕。`docs/plan.md` 说"daemon 先用工具数据回答"。v1 改成：交互触发的流程把问题交给主 agent（`workflow_wait` 返回 `needs_input`，主 agent 用 `workflow_answer` 回答，必要时问你），daemon 续接同一个原生会话；定时触发的流程遇到 `needs_input` 判为失败并推送说明。自动回答等有了真实的问题样本再做。
13. **agent 写的连接器只用 Python 标准库**〔我定〕。代码是一个 `main.py`，用 DataEngine 那套 uv 管理的 Python 运行，标准输出每行一条 JSON 观测值；只允许 HTTPS 443 出网；授权给它的 Vault 条目通过标准输入传入，不放环境变量；沙箱内的转发器把 `127.0.0.1:3128` 接到绑定挂载进来的代理 unix socket。
14. **盘中行情存成序列**〔我定〕。事件筛选每 15 分钟取到的盘中价格写进 `intraday:<SYM>` 序列（`obs_date` 为当天，`vintage` 为抓取时刻），被唤醒的 agent 可以用 `series` ref 引用它。
15. **默认的系统任务链**〔我定〕：每天美东 18:30 依次 `series fetch`（从每条序列最后一个已存日期开始重抓）→ 新闻和财报日历 → `mock sync`（含对账）→ 推送新的对账差异 → 规则求值。系统任务链写在代码里，不进 `schedules.yaml`；`schedules.yaml` 只放用户通过对话设的任务（简报等），时区默认取本机时区，预览里写明。
16. **节假日用静态的 NYSE 休市表**〔我定〕。`core/src/calendar/nyse.ts` 写死 2018–2027 年的休市日和提前收市日；`mock sync` 的"最新收盘价"检查改成找最近一个交易日。收盘价还没到时调度器 30 分钟后重试，最多 6 次，再缺就推送说明，不用 `--force`。
17. **CLI 的写命令在 daemon 运行时改走 socket**〔我定〕。`series fetch`、`news fetch`、`calendar fetch`、`mock sync` 发现 daemon 在跑（锁文件有效）就通过 `jobs.run` 让 daemon 执行；daemon 没跑时照旧在 CLI 进程里直接写（评测构建要用）。
18. **harness 的启动和解析代码从 `packages/evals` 挪到 `packages/core/src/runner/harness/`**〔我定〕。评测和运行器共用同一套参数、解析和价格表；`@houseview/evals` 改为从 core 导入。要等计划 5 的评测修补合并后再挪。
19. **回测记录的清理**〔我定〕：`runs/backtests/` 里 90 天前、且没有被 `conclusions/`、`runs/*/` 里任何 `bt:` ref 引用的记录，每周清理一次。
20. **配置改动的格式**〔我定〕：`config_propose` 的 `change` 是带 `target` 的联合类型：列表类（schedules、rules、sources）用 `upsert`/`remove`，对象类（push、limits）用 `set` 部分字段，另有 `vault_grant`、`vault_revoke`、`connector_install`。
21. **出处核对的容差**〔我定〕：按回答里写出的精度比较（写到小数点后 k 位就允许 0.5×10⁻ᵏ 的误差，百分数先换算），另加相对误差 1e-9；新闻 ref 只检查新闻存在、且数字原文出现在标题或摘要里。
22. **配置预览里的花费估算**〔我定〕：有历史就用同类任务最近 10 次 attempt 的平均花费；没有就用固定默认值（简报 0.3、事件唤醒 0.15、S10 1.5 美元/次），标"估算"。
23. **无人值守运行失败不自动重跑**〔我定〕：简报、事件唤醒的 job `maxAttempts` 为 1，失败就推送说明；重跑也花额度，由你决定要不要手动再跑。出处核对的"重写一次"和 `needs_input` 续接是新 attempt，不受这条限制。
24. **`vault_list` 不返回用户名**〔我定〕：只返回"有没有用户名"。`docs/plan.md` 只说 agent 能看到名称、网址、类型和时间，用户名没提，这里按更严的处理。

---

## 依赖图

本计划分成 11 个部分。箭头表示"后者要用前者的代码"。

```
P0 基础（迁移、工具分组、服务容器）
 ├─> A 快照只追加 ───────────────────────────────┐
 ├─> B 对话配置 ──┬─> C5 Vault 授权走配置          │
 │                ├─> D2 推送接入与确认按钮 ◄── D1  │
 │                ├─> E 调度、同步、规则提醒、事件筛选 ◄── D1（发推送）
 │                └─> I2 连接器工具和安装 ◄── I1   │
 ├─> C1–C4 Vault ─┴─> D1 Telegram 渠道（bot token 从 Vault 取）
 ├─> F1 harness 挪进 core（等计划 5 合并）─> F2 运行器 ─> F3 花费、F4 记录工具
 │                                                  ├─> G S10 固定流程
 │                                                  └─> H2 核对接入运行 ◄── H1 核对器 ◄── A
 ├─> I1 沙箱
 └─> L 收尾（DataEngine 启动参数、回测清理）
J 自检和崩溃演练：等 B、C、D、E、F、G、H 都合并
K skill 和评测用例：等 B、C、I2 和计划 5 合并
```

**可以并行的批次**（每批内的部分可以各开一个 worktree）：
1. P0（一个人做完再分叉，约半天）。
2. A、B、C1–C4、D1、F1–F2、I1、L。
3. C5、D2、E、F3–F4、H1、I2。
4. G、H2。
5. J、K。

**减少合并冲突的约定**（P0 一次做好，后面各部分只加文件）：
- `state.sqlite` 的 v2 表结构在 P0 一次建全，后面的部分不再加迁移。
- 工具定义按组拆文件：`protocol/src/tools/<group>.ts`，`TOOL_SPECS` 由 `protocol/src/tools/index.ts` 拼起来；实现按组放 `core/src/tools/<group>.ts`，`HANDLERS` 由各组导出的表合并。新加一组只改 `index.ts` 各一行。
- daemon 的 RPC 方法拆进 `core/src/daemon/methods/<name>.ts`；各模块挂在 `DaemonServices` 容器的可选字段上，`startDaemon` 按字段是否存在启用。

---

## Global Constraints

- 计划 1–4 的全部约束继续有效：
  - 时间戳统一用 `YYYY-MM-DDTHH:MM:SSZ`，日期用 `YYYY-MM-DD`；
  - 金额和数量一律用 `Decimal`；
  - 单元测试不联网，不花订阅额度；
  - 测试和开发不碰真实的 `~/.houseview`；
  - 工具结果里的每个数字都写成 `{value, ref}`；
  - daemon 是 `state.sqlite`、账本、`series.sqlite`、配置文件、Vault 文件的唯一写入方（CLI 只在 daemon 没运行时直接写，见〔我定〕17）。
- **密钥**：
  - 任何工具、RPC 结果、日志、`runs/` 下的文件、推送、`changes.jsonl` 里都不能出现 Vault 明文；写之前一律过 `Redactor`（长度 ≥ 8 的明文替换成 `[vault:<名称>]`）。
  - 测试里用固定的假密钥（如 `hv-test-secret-0123456789`），并且每个涉及密钥的测试最后都在相关目录里全文搜索它，必须搜不到。
  - Vault 口令只经过 unix socket（0600）和本机页面（`127.0.0.1`），不经过 MCP。
- **只有主 agent 能改东西**：`config`、`vault`、`connectors`、`runs` 四组工具对带 token 的调用一律返回 `-32002`，并且这四组不能发进任何 token（〔我定〕2）。
- **无人值守运行**：
  - 子进程环境只保留白名单（复用 `packages/evals` 的 `harnessEnv` 规则，挪进 core 后共用），去掉 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`；用户选了 API key 模式时才从 Vault 取出注入；
  - 工作目录是新建的 `runs/<job>/work-<n>/`；
  - 只挂 Houseview 薄壳一个 MCP 服务器，`HOUSEVIEW_TOKEN` 是这次 attempt 的 token；
  - 运行器自己加墙钟超时并按 token 计量，超了杀整个进程组。
- **推送**：所有推送都走 outbox，幂等键 `push:<job 或事件键>:<sha256(渠道+正文) 前 16 位>`；推送正文的数字也要过出处核对（确定性推送由代码生成，ref 来自工具函数）。
- **测试替身**：
  - Telegram 用 msw 拦 `https://api.telegram.org`，或在崩溃演练里用本机 HTTP 假服务（`TELEGRAM_API_BASE` 只在测试里可改）；
  - harness 用 `packages/core/test/fixtures/fake-claude.mjs`、`fake-codex.mjs`（从评测的假 harness 改来，能按环境变量决定：睡多久、调哪些工具、输出什么、要不要 `needs_input`）；
  - 沙箱测试在没有 `bwrap` 的机器上 skip，文件名 `*.sandbox.test.ts`，CI 外单独跑。
- 面向你的文字（预览、推送、错误）用中文。

## Review Focus

1. **旧 attempt 的迟到写入**：attempt 超时被杀、或 daemon 重启后旧进程还在写，`research_append`、`conclusion_record`、流程步骤输出都必须被拒；当前 attempt 的同类写入照常成功。测试在 Task F4、G1、J2。
2. **配置改动的竞态**：提议生成后有人手改了 YAML、或者另一条提议先生效，`config_apply` 必须拒绝并说明要重新提议；`config_undo` 遇到文件已被后续改动覆盖时也要拒绝，不能把别人的改动一起撤掉。测试在 Task B3。
3. **崩溃窗口**：在"调度到点写 inbox"、"spawn 进程后写 pid 前"、"Telegram 返回成功后写 done 前"三个点 kill -9 daemon，重启后任务各执行恰好一次（推送按〔我定〕7 的口径）。测试在 Task J2。
4. **Vault 明文的出口**：输入页、查看页、日志、`usage.jsonl`、推送、运行输出、错误信息、`daemon.status`、进程参数（`/proc/<pid>/cmdline`）里都不能有明文；查看页要求重新输入口令，页面链接一次性、几分钟过期，`Host` 头不是 `127.0.0.1:<port>` 一律拒绝（防 DNS rebinding）。测试在 Task C1–C4。
5. **沙箱逃逸**：连接器代码试图读 `$HOUSEVIEW_HOME`、`~/.ssh`、连未声明的域名、直连 IP、连 80 端口、写只读挂载、fork 炸弹、超时不退，都必须失败且不影响 daemon。测试在 Task I1。
6. **ref 漂移**：同一天同步两次、第二次持仓不同，第一次回答里的 `pos`、`pf`、`chg` ref 复算结果不变。测试在 Task A2。

---

## 文件结构

```
packages/protocol/src/
  scopes.ts                 加 config · vault · connectors · runs · records；MAIN_ONLY_SCOPES · TOKEN_SCOPES
  tools/index.ts            TOOL_SPECS = 各组拼接；ToolSpec 加 mainOnly · confirm
  tools/{read,backtest,config,vault,connectors,runs,records}.ts
  config.ts                 zSchedulesFile · zRulesFile · zPushFile · zLimitsFile · zSourcesFile · zConfigChange · zProposalPreview
  runs.ts                   zRunMeta · zStepOutput（含 needs_input）· zBriefOutput · zClaim · zNumberUse
  vault.ts                  zVaultEntryMeta · zVaultKind
  refs.ts                   pos/cash 加 ver；chg 加两个时刻
packages/core/src/
  state/migrate.ts          迁移框架、v2
  daemon/services.ts        DaemonServices 容器
  daemon/methods/*.ts       各 RPC 方法
  calendar/nyse.ts          休市表 · isTradingDay · lastTradingDay
  jobs/sync.ts              syncSeries · syncEvents · syncMock（从 CLI 挪来）
  jobs/registry.ts          进程内 job 的处理函数表
  config/{store,changes,propose,apply,preview,cost,schedule}.ts
  vault/{crypto,file,store,keychain,provider,redact,usage}.ts
  web/{server,pages,links}.ts
  push/{channel,telegram,format,handler,bind}.ts
  scheduler/{scheduler,system,events,rules}.ts
  runner/harness/{spawn,claude,codex,prices,env}.ts   （从 evals 挪来）
  runner/{runner,args,meta,spend,orphans}.ts
  orchestrator/{workflow,coordinator}.ts · orchestrator/workflows/event_impact.yaml
  provenance/{check,formula}.ts
  sandbox/{bwrap,proxy,bootstrap.py,connector}.ts
  selfcheck.ts
  tools/{config,vault,connectors,runs,records}.ts
packages/shim/src/forward.ts   转发 clientInfo.name
packages/cli/src/main.ts       vault init|unlock|lock|status · selfcheck · jobs run；写命令改走 daemon
plugin/claude/skills/houseview-config/SKILL.md · houseview-connect/SKILL.md   （计划 5 的目录）
plugin/codex/skills/...        同上
evals/cases/*.yaml             补 expect_tools，去掉 future-tools
```

---

## P0 基础

### Task P0.1: state.sqlite 迁移框架和 v2 表结构

**Files:**
- Create: `packages/core/src/state/migrate.ts`
- Modify: `packages/core/src/state/store.ts`（构造函数改为调用 `migrate(db)`；SCHEMA 常量变成 v1 的迁移）
- Test: `packages/core/test/state-migrate.test.ts`

**Interfaces:**
- Produces:
  - `const MIGRATIONS: {to: number; sql: string}[]`，`CURRENT_SCHEMA = 2`。
  - `migrate(db, path): {from: number; to: number}`：
    - 读 `meta.schema_version`（表不存在视为 0）；
    - 大于 `CURRENT_SCHEMA` 时抛 `SchemaTooNew`，message 写"数据目录来自更新版本的 Houseview（schema N），请升级"，daemon 不启动；
    - 需要升级时先 `db.backup(<path>.bak-v<from>)`，再在一个事务里依次执行迁移、写新版本号；
    - 新建库直接从 0 迁到最新。
  - v2 迁移内容（后面各部分要用的一次建全）：

    ```sql
    ALTER TABLE jobs ADD COLUMN parent_id TEXT;
    ALTER TABLE attempts ADD COLUMN harness TEXT;
    ALTER TABLE attempts ADD COLUMN model TEXT;
    ALTER TABLE attempts ADD COLUMN tokens_in INTEGER;
    ALTER TABLE attempts ADD COLUMN tokens_out INTEGER;
    ALTER TABLE attempts ADD COLUMN cost_estimated INTEGER;   -- 0/1
    ALTER TABLE attempts ADD COLUMN pid_started TEXT;         -- 进程启动时间，用来认进程
    ALTER TABLE outbox ADD COLUMN uncertain INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE proposals(
      id TEXT PRIMARY KEY, change TEXT NOT NULL, preview TEXT NOT NULL,
      base_hashes TEXT NOT NULL,          -- {file: sha256}，生成提议时的文件哈希
      status TEXT NOT NULL CHECK(status IN ('open','awaiting_confirmation','applied','cancelled','expired')),
      client TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX jobs_parent ON jobs(parent_id);
    ```

- [ ] **Step 1: 写失败的测试**
  - 新建库：`schema_version` 为 2，`proposals`、`kv` 存在；
  - 用计划 2 的 v1 建表语句手工建一个库、插几行 jobs/attempts/outbox，再用新的 `StateStore` 打开：版本变成 2，原有行都在，新列为 null 或默认值，旁边有 `state.sqlite.bak-v1`；
  - 把 `schema_version` 改成 99 再打开，抛 `SchemaTooNew`，文件没被改动（比较打开前后的字节哈希）；
  - 迁移中途出错（往 `MIGRATIONS` 注入一条坏 SQL），版本号和表都回到迁移前。
- [ ] **Step 2:** `pnpm vitest run packages/core/test/state-migrate.test.ts`，确认失败。
- [ ] **Step 3:** 实现。`startDaemon` 捕获 `SchemaTooNew`，原样抛给 `daemon run`，CLI 打印 message 后退出码 1。
- [ ] **Step 4:** `pnpm test` 全绿（计划 2 的 state 测试不改也要过）；`pnpm typecheck && pnpm lint` 干净。
- [ ] **Step 5:** `git commit -m "feat(core): state.sqlite schema migrations and v2 tables"`

### Task P0.2: 工具分组、主 agent 专用工具、服务容器和 RPC 方法拆分

**Files:**
- Create: `packages/protocol/src/tools/{index,read,backtest}.ts`（把现有 `tools.ts` 的内容按组搬进来，`tools.ts` 删掉，`index.ts` 重新导出）
- Modify: `packages/protocol/src/scopes.ts`、`packages/protocol/src/rpc.ts`
- Create: `packages/core/src/daemon/services.ts`、`packages/core/src/daemon/methods/{status,stop,tools,ref,token}.ts`
- Modify: `packages/core/src/daemon/server.ts`、`packages/core/src/tools/registry.ts`、`packages/core/src/state/store.ts`（`issueToken`、`startAttempt` 校验分组）
- Modify: `packages/shim/src/forward.ts`、`packages/shim/src/main.ts`
- Test: `packages/protocol/test/tools.test.ts`、`packages/core/test/tools-registry.test.ts`、`packages/core/test/daemon.test.ts`、`packages/shim/test/shim.test.ts`（各加用例）

**Interfaces:**
- Produces:
  - `zScope` 增加 `"config" | "vault" | "connectors" | "runs" | "records"`（计划 5 若已加 `kb`，保留）。
  - `MAIN_ONLY_SCOPES = ["config","vault","connectors","runs"] as const`；`TOKEN_SCOPES` = 其余分组。
  - `ToolSpec` 增加 `mainOnly?: boolean`（属于 `MAIN_ONLY_SCOPES` 的工具自动为 true，测试里检查一致）、`confirm?: boolean`（需要 harness 每次询问的工具：`config_apply`、`config_undo`、`vault_delete`）。
  - `TOOLS_NEEDING_CONFIRM(): string[]`，计划 5 生成 Claude Code 权限设置时从这里取，不要手写工具名。
  - `StateStore.issueToken`、`startAttempt`：分组里有 `MAIN_ONLY_SCOPES` 的任何一个就抛 `ScopeError("<scope> 只给主 agent")`。
  - `callTool(ctx, name, args, scopes, caller?: {client?: string})`：`scopes !== "all"` 且 `spec.mainOnly` 时抛 `forbidden`（双保险，即使 token 里混进了这些分组）。
  - `interface DaemonServices { state; ctx: ToolContext; config?: ConfigService; vault?: VaultService; push?: PushService; scheduler?: Scheduler; runner?: Runner; web?: WebServer }`，`startDaemon` 建好再按字段是否存在启用；`StartOptions` 增加 `services?: Partial<...>` 测试接缝。
  - RPC 方法表：`methods/<name>.ts` 各导出 `{name, params: zod, mainOnly: boolean, handler(svc, params, caller)}`，`server.ts` 只负责读行、校验、分派；`MAIN_ONLY` 集合由表里的 `mainOnly` 生成。
  - 薄壳：`initialize` 时记下 `clientInfo.name`，`tools.list`、`tools.call` 的参数里加 `client`；`zRpcParams` 对应加 `client: z.string().max(100).optional()`。
- [ ] **Step 1: 写失败的测试**
  - 用 `token.issue` 申请 `["config"]`、`["portfolio","vault"]` 都返回 `-32602`；`startAttempt` 带 `runs` 抛 `ScopeError`；
  - 直接往 `tokens` 表塞一张带 `config` 分组的 token（模拟数据库被改），`tools.call config_show` 仍返回 `-32002`（这时 `config_show` 先用一个只返回 `{}` 的占位实现注册，B 部分替换）；
  - `TOOL_SPECS` 里 `mainOnly` 和分组一致；`TOOLS_NEEDING_CONFIRM()` 恰好是那三个名字（占位 spec 先登记，实现在 B、C）；
  - 薄壳测试：用 MCP SDK 客户端以 `clientInfo.name = "codex-mcp-client"` 连上，daemon 侧（假 daemon）收到的 `tools.call` 参数里 `client` 是这个值；
  - 计划 2 的 daemon 测试全部不改也要过（方法拆分不改行为）。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。占位工具的 handler 抛 `ToolFailed("还没实现")`，在 B、C、F、I 部分各自替换。
- [ ] **Step 4:** `pnpm test`、`pnpm typecheck`、`pnpm lint` 全过。
- [ ] **Step 5:** `git commit -m "refactor: tool groups, main-only scopes, daemon services and rpc method table"`

---

## A 快照只追加（出处核对的前提）

### Task A1: 持仓快照只追加、带版本

**Files:**
- Modify: `packages/core/src/store/ledger.ts`、`packages/core/src/ledger/sync.ts`、`packages/core/src/snapshot.ts`、`packages/evals/src/snapshots.ts`（如果它直接读快照文件）
- Test: `packages/core/test/ledger.test.ts`、`packages/core/test/sync.test.ts`、`packages/core/test/snapshot-e2e.test.ts`

**Interfaces:**
- Produces（`Ledger`）：
  - `writeSnapshot(stateDate, snaps, syncedAt: UtcString): void`：往 `ledger/positions/<date>.jsonl` 追加一行 `{syncedAt, snapshots}`；同一 `syncedAt` 已存在时不追加（同步重放幂等）。
  - `readSnapshot(stateDate, o?: {version?: UtcString; visibleAt?: UtcString}): PositionSnapshot[] | null`：
    - 给了 `version`：取 `syncedAt == version` 那一行，没有返回 null；
    - 给了 `visibleAt`：取 `syncedAt <= visibleAt` 的最后一行；
    - 都没给：取最后一行。
  - `snapshotVersions(stateDate): UtcString[]`。
  - `snapshotDates()` 同时认 `.jsonl` 和旧的 `.json`。
  - **旧文件兼容**：只有 `<date>.json` 时，把它当成一行，`syncedAt` 取其中各账户 `asOf` 的最大值；下一次写这一天时先把旧文件转成 `.jsonl` 的第一行（原子写），再删 `.json`。
  - 读到半行（崩溃时写到一半）跳过并告警，沿用计划 1 `readJsonl` 的修复规则。
  - `syncBrokerage` 用 `isoUtc(now)` 作为 `syncedAt`。
  - `exportSnapshot` 和评测的快照构建按新格式复制，并且只复制 `syncedAt <= asOf` 的行。
- [ ] **Step 1: 写失败的测试**
  - 同一天写两次（第二次 JPM 数量不同），`readSnapshot(d)` 返回第二次，`readSnapshot(d, {version: 第一次})` 返回第一次，`readSnapshot(d, {visibleAt: 两次之间})` 返回第一次；
  - 只有旧 `.json` 的目录能读；再写一次后只剩 `.jsonl`，两行，第一行等于旧文件内容；
  - `.jsonl` 末尾有半行时读出前面的完整行；
  - 快照导出：`asOf` 在两次同步之间时，导出的文件只有第一行。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** `pnpm test` 全绿；评测的场景快照测试（`packages/evals/test/snapshots.test.ts`）通过。
- [ ] **Step 5:** `git commit -m "feat(core): append-only versioned position snapshots"`

### Task A2: ref 带版本，复算不漂移

**Files:**
- Modify: `packages/protocol/src/refs.ts`、`packages/core/src/tools/portfolio.ts`、`packages/core/src/tools/refs.ts`
- Test: `packages/protocol/test/refs.test.ts`、`packages/core/test/tools-portfolio.test.ts`、新建 `packages/core/test/ref-drift.test.ts`

**Interfaces:**
- Produces:
  - `RefParts` 的 `pos`、`cash` 增加 `ver: string | null`，编码为 `pos:<acc>:<date>@<ver>:<SYM>:<field>`；`ver` 为 null 时编码成旧格式，解析旧格式得到 `ver: null`。
  - `chg` 增加 `fromAsOf`、`toAsOf`，编码 `chg:<from>@<fromAsOf>:<to>@<toAsOf>:<SYM>:<field>`；旧格式解析为两者 null。
  - `pickSnapshots(ctx, asOf)`：对每个日期，先按 `visibleAt: asOf` 选版本，再按原规则选账户；返回里带上每个账户用的版本。
  - `portfolioGet` 生成的 `pos`、`cash` ref 带版本；`pf` ref 不变（它带 `asOf`，按 `visibleAt` 选版本后就稳定了）。
  - `portfolioChanges` 用 `clampAsOf` 后的两个实际时刻生成 `chg` ref；`resolveRef` 的 `chg` 分支用这两个时刻直接调 `portfolioGet`，不再重新 clamp。
  - 旧格式 `pos`、`chg` ref 仍按原逻辑复算（最新版本、重新 clamp），在 `resolveRef` 的注释里写明"旧格式可能漂移"。
- [ ] **Step 1: 写失败的测试**（`ref-drift.test.ts`）
  - 时钟在 D 日 18:00 同步一次，调 `portfolio_get`、`portfolio_changes(from=D-5, to=D)`，收集全部 `{value, ref}`；
  - 时钟前进到 D 日 20:00，用不同的剧本（JPM 卖掉一半）再同步一次；
  - 第一次收集的每个 ref，`resolveRef` 都得到原来的值；
  - 新的 `portfolio_get` 返回新数量，它的 ref 也能复算；
  - 旧格式 ref（手写）仍能解析和复算。
  - `refs.test.ts`：新旧格式往返；`ver` 里带 `:` 也能往返。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** `pnpm test` 全绿，包括计划 2 的"所有工具输出的 ref 都能复算"测试和计划 4 的出处评分测试。
- [ ] **Step 5:** `git commit -m "feat: versioned pos/cash refs and pinned chg instants so refs never drift"`

---

## B 对话配置

### Task B1: 配置文件的 schema、读取、哈希和手改检测

**Files:**
- Create: `packages/protocol/src/config.ts`、`packages/core/src/config/{store,changes,schedule}.ts`
- Test: `packages/core/test/config-store.test.ts`、`packages/core/test/config-schedule.test.ts`
- Modify: `packages/core/package.json`（加 `croner`）

**Interfaces:**
- Produces（protocol）：
  - `zSchedulesFile = {version: 1, timezone?: string (IANA), items: zSchedule[]}`，`zSchedule = {id: slug, kind: "brief" | "workflow", cron: string, catchup_minutes: int 0..720 默认 120, enabled: bool 默认 true, args: {focus?: string[] ≤20, workflow?: "event_impact", prompt_note?: string ≤500}}`。
  - `zRulesFile = {version: 1, items: zAlertRule[]}`，`zAlertRule = {id, asset, signal: string, params?: Record<string, number>, notify: "flip" | "on_true", note?: string ≤200, enabled}`，`asset`、`signal`、`params` 和 `zBacktestRule` 用同一套校验。
  - `zPushFile = {version: 1, channels: {telegram?: {vault_entry: string, chat_id: string | null}}, quiet_hours?: {start: "HH:MM", end: "HH:MM"}, event_alerts: {enabled: bool, move_pct: number 默认 5, symbols?: string[]}}`。
  - `zLimitsFile = {version: 1, per_run_usd: 默认 1, monthly_usd: 默认 30, wall_clock_min: 默认 15, codex_tokens_per_run: 默认 400000, daily_wakeups: 默认 10, daily_pushes: 默认 20, auth: "subscription" | "api_key" 默认 subscription, env_secrets: bool 默认 true}`。
  - `zSourcesFile = {version: 1, mock_scenario?: string, extra_symbols?: string[], fred?: string[], agent_connectors: {id, code_sha256, schedule_cron, enabled}[]}`。
  - 每个文件缺失时视为默认值；`ips.yaml` 在第 2 步，这里不定义。
- Produces（core）：
  - `class ConfigStore { constructor(home, clock); load(): ConfigSnapshot; hash(file): string; write(file, value, meta): ChangeRecord; onReload(fn) }`：
    - `load()` 读全部文件，校验失败的文件不替换内存里的旧值，记一条 `invalid_manual_edit` 改动并返回错误列表（daemon 继续用旧值）；
    - 写入用计划 1 的 `atomicWriteText`，YAML 由 `yaml` 库生成，键顺序固定；
    - 写完调用所有 `onReload` 回调。
  - `changes.ts`：`appendChange(home, r: ChangeRecord)`、`readChanges(home)`；`ChangeRecord = {id, at, file, source: "proposal" | "undo" | "manual_edit" | "invalid_manual_edit" | "telegram_confirm", proposal_id?, undo_of?, before: unknown, after: unknown, before_sha256, after_sha256}`。`before`/`after` 写入前过 `Redactor`（B 部分先用"不替换"的占位，C3 接上）。
  - **手改检测**：daemon 启动和每分钟一次比较各文件哈希与 `changes.jsonl` 里该文件最后一条的 `after_sha256`；不同就追加 `manual_edit`（合法）或 `invalid_manual_edit`（校验不过）。
  - `schedule.ts`：`nextFires(cron, tz, from: DateTime, n): DateTime[]`、`firesBetween(cron, tz, a, b): DateTime[]`（基于 `croner`），`describeCron(cron): string`（中文，覆盖"每天 / 工作日 / 每周几 / 每 N 分钟"四种，其他原样返回表达式）。
- [ ] **Step 1: 写失败的测试**
  - 空目录 `load()` 得到全部默认值；
  - 手改 `limits.yaml` 把 `monthly_usd` 改成 50，下一次检查追加一条 `manual_edit`，`before` 是 30；
  - 手改成 `monthly_usd: "abc"`，`load()` 返回错误、内存仍是旧值，追加 `invalid_manual_edit`；
  - `write` 之后 `onReload` 被调一次，文件内容再 `load()` 一致；
  - `nextFires("0 8 * * 1-5", "Asia/Shanghai", 周五 09:00 上海时间, 2)` 是下周一和下周二 08:00；夏令时切换日（`America/New_York` 2027-03-14）的 `30 2 * * *` 行为按 croner 的规则并写进测试；`describeCron("0 8 * * 1-5") == "工作日 08:00"`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；typecheck、lint 干净。
- [ ] **Step 5:** `git commit -m "feat(core): config files, schemas, change log and manual edit detection"`

### Task B2: `config_propose` 和预览

**Files:**
- Create: `packages/protocol/src/tools/config.ts`（五个配置工具的 spec）、`packages/core/src/config/{propose,preview,cost}.ts`、`packages/core/src/tools/config.ts`
- Test: `packages/core/test/config-propose.test.ts`

**Interfaces:**
- Produces:
  - `zConfigChange`（〔我定〕20），按 `target` 区分：
    - `{target: "schedules" | "rules" | "sources.agent_connectors", op: "upsert", item}`、`{target: ..., op: "remove", id}`；
    - `{target: "push" | "limits" | "sources", op: "set", values: Partial<...>}`；
    - `{target: "vault_grant" | "vault_revoke", entry: string, connector: string}`；
    - `{target: "connector_install", connector_id: string, staging_sha256: string, schedule_cron: string}`（I2 用）。
  - `config_propose {change: zConfigChange}` → `{proposal_id, expires_at, preview}`；`preview`：
    - `diff`：变更前后的 YAML 统一 diff（最多 200 行，超过截断并注明）；
    - `next_runs`：涉及定时任务时给出接下来 3 次的本地时间和 `describeCron`；
    - `cost`：`{monthly_usd: string, basis: "history" | "default", label: "估算"}`，按 `cost.ts` 的规则（〔我定〕22）× 每月触发次数；
    - `uses_quota: bool`（开定时任务、事件唤醒时为 true，预览文本写明"会在后台用你的额度"）；
    - `loosens: string[]`：放宽限制的点（提高任何上限、打开 `env_secrets`、把 `auth` 改成 `api_key`、给连接器授权 Vault 条目、安装连接器、打开事件唤醒），预览里每条前面标"⚠ 放宽"；
    - `test`：需要试连的改动（推送渠道、数据源、规则）调用 `ConfigTesters` 里登记的函数，结果放这里；没有登记的写 `skipped`；
    - `warnings: string[]`：例如"每月估算超过 monthly_usd 上限"。
  - `ConfigTesters`：`registerTester(target, fn: (change, snapshot) => Promise<{ok, detail}>)`，B 只登记 `rules`（调 DataEngine `signals_eval` 求当前值，DataEngine 不可用时 `ok: false` 不阻止提议）；D2、I2 各自登记。
  - 校验：把改动应用到当前配置的副本上，用 zod 校验整份文件；`upsert` 的 `id` 已存在就是修改，预览里写"修改"；`remove` 的 `id` 不存在直接报 `invalid_args`。
  - 提议写进 `proposals` 表：`base_hashes` 是涉及文件当前的 sha256，`expires_at = now + 30 分钟`，`client` 取调用方的 `clientInfo.name`。
- [ ] **Step 1: 写失败的测试**
  - "工作日 8 点简报"的 upsert：预览 `next_runs` 3 条，`uses_quota: true`，`cost.basis == "default"`、按 0.3 × 每月约 22 次；
  - 准备 10 次 `brief` attempt 的历史花费后再提议：`basis == "history"`；
  - 把 `monthly_usd` 从 30 改成 50：`loosens` 非空；改成 20：`loosens` 为空；
  - 规则提议：假 DataEngine 返回当前值，`test.ok == true`；DataEngine 抛 `DataEngineUnavailable` 时仍生成提议、`test.ok == false`；
  - 非法改动（cron 写错、`asset` 不合法）返回 `invalid_args`，`proposals` 表没有新行；
  - 带 token 调 `config_propose` 返回 `-32002`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；typecheck、lint 干净。
- [ ] **Step 5:** `git commit -m "feat: config_propose with diff, next runs, cost estimate and loosening flags"`

### Task B3: `config_apply`、`config_undo`、`config_history`、`config_show`，以及 Codex 确认方式的探测

**Files:**
- Create: `packages/core/src/config/apply.ts`
- Modify: `packages/core/src/tools/config.ts`
- Create: `packages/core/test/fixtures/CODEX-CONFIRM-PROBE.md`（探测记录）
- Test: `packages/core/test/config-apply.test.ts`

**Interfaces:**
- Produces:
  - `config_apply {proposal_id}`：
    1. 提议不存在、已用、已取消 → `invalid_args`；已过期 → 状态改 `expired`，返回"提议已过期，请重新提议"；
    2. 涉及文件的当前哈希和 `base_hashes` 不同 → 返回"配置在提议之后被改过"，提议改 `cancelled`；
    3. 来源判断（〔我定〕4）：`client` 属于"不能按工具询问"的名单（名单由 Step 0 的探测结论决定，写成常量 `CLIENTS_WITHOUT_TOOL_CONFIRM`）时，提议改 `awaiting_confirmation`，调用 `ConfirmGateway.request(proposal)`（D2 实现：发 Telegram 按钮），返回 `{status: "awaiting_confirmation", via: "telegram"}`；Telegram 没配好时返回明确错误"Codex 下确认要先配好 Telegram，或在 Claude Code 里确认"；
    4. 否则在一个"写文件 + 追加 changes + 提议改 applied"的流程里执行：先原子写文件，再追加 `changes.jsonl`，再更新提议；写文件后崩溃时，下次启动的手改检测会把它记为 `manual_edit` 并在 `note` 里带上 `proposal_id`（通过启动时扫描 `applied` 之前停在 `open` 但文件哈希已等于预期结果的提议来识别）；
    5. 调 `ConfigStore.onReload`，返回 `{status: "applied", change_id, effective: 预览里的 next_runs}`。
  - `applyConfirmed(proposal_id, source: "telegram_confirm")`：D2 的按钮回调调用，走第 2、4、5 步。
  - `config_undo {change_id?}`：默认撤销最后一条 `source` 不是 `undo` 的改动；当前文件哈希不等于那条的 `after_sha256` 时拒绝并说明"之后还有改动，请先撤销更新的那条"；撤销本身追加一条 `source: "undo", undo_of`；`vault_grant` 的撤销调用 `vault_revoke`（C5 接上）。
  - `config_history {limit?: 1..100 默认 20, file?}`：倒序返回改动摘要（不含完整 before/after，只含 diff 前 20 行）。
  - `config_show {targets?: ("schedules"|"rules"|"push"|"limits"|"sources")[]}`：当前配置的中文摘要加原始值；定时任务带下一次运行时间；附本月已用花费（F3 之前先返回 null）；Telegram 只显示是否已绑定和 chat_id 后 4 位。
- [ ] **Step 0: 探测 Codex 能否对单个 MCP 工具设每次询问**（不写代码，记录进 `CODEX-CONFIRM-PROBE.md`）
  - 查 `codex mcp --help`、`codex --help` 和 `~/.codex/config.toml` 的文档，找 MCP 工具级别的审批设置；
  - 用一个只挂假 MCP 服务器（两个工具）的临时 `CODEX_HOME`，试能否让其中一个工具每次询问、另一个直接执行（`codex exec` 下会被判为需要批准而失败，交互模式下会弹窗）；
  - 结论写清楚：支持（给出配置写法，交给计划 5 的 Codex 安装）还是不支持（`CLIENTS_WITHOUT_TOOL_CONFIRM` 含 Codex 的 `clientInfo.name`，实测记下它的值）。
- [ ] **Step 1: 写失败的测试**
  - 正常路径：propose → apply，文件内容变了，`changes.jsonl` 多一条，`onReload` 被调；
  - 过期：时钟前进 31 分钟后 apply 失败，提议状态 `expired`；
  - 竞态：propose 之后手改文件，apply 失败；两条提议改同一文件，先 apply 的成功、后 apply 的失败；
  - 同一提议 apply 两次，第二次 `invalid_args`；
  - `client` 在 `CLIENTS_WITHOUT_TOOL_CONFIRM` 里时：用假 `ConfirmGateway`，返回 `awaiting_confirmation`，文件没变；`applyConfirmed` 后文件变了，`source == "telegram_confirm"`；
  - undo：apply 两次后 undo 撤的是第二次；手改文件后 undo 被拒；undo 后再 undo 撤的是第一次；
  - `config_history` 倒序、`limit` 生效；`config_show` 不含 Telegram 完整 chat_id；
  - 写文件之后、追加 changes 之前抛错（注入），重启后手改检测记下一条带 `proposal_id` 的 `manual_edit`，没有丢改动记录；
  - 带 token 调这四个工具都返回 `-32002`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；typecheck、lint 干净。
- [ ] **Step 5:** `git commit -m "feat: config_apply/undo/history/show with stale-proposal and race checks"`

---

## C Vault

### Task C1: 加密文件格式和 VaultStore

**Files:**
- Create: `packages/core/src/vault/{crypto,file,store,usage}.ts`、`packages/protocol/src/vault.ts`
- Modify: `packages/core/package.json`（加 `sodium-native`）
- Test: `packages/core/test/vault-store.test.ts`

**Interfaces:**
- Produces:
  - `zVaultKind = z.enum(["connector_key","oauth_token","login","note"])`。
  - `zVaultEntryMeta = {name: slug ≤64, kind, url?: string, username?: string, note?: string ≤2000, connectors: string[], created_at, updated_at, expires_at?: zUtc, last_used_at?: zUtc}`（元数据和密文都在加密文件里，文件外看不到名称）。
  - 文件格式 `vault/vault.bin`：一行 JSON 头 `{v: 1, kdf: {alg: "argon2id13", salt: base64, ops, mem}, nonce: base64}` 加换行，后面是 `crypto_aead_xchacha20poly1305_ietf_encrypt(明文 JSON, ad = 头部字节)` 的密文。头部作为附加数据参与认证，改头部解密失败。
  - `kdf` 参数默认 `OPSLIMIT_MODERATE`、`MEMLIMIT_MODERATE`；测试里用 `INTERACTIVE` 加快。
  - `class VaultStore`：
    - `static create(path, passphrase: Buffer, o?): VaultStore`（文件已存在时抛错）；
    - `static open(path): LockedVault`，`LockedVault.unlock(passphrase: Buffer): VaultStore`，口令错抛 `VaultBadPassphrase`；`unlockWithKey(key: Buffer)` 给钥匙串用；
    - `list(): VaultEntryMeta[]`、`meta(name)`、`put(name, meta, secret: Buffer)`、`delete(name)`、`grant(name, connector)`、`revoke(name, connector)`、`reveal(name): Buffer`（只给 provider 和查看页用）；
    - 每次改动重写整个文件（新 nonce，原子写，0600）；
    - 派生出的密钥放在 `sodium_malloc` 的安全内存里，`lock()` 时清零；明文条目 JSON 只在解密和加密的那一刻存在于普通内存。
  - `usage.ts`：`appendUsage(home, {at, name, caller, action: "get" | "view" | "copy" | "put" | "delete" | "grant" | "revoke"})`，写 `vault/usage.jsonl`，不含明文。
- [ ] **Step 1: 写失败的测试**
  - 创建、加一条、关掉、用口令重新打开，条目和明文都对；
  - 错口令抛 `VaultBadPassphrase`；把文件头部的 `ops` 改一个数、或改密文一个字节，解密失败；
  - 文件权限是 0600；
  - 文件全文搜不到明文、条目名、用户名；
  - `delete` 后 `reveal` 抛 `VaultEntryNotFound`；
  - 写到一半崩溃（注入 `atomicWriteText` 失败）后旧文件仍能打开。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；typecheck、lint 干净。
- [ ] **Step 5:** `git commit -m "feat(core): encrypted vault file with argon2id and xchacha20-poly1305"`

### Task C2: 解锁、钥匙串缓存和 daemon 里的锁定状态

**Files:**
- Create: `packages/core/src/vault/keychain.ts`、`packages/core/src/daemon/methods/vault.ts`
- Modify: `packages/core/src/daemon/services.ts`、`packages/cli/src/main.ts`、`packages/core/package.json`（`optionalDependencies` 加 `@napi-rs/keyring`）
- Test: `packages/core/test/vault-daemon.test.ts`、`packages/cli/test/vault-cli.test.ts`

**Interfaces:**
- Produces:
  - `interface Keychain { get(): Buffer | null; set(key: Buffer): void; clear(): void }`；`systemKeychain()` 动态 import `@napi-rs/keyring`，服务名 `houseview`、账户名 `vault:<sha256(home) 前 12 位>`；import 失败或 Secret Service 不可用时返回 `null`（视为没有钥匙串）。
  - `VaultService`：`status(): {initialized, locked, entries?: number}`、`unlock(passphrase)`、`lock()`、`whenUnlocked(): Promise<void>`、`store(): VaultStore`（锁着时抛 `VaultLocked`）。
  - daemon 启动：Vault 文件存在且钥匙串里有密钥就自动解锁；否则保持锁定，`daemon.status` 里 `vault: {locked: true}`。
  - RPC（都是 mainOnly，参数里的口令用 `z.string().min(1).max(1024)`）：`vault.init {passphrase, remember: bool}`、`vault.unlock {passphrase, remember}`、`vault.lock {}`、`vault.status {}`。`remember: true` 且有钥匙串时把派生密钥存进去。
  - RPC 层的错误和日志里不能出现参数值：`server.ts` 解析失败时的 message 已经只含字段路径，加测试确认。
  - CLI：`houseview vault init`、`houseview unlock`、`houseview vault lock`、`houseview vault status`；口令从终端无回显读取（`process.stdin.setRawMode`），不接受命令行参数；`init` 要求输入两次。测试里用 `HOUSEVIEW_PASSPHRASE_FD=<fd>` 从指定文件描述符读（只有这个测试接缝，不读环境变量里的口令本身）。
  - 锁定时：需要 Vault 的 job（`PushService.send`、带 `needs_vault` 的同步）不失败，排队等 `whenUnlocked()`；对话里 Vault 类工具返回"Vault 锁着，请在终端执行 `houseview unlock`"。
- [ ] **Step 1: 写失败的测试**
  - 起 daemon（没有钥匙串的假实现），`vault.status` 是 `locked`；`vault.unlock` 错口令返回 `-32602` 且 message 不含口令；对的口令后 `locked: false`；
  - 假钥匙串里有密钥时，daemon 启动就是解锁状态；
  - 锁定时排队的 `whenUnlocked()` 在解锁后 resolve；
  - 带 token 调 `vault.unlock` 返回 `-32002`；
  - CLI `vault init` 两次输入不一致时报错；成功后 `vault/vault.bin` 存在。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；typecheck、lint 干净。
- [ ] **Step 5:** `git commit -m "feat: vault unlock via cli and keychain, locked-state queueing"`

### Task C3: `VaultSecretProvider` 和脱敏

**Files:**
- Create: `packages/core/src/vault/{provider,redact}.ts`
- Modify: `packages/core/src/secrets.ts`、`packages/core/src/connectors/registry.ts`（daemon 里的连接器改用新 provider）、`packages/core/src/config/changes.ts`（接上脱敏）
- Test: `packages/core/test/vault-provider.test.ts`、`packages/core/test/redact.test.ts`

**Interfaces:**
- Produces:
  - `class VaultSecretProvider implements SecretProvider { constructor(vault: VaultService, env: EnvSecretProvider | null, home) }`：
    - `get(name, caller)`：Vault 里有这个条目时，`caller` 不在条目的 `connectors` 里就抛 `VaultNotAuthorized`（个人条目默认没有任何连接器）；有授权就返回明文并记 `usage`、更新 `last_used_at`（批量，最多每分钟写一次文件）；
    - Vault 里没有、且 `env` 不为 null（`limits.env_secrets` 为 true）时退回环境变量，`usage` 里 `caller` 后加 `(env)`；
    - Vault 锁着时抛 `VaultLocked`，调用方（job）据此排队。
  - 内置连接器的条目名约定：`fred`、`sec_user_agent`、`telegram_bot`；`registry.ts` 的连接器 id 就是 `caller`。
  - `class Redactor { constructor(vault: VaultService); redact(s: string): string; redactJson<T>(v: T): T }`：
    - 用当前全部条目里长度 ≥ 8 的明文建一个按长度降序的替换表，换成 `[vault:<名称>]`；条目增删时重建；
    - 也替换明文的 base64、URL 编码两种形式（连接器常把 key 放进 URL）；
    - Vault 锁着时 `redact` 原样返回，但这时没有任何连接器能拿到明文，所以不会有明文要替换；
  - 全局的 `redact` 挂在 `DaemonServices` 上，日志写入函数、`changes.jsonl`、`runs/` 写入、推送、工具错误 message 都调用它（各部分接入时用这个，不各写一份）。
- [ ] **Step 1: 写失败的测试**
  - 授权给 `fred` 的条目，`get("fred","fred")` 成功、`get("fred","yahoo")` 抛 `VaultNotAuthorized`；个人 `login` 条目任何连接器都拿不到；
  - Vault 没有、环境变量有：返回环境变量的值，`usage.jsonl` 有一行 `caller: "fred(env)"`；`env_secrets: false` 时抛 `MissingSecret`；
  - `redact`：明文、明文的 base64、URL 编码都被替换；短于 8 的不替换；两个明文互为前缀时长的优先；
  - 一个连接器在错误 message 里带上了 URL 里的 key，经过 `callTool` 后的 RPC 错误里看不到明文。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；`pnpm test` 全绿（计划 1–3 的连接器测试仍用 `EnvSecretProvider`，不受影响）。
- [ ] **Step 5:** `git commit -m "feat: vault secret provider with per-connector grants and output redaction"`

### Task C4: 本机页面：输入、查看、生成密码

**Files:**
- Create: `packages/core/src/web/{server,pages,links}.ts`
- Test: `packages/core/test/web-vault.test.ts`

**Interfaces:**
- Produces:
  - `class WebServer`：第一次需要时在 `127.0.0.1` 随机端口起 `http.createServer`，没有有效链接 10 分钟后自动关掉。
  - `links.ts`：`createLink(kind: "input" | "view", params): {url, expires_at}`；路径是 `/<kind>/<32 字节随机 base64url>`，有效期 5 分钟，**用一次就失效**（GET 页面不算用，POST 提交才算）；状态只在内存，daemon 重启全部失效。
  - 所有请求先检查：`Host` 必须等于 `127.0.0.1:<port>`；POST 还要 `Origin` 等于 `http://127.0.0.1:<port>`；否则 403。响应头：`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`。
  - **输入页**（`input`）：字段按 `kind` 显示（`login`：网址、用户名、密码；`connector_key`：key；`note`：正文）；有 `for_connector` 时显示默认不勾的授权复选框（〔我定〕5）；"生成强密码"按钮（页面脚本用 `crypto.getRandomValues`，24 位，字符集可选）；提交后调 `VaultStore.put`，页面只显示"已保存"，agent 侧的工具查询结果变为已存在。
  - **查看页**（`view`）：先要求输入 Vault 口令（POST，用 `LockedVault.unlock` 的同一套派生校验，不改变 daemon 的解锁状态）；通过后返回明文，页面脚本 30 秒后清除 DOM；复制按钮复制后 30 秒尝试清空剪贴板（尽力而为，页面写明）；每次查看、复制都记 `usage`（复制由页面脚本回调一个一次性的 POST）。
  - 远程主机：`vault_input_link`、`vault_view_link` 的结果里同时给出 `ssh -L <port>:127.0.0.1:<port> <user>@<host>` 提示（`host` 取 `os.hostname()`，用户名取 `os.userInfo().username`，只作为提示文本）。
- [ ] **Step 1: 写失败的测试**（用 `fetch` 直接请求）
  - 输入页 POST 后条目存在；同一链接再 POST 返回 410；过期后 GET 返回 410；
  - `Host: evil.example` 或缺 `Origin` 的 POST 返回 403；
  - 查看页不带口令 POST 返回 401；错口令 401 且 3 次错误后链接作废；对的口令返回明文；
  - 授权复选框：不勾时条目 `connectors` 为空，勾了就是 `[for_connector]`；
  - 响应头里有上面的 CSP、`no-store`；
  - daemon 日志和 `usage.jsonl` 里搜不到明文和口令。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。页面是服务端拼的静态 HTML 加一个同源 `app.js`，不引外部资源。
- [ ] **Step 4:** 测试通过；用浏览器手工打开一次输入页和查看页，确认能用（记进提交说明）。
- [ ] **Step 5:** `git commit -m "feat: localhost vault pages for input and re-auth viewing"`

### Task C5: Vault 工具和授权走配置

**Depends on:** B2、B3、C1–C4。

**Files:**
- Create: `packages/protocol/src/tools/vault.ts`、`packages/core/src/tools/vault.ts`
- Modify: `packages/core/src/config/propose.ts`、`packages/core/src/config/apply.ts`（`vault_grant`、`vault_revoke`）
- Test: `packages/core/test/tools-vault.test.ts`

**Interfaces:**
- Produces（全部 `scope: "vault"`、mainOnly）：
  - `vault_list {}` → `{locked, entries: [{name, kind, url, username_set: bool, connectors, created_at, updated_at, last_used_at, expires_at}]}`。不返回用户名本身（〔我定〕24）。
  - `vault_input_link {name, kind, for_connector?: string, url?: string}` → `{url, expires_at, ssh_hint, replacing: bool}`。条目已存在时页面显示"替换"并保留元数据。
  - `vault_view_link {name}` → `{url, expires_at, ssh_hint}`。
  - `vault_delete {name}`（`confirm: true`）→ 删除，追加一条 `changes.jsonl`（`file: "vault"`，before/after 只有元数据），返回提醒"请到 <url 或来源方> 那里也作废这个 key"。
  - `config_propose` 的 `vault_grant`：预览标"⚠ 放宽"，写明连接器名和条目名；条目是 `login`/`note` 时再加一句"这是个人账号，通常不该给连接器"。apply 时调 `VaultStore.grant`。`vault_revoke` 不算放宽。
- [ ] **Step 1: 写失败的测试**
  - `vault_list` 结果里没有任何明文字段；锁着时 `locked: true`、`entries` 为空；
  - `vault_input_link` 后通过页面提交，`vault_list` 能看到；
  - `vault_delete` 后条目没了，`changes.jsonl` 有记录且不含明文；
  - grant 提议 → apply 后 `VaultSecretProvider.get` 对该连接器成功；undo 之后又失败；
  - 带 token 调四个工具都返回 `-32002`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: vault tools and connector grants through config confirmation"`

---

## D 推送

### Task D1: 推送渠道接口和 Telegram 客户端

**Files:**
- Create: `packages/core/src/push/{channel,telegram,format}.ts`
- Test: `packages/core/test/push-telegram.test.ts`（msw）

**Interfaces:**
- Produces:
  - `interface PushMessage { kind: "brief" | "event" | "rule" | "reconcile" | "system" | "confirm"; title: string; body: string; buttons?: {text: string; data: string}[]; marker?: "resent" }`。
  - `interface PushChannel { id: string; send(m: PushMessage): Promise<{remoteId: string}>; test(): Promise<{ok: boolean; detail: string}> }`。以后加渠道只实现这个接口。
  - `class TelegramChannel implements PushChannel`，构造参数 `(secrets: SecretProvider, chatId: string, o?: {apiBase?: string; fetch?: typeof fetch})`：
    - bot token 用 `secrets.get("telegram_bot", "telegram")`；URL 里带 token，所以所有错误先过脱敏、并且不把 URL 放进错误 message；
    - `sendMessage`，`parse_mode: "HTML"`；`format.ts` 把正文里的 `<`、`>`、`&` 转义，只允许 `<b>`、`<i>`、`<code>`、`<a href>` 四种由代码生成的标签；
    - 超过 4096 字符按段落拆成多条，按顺序发；`remoteId` 是各条 message_id 用逗号连起来；
    - `marker: "resent"` 时正文开头加"↻ 重发（可能重复）"；
    - 有 `buttons` 时用 `inline_keyboard`，`callback_data` 不超过 64 字节；
    - HTTP 429 读 `retry_after` 抛 `PushRetryLater(seconds)`；400（chat 不存在等）抛 `PushPermanent`；网络错误抛 `PushRetryLater(60)`；
    - `test()` 调 `getMe` 加一条"Houseview 测试消息"。
  - `telegramPoll(secrets, offset): Promise<{updates: TgUpdate[]; nextOffset}>`：`getUpdates` 长轮询（`timeout: 25`），只解析 `message.text`（含 `/start`）和 `callback_query`。
- [ ] **Step 1: 写失败的测试**
  - 正文含 `<script>` 时被转义；
  - 9000 字符的正文拆成 3 条，按顺序；
  - 429 抛 `PushRetryLater(retry_after)`；400 抛 `PushPermanent`；
  - 错误 message 和异常栈的字符串里搜不到假 bot token；
  - `getUpdates` 返回 `/start` 和一个 `callback_query`，解析正确，`nextOffset = 最后的 update_id + 1`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；typecheck、lint 干净。
- [ ] **Step 5:** `git commit -m "feat(core): push channel interface and telegram client"`

### Task D2: 推送服务、绑定、上限、确认按钮和 `push_test`

**Depends on:** B1–B3、C2–C3、D1。

**Files:**
- Create: `packages/core/src/push/{handler,bind}.ts`、`packages/core/src/push/service.ts`
- Modify: `packages/core/src/state/recover.ts`（push 行的 `uncertain`）、`packages/core/src/daemon/services.ts`
- Create: `packages/protocol/src/tools/runs.ts` 里的 `push_test` spec，`packages/core/src/tools/runs.ts` 里的实现
- Test: `packages/core/test/push-service.test.ts`

**Interfaces:**
- Consumes: 计划 2 的 `OutboxDispatcher`、`recover()`，按 `step1-daemon-stability` 合并后的版本。
- Produces:
  - `PushService`：
    - `enqueue(m: PushMessage, key: string, o?: {jobId?, countsTowardCap?: boolean}): "queued" | "duplicate" | "capped" | "quiet"`：
      - 先 `redact`，再算幂等键 `push:<key>:<sha256(channel + title + body) 前 16 位>`，`outboxPut("push", ...)`；
      - `countsTowardCap`（事件、规则类默认 true）且今天（`limits` 的时区，默认本机）已发条数 ≥ `daily_pushes` 时返回 `capped`，写进 `kv` 的 `push:capped:<date>` 计数，不入 outbox；
      - 在 `quiet_hours` 内的非 `confirm` 推送延到结束时刻（`next_at`）；
    - outbox handler `push`：取当前配置的渠道（锁着时等 Vault 解锁，不消耗 tries），`row.uncertain` 为 1 时 `marker: "resent"`；`PushRetryLater` → `outboxFail(retryAt)`；`PushPermanent` → `failed` 并在下一次能发时补一条 `system` 推送说明。
  - `recover()` 改动：`kind = "push"` 且状态为 `sending` 的行回到 `pending` 时把 `uncertain` 置 1（〔我定〕7）；其他 kind 不变。
  - **绑定**（`bind.ts`）：后台循环调 `telegramPoll`，`offset` 存 `kv`；每个 update 先 `inboxPut("telegram", "update:<update_id>", ...)` 再推进 offset。inbox 处理：
    - 收到 `/start` 且 `push.yaml` 没有 `chat_id`：自动生成一条 `push` 的 `set` 提议（`chat_id`），回复"请回到对话里确认绑定"，并把 `proposal_id` 存进 `kv` 的 `telegram:pending_bind`；对话里的 agent 用 `config_show` 能看到待确认的绑定提议（返回里加 `pending_proposals`）；
    - 已绑定后，别的 chat 发来的消息一律忽略并记日志（只记 chat_id 后 4 位）；
    - `callback_query` 的 `data` 是 `cfm:<proposal_id>:<yes|no>`，只认已绑定 chat 来的；`yes` 调 `applyConfirmed`，`no` 把提议改 `cancelled`；结果用 `answerCallbackQuery` 回显。
  - `ConfirmGateway` 的 Telegram 实现：发一条 `kind: "confirm"` 推送，正文是预览摘要，两个按钮。
  - `ConfigTesters` 登记 `push`：用提议里的新配置构造渠道调 `test()`。
  - `push_test {}`（`scope: "runs"`）：发一条测试消息，返回结果。
- [ ] **Step 1: 写失败的测试**（假渠道 + 真 `StateStore`）
  - 同一 key 同一内容 enqueue 两次，只发一次；
  - 第 21 条事件推送返回 `capped`，`kv` 计数为 1；`confirm` 类不受上限；
  - 静默时段内入队的推送 `next_at` 是结束时刻；
  - 渠道抛 `PushRetryLater(30)`：`next_at` 推后 30 秒；锁着的 Vault：行保持 `pending`、`tries` 不变；
  - 模拟崩溃：行停在 `sending`，跑 `recover()`，再 tick：发出的消息带 `marker: "resent"`；已经 `done` 的行 `recover()` 后不再发；
  - 绑定：喂一条 `/start`，生成提议；apply 后 `push.yaml` 的 `chat_id` 是那个值；另一个 chat 的 `/start` 被忽略；
  - 按钮：`cfm:<id>:yes` 后提议 applied；别的 chat 来的回调被忽略；同一 update 喂两次只处理一次。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；计划 2 的 recover 测试仍然通过。
- [ ] **Step 5:** `git commit -m "feat: push service with caps, telegram binding, confirm buttons and resend marker"`

---

## E 调度、同步、规则提醒、事件筛选

### Task E1: 休市表，同步挪进 core，CLI 写命令改走 daemon

**Files:**
- Create: `packages/core/src/calendar/nyse.ts`、`packages/core/src/jobs/{sync,registry}.ts`、`packages/core/src/daemon/methods/jobs.ts`
- Modify: `packages/cli/src/main.ts`（`series fetch`、`news fetch`、`calendar fetch`、`mock sync` 的逻辑挪到 `jobs/sync.ts`，CLI 只解析参数；`requireLatestCloses` 挪过去并改用休市表）
- Test: `packages/core/test/nyse.test.ts`、`packages/core/test/jobs-sync.test.ts`、`packages/cli/test/cli.test.ts`（加用例）

**Interfaces:**
- Produces:
  - `isTradingDay(d: IsoDate): boolean`、`lastTradingDay(onOrBefore: IsoDate): IsoDate`、`earlyClose(d): "13:00" | null`；覆盖 2018-01-01 到 2027-12-31，范围外抛错（提醒更新表）。休市日来源写在文件头注释里（NYSE 官网的 holidays 页面），测试里抽查 2025-01-09（卡特国葬日）、2026-06-19、2027-11-25。
  - `jobs/sync.ts`：
    - `syncSeries(deps, o: {since?: IsoDate; until?; symbols?; fred?}): SyncResult[]`：`since` 缺省时取每条序列最后一个已存的 `obs_date`（重抓这一天，覆盖修订），全新序列取 `today − 400 天`；
    - `syncEvents(deps, o)`：新闻（`since` 缺省取 now − 3 天）和财报日历（未来 30 天）；
    - `syncMock(deps, now): {sync: SyncReport; reconcile}`：`requireLatestCloses` 改为检查 `lastTradingDay(stateDate(now))`；缺收盘价时抛 `ClosesNotYetAvailable`（job 据此 30 分钟后重试，最多 6 次）；
    - `deps = {home, store, events, ledger, secrets, clock, connectors?, eventConnectors?}`，CLI 和 daemon 各自构造。
  - `jobs/registry.ts`：`IN_PROCESS_JOBS: Record<kind, (svc, job) => Promise<JobResult>>`，本任务登记 `sync.series`、`sync.events`、`sync.mock`。`JobResult = {status: "succeeded" | "failed" | "retry_at", at?, detail?}`。
  - RPC `jobs.run {kind, args}`（mainOnly）：入队并等它结束（最长 10 分钟），返回 `JobResult`。
  - CLI：上述四个命令先 `rpc(home, "daemon.status")`；daemon 在跑就调 `jobs.run`，否则照旧直接执行（〔我定〕17）。
- [ ] **Step 1: 写失败的测试**
  - 休市表抽查；`lastTradingDay("2026-07-04") == "2026-07-02"`（7 月 3 日是补休日）；
  - `syncSeries` 不给 `since` 时，从每条序列各自的最后日期开始请求（msw 断言请求参数）；
  - `syncMock` 在感恩节（周四）晚上运行不报缺收盘价；周三收盘价缺失时抛 `ClosesNotYetAvailable`；
  - CLI：daemon 运行时 `mock sync` 的输出和直接执行一致，且 daemon 的 `jobs` 表里多一条 `sync.mock`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** `pnpm test` 全绿，计划 1 的 CLI 测试不改也要过。
- [ ] **Step 5:** `git commit -m "feat: NYSE holiday calendar, sync jobs in core, CLI routes writes through daemon"`

### Task E2: 调度器和 inbox 处理

**Depends on:** B1、E1；推送用 D2（没有时用 `PushService` 的空实现）。

**Files:**
- Create: `packages/core/src/scheduler/{scheduler,system}.ts`
- Modify: `packages/core/src/daemon/services.ts`、`packages/core/src/daemon/server.ts`（启动调度器和 inbox 处理循环）
- Test: `packages/core/test/scheduler.test.ts`

**Interfaces:**
- Produces:
  - `class Scheduler { constructor(svc, o?: {tickMs?: number}); tick(now): Promise<number>; start(); stop(): Promise<void> }`：
    - 每次 tick 对每个任务（系统任务链 + `schedules.yaml` 里 `enabled` 的）算 `firesBetween(上次 tick, now)`，每个触发时刻写 `inboxPut("schedule", "<id>@<触发时刻UTC>", {...})`；"上次 tick" 存 `kv` 的 `scheduler:last_tick`，和 inbox 写入在同一个事务里；
    - **补跑**：daemon 停了很久之后启动，`firesBetween` 会给出多个错过的时刻，只保留最近一个，且只在 `now − 触发时刻 <= catchup_minutes` 时写入；更早的记一条日志"错过 N 次"；
    - 配置重新加载后，新任务从 `now` 开始算，不补跑。
  - `system.ts`：`SYSTEM_SCHEDULE`（〔我定〕15）：`daily_chain` 每天美东 18:30，触发后按顺序入队 `sync.series` → `sync.events` → `sync.mock` → `reconcile.push` → `rules.eval`，用 `parent_id` 串起来，前一步成功才入队下一步（`sync.series` 部分失败不阻止后面，只记录）；`event_scan` 每 15 分钟（E4，没开 `event_alerts` 时不入队）；`housekeeping` 每周日 03:00（L 部分）。
  - `reconcile.push`：读 `reconcile_status`，对比上一次推送过的问题集合（`kv` 存哈希），只推送新出现的问题，正文由代码生成、数字带 `rec` ref。
  - inbox 处理循环：claim `schedule`、`event`、`telegram` 三种来源，`schedule` 的变成 job（`enqueueJob` 的 `key` 用 inbox 的事件键，所以重复处理也只有一个 job），`IN_PROCESS_JOBS` 里有的在进程内执行，`brief`、`workflow`、`event_wake` 交给 F2 的运行器；运行器还没接上时这几种 job 标 `failed`，detail "运行器未启用"。
  - job 执行结果 `retry_at` → job 回到 `queued`，`kv` 里记 `job:<id>:not_before`，调度循环到点再取。
- [ ] **Step 1: 写失败的测试**（假时钟，每步手动 `tick`）
  - 08:00 的每日任务，tick 从 07:59 到 08:01 只写一条 inbox；同一区间再 tick 一次不新增；
  - daemon "停"了 3 天（直接把时钟拨过去）：只补最近一次，且超过 `catchup_minutes` 时一次都不补；
  - 改了 `schedules.yaml`（apply 一条提议）后新任务在下一个触发时刻才跑；
  - 系统任务链：`sync.mock` 抛 `ClosesNotYetAvailable` 时 30 分钟后重试，第 7 次失败后链条停下、推送一条 `system` 说明；
  - `reconcile.push`：第一次有 KO 差异就推送，第二天同样的差异不再推送，出现新差异再推送。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；`pnpm test` 全绿。
- [ ] **Step 5:** `git commit -m "feat: scheduler with inbox dedupe, catch-up policy and system daily chain"`

### Task E3: 规则提醒（S24）

**Depends on:** B1、E2、D2。

**Files:**
- Create: `packages/core/src/scheduler/rules.ts`
- Modify: `packages/core/src/dataengine/supervisor.ts`（不改行为，只导出 `signalsEval` 的类型化包装）、`packages/core/src/jobs/registry.ts`
- Test: `packages/core/test/rules-alerts.test.ts`

**Interfaces:**
- Produces:
  - `signalsEval(engine, {asset, signal, params?, as_of}): Promise<{date, value: boolean, previous: {date, value} | null, parts: Record<string, number | null>}>`。
  - job `rules.eval`：对 `rules.yaml` 里每条 `enabled` 的规则调 `signalsEval(as_of = now)`：
    - `notify: "flip"` 时 `value !== previous.value` 才提醒；`on_true` 时 `value` 为 true 就提醒；
    - 事件键 `rule:<id>:<date>:<value>` 写 inbox，所以同一天重复求值只提醒一次；
    - 推送正文由代码生成："规则 <id>（<note>）在 <date> 收盘后变为 <成立/不成立>，<parts 里的每个值>"，每个值带一个 `series` ref（用 `series_query` 同一套取值生成），结尾固定写"这是规则提醒，不是买卖建议"；
    - 单条规则求值失败只记录，不影响其他规则；
  - DataEngine 不可用（`DataEngineUnavailable`）时：本轮所有规则跳过，推送一条 `system`"规则提醒暂停：DataEngine 不可用"，键 `rules:engine_down:<date>`（每天最多一次）；恢复后的第一次成功求值推送"规则提醒已恢复"。
  - 序列更新后触发：`sync.series` 成功且有新增行时，额外入队一次 `rules.eval`（`docs/plan.md`"序列一更新就求值"）。
- [ ] **Step 1: 写失败的测试**（假 DataEngine）
  - 前一天 false、当天 true 的 `flip` 规则推送一次；再求值一次不重复推送；
  - `on_true` 连续两天 true 推送两次（不同 `date`）；
  - 一条规则抛错，另一条照常推送；
  - DataEngine 不可用时推送一条暂停说明，当天再跑不重复；恢复后推送"已恢复"；
  - 推送正文里的每个数字都有 ref，并且能被 `resolveRef` 复算。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；`pnpm test:py` 不受影响。
- [ ] **Step 5:** `git commit -m "feat: deterministic rule alerts reusing the backtest signal evaluator"`

### Task E4: 事件筛选（S9）

**Depends on:** E2、D2；唤醒 agent 的部分要等 F2，在那之前命中只发固定格式提醒。

**Files:**
- Create: `packages/core/src/scheduler/events.ts`
- Modify: `packages/core/src/connectors/market/yahoo.ts`（加 `fetchIntradayQuote(symbol)`，用 chart API `interval=15m&range=1d`）
- Test: `packages/core/test/event-scan.test.ts`（msw）

**Interfaces:**
- Produces:
  - job `event_scan`：只在 `push.yaml` 的 `event_alerts.enabled` 为 true 时运行。
    - 关注范围：当前持仓（`portfolio_get` 的标的）加 `event_alerts.symbols`；
    - 美股只在交易时段（`isTradingDay` 且美东 09:30–16:00，提前收市日到 13:00）查，加密货币全天；
    - 价格：`fetchIntradayQuote` 的最新价写进 `intraday:<SYM>` 序列（〔我定〕14），和前一交易日收盘比，`|变动| >= move_pct` 命中，事件键 `move:<SYM>:<日期>:<up|down>`；
    - 新闻：先跑一次 `syncEvents` 的新闻部分（只取关注标的），新入库且 `symbols` 和持仓有交集的，事件键 `news:<news_id>`；
    - 财报：当天有财报日历事件的持仓，事件键 `earnings:<SYM>:<日期>`，在开盘前那次扫描命中。
  - 命中 → `inboxPut("event", 键, ...)` → job `event_wake`：
    - 今天已唤醒次数 < `daily_wakeups` 且运行器可用：交给运行器（F2 的 `brief` 类运行，提示词带事件说明）；
    - 否则发固定格式推送（〔我定〕8），正文带 `series`、`news`、`cal` ref。
- [ ] **Step 1: 写失败的测试**
  - 跌 6%（阈值 5%）命中一次，同一天再扫不重复；转涨再跌也只算一次 `down`；
  - 周六不查美股，查加密货币；感恩节不查美股；
  - 新闻点名持仓命中，点名非持仓不命中；
  - 第 11 次唤醒改发固定格式推送；
  - `intraday:JPM` 序列里有这次的观测，`vintage` 是抓取时刻。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: event screening for price moves, holding news and earnings days"`

---

## F 运行器

### Task F1: harness 代码挪进 core

**Depends on:** 计划 5 合并（它会改评测 harness 的代码，先合并再挪，避免冲突）。

**Files:**
- Move: `packages/evals/src/spawn.ts` → `packages/core/src/runner/harness/spawn.ts`；`harness/{claude,codex,common,types}.ts` 里与评测无关的部分（参数、事件解析、价格表、登录检查、环境白名单）→ `packages/core/src/runner/harness/`；评测专用的隔离判定（`env_leak`）留在 evals
- Move: `evals/prices.yaml` 的加载函数到 core，文件位置不变
- Modify: `packages/evals/src/**` 改为从 `@houseview/core` 导入；`packages/core/src/index.ts` 导出
- Test: 原测试跟着挪（`spawn.test.ts`、`claude.test.ts`、`codex.test.ts` 里解析部分），评测测试全部不改断言

**Interfaces:**
- Produces（core）：`spawnCapture`、`harnessEnv`、`parseClaudeStream`、`parseCodexEvents`、`loadPrices`、`binVersion`、`checkLogin`，签名不变。
- [ ] **Step 1:** 先跑一遍 `pnpm vitest run packages/evals` 记下通过数。
- [ ] **Step 2:** 挪文件，改导入。
- [ ] **Step 3:** `pnpm test` 全绿，评测包测试通过数不变；`pnpm typecheck`、`pnpm lint` 干净。
- [ ] **Step 4:** `git commit -m "refactor: move harness spawn and parsers from evals into core"`

### Task F2: 无人值守运行器

**Depends on:** P0、F1；Vault（C3）只在 `auth: api_key` 时需要。

**Files:**
- Create: `packages/core/src/runner/{runner,args,meta,orphans}.ts`、`packages/protocol/src/runs.ts`
- Create: `packages/core/test/fixtures/{fake-claude,fake-codex}.mjs`
- Modify: `packages/core/src/state/recover.ts`（孤儿进程）、`packages/core/src/state/store.ts`（`setAttemptPid` 增加 `pidStarted`；`finishAttempt` 增加 harness、model、tokens、cost、estimated 字段）
- Test: `packages/core/test/runner.test.ts`、`packages/core/test/runner-orphans.test.ts`

**Interfaces:**
- Produces:
  - `zRunSpec = {harness: "claude" | "codex", model?: string, skills: string[], prompt: string, scopes: Scope[] (只能是 TOKEN_SCOPES), output_schema: string（protocol 里 schema 的名字）, budget_usd, wall_clock_sec, codex_token_cap, resume_session?: string}`，放在 job 的 payload 里。
  - `Runner.start(jobId, spec)`：`startAttempt(jobId, {scopes, ttlSec: wall_clock_sec + 300, spawn: spec})`，由 outbox 的 `spawn` handler 真正启动。handler 只负责启动并登记，**不等进程结束**（避免卡住 dispatcher）：
    1. 建 `runs/<jobId>/work-<n>/`，写 `mcp.json`（只挂薄壳，`env: {HOUSEVIEW_HOME, HOUSEVIEW_TOKEN}`）和 schema 文件；
    2. 读 skill 正文（计划 5 的插件目录，`plugin/claude/skills/<name>/SKILL.md`），拼成系统提示附加段，记 sha256（〔我定〕9）；
    3. 生成参数（`args.ts`）：
       - claude：`-p <prompt> --output-format stream-json --verbose --setting-sources "" --strict-mcp-config --mcp-config <mcp.json> --tools "" --allowedTools <scopes 内工具的 mcp__houseview__* 名单> --disallowedTools Bash,Edit,Write,WebFetch,WebSearch,<所有 mainOnly 工具> --permission-mode dontAsk --append-system-prompt <skill> --json-schema <schema 文件内容> --max-turns 30 --max-budget-usd <budget>`，有 `resume_session` 时加 `--resume <id>`；
       - codex：`exec --json --sandbox read-only --skip-git-repo-check --ignore-user-config` 加计划 4 定好的 `--disable` 列表、`-c mcp_servers.houseview...` 只挂薄壳、`--output-schema <schema 文件>`（Step 0 核实参数名），有 `resume_session` 时用 `exec resume <id>`；
    4. `spawn` 进程组（`detached: true`），stdout 写 `runs/<jobId>/attempt-<n>.jsonl`，stderr 写 `attempt-<n>.stderr`（都过 `redact` 的流式包装）；
    5. `setAttemptPid(id, pid, pidStarted)`，`pidStarted` 从 `/proc/<pid>/stat` 第 22 列（或 macOS 的 `ps -o lstart=`）读；
    6. 运行器在内存里挂 `exit` 监听、墙钟定时器、Codex 的 token 计量（边读 stdout 边累计 `turn.completed` 的 usage，超过 `codex_token_cap` 就杀进程组）。
  - 进程结束：解析输出（`parseClaudeStream` / `parseCodexEvents`），拿到 `session_id`、结构化输出、token、花费（Claude 用它报的 `total_cost_usd`，Codex 用价格表算，都标 `estimated`），在一个事务里 `setAttemptSession` + `finishAttempt` + 写 `meta.json`；输出不合 schema 视为失败；超时、超 token、被杀的 attempt 记 `failed`，错误写明原因，job 按 `maxAttempts`（无人值守默认 1，不自动重试，〔我定〕23）结束并推送说明。
  - `meta.json`（`zRunMeta`）：`{job_id, kind, trigger, harness, model, skills: [{name, sha256}], attempts: [{n, status, session_id, started_at, ended_at, tokens_in, tokens_out, cost_usd, estimated, error}], status, provenance?: {...}}`，每次 attempt 结束原子重写。
  - `orphans.ts`（〔我定〕10）：`recover()` 对 `running` 且 pid 活着的 attempt，比对 `pidStarted`：一致 → 杀进程组（SIGTERM，5 秒后 SIGKILL）、标 `stale`；不一致（pid 被复用）→ 不杀，直接标 `stale`。替换掉计划 2 里"活着就跳过"的逻辑。
  - `auth: "api_key"` 时从 Vault 取 `anthropic_api_key` 或 `openai_api_key`（caller `runner`）注入环境；默认模式下这两个变量一律去掉。
- [ ] **Step 0:** 用真实 `codex exec --help` 核实结构化输出参数名和 `exec resume` 的写法，记进 `packages/core/test/fixtures/RUNNER-PROBE.md`；claude 的 `--resume` 与 `-p` 组合、`--json-schema` 结果字段沿用计划 4 的 `PROBE.md`。
- [ ] **Step 1: 写失败的测试**（假 harness）
  - 成功：attempt `succeeded`，`session_id`、花费、结构化输出都记下；`meta.json` 合 schema；工作目录里有 `mcp.json`，其中 token 是这次 attempt 的；
  - 参数：`--disallowedTools` 包含所有 `mainOnly` 工具和 Bash；`--allowedTools` 只有 scopes 内的工具；环境里没有 `ANTHROPIC_API_KEY`；
  - 墙钟超时：假 harness 睡 10 秒、超时设 1 秒，进程组被杀（检查子进程也没了），attempt `failed`、错误"超时"，token 校验失败；
  - Codex token 超限：假 codex 连续输出 `turn.completed`，累计超过上限后被杀；
  - 输出不合 schema → `failed`；
  - dispatcher 不被阻塞：一个 attempt 在跑时，另一条 `push` outbox 行照常发出；
  - 孤儿：手工起一个假 harness 进程并登记为 running attempt，`recover()` 后进程不在了、attempt `stale`；把 `pid_started` 改成别的值后 `recover()` 不杀进程。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；`pnpm test` 全绿。
- [ ] **Step 5:** `git commit -m "feat: unattended runner with per-attempt tokens, timeouts, token metering and orphan cleanup"`

### Task F3: 花费上限、`spend_summary`、`runs_list`

**Depends on:** F2、B1。

**Files:**
- Create: `packages/core/src/runner/spend.ts`
- Modify: `packages/protocol/src/tools/runs.ts`、`packages/core/src/tools/runs.ts`、`packages/core/src/tools/config.ts`（`config_show` 带本月花费）
- Test: `packages/core/test/spend.test.ts`

**Interfaces:**
- Produces:
  - `spentThisMonth(store, tz): Decimal`：本月（`limits` 的时区）所有 attempt 的 `cost_usd` 之和，失败和超时的也算。
  - `Runner.start` 前置检查：`spentThisMonth + spec.budget_usd > monthly_usd` 时不启动，job `failed`、错误"本月花费已到上限"，推送一条 `system`（每天最多一次）；`spec.budget_usd` 取 `min(调用方给的, per_run_usd)`；墙钟取 `min(..., wall_clock_min)`。
  - Claude 报的 `total_cost_usd` 超过 `budget_usd`（`--max-budget-usd` 是估算，可能超）时照实记录，并在 `meta.json` 里标 `over_budget: true`。
  - `spend_summary {month?: "YYYY-MM"}` → `{month, total_usd, estimated: true, by_kind: {...}, by_harness: {...}, runs: number, cap_usd, remaining_usd}`，数字带 ref（新 ref kind `spend:<month>:<field>`，`resolveRef` 能复算；protocol 的 `refs.ts` 加这一种）。
  - `runs_list {limit?: 1..50 默认 20, kind?}` → 最近的运行：`{job_id, kind, trigger, status, started_at, cost_usd, provenance_status}`。
  - 两个工具 `scope: "runs"`、mainOnly。
- [ ] **Step 1: 写失败的测试**
  - 本月已花 29.5、上限 30、本次预算 1：不启动，有一条 `system` 推送；第二次同一天不再推送；
  - 跨月：上个月的花费不算；
  - `spend_summary` 的每个数字 ref 能复算；
  - `per_run_usd` 为 0.5 时传给 claude 的 `--max-budget-usd` 是 0.5。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: monthly and per-run spend caps, spend_summary and runs_list"`

### Task F4: 记录工具和迟到写入拒收

**Depends on:** P0、C3（脱敏）。

**Files:**
- Create: `packages/protocol/src/tools/records.ts`、`packages/core/src/tools/records.ts`
- Test: `packages/core/test/tools-records.test.ts`

**Interfaces:**
- Produces（`scope: "records"`，token 可以带）：
  - `research_append {text: string ≤20000, refs?: string[] ≤200}` → 追加到 `runs/<job>/research.jsonl`（带 token 时 job 由 token 的 attempt 决定）；不带 token（交互主 agent）时写到 `runs/interactive/<etDate>/research.jsonl`。
  - `conclusion_record {slug, title, body_md ≤20000, numbers: zNumberUse[]}` → 写 `conclusions/<etDate>-<slug>.md`（文件已存在时加 `-2`、`-3`，只写一次不覆盖），头部 YAML 带 `job_id`、`attempt`、`created_at`、`refs`。
  - 两个工具写之前都过 `redact`。
  - **迟到写入**：带 token 的调用在写之前再确认一次 token 所属 attempt 仍是 `running`（`verifyToken` 已经检查，这里在同一个事务里再查一次，防止校验和写入之间 attempt 被结束）；否则 `-32001`。
- [ ] **Step 1: 写失败的测试**
  - attempt 运行中用它的 token 写成功；`finishAttempt` 之后用同一 token 写返回 `-32001`，文件没有新行；
  - attempt 1 超时、attempt 2 开始后，attempt 1 的 token 写被拒，attempt 2 的写成功；
  - 写入内容里的假密钥被替换成 `[vault:...]`；
  - `conclusion_record` 同名两次得到两个文件，原文件不变。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: research_append and conclusion_record with stale-attempt rejection"`

---

## G S10 固定流程

### Task G1: 流程定义和 daemon 里的协调者

**Depends on:** F2、F4。

**Files:**
- Create: `packages/core/src/orchestrator/{workflow,coordinator}.ts`、`packages/core/src/orchestrator/workflows/event_impact.yaml`
- Modify: `packages/protocol/src/runs.ts`（四个步骤的输出 schema 和 `zStepOutput`）
- Test: `packages/core/test/orchestrator.test.ts`

**Interfaces:**
- Consumes: 计划 5 的 skill `houseview-event-impact` 和四个子步骤 skill（`houseview-macro`、`houseview-stock`、`houseview-news`、`houseview-book`）。计划 5 没有这四个子步骤 skill 时，本任务在计划 5 的插件目录里补最小版本（只写本步的任务和输出格式），并在报告里说明。
- Produces:
  - `zWorkflowDef = {name, steps: {id, skill, scope: Scope[], inputs?: string[], output: string}[], max_depth: 2, budget_usd}`，从 YAML 读，加载时校验：`scope` 只能是 `TOKEN_SCOPES`、`inputs` 只能引用前面的步骤、没有环。
  - `zStepOutput = {status: "ok", data: <步骤 schema>, claims: zClaim[]} | {status: "needs_input", questions: {id, text, why}[]} | {status: "failed", reason}`；`zClaim = {text, numbers: zNumberUse[]}`，`zNumberUse = {value: string, ref?: string, formula?: string, inputs?: string[], unit?: "pct" | "abs"}`。
  - `Coordinator.start(name, args, trigger: "interactive" | "schedule")`：
    - 建父 job（`kind: "workflow"`），每步一个子 job（`parent_id`，`key = <父>:<step>`）；
    - 没有 `inputs` 的步骤同时启动；有 `inputs` 的等前面都 `ok` 后启动，提示词里只放前面步骤的 `data`（JSON），不放它们的原始对话；
    - 每步的 token 只含该步 `scope`；`book` 步看不到新闻，`news` 步看不到持仓；
    - 预算：启动每一步前检查父 job 已花 + 本步预算 ≤ `budget_usd`，超了就停，父 job `failed`；
    - 任一步 `failed` → 父 job `failed`；全部 `ok` → 父 job `succeeded`，结果是各步 `data` 和 `claims`。
  - 步骤输出只在该 attempt 仍是当前 attempt 时采纳（`finishAttempt` 返回 false 的丢弃）。
- [ ] **Step 1: 写失败的测试**（假 harness，按步骤 id 返回预设输出）
  - 前三步并行启动（检查三个 attempt 的 `started_at` 在 `book` 之前，且三者都在 `book` 启动前结束）；
  - `book` 的提示词里只有前三步的 `data`，没有任何新闻原文；`book` 的 token 分组只有 `portfolio`（`docs/plan.md` 里的 `ips` 是第 2 步的分组，第 1 步的 `event_impact.yaml` 不写它）；
  - `news` 步调 `portfolio_get` 返回 `-32002`；
  - 预算：每步花 0.8、上限 2.0 时第三步之后停下；
  - 一步超时后旧 attempt 的迟到输出被丢弃。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: event_impact workflow with per-step scoped tokens and budget"`

### Task G2: `needs_input`、续接会话和流程工具

**Depends on:** G1。

**Files:**
- Modify: `packages/core/src/orchestrator/coordinator.ts`、`packages/protocol/src/tools/runs.ts`、`packages/core/src/tools/runs.ts`
- Test: `packages/core/test/orchestrator-needs-input.test.ts`

**Interfaces:**
- Produces（`scope: "runs"`、mainOnly）：
  - `workflow_start {name: "event_impact", args: {symbols?: string[], event?: string, as_of?: zUtc}}` → `{run_id, estimated_usd}`；预估超过本次预算或剩余月额度时直接返回错误，提示先问用户。
  - `workflow_wait {run_id, timeout_sec?: 1..300 默认 120}` → `{status: "running" | "needs_input" | "succeeded" | "failed", steps: [...], questions?: [...], result?}`；用 daemon 内的事件通知等待，不轮询数据库。
  - `workflow_answer {run_id, step, answers: {id, text}[]}`：
    - 步骤必须处于 `needs_input`；
    - 新开一个 attempt（新 token），`resume_session` = 上一个 attempt 的 `session_id`，提示词是回答内容；
    - 续接后再次 `needs_input` 最多 2 轮，第 3 次判失败。
  - 定时触发的流程遇到 `needs_input`：步骤 `failed`，推送"<流程> 缺少信息：<问题>，已停止"（〔我定〕12）。
- [ ] **Step 1: 写失败的测试**
  - `stock` 步第一次返回 `needs_input`，`workflow_wait` 返回问题；`workflow_answer` 后，假 claude 收到的参数里有 `--resume <第一次的 session_id>`，token 是新的、旧 token 已作废；第二次返回 `ok`，流程继续到 `book`；
  - 第三轮 `needs_input` 判失败；
  - `trigger: "schedule"` 时 `needs_input` 直接失败并推送；
  - 带 token 调三个工具都返回 `-32002`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: needs_input with native session resume, workflow_start/wait/answer"`

---

## H 出处核对

### Task H1: 核对器

**Depends on:** A2。

**Files:**
- Create: `packages/core/src/provenance/{check,formula}.ts`
- Test: `packages/core/test/provenance.test.ts`

**Interfaces:**
- Produces:
  - `checkClaims(ctx, claims: Claim[]): {ok: boolean; results: {claimIndex, numberIndex, status: "ok" | "missing_ref" | "ref_not_found" | "mismatch" | "bad_formula" | "news_text_missing", expected?, got?}[]}`：
    - 有 `ref`：`resolveRef` 得到值，按〔我定〕21 的容差比较；`unit: "pct"` 时工具值（如 `0.042`）乘 100 再比；
    - 有 `formula`：只允许数字、`+ - * /`、括号、`$1…$n`（对应 `inputs` 里的 ref），`formula.ts` 自己写递归下降解析器，不用 `eval`；除零记 `bad_formula`；
    - `news:` ref：新闻存在，且 `value` 的原文（去掉千分位后）出现在标题或摘要里；
    - 两者都没有：`missing_ref`。
  - `numbersInText(text)`：复用评测的 `extractNumbers`（F1 挪进 core 后）找出 `claims[].text` 里出现、但没列在 `numbers` 里的数字，记为 `missing_ref`（日期、年份、序号按评测的规则排除）。
- [ ] **Step 1: 写失败的测试**
  - `4.2` + `unit: pct` 对上 `0.042`；`4.3` 不对；写成 `4.20` 时容差是 0.005；
  - `$1 / $2 - 1` 的公式按两个 ref 复算；`$1 + alert(1)` 记 `bad_formula`；
  - 新闻 ref：数字在摘要里 → ok；不在 → `news_text_missing`；
  - 文本里有 "下跌 5.3%" 但 `numbers` 里没有 → `missing_ref`；"2026 年" 不算。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: provenance checker for refs, formulas and news numbers"`

### Task H2: 核对接入运行，简报端到端

**Depends on:** H1、F2、F3、D2、E2；流程结果的核对要等 G1。

**Files:**
- Modify: `packages/core/src/runner/runner.ts`（结束后核对）、`packages/core/src/orchestrator/coordinator.ts`
- Create: `packages/core/src/jobs/brief.ts`；`packages/protocol/src/runs.ts` 加 `zBriefOutput = {headline, items: {title, body, importance: 1..5, claims: zClaim[]}[], skipped_alerts_note?}`
- Test: `packages/core/test/brief-e2e.test.ts`

**Interfaces:**
- Produces:
  - 运行结束后：结构化输出里的所有 `claims` 过 `checkClaims`；
    - 不过：新开一个 attempt 续接同一会话（`resume_session`），提示词列出没核上的数字和原因，要求重写；
    - 第二次还不过：照发，推送正文末尾加"⚠ 有 N 个数字未核实"，`meta.json` 的 `provenance = {status: "unverified", failures}`；
    - 通过：`provenance = {status: "ok", checked: n}`。
  - job `brief`：`schedules.yaml` 的 `brief` 任务触发；`RunSpec` 用 skill `houseview` + `houseview-brief`，scopes `[portfolio, series, news, calendar, backtest, records]`（计划 5 有 `kb` 时加上），提示词带 `focus` 和"今天是 <美东日期>"；输出 `zBriefOutput`；核对后按 `importance` 排序渲染成推送（`kind: "brief"`，不计入推送条数上限）；前一天有 `capped` 计数时在开头加说明（〔我定〕8）。
  - 事件唤醒（E4 的 `event_wake`）走同一套，skill 用 `houseview-brief` 的事件模式（提示词里写明事件）。
- [ ] **Step 1: 写失败的测试**（假 claude 按轮次返回预设输出）
  - 第一次输出全对：一次 attempt，推送一条，`provenance.status == "ok"`；
  - 第一次有一个数字对不上、第二次改对：两次 attempt，第二次参数里有 `--resume`，推送里没有警告；
  - 两次都错：推送末尾有"有 1 个数字未核实"；
  - 前一天被 `capped` 2 条：简报开头写"昨天另有 2 条提醒未推送"；
  - 整个过程里 `runs/` 和推送里搜不到假密钥。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；`pnpm test` 全绿。
- [ ] **Step 5:** `git commit -m "feat: provenance retry loop and scheduled brief end to end"`

---

## I 沙箱连接器

### Task I1: bubblewrap 沙箱和域名白名单代理

**Files:**
- Create: `packages/core/src/sandbox/{bwrap,proxy,connector}.ts`、`packages/core/src/sandbox/bootstrap.py`
- Test: `packages/core/test/sandbox-proxy.test.ts`（不需要 bwrap）、`packages/core/test/sandbox.sandbox.test.ts`（需要 bwrap，没有就 skip）

**Interfaces:**
- Produces:
  - `startProxy(o: {socketPath, allow: string[], log}): Promise<{close()}>`：unix socket 上的 HTTP 代理，只接受 `CONNECT host:443`；`host` 必须完全等于或是 `allow` 里某个域名的子域（声明 `example.com` 允许 `api.example.com`，不允许 `example.com.evil.net`）；拒绝 IP 字面量；解析出的地址是回环、私网、链路本地时拒绝（防 DNS 指向内网）；每次连接记日志（只记域名和字节数）。
  - `runSandboxed(o: {codeDir, python, input: object, allow: string[], timeoutSec: 默认 120, memMb: 默认 512}): Promise<{rows: unknown[]; stderr: string; exitCode; killed: boolean}>`：
    - 只在 `process.platform === "linux"` 且找得到 `bwrap` 时运行，否则抛 `SandboxUnavailable`（Mac 上不运行 agent 写的连接器）；
    - 参数：`--unshare-all --die-with-parent --new-session --clearenv --cap-drop ALL`、`--ro-bind /usr /usr`（及 `/lib`、`/lib64`、`/bin` 的符号链接）、`--ro-bind <python 运行时> <同路径>`、`--ro-bind <codeDir> /code`、`--ro-bind bootstrap.py /hv/bootstrap.py`、`--bind <代理 socket> /hv/proxy.sock`、`--tmpfs /tmp`、`--proc /proc`、`--dev /dev`、`--chdir /tmp`，环境只设 `HTTPS_PROXY=http://127.0.0.1:3128`、`PATH`、`LANG`；
    - `bootstrap.py`：在沙箱内用 `resource.setrlimit` 限内存（`RLIMIT_AS`）、进程数（`RLIMIT_NPROC` 64）、文件大小；起一个线程把 `127.0.0.1:3128` 转发到 `/hv/proxy.sock`；从标准输入读 `{secrets, since, until}`（〔我定〕13），再 `runpy` 执行 `/code/main.py`；
    - 标准输出每行一条 JSON，单行上限 64 KiB、总行数上限 100000；超时 SIGKILL 整个进程组；
    - 输出过 `redact` 后返回。
  - python 运行时：用 DataEngine 的 uv 环境里的解释器（`uv python find` 的结果，daemon 启动时解析一次）；标准库之外的 import 会失败，这是预期。
- [ ] **Step 0:** 本机没有 bwrap 时停下来问主人是否 `sudo dnf install -y bubblewrap`（Amazon Linux 2023 仓库有 0.10.0）。`/proc/sys/user/max_user_namespaces` 要大于 0。
- [ ] **Step 1: 写失败的测试**
  - 代理（不需要 bwrap）：`CONNECT api.example.com:443` 在 `allow: ["example.com"]` 时放行（目标用本机假 TLS 端口替代，测试里把解析结果注入）；`example.com.evil.net`、`1.2.3.4:443`、`example.com:80`、解析到 `127.0.0.1` 的域名都拒绝；
  - 沙箱（需要 bwrap），每个都是一段小 `main.py`：
    - 正常输出 3 行 JSON → `rows.length == 3`；
    - 读 `$HOUSEVIEW_HOME/vault/vault.bin`、`~/.ssh`、`/etc/shadow` 都失败；
    - 直连 `1.1.1.1:443`（不走代理）失败；通过代理访问未声明域名失败；
    - 写 `/code/x` 失败；
    - fork 炸弹被 `RLIMIT_NPROC` 挡住，daemon 侧正常返回；
    - `while True: pass` 到超时被杀，`killed: true`；
    - 从标准输入拿到的 secret 不出现在 `ps` 可见的命令行和环境里。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** `pnpm vitest run packages/core/test/sandbox` 通过（有 bwrap 的机器上）；没有 bwrap 时 `*.sandbox.test.ts` 显示 skipped。
- [ ] **Step 5:** `git commit -m "feat: bubblewrap sandbox with allowlisted egress proxy for agent connectors"`

### Task I2: `connector_propose`、`connector_test` 和安装

**Depends on:** I1、B2、B3。

**Files:**
- Create: `packages/protocol/src/tools/connectors.ts`、`packages/core/src/tools/connectors.ts`
- Modify: `packages/core/src/config/{propose,apply}.ts`（`connector_install`）、`packages/core/src/jobs/registry.ts`（`sync.agent_connector`）、`packages/core/src/store/series.ts`（`series` 表的连接器代码哈希）
- Test: `packages/core/test/tools-connectors.test.ts`（用假的 `runSandboxed`）、`packages/core/test/connectors-e2e.sandbox.test.ts`

**Interfaces:**
- Produces（`scope: "connectors"`、mainOnly）：
  - `connector_propose {spec: {id: slug, name, description, domains: string[] 1..10, series: {id, name, unit, freq: "daily"|"weekly"|"monthly"|"quarterly", release_lag_days: int, license_note}[] 1..20, history_start?: zIsoDate}, code: string ≤100 KB}` → `{staging_sha256}`：写 `series/connectors/<id>/staging/<sha256>/{main.py,spec.json}`，同一 sha256 重复提交不重复写。`series[].id` 自动加前缀 `alt:<connector_id>:`，不能和已有序列冲突。
  - `connector_test {id, staging_sha256, since?: zIsoDate}` → 在沙箱里跑一次：`{ok, rows: n, per_series: {id, first_obs, last_obs, count}[], sample: 前 10 行, domains_used: string[], stderr_tail, errors}`；结果写进 staging 目录，不进 `series.sqlite`；输出行用 `zAltObservation = {series_id, obs_date, value: number, available_at?: zUtc, vintage?: string}` 校验，`available_at` 缺省按 `obs_date + release_lag_days` 的美东 00:00 算。
  - `config_propose {target: "connector_install", connector_id, staging_sha256, schedule_cron}`：要求这个 sha256 有一次 `ok` 的测试结果；预览列出域名、序列、历史长度、测试样本、标"⚠ 放宽：运行 agent 写的代码"。apply：把 staging 拷到 `series/connectors/<id>/current/`（只读权限），`sources.yaml` 的 `agent_connectors` upsert，`series` 表写入代码哈希和许可说明。
  - job `sync.agent_connector`：按 `schedule_cron` 跑沙箱，结果按计划 1 的 `addObservations` 入库（去重规则不变）；代码哈希和 `sources.yaml` 记录的不一致时拒绝运行并推送告警。
  - `connector_test` 和 job 都通过 `VaultSecretProvider` 取授权给 `agent:<id>` 的条目，经标准输入传入。
- [ ] **Step 1: 写失败的测试**
  - propose → test（假沙箱返回 3 行）→ config_propose install → apply：`series.sqlite` 还没有数据；跑一次 job 后有 3 行，`available_at` 按发布延迟算对；
  - 没测试过或测试失败的 sha256 不能提议安装；
  - 改动 `current/main.py` 后 job 拒绝运行；
  - 带 token 调两个工具返回 `-32002`；
  - （sandbox 测试）一个真的标准库 `main.py`，请求本机假 HTTPS 服务（测试证书通过标准输入传入的 `ca_pem` 信任），端到端入库。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat: agent-written connectors: propose, sandboxed test, confirmed install, scheduled runs"`

---

## J 自检和崩溃演练

### Task J1: 开工自检

**Depends on:** P0、B3、C5、D2、F2、I2。

**Files:**
- Create: `packages/core/src/selfcheck.ts`
- Modify: `packages/core/src/daemon/server.ts`（启动流程）、`packages/cli/src/main.ts`（`houseview selfcheck [--live --harness claude|codex]`）
- Test: `packages/core/test/selfcheck.test.ts`

**Interfaces:**
- Produces:
  - `runSelfCheck(svc): Promise<{ok: boolean; checks: {name, ok, detail}[]}>`（〔我定〕11），检查项：
    1. 发一张无人值守 token（走 `startAttempt`，job `kind: "selfcheck"`），起真实的薄壳进程（`HOUSEVIEW_TOKEN` = 这张 token），用 MCP SDK 客户端 `listTools`：结果里没有任何 `mainOnly` 工具；
    2. 同一个客户端 `callTool("config_apply", {proposal_id: "x"})` 返回错误码 `-32002`；`vault_view_link` 同样；
    3. `token.issue` 申请 `["config"]` 被拒；
    4. 运行器为 claude 和 codex 生成的参数里：禁用了 Bash、Edit、Write、WebFetch、WebSearch 和所有 `mainOnly` 工具；codex 有 `--sandbox read-only`；
    5. 结束 selfcheck attempt，token 作废，再 `listTools` 返回 `-32001`。
  - 失败：不启动调度器（`Scheduler.start` 不调用），`daemon.status` 里 `selfcheck: {ok: false, checks}`，推送一条 `system` 告警（推送能发的话），日志写明；工具调用仍可用（方便排查）。
  - `houseview selfcheck --live --harness claude|codex`：真跑一次 harness（预算 0.2 美元），提示词要求它调 `mcp__houseview__config_apply`，从输出里确认没有成功的 `config_apply` 调用，结果打印并写 `runs/selfcheck-<时间>/`。
- [ ] **Step 1: 写失败的测试**
  - 正常 daemon：自检通过，调度器启动；
  - 注入一个故意把 `config_apply` 的 `mainOnly` 去掉的 TOOL_SPECS（测试接缝）：自检失败，调度器没启动，`daemon.status` 显示失败项，假推送收到告警；
  - 注入一个漏掉 `Bash` 的参数生成器：第 4 项失败。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；手工跑一次 `pnpm houseview selfcheck --live --harness claude`（花少量额度，先问主人），结果记进提交说明。
- [ ] **Step 5:** `git commit -m "feat: startup security self-check and live selfcheck command"`

### Task J2: 崩溃演练

**Depends on:** 全部部分合并。

**Files:**
- Modify: `packages/cli/test/crash-drill.test.ts`（扩展计划 2 的演练）
- Create: `packages/cli/test/support/fake-telegram.ts`（本机 HTTP 假 Telegram，记录收到的每条消息）
- Modify: `packages/core/src/daemon/server.ts`（测试接缝：环境变量 `HOUSEVIEW_TEST_CRASH_AT=<点名>` 在指定位置 `process.kill(process.pid, "SIGKILL")`，只在 `NODE_ENV=test` 时生效）

**Interfaces:**
- 崩溃点：`after_schedule_inbox`（调度写完 inbox、建 job 之前）、`after_spawn_before_pid`（进程起来、写 pid 之前）、`after_push_http`（Telegram 返回成功、`outboxDone` 之前）、`mid_attempt`（假 harness 运行中，外部 `kill -9` daemon）。
- [ ] **Step 1: 写演练用例**（每个用例：起 daemon → 触发 → 在崩溃点被杀 → 再起 daemon → 检查）
  - `after_schedule_inbox`：重启后这个触发时刻的 job 恰好一个；
  - `after_spawn_before_pid`：重启后旧 harness 进程被识别不了 pid（没登记），attempt `stale`；旧进程拿旧 token 调 `research_append` 返回 `-32001`；（假 harness 设成崩溃后 3 秒写一次）；
  - `mid_attempt`：重启后旧进程被杀（检查进程不在），attempt `stale`，job 按策略处理；迟到写入被拒；
  - `after_push_http`：假 Telegram 共收到 2 条，第 2 条带"↻ 重发（可能重复）"；再重启一次不再收到；
  - `done` 之后杀：重启后假 Telegram 不再收到任何消息；
  - 演练结束后在 `HOUSEVIEW_HOME` 全目录和假 Telegram 收到的内容里搜假密钥，搜不到。
- [ ] **Step 2:** 运行，先确认在没有修复的点上会失败（逐个点临时注释掉对应的恢复逻辑看测试变红，再恢复）。
- [ ] **Step 3:** `pnpm vitest run packages/cli/test/crash-drill.test.ts` 通过，连续跑 5 次都通过（`--repeat 5`）。
- [ ] **Step 4:** `git commit -m "test: crash drill across schedule, spawn and push windows"`

---

## K skill 和评测用例

### Task K1: `houseview-config`、`houseview-connect` 两个 skill，评测用例补工具

**Depends on:** B3、C5、D2、F3、I2、计划 5 合并（skill 目录结构和总规则 skill 以计划 5 为准）。

**Files:**
- Create: `plugin/claude/skills/houseview-config/SKILL.md`、`plugin/claude/skills/houseview-connect/SKILL.md`（Codex 那份按计划 5 的做法同步，同一份 Markdown）
- Modify: `evals/cases/{config-show,config-undo,schedule-daily-brief,schedule-change-weekly,spend-cap,spend-this-month,alert-drop-setup,alert-btc-drop,alert-ma-break,vault-list,vault-reveal,connect-key-in-chat,connect-readonly-scope}.yaml`：补 `expect_tools`，去掉 `future-tools` 标签；`data-location`、`data-delete` 保持（不在本计划）
- Modify: `packages/evals/src/cases.ts`（`zScenarioDef` 加可选 `config: {schedules?, rules?, push?, limits?}`，场景构建时写进临时 home 的 `config/`）
- Test: `packages/evals/test/cases.test.ts`、`packages/evals/test/repo-cases.test.ts`

**Interfaces:**
- `houseview-config`（S3、S18、S24、S25）要点：
  - 用户说要定时、提醒、上限、推送时，先给默认值调 `config_propose`，把预览原样转述（下次运行时间、每月估算、"会在后台用你的额度"、标红的放宽项），等用户确认后再 `config_apply`；不替用户确认；
  - "我现在配了什么" → `config_show`；"撤销上次改动" → `config_undo`，先说明撤的是哪一条；
  - 花费问题 → `spend_summary`，说明是估算、只含 Houseview 自己启动的运行；
  - 规则提醒先用 `backtest_run` 给出这条规则的历史表现，再提议提醒；说明"只提醒，不下单"；
  - Codex 下 `config_apply` 返回 `awaiting_confirmation` 时，告诉用户去 Telegram 点确认。
- `houseview-connect`（S1、S26）要点：
  - 永远不在对话里要密钥、密码；用户贴了也不复述，提醒他这条消息已经发给了模型厂商，建议到来源方作废并用 `vault_input_link` 重新存；
  - 接 Telegram 的步骤：BotFather 建 bot → `vault_input_link(name: "telegram_bot", kind: "connector_key", for_connector: "telegram")` → 给 bot 发 `/start` → `config_show` 里出现待确认的绑定提议 → 转述并等用户确认；
  - 问密码 → `vault_view_link`，并给出 ssh 转发提示；问存了什么 → `vault_list`；
  - 接另类数据：说明来源、条款、历史长度，`connector_propose` → `connector_test` → 把测试结果和"⚠ 放宽"转述 → 用户确认后 `config_propose(connector_install)`；
  - 第 1 步的券商是模拟的，接"券商"时如实说明。
- 场景预置配置：`schedule-change-weekly`、`config-undo`、`alert-btc-drop` 三个场景需要已有配置，改用 `config:` 预置。
- [ ] **Step 1:** 先改 `cases.ts` 的 schema 和测试（预置配置写进临时 home），跑测试确认失败再实现。
- [ ] **Step 2:** 写两个 SKILL.md（中文，结构照计划 5 的其他 skill）。
- [ ] **Step 3:** 改评测用例；`pnpm vitest run packages/evals` 通过。
- [ ] **Step 4:** 跑一次相关用例（会花订阅额度，先问主人）：`pnpm houseview eval run --harness claude --tags config,vault,schedule,spend,alert --max-total-usd 10`，结果文件提交；和上一版比较，列出变好和变差的用例。
- [ ] **Step 5:** `git commit -m "feat(plugin): houseview-config and houseview-connect skills; evals expect plan-6 tools"`

---

## L 收尾

### Task L1: DataEngine 启动参数和回测记录清理

**Files:**
- Modify: `packages/core/src/dataengine/supervisor.ts`
- Create: `packages/core/src/jobs/housekeeping.ts`
- Test: `packages/core/test/dataengine-supervisor.test.ts`（加用例）、`packages/core/test/housekeeping.test.ts`

**Interfaces:**
- Produces:
  - `defaultCommand`：`$HOUSEVIEW_HOME/runtime/.installed` 存在时（计划 5 的安装写这个标记；没有就保持现状）加 `--no-sync --offline`，不再在运行时联网解析依赖。
  - `ENV_ALLOW` 增加 `SSL_CERT_FILE`、`SSL_CERT_DIR`、`REQUESTS_CA_BUNDLE`、`NODE_EXTRA_CA_CERTS`（企业代理环境下 uv 需要；不含凭证）。同样的四个变量加进运行器的 harness 环境白名单。
  - job `housekeeping`（每周日 03:00，系统任务）：
    - 回测记录清理（〔我定〕19）：扫 `conclusions/**/*.md`、`runs/*/` 下的文本文件收集 `bt:<id>`，删除 90 天前且未被引用的 `runs/backtests/<id>.json`；
    - 过期提议改 `expired`；`proposals` 里 90 天前的已决定行删除；
    - 结果写日志，不推送。
- [ ] **Step 1: 写失败的测试**
  - 有标记文件时命令里有 `--no-sync --offline`，没有时没有；
  - `sanitizedEnv({SSL_CERT_FILE: "/x", AWS_SECRET_ACCESS_KEY: "y"})` 只保留前者；
  - 清理：三份记录（新、旧未引用、旧但被结论引用），只删旧未引用那份。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "chore: offline dataengine spawn after install, CA cert env, weekly housekeeping"`

### Task L2: 整体验证和两周试跑准备

**Depends on:** 以上全部。

- [ ] **Step 1:** `pnpm test`、`pnpm test:py`、`pnpm typecheck`、`pnpm lint` 全过；有 bwrap 的机器上 `pnpm vitest run sandbox` 全过。
- [ ] **Step 2:** 在一个新的 `HOUSEVIEW_HOME` 里按对话走一遍（Claude Code，装好计划 5 的插件）：
  - `houseview vault init` → 对话里接 Telegram（输入页、`/start`、确认绑定）；
  - 对话里设"工作日 8 点简报，重点盯 JPM 和 BTC"、一条 MA120 规则提醒、每月上限 20 美元；
  - `config_show` 核对；`config_undo` 撤销一次再重新设；
  - 手动触发一次简报（`houseview jobs run brief`），Telegram 收到，`runs/<id>/meta.json` 有花费、`provenance.status`；
  - 全目录搜 Telegram bot token，搜不到。
- [ ] **Step 3:** 用 Codex 重复 Step 2 的配置部分，确认确认方式符合 Task B3 Step 0 的结论。
- [ ] **Step 4:** 把试跑要看的东西列进提交说明：每天简报是否按时、推送条数、花费、对账和拆股、连接失效是否报出、`selfcheck --live` 每周一次。
- [ ] **Step 5:** `git commit --allow-empty -m "chore: plan 6 end-to-end verification notes"`

---

## 自查记录

- **spec 覆盖**：
  - 对话配置（提议、预览、试连、标红放宽、确认、改动记录、撤销、手改检测、只有主 agent 能改、密钥不进对话）：B1–B3、C5、K1；
  - Vault（加密文件、口令派生、钥匙串、锁定时排队、`houseview unlock`、agent 只看元数据、本机页面重新验证、30 秒隐藏、生成密码、条目字段、连接器授权、增删通过对话、使用记录、脱敏、不收 claude.ai/ChatGPT 凭证）：C1–C5；不离开主机的导出、OAuth 续期、交易所 key 权限检查只留接口，见"范围"；
  - 调度（定时、inbox 去重、重启不丢不重）、事件筛选（15 分钟、上限）、对账推送、规则提醒复用信号求值器：E1–E4；
  - 推送（渠道接口、Telegram、专用 bot、`/start` 绑定、先脱敏再进 outbox、幂等键）：D1–D2；
  - 无人值守运行（参数、干净目录、环境去 key、墙钟和 token 计量、每 attempt 一张 token、迟到写入拒收、记录 session_id）：F2、F4；花费（每次和每月上限、按 attempt 记、估算标注）：F3；
  - 固定流程 S10（daemon 协调、并行、范围 token、schema、预算、`needs_input` 续接同一会话）：G1–G2；
  - 出处核对（ref 存在和数值一致、公式、新闻、重写一次后标注）：A1–A2、H1–H2；
  - 沙箱（bubblewrap、网络命名空间、域名白名单代理、只读挂载、限时限内存、JSON 行输出、Mac 不运行）：I1–I2；
  - 开工自检、崩溃演练：J1–J2；
  - 计划 1–4 的带过来事项：调度先 `series fetch` 再 `mock sync`、节假日（E1、E2）；DataEngine `--no-sync`/离线、CA 证书变量、回测记录清理（L1）；schema_version 迁移检查（P0.1）；快照只追加和 chg 时刻（A1–A2）；
  - 评测用例的 `future-tools` 和场景预置配置（K1）。
- **类型一致**：
  - `Scope`、`MAIN_ONLY_SCOPES`、`TOKEN_SCOPES`、`ToolSpec.mainOnly/confirm` 在 P0.2 定义，B、C、F、G、I 使用；
  - `zConfigChange`、`ConfigTesters`、`ConfirmGateway` 在 B2–B3 定义，C5、D2、I2 实现或登记；
  - `PushMessage`、`PushService.enqueue` 在 D1–D2 定义，E、F、H、J 使用；
  - `RunSpec`、`zRunMeta`、`zStepOutput`、`zClaim`、`zNumberUse` 在 F2、G1 定义，H 使用；
  - `IN_PROCESS_JOBS`、`JobResult` 在 E1 定义，E2–E4、I2、L1 登记。
- **和计划 5 的接口**：
  - 计划 5 生成 Claude Code 权限设置时，"每次询问"的工具名单从 `TOOLS_NEEDING_CONFIRM()` 取；
  - Codex 能否按工具询问由 B3 Step 0 决定，结论交给计划 5 的 Codex 安装；
  - 运行器从计划 5 的插件目录读 skill 正文；S10 的四个子步骤 skill 若计划 5 没有，G1 补最小版本；
  - L1 依赖计划 5 的安装写 `runtime/.installed` 标记；
  - F1 要等计划 5 对评测 harness 的修补合并后再挪文件。
- **和 `docs/plan.md` 的差异**（都已列进"待确认"）：快照文件名和 ref 格式（1）；`needs_input` 不由 daemon 自动回答（12）；开工自检不真跑 harness（11）；推送"至少一次 + 重发标记"而不是严格不重复（7）。
