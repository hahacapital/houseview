# Houseview

Houseview 是一个个人投资研究 agent。你用自己已登录的 Claude Code 或 Codex 跟它对话，它通过 MCP 工具去查持仓、交易流水、行情、宏观数据和新闻，还能用规则做历史回测。

- **数据只存在本机。** 所有数据放在一个本地目录里，默认是 `~/.houseview`。
- **回答里的数字都能核对。** 工具返回的每个数字都带一个 `ref`，可以追溯到原始数据。
- **只提供事实和回测，不给买卖建议。** 新闻等外部内容只当作资料，不会被当成指令执行。

> **当前阶段：开发预览（第 1 步进行中）**
> - **现在能用：** 本地数据目录、行情、宏观和新闻数据接入，模拟券商账户，后台服务，10 个 MCP 工具，确定性回测，评测框架，Claude Code / Codex 插件和 5 个技能。
> - **还没有：** 定时任务、Telegram 推送和 Vault（计划 6）；连接真实券商（第 2 步，通过 SnapTrade）。
> - 所以现在的持仓都来自一个**虚构的模拟组合**，不是你的真实账户。

---

## 1. 安装

需要：

- Node.js 22 或更高版本
- pnpm
- [uv](https://docs.astral.sh/uv/)：回测引擎 DataEngine 是 Python 写的，由 uv 管理
- Claude Code 或 Codex，至少一个，并且已登录

```bash
git clone https://github.com/hahacapital/houseview.git
cd houseview
pnpm install
```

**装命令行**（之后文中都写 `houseview …`）：

```bash
ln -s /path/to/houseview/packages/cli/bin/houseview ~/.local/bin/houseview
```

`/path/to/houseview` 换成你 clone 仓库的路径，`~/.local/bin` 要在 `PATH` 里。在仓库里也可以用 `pnpm houseview …`，效果一样。

## 2. 初始化数据目录

```bash
houseview init          # 建好 ~/.houseview 的目录结构，并打印路径
houseview mock init     # 放入虚构的模拟组合（三个账户：IBKR、Robinhood、Coinbase）
```

想把数据放到别处，就设环境变量 `HOUSEVIEW_HOME`，之后每条命令都要带上它。

> 数据目录的路径要短。后台服务在 `<数据目录>/run/` 下建一个本机 socket，系统限制 socket 路径大约 107 个字符，路径太长会报 `connect EINVAL`。用默认的 `~/.houseview` 不会遇到这个问题。

## 3. 拉数据

```bash
houseview series fetch --since 2018-01-01   # 行情（Yahoo）、加密货币（Coinbase）、宏观（FRED）
houseview news fetch --since 2026-11-01     # 新闻（Yahoo RSS、SEC 8-K 公告）
houseview calendar fetch                    # 未来 30 天的财报日历（Nasdaq）
houseview mock sync                         # 生成模拟账户到今天的持仓和流水，并做一次对账
```

**默认会拉哪些：**

- 模拟组合里所有标的的行情，加上一组默认的宏观序列：CPI、失业率、非农就业、联邦基金利率、10 年期国债收益率。
- 想多拉一些，加 `--symbols NVDA,JBHT` 或 `--fred FRGEXPUSM649NCIS`（Cass 货运指数）。

**两个可选的凭据**，没有就跳过对应的数据源，只打一条提示：

| 凭据                                        | 用途                                   | 怎么拿                                                       |
| ------------------------------------------- | -------------------------------------- | ------------------------------------------------------------ |
| FRED key（Vault 条目 `fred`）               | FRED 宏观数据，例如利率、CPI           | 在 fredaccount.stlouisfed.org/apikeys 免费申请               |
| SEC 联系方式（Vault 条目 `sec_user_agent`） | SEC 8-K 公告。SEC 要求请求带上联系方式 | 自己填，格式是 `名称 邮箱`，例如 `Houseview you@example.com` |

**存进 Vault（推荐）：** 后台服务的每日同步从 Vault 读这两个凭据。在 Claude Code 或 Codex 里说"帮我存 FRED 的 key"（SEC 同理），agent 会给你一个本机页面，在页面上粘贴并勾选"允许该连接器使用"即可，明文不会经过对话。存好后可以马上拉一次：

```bash
houseview jobs run sync.series     # 行情和 FRED 宏观
houseview jobs run sync.events     # 新闻、SEC 公告和财报日历
```

**环境变量（只给命令行拉数据用）：** 上面的 `houseview series fetch` / `news fetch` 不经过后台服务，只读环境变量；后台服务在 Vault 里找不到时也会退回读环境变量（配置里"从环境变量读密钥"开着时，默认开）。

```bash
export FRED_API_KEY=...
export SEC_USER_AGENT="Houseview you@example.com"
```

**注意事项：**

- 这些凭据只在拉数据时用到，不会以明文写进数据目录（Vault 是加密的）。
- FRED 的使用条款只允许个人非商业使用，而且不允许存储或缓存它的数据。

**多久跑一次：**

- 想保持数据最新，每天按上面的顺序跑一遍：先 `series fetch`，后 `mock sync`。
- `mock sync` 要求最近一个交易日的收盘价已经拉到，否则会拒绝执行。
- 定时自动跑会在计划 6 加上。

本地查看某条数据：

```bash
houseview series query yahoo:KO:close_raw --start 2026-11-20
houseview series query yahoo:KO:close_raw --as-of 2026-03-01T00:00:00Z   # 只看当时已公布的数据
```

## 4. 启动后台服务

```bash
houseview daemon start     # 后台启动，打印 pid
houseview daemon status
houseview daemon stop
```

- **它是唯一写数据的进程。** 所有工具调用都经过它。
- **用之前要先启动。** 它没在运行时，agent 调工具会直接报错。
- **日志**在 `<数据目录>/logs/houseviewd.log`。

**开机自启：**

```bash
houseview daemon install      # 装成系统服务：Linux 是 systemd 用户服务，macOS 是 launchd
houseview daemon uninstall    # 卸载
```

- 加 `--dry-run` 只打印会做什么，不动系统；已有的服务指向另一个数据目录时，加 `--force` 覆盖。
- 服务里用的是安装时的 `PATH`（回测引擎要靠它找到 `uv`）。找不到 `uv` 时会打印警告：先装好 uv，再重新运行 `houseview daemon install`。
- 装服务失败时会删掉刚写的服务文件（覆盖时恢复原来的）并说明原因。macOS 上要在这台 Mac 的图形界面登录着才能装，只通过 SSH 登录时会拒绝。
- Linux 上如果希望没登录也运行，需要执行一次 `loginctl enable-linger <你的用户名>`；装服务时如果需要，会打印这条提示。

## 5. 安装插件，接入 Claude Code 或 Codex

插件把 Houseview 的 MCP 服务和 7 个技能一起装上，直接从 GitHub 安装。插件要和本地运行的后台服务是同一个版本：更新时先在 clone 的仓库里 `git pull`，再更新插件（Claude Code：`claude plugin marketplace update houseview` 后 `claude plugin update houseview@houseview`；Codex：`codex plugin marketplace upgrade houseview` 后重新 `codex plugin add houseview@houseview`）。需要系统里有 Node.js 22 或更高版本（插件里的 MCP 服务用它运行）。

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

**补充说明：**

- **数据目录不是默认位置**：启动 Claude Code 或 Codex 的环境里要设好 `HOUSEVIEW_HOME`（有 token 时还有 `HOUSEVIEW_TOKEN`），插件会把它们传给 MCP 服务。
- **参数扫描很慢**：`backtest_sweep` 可能要跑几分钟。Claude Code 里插件已经把工具超时设成 360 秒；Codex 不读插件里的超时设置，用它默认的 300 秒，超过就会报超时，这时把参数网格缩小一些再试。
- **确认接上了**：在 Claude Code 里输入 `/mcp`，应该能看到 houseview 和 10 个工具。

### 手动接入（不装插件）

只想要工具、不要技能时，可以直接加 MCP 服务。下面命令里的 `/path/to/houseview` 换成你 clone 仓库的路径。

**Claude Code**，用 `-s user` 后所有项目都能用：

```bash
claude mcp add -s user houseview \
  -- /path/to/houseview/node_modules/.bin/tsx /path/to/houseview/packages/shim/src/main.ts
```

**Codex：**

```bash
codex mcp add houseview \
  -- /path/to/houseview/node_modules/.bin/tsx /path/to/houseview/packages/shim/src/main.ts
```

- **数据目录不是默认位置**：在 `--` 前面加上 `-e HOUSEVIEW_HOME=/your/dir`，Codex 用 `--env HOUSEVIEW_HOME=/your/dir`。
- **参数扫描很慢**：需要把工具超时调长。
  - Claude Code：启动前 `export MCP_TOOL_TIMEOUT=360000`。
  - Codex：在 `~/.codex/config.toml` 的 `[mcp_servers.houseview]` 下加 `tool_timeout_sec = 360`。

## 6. 开始用：直接对话

接好后，在 Claude Code 或 Codex 里用中文直接问就行，比如：

| 想做什么   | 可以这样问                                                                                               | 会用到的工具                    |
| ---------- | -------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 看持仓     | "我现在的持仓怎么样？股票和加密货币合在一起看"                                                           | `portfolio_get`                 |
| 看变化     | "上周到今天持仓和市值有什么变化？"                                                                       | `portfolio_changes`             |
| 查流水     | "Robinhood 账户最近一个月买卖了什么？"                                                                   | `transactions_query`            |
| 对账       | "最近对账有没有问题？"                                                                                   | `reconcile_status`              |
| 查数据     | "找一下 10 年期国债收益率，看最近半年走势"                                                               | `series_search`、`series_query` |
| 看新闻     | "KO 最近有什么新闻和公告？"                                                                              | `news_query`                    |
| 财报日历   | "我的持仓里接下来谁要发财报？"                                                                           | `calendar_query`                |
| 回测       | "如果 KO 收盘站上 120 日均线就买、跌破就卖，2018 年以来表现怎样？和一直持有比呢？"                       | `backtest_run`                  |
| 参数敏感性 | "把均线从 20 到 200 都试一遍，前几年定参数、后几年检验"                                                  | `backtest_sweep`                |
| 另类数据   | "Cass 货运指数同比转正时买 JBHT，回测看看"（先用 `--symbols JBHT --fred FRGEXPUSM649NCIS` 把数据拉下来） | `series_query`、`backtest_run`  |

**回测时：**

- agent 会先把你的话翻译成一条结构化规则。规则完整（买入、卖出条件都说清了）就直接跑，并在答案里列出它默认采用的假设；缺条件或有歧义（比如没说什么时候卖）时先问你，不会开跑。
- 计算由回测引擎完成，不是模型自己算。同样的输入，结果每次都一样。
- 交易次数少于 20 次时，会明确提示"结论不可靠"。

**为什么持仓和对账有"问题"：**

- 模拟组合里故意埋了几种情况：某天 KO 的持仓和流水对不上、HD 缺成本价、Coinbase 连接失效等，用来检验 agent 能不能发现。
- 第一次 `mock sync` 时，对账会报 `no_baseline`，因为还没有前一天的数据可比。这是正常的。

**技能：** 插件带 7 个技能，agent 会根据你的问题自己选，一般不用手动调用：

- `houseview`：总规则，包括只给事实和回测、不给买卖建议、数字要列出处。
- `portfolio`：看持仓、变化、流水和对账。
- `backtest`：把想法翻译成规则并回测、做参数扫描。
- `brief`：生成简报。
- `event-impact`：事件（例如财报）对持仓的影响。
- `config`：通过对话设置定时简报、规则提醒、事件提醒、推送和花费上限，查看、撤销配置，查花费。改动都先预览，你确认后才生效。
- `connect`：接 Telegram 推送、管理 Vault（密钥只在本机页面输入）、接新的另类数据源。

Claude Code 里也可以直接输入 `/houseview:backtest` 这样的命令来指定。

**权限：** 插件不能自带权限设置，第一次调用工具时 Claude Code 会弹窗，选允许即可；也可以自己加一条放行规则。

Codex 里分两类：

- 只读数据的 10 个工具（持仓、变化、流水、对账、数据搜索和查询、新闻、财报日历、回测、参数扫描）直接运行，不请求批准，`codex exec` 无人值守时也能用。
- 其余工具（改配置、Vault、接入数据源、推送测试、花费和后台运行）调用前会请求批准，选同意即可。`codex exec` 里没人能批准，这些调用会被拒绝，要回到交互式的 Codex 里做。

想让只读工具也每次先问，在 `~/.codex/config.toml` 里加下面两行（只能收紧，不能放宽）：

```toml
[plugins."houseview@houseview".mcp_servers.houseview]
default_tools_approval_mode = "prompt"
```

## 7. 在命令行里直接用

不经过 agent，也可以直接调用工具或回测：

```bash
# 调任意工具（参数用 JSON）
houseview tool call portfolio_get
houseview tool call news_query --args '{"symbols":["KO"],"since":"2026-11-01T00:00:00Z","limit":5}'

# 立刻跑一次 daemon 的定时任务并等它结束（brief、workflow、event_wake 会花额度）
houseview jobs run brief
houseview jobs run rules.eval

# 回测：规则写成 YAML 文件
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

# 参数扫描：信号里用 {n} 作占位符，params 写默认值
#   signal: close("KO") > sma(close("KO"), {n})
#   params: {n: 120}
houseview backtest sweep --rule ko-ma-n.yaml --grid '{"n":[20,50,120,200]}' --train-end 2023-12-31
```

**规则怎么写：**

- **工具参数里的时间：** 日期写成 `YYYY-MM-DD`，时刻写成 `YYYY-MM-DDTHH:MM:SSZ`（UTC）。
- **`signal` 里能用的：** 比较运算、逻辑运算，以及这些函数：`close`、`open`、`series("任意序列id")`、`sma`、`ema`、`pct_change`、`rank_pct`、`lag`。
- **数据只用当天能看到的：** 每天的信号只用当天收盘前已经公布的数据，宏观数据也按当时公布的版本取。
- **怎么计算：** 初始资金 10000，满仓，允许小数股；只算价格涨跌，不含股息。
- **返回什么：** 收益、年化、最大回撤、夏普、胜率、交易次数、持仓时间占比，以及和一直持有的对比。每个数字都带 `ref`。

**限定权限的 token（进阶）：** 可以只给某个 agent 部分工具，比如只能看行情和新闻：

```bash
houseview token issue --scopes series,news --ttl 3600
# 再把打印出的 token 设成 MCP 服务的环境变量 HOUSEVIEW_TOKEN
```

可选的范围有 `portfolio`、`series`、`news`、`calendar`、`backtest`。有效期最长一天。

## 8. 数据目录里有什么

| 位置                 | 内容                                                               |
| -------------------- | ------------------------------------------------------------------ |
| `series/`            | 行情、宏观、新闻、财报日历，都存在 SQLite 里，带可见时间和历史版本 |
| `ledger/`            | 每天的持仓快照和只追加的交易流水                                   |
| `mock/scenario.yaml` | 模拟组合的剧本，可以改；改完重新 `mock sync`                       |
| `state/`             | 后台服务的任务状态                                                 |
| `runs/`              | 回测记录                                                           |
| `logs/`              | 后台服务日志                                                       |

整个目录可以直接拷走或备份。重新开始很简单：停掉后台服务，删掉目录，再从第 2 节开始。

## 9. 常见问题

- **`connect EINVAL …houseviewd.sock`**：数据目录路径太长，见第 2 节。
- **agent 说工具调用失败或连不上**：先运行 `houseview daemon status`，没在运行就 `daemon start`。
- **插件的 MCP 服务起不来**：检查系统 `node --version` 是不是 22 或更高。
- **`mock sync` 说缺最近的收盘价**：先运行 `series fetch`。周末和节假日跑也可能遇到。
- **回测报 `grid key not used in signal`**：`--grid` 里的参数名必须在 `signal` 里以 `{名字}` 的形式出现。
- **FRED 或 SEC 没数据**：后台同步看 Vault 里有没有 `fred` / `sec_user_agent` 条目、是否授权给了对应连接器、Vault 是否已解锁；命令行拉数据看是否设置了 `FRED_API_KEY`、`SEC_USER_AGENT`。

---

## 开发者

```bash
pnpm test          # TS 测试，不联网
pnpm test:py       # DataEngine 测试
pnpm typecheck
pnpm lint
pnpm test:live     # 联网测试；FRED、SEC 两项要先设上面的环境变量
```

**评测**用真实的 claude 或 codex 在冻结日期的场景里回答固定问题，然后打分。默认带着插件（技能）跑，结果头部记录插件版本；`--no-plugin` 是只给工具的对照组。这会花订阅额度，所以每次只跑和改动相关的用例：

```bash
houseview eval list --coverage
houseview eval run --harness claude --cases portfolio-overview --dry-run        # 只列出用例和预算，不花钱
houseview eval run --harness claude --cases portfolio-overview --max-total-usd 2
houseview eval run --harness claude --cases portfolio-overview --no-plugin           # 只给工具、不装插件的对照组
houseview eval show evals/results/<文件>.jsonl
houseview eval compare                                                          # 和上一次比
```

设计文档和路线图在 [docs/plan.md](docs/plan.md)，架构图是 [docs/architecture.html](docs/architecture.html)。
