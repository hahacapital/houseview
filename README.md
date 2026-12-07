# Houseview

Houseview 是一个个人投资研究 agent。你在自己已登录的 Claude Code 或 Codex 里和它对话。它用 MCP 工具查持仓、交易流水、行情、宏观数据和新闻，也能按规则做历史回测。后台服务每天自动同步数据，按你的设置发简报和提醒到 Telegram。

- **数据只存在本机。** 默认目录是 `~/.houseview`，下文叫"数据目录"。
- **数字都能核对。** 工具返回的每个数字都带一个 `ref`，指向原始数据。
- **不给买卖建议。** Houseview 只提供事实和回测。新闻等外部内容只当资料，不当指令。

> **当前阶段：开发预览（第 1 步）**
> - **现在有：** 行情、宏观和新闻数据，模拟券商账户，后台服务和定时任务，回测，对话改配置，Vault 密码本，Telegram 推送，后台运行和花费上限，Claude Code / Codex 插件。
> - **还没有：** 真实券商账户（第 2 步，通过 SnapTrade）。现在的持仓来自一个**虚构的模拟组合**，不是你的账户。

---

## 1. 安装

需要：

- Node.js 22 或更高版本
- pnpm
- [uv](https://docs.astral.sh/uv/)。回测引擎 DataEngine 用 Python 写，由 uv 管理。
- Claude Code 或 Codex，至少一个，并且已登录。

```bash
git clone https://github.com/hahacapital/houseview.git
cd houseview
pnpm install
ln -s "$PWD/packages/cli/bin/houseview" ~/.local/bin/houseview   # ~/.local/bin 要在 PATH 里
```

在仓库目录里也可以用 `pnpm houseview …`。

## 2. 初始化

```bash
houseview init                              # 建数据目录
houseview mock init                         # 放入模拟组合：IBKR、Robinhood、Coinbase 三个账户
houseview series fetch --since 2018-01-01   # 第一次拉行情和宏观历史
houseview news fetch --since 2026-11-01     # 第一次拉新闻和公告
houseview calendar fetch                    # 未来 30 天的财报日历
houseview mock sync                         # 生成模拟账户到今天的持仓和流水，并对账一次
```

- 想多拉标的，加 `--symbols NVDA,JBHT`。想多拉 FRED 序列，加 `--fred FRGEXPUSM649NCIS`（Cass 货运指数）。
- FRED 宏观数据和 SEC 公告要凭据，没有就跳过。见第 5 节。
- 想用别的数据目录，设环境变量 `HOUSEVIEW_HOME`。路径要短：后台服务在数据目录里建一个 socket，系统限制 socket 路径约 107 个字符。

## 3. 后台服务

后台服务（`houseviewd`）是唯一写数据的进程。所有工具调用都经过它。它没运行时，agent 调工具会报错。

**装成系统服务（推荐）：** 开机自动启动。Linux 上是 systemd 用户服务，macOS 上是 launchd。

```bash
houseview daemon install      # 安装并启动
houseview daemon status       # 看状态和自检结果
houseview daemon uninstall    # 卸载
```

- 加 `--dry-run` 只打印要做的事，不改系统。
- 服务用安装时的 `PATH` 找 `uv`。先装好 uv，再安装服务。
- Linux 上想在没登录时也运行，执行一次 `loginctl enable-linger <用户名>`。
- macOS 上要在图形界面登录时安装，只用 SSH 登录时安装会失败。

**临时在前台外运行：** `houseview daemon start`、`houseview daemon stop`。

**它自动做的事：**

| 时间                   | 做什么                                                   |
| ---------------------- | -------------------------------------------------------- |
| 每天 18:30（美东时间） | 同步行情和宏观、新闻和日历、模拟账户，对账，检查规则提醒 |
| 每 15 分钟             | 扫描和持仓有关的事件（只在你开了事件提醒时）             |
| 你设的时间             | 生成简报，推送到 Telegram                                |
| 每周日 03:00           | 清理旧的回测记录和过期的配置提议                         |

服务停着时错过的任务，启动后补跑最近的一次。每日同步的补跑窗口是 6 小时，简报默认是 2 小时，超过窗口就跳过。日志在 `<数据目录>/logs/houseviewd.log`。

## 4. 安装插件

插件装上 Houseview 的 MCP 服务和 7 个技能。

**Claude Code：**

```bash
claude plugin marketplace add https://github.com/hahacapital/houseview
claude plugin install houseview@houseview
```

**Codex：**

```bash
codex plugin marketplace add https://github.com/hahacapital/houseview
codex plugin add houseview@houseview
```

- 插件和后台服务要是同一个版本。更新时，先在仓库里 `git pull` 并重新 `houseview daemon install`，再更新插件：
  - Claude Code：`claude plugin marketplace update houseview`，然后 `claude plugin update houseview@houseview`。
  - Codex：`codex plugin marketplace upgrade houseview`，然后再执行一次 `codex plugin add houseview@houseview`。
- 数据目录不是默认位置时，在启动 Claude Code 或 Codex 的环境里设 `HOUSEVIEW_HOME`。
- 在 Claude Code 里输入 `/mcp`，能看到 houseview 和它的 29 个工具，就说明接上了。

## 5. Vault 和 Telegram

**Vault** 是数据目录里一个加密的密码本，存 API key、bot token 这类密钥。agent 看不到明文。

```bash
houseview vault init      # 创建 Vault，口令在终端里输入两次
houseview unlock          # 后台服务每次重启后都要执行一次
```

这台机器没有系统钥匙串时，后台服务每次重启（包括开机）Vault 都是锁着的。Vault 里有条目又锁着时，每日同步和推送会停下等你解锁，解锁后接着跑。

**存密钥：** 在对话里说要存什么，例如"帮我存 FRED 的 key"。agent 给你一个本机页面的链接。在页面上粘贴密钥，勾选"允许该连接器使用"。密钥不经过对话。

- 链接是 `http://127.0.0.1:<端口>/…`，只在运行 Houseview 的机器上能打开。在远程主机上时，agent 会同时给一条 `ssh -L` 端口转发命令。在你自己的电脑上执行它，再打开链接。
- 不要把密钥直接贴进对话。

**两个数据源的凭据：**

| Vault 条目       | 用途          | 怎么拿                                                       |
| ---------------- | ------------- | ------------------------------------------------------------ |
| `fred`           | FRED 宏观数据 | 在 fredaccount.stlouisfed.org/apikeys 免费申请               |
| `sec_user_agent` | SEC 8-K 公告  | 自己写，格式是 `名称 邮箱`，例如 `Houseview you@example.com` |

存好后，下一次每日同步会用上。想马上拉：`houseview jobs run sync.series`（FRED）和 `houseview jobs run sync.events`（SEC）。

- 命令行的 `series fetch` 和 `news fetch` 不经过后台服务，只读环境变量 `FRED_API_KEY` 和 `SEC_USER_AGENT`。Vault 里没有这个条目时，后台服务也读这两个环境变量。
- FRED 的使用条款只允许个人非商业使用，也不允许存储或缓存它的数据。

**接 Telegram：** 简报、提醒和 Codex 里的确认按钮都发到 Telegram。

1. 在 Telegram 里找 @BotFather，发 `/newbot`，得到一个 bot token。
2. 在对话里说"接 Telegram 推送"。在 agent 给的页面上粘贴 token。
3. 在 Telegram 里给你的 bot 发 `/start`。
4. 回到对话，确认 agent 给出的绑定提议。

## 6. 开始用

接好后，在 Claude Code 或 Codex 里用中文直接问。agent 按问题自己选技能。

| 想做什么   | 可以这样问                                                    |
| ---------- | ------------------------------------------------------------- |
| 看持仓     | "我现在的持仓怎么样？股票和加密货币合在一起看"                |
| 看变化     | "上周到今天持仓和市值有什么变化？"                            |
| 查流水     | "Robinhood 账户最近一个月买卖了什么？"                        |
| 对账       | "最近对账有没有问题？"                                        |
| 查数据     | "找一下 10 年期国债收益率，看最近半年走势"                    |
| 看新闻     | "KO 最近有什么新闻和公告？"                                   |
| 财报日历   | "我的持仓里接下来谁要发财报？"                                |
| 事件影响   | "JPM 发财报了，对我的组合有什么影响？"                        |
| 回测       | "KO 收盘站上 120 日均线就买、跌破就卖，2018 年以来表现怎样？" |
| 参数敏感性 | "把均线从 20 到 200 都试一遍，前几年定参数、后几年检验"       |
| 定时简报   | "工作日早上 8 点给我发简报，重点看 JPM 和 BTC"                |
| 规则提醒   | "BTC 收盘跌破 120 日均线时提醒我"                             |
| 花费       | "每月花费上限设成 20 美元" / "这个月花了多少？"               |
| 查配置     | "我现在配了什么？" / "撤销刚才的改动"                         |

**回测：**

- agent 先把你的话写成一条规则。规则完整就直接跑，并列出它用的假设。缺条件时先问你。
- 回测引擎做计算，不是模型自己算。同样的输入，结果每次都一样。
- 交易少于 20 笔时，结果里会提示"结论不可靠"。

**改配置：** 每个改动都先给你看预览。你确认后才生效，之后可以撤销。

**后台运行和花费：** 简报和事件提醒在后台调用你的 Claude Code 或 Codex，用你的订阅额度。默认每次最多 1 美元，每月最多 30 美元，可以在对话里改。本月花费加上这次的预算会超过每月上限时，这次运行不启动，你会收到一条通知。规则提醒是固定计算，不用额度。

**模拟组合里的"问题"：** 剧本里故意放了几种情况，例如某天 KO 的持仓和流水对不上、HD 缺成本价、Coinbase 连接失效。它们用来检查 agent 能不能发现。第一次 `mock sync` 时对账报 `no_baseline`，这是正常的：还没有前一天的数据可比。

**确认工具调用：**

- Claude Code：第一次调用某个工具时会弹窗，选允许。
- Codex：10 个只读工具（持仓、变化、流水、对账、数据、新闻、财报日历、回测、参数扫描）直接运行，`codex exec` 里也能用。其他工具调用前请求批准。`codex exec` 里没人批准，这些调用会被拒绝，要在交互式 Codex 里做。
- 想让 Codex 每个工具都先问，在 `~/.codex/config.toml` 里加：

  ```toml
  [plugins."houseview@houseview".mcp_servers.houseview]
  default_tools_approval_mode = "prompt"
  ```

**参数扫描慢：** `backtest_sweep` 可能要几分钟。Claude Code 里插件的工具超时是 360 秒。Codex 不读插件的超时设置，用它自己的 300 秒。超时时，把参数网格缩小再试。

## 7. 命令行

不经过 agent，也能直接调工具、跑任务和回测：

```bash
houseview tool call portfolio_get
houseview tool call news_query --args '{"symbols":["KO"],"since":"2026-11-01T00:00:00Z","limit":5}'

houseview jobs run rules.eval      # 立即跑一次后台任务并等它结束
houseview jobs run brief           # brief、workflow、event_wake 会用额度

houseview series query yahoo:KO:close_raw --start 2026-11-20
houseview series query yahoo:KO:close_raw --as-of 2026-03-01T00:00:00Z   # 只看当时已公布的数据
```

**回测规则写成 YAML：**

```bash
cat > ko-ma120.yaml <<'EOF'
asset: KO
signal: close("KO") > sma(close("KO"), 120)
entry: signal_true
exit: signal_false
execution: next_open                 # 收盘出信号，第二天开盘成交
costs: {fee_bps: 1, slippage_bps: 5}
period: {start: 2018-01-01, end: 2026-11-30}
benchmark: buy_and_hold
EOF
houseview backtest run --rule ko-ma120.yaml

# 参数扫描：signal 里用 {n} 占位，params 写默认值 {n: 120}
houseview backtest sweep --rule ko-ma-n.yaml --grid '{"n":[20,50,120,200]}' --train-end 2023-12-31
```

- `signal` 能用比较运算、逻辑运算和这些函数：`close`、`open`、`series("序列id")`、`sma`、`ema`、`pct_change`、`rank_pct`、`lag`。
- 每天的信号只用当天收盘前已公布的数据。宏观数据用当时公布的版本。
- 初始资金 10000，满仓，允许小数股。只算价格涨跌，不算股息。
- 结果有收益、年化、最大回撤、夏普、胜率、交易次数、持仓时间占比，以及和一直持有的对比。默认只列最近 5 笔交易和每年年末的资金。
- 工具参数里，日期写 `YYYY-MM-DD`，时刻写 `YYYY-MM-DDTHH:MM:SSZ`（UTC）。

**限定范围的 token：** 只给某个 agent 一部分工具，例如只能看行情和新闻：

```bash
houseview token issue --scopes series,news --ttl 3600
```

把打印出的 token 设成 MCP 服务的环境变量 `HOUSEVIEW_TOKEN`。范围可选 `portfolio`、`series`、`news`、`calendar`、`backtest`。有效期最长一天。

## 8. 数据目录

| 位置                 | 内容                                                       |
| -------------------- | ---------------------------------------------------------- |
| `series/`            | 行情、宏观、新闻、财报日历（SQLite，带可见时间和历史版本） |
| `ledger/`            | 每天的持仓快照和只追加的交易流水                           |
| `mock/scenario.yaml` | 模拟组合的剧本。可以改，改完重新 `mock sync`               |
| `config/`            | 你在对话里设的配置（定时任务、提醒、推送、上限）           |
| `vault/`             | 加密的密码本                                               |
| `state/`             | 后台服务的任务和运行状态                                   |
| `runs/`              | 回测记录和后台运行记录（含花费）                           |
| `logs/`              | 后台服务日志                                               |

整个目录可以直接拷走或备份。想重新开始：停掉后台服务，删掉目录，从第 2 节开始。

## 9. 常见问题

- **`connect EINVAL …houseviewd.sock`：** 数据目录路径太长。换一个短路径。
- **agent 说调不了工具：** 执行 `houseview daemon status`。服务没运行就启动它。agent 说"没被批准"时，是 Claude Code 或 Codex 没批准这次调用，不是服务的问题。
- **插件的 MCP 服务起不来：** 检查 `node --version` 是不是 22 或更高。
- **`mock sync` 说缺最近的收盘价：** 先执行 `series fetch`。周末和节假日也可能遇到。
- **回测报 `grid key not used in signal`：** `--grid` 里的参数名要在 `signal` 里以 `{名字}` 出现。
- **没有 FRED 或 SEC 数据：** 检查 Vault 里有没有 `fred` 或 `sec_user_agent` 条目，有没有授权给对应连接器，Vault 有没有解锁。命令行拉数据时，检查环境变量。
- **没收到简报或提醒：** 检查 Vault 是否解锁、Telegram 是否绑定、这个月是否到了花费上限。在对话里问"最近的后台运行"，能看到每次运行的状态和出错原因。

---

## 开发者

```bash
pnpm test          # TS 测试，不联网
pnpm test:py       # DataEngine 测试
pnpm typecheck
pnpm lint
pnpm test:live     # 联网测试，FRED、SEC 两项要先设环境变量
houseview selfcheck --live   # 用真实的 claude 或 codex 跑一次安全自检，会用额度（上限 0.2 美元）
```

**评测**让真实的 claude 或 codex 在冻结日期的场景里回答固定问题，然后打分。默认带插件跑，`--no-plugin` 是只给工具的对照组。评测用订阅额度，所以每次只跑和改动有关的用例：

```bash
houseview eval list --coverage
houseview eval run --harness claude --cases portfolio-overview --dry-run   # 只列用例和预算，不花钱
houseview eval run --harness claude --cases portfolio-overview --max-total-usd 2
houseview eval show evals/results/<文件>.jsonl
houseview eval compare                                                     # 和上一次比
```

**不装插件，只接 MCP 服务：**

```bash
claude mcp add -s user houseview -- "$PWD/node_modules/.bin/tsx" "$PWD/packages/shim/src/main.ts"
codex mcp add houseview -- "$PWD/node_modules/.bin/tsx" "$PWD/packages/shim/src/main.ts"
```

在仓库目录里执行。数据目录不是默认位置时，在 `--` 前加 `-e HOUSEVIEW_HOME=…`（Codex 用 `--env`）。工具超时：Claude Code 设 `MCP_TOOL_TIMEOUT=360000`，Codex 在 `[mcp_servers.houseview]` 下加 `tool_timeout_sec = 360`。

设计文档和路线图在 [docs/plan.md](docs/plan.md)，架构图在 [docs/architecture.html](docs/architecture.html)。
