# Houseview 第 1 步 · 计划 3：DataEngine 和回测 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Python 子进程 DataEngine 跑单标的回测、参数扫描和信号求值，每一天只用当时能看到的数据。daemon 把它包成 `backtest_run` 和 `backtest_sweep` 两个工具，结果里的每个数字都能复核。

**Architecture:**
- **DataEngine**：`dataengine/` 下的 Python 包 `houseview_dataengine`，用 uv 管理，跑在 stdin/stdout 上，协议是按行分隔的 JSON-RPC。它只读打开 `series.sqlite`，不联网、不写任何文件。
- **信号表达式**：自己写解析器，生成 AST，不用 `eval`。
- **逐日求值**：每个信号日 d 都按 `asof(d)` 取当时能看到的数据，包括修订后的 vintage、发布延迟和已发生的拆股。
- **回测引擎**：只做单标的全仓进出。收盘出信号，第二天开盘成交；计入手续费和滑点；持仓遇到拆股时股数按比例调整。
- **TS 一侧**：常驻进程里的监护器负责启动、复用、重启 DataEngine。工具层校验规则，把结果写成运行记录，给数字加上 `bt` 类型的 ref。

**Tech Stack:**
- Python 3.13（uv 管理），pandas `3.1.2` 和 numpy `2.5.5` 写死版本，pytest，ruff；
- TS 一侧沿用计划 1 和 2 的技术栈。

**Spec:** `docs/plan.md`。主要看这几节：回测（第 1 到 7 条，第 8 条是规则提醒，只用到 `signals_eval`）、架构里的 DataEngine 段落、数据目录、MCP 工具（回测组）、出处核对。

**范围：**
- 本计划做 `backtest_run`、`backtest_sweep`、`signals_eval`（给计划 6 的规则提醒用）。
- `event_study` 和 `portfolio_stats` 放到第一次需要它们的计划里，即计划 5 和计划 6。
- 正式安装（把 uv 和依赖装进 `$HOUSEVIEW_HOME/runtime/`）放在计划 6 的 `daemon install`。本计划在开发环境里直接用仓库里的 `dataengine/`。
- 用户上传 CSV 作为序列：这条路径属于计划 6 的连接器沙箱，本计划只读 `series.sqlite`。

## Global Constraints

- 计划 1 和 2 的约束继续有效：
  - 时间戳统一用 `YYYY-MM-DDTHH:MM:SSZ`，日期用 `YYYY-MM-DD`；
  - 单元测试不联网；
  - 测试和开发不碰真实的 `~/.houseview`；
  - 工具结果里的每个数字都写成 `{value, ref}`；
  - 常驻进程是唯一写入方。
- DataEngine 用 `sqlite3.connect("file:<path>?mode=ro", uri=True)` 打开数据库，只读，不联网，不读写其他文件，日志只写 stderr。stdout 只用来输出 JSON-RPC 响应。
- **"当时能看到什么"的定义不重复实现**：
  - 单一时刻的查询用 `dataengine/sql/as_of.sql`；
  - 取全部 vintage 的原始行用新增的 `dataengine/sql/pit_rows.sql`；
  - 表结构移到 `dataengine/sql/schema_series.sql` 和 `schema_events.sql`，TS 和 Python 共用；
  - Python 把原始行切成"某一时刻的视图"时，必须和 `as_of.sql` 在 `as_of.json` 的全部用例上结果一致。
- **结果要能逐位复现**：
  - 同一个输入（规则、参数、数据库内容、`as_of`）两次运行的 JSON 输出逐字节相同，进程重启后也一样；
  - 不用随机数，排序都是稳定排序；
  - 浮点数用 Python 的 `json.dumps` 默认格式输出，NaN 一律输出为 `null`。
- **规则的结构**，按 spec 第 3 条：

  ```yaml
  asset: NVDA                     # 股票或 ETF 走 yahoo:<SYM>:*；加密货币（BTC、ETH 或者场景里的加密标的）走 coinbase:<SYM>-USD:*
  signal: 'close("NVDA") > sma(close("NVDA"), {n})'
  entry: signal_true
  exit: signal_false
  execution: next_open
  costs: {fee_bps: 1, slippage_bps: 5}
  period: {start: 2018-01-01, end: 2026-11-28}
  benchmark: buy_and_hold
  params: {n: 120}                # 可选，替换表达式里的 {name}
  ```

  - v1 中 `entry`、`exit`、`execution`、`benchmark` 都只有上面这一个取值。
  - `fee_bps` 和 `slippage_bps` 的取值范围是 0 到 100，默认分别是 1 和 5。
  - `signal` 最多 500 个字符。
- **表达式语言**：
  - 数字字面量、`{param}` 占位符；
  - `+ - * /`、一元负号、比较运算 `> >= < <= == !=`、逻辑运算 `and or not`、括号；
  - 白名单函数：`close(sym)`、`open(sym)`、`series(id)`、`sma(x,n)`、`ema(x,n)`、`pct_change(x,n)`、`rank_pct(x,n)`、`lag(x,n)`；
  - `n` 是整数字面量或者参数，范围 1 到 2520；
  - 窗口函数（后五个）的参数 `x` 只能是取数函数，或者另一个窗口函数，不能是算术表达式；
  - 其他写法一律报解析错误，错误信息带字符位置。
- **逐日求值的语义**：
  - **信号日**：标的自己的交易日，也就是标的有收盘价的日期。
  - **`asof(d)`**：股票是 `d` 当天美东 16:00 对应的 UTC 时刻；加密货币是 `d+1` 日 00:00:00Z。
  - **取数函数在 d 的取值**：只看 `available_at <= asof(d)` 的行，每个 obs_date 取那一刻最新的 vintage，再取最后一个 obs_date 的值。没有可用的行时取值为 NaN。
  - **窗口函数按参数自己的观测序列计数**：`sma(series("CPI"),12)` 是最近 12 期，不是 12 个交易日。每天都用当时能看到的那份序列来算。
  - **拆股**：`close` 和 `open` 在 d 的取值是按 d 当时已知的拆股复权后的价格，也就是 `raw_t ÷ Π(t 之后、不晚于 d 的拆股比例)`（比例按 numerator/denominator 存，1 拆 4 记为 4）。拆股事件在除权日开盘时可见。
  - **函数定义**：
    - `sma`：最近 n 期的算术平均；
    - `ema`：pandas `ewm(span=n, adjust=False, min_periods=n).mean()`；
    - `pct_change(x,n)`：`x_t / x_{t-n} - 1`；
    - `rank_pct(x,n)`：`rolling(n).rank(method="average", pct=True)` 的最后一个值；
    - `lag(x,n)`：往前数 n 期的值。

    观测不足 n 期时取值为 NaN。
  - **NaN 的处理**：比较运算中只要有一边是 NaN，结果就是 false；逻辑运算把 NaN 当 false。
- **成交和记账**：
  - 初始资金 10000，全仓进出，允许小数股。
  - 信号在 d 由 false 变 true，就在下一个交易日开盘买入；由 true 变 false，就在下一个交易日开盘卖出。
  - 成交价：买入为 `open_raw × (1 + slippage_bps/1e4)`，卖出为 `open_raw × (1 - slippage_bps/1e4)`。
  - 手续费为成交金额乘以 `fee_bps/1e4`，买卖各收一次。
  - 持仓期间遇到拆股，在除权日开盘前把股数乘以拆股比例。
  - 现金不计利息；股息不计入，属于价格收益口径，和 TradingView 的默认设置一致。
  - 最后一天还持仓时，按最后收盘价估值，不扣卖出费用，记为"未平仓"。
  - 如果下一个交易日已经超出 `period.end`，就不再成交。
- **基准（一直持有）**：在第一个信号日之后的第一个开盘价买入，扣一次买入成本，一直持有到 `period.end` 的收盘。
- **指标**：
  - 资金曲线取每个交易日收盘时的资金。
  - `total_return` 为期末资金除以期初资金减 1。
  - `cagr = (E_end/E_start)^(365.25/日历天数) - 1`。
  - `max_drawdown`：用收盘资金计算，结果为负数。
  - `sharpe = mean(日收益)/std(日收益, ddof=1) × sqrt(A)`。无风险利率取 0。股票的 A 为 252，加密货币为 365。
  - `win_rate`：已平仓交易中扣除成本后赚钱的笔数，除以已平仓交易笔数。
  - `trades`：已平仓交易笔数，未平仓的单独列出。
  - `exposure`：收盘时持仓的天数除以总交易日数。
  - 基准也算同一套指标。
- **警告**，文案固定：
  - 已平仓交易少于 20 笔时：`样本太少：只有 N 笔交易，结论不可靠`；
  - 信号用到有修订的序列时：`序列 X 有修订，已按每天当时能看到的版本计算`；
  - 某个取数函数在区间开头缺数据时，把能开始求值的第一天写进 `warmup_end`。
- **数据说明**：对规则用到的每条序列，列出以下内容：
  - id、来源；
  - 区间内第一个和最后一个 obs_date；
  - 发布延迟（取 meta 里的 `releaseLag`，没有就是 null）；
  - 是否有修订（是否有 obs_date 对应多个 vintage）；
  - `connectorHash`。
- **工具的结果和出处**：
  - 完整结果（含完整资金曲线）原子写入 `runs/backtests/<runId>.json`。文件只写一次，以后不覆盖。
  - `runId` 是 `sha256(规范化 JSON {rule, params, asOf, kind})` 的前 16 位十六进制。
  - 工具返回的内容：全部指标、基准指标、最多 200 笔交易（超过时 `truncated: true`）、按月末抽样的资金曲线、警告、数据说明、`runId`。
  - 数字都写成 `{value, ref}`，ref 是 `bt:<runId>:<JSON 指针>`，`resolveRef` 从运行记录里按指针取值。
- 新增工具分组 `backtest`，主 agent 默认拥有。
- DataEngine 挂了或者超时（默认 120 秒），回测类工具返回 `-32003`，message 为 `"DataEngine 不可用：<原因>"`，原因里不带路径以外的细节。daemon 照常运行，监护器按退避策略自动重启 DataEngine。

## Review Focus

1. **前视**：
   - 修订过的宏观序列，d 当天只能用到当时已经发布的 vintage；
   - 拆股在除权日之前不能影响信号；
   - 信号在 d 收盘产生，成交在 d 的下一个交易日开盘，绝不在 d 当天成交。

   测试放在 Task 4、5、6。
2. **跨拆股的指标和持仓**：
   - 跨过 1 拆 4 的 `sma(close,120)` 应该等于复权后的均线，不出现假的穿越；
   - 持仓中遇到拆股，资金曲线连续，股数乘以比例。

   测试放在 Task 4、5、6。
3. **数据缺失和热身期**：
   - 序列开头不够 n 期、标的某天缺价格、序列里根本没有某个 id，都不能崩溃；
   - 前两种情况信号为 false，并标明 `warmup_end`；
   - 未知 id 返回 `-32602`，并写明是哪个 id。

   测试放在 Task 5、6。
4. **逐位复现**：
   - 同一请求连续跑两次、重启进程后再跑一次，三份 JSON 逐字节相同；
   - 参数网格的顺序固定，排名并列时按网格顺序取第一个。

   测试放在 Task 6、7。
5. **DataEngine 崩溃或卡死**：
   - 工具返回 `-32003`，daemon 不受影响；
   - 下一次调用时进程已被重启，能正常返回；
   - 卡死的请求在超时后被杀掉，并且不影响后续请求。

   测试放在 Task 8、9。

---

## File Structure

```
dataengine/
  pyproject.toml · uv.lock · .python-version(3.13)   依赖：pandas==3.1.2 numpy==2.5.5；dev：pytest ruff
  sql/schema_series.sql · schema_events.sql           从 TS 里搬出来的表结构，两边共用
  sql/pit_rows.sql                                     取指定 id 在 as_of 之前的所有行，包括全部 vintage
  src/houseview_dataengine/
    __main__.py   rpc.py        入口和 JSON-RPC 循环：ping、backtest_run、backtest_sweep、signals_eval
    db.py                       只读连接，执行共用的 SQL
    pit.py                      时刻视图、交易日历、asof(d)、拆股系数
    expr.py                     词法、语法分析，生成 AST，展开参数
    evaluate.py                 逐日求值
    backtest.py · metrics.py · sweep.py
  tests/                        pytest，用例数据库在测试里用 schema_*.sql 现建
.gitignore                      加上 dataengine/.venv/、__pycache__/
packages/protocol/src/backtest.ts      zBacktestRule、zSweepArgs、zBacktestResult（DataEngine 的返回结构）
packages/protocol/src/{tools,scopes,refs}.ts  新增工具、backtest 分组、bt 类型的 ref
packages/core/src/dataengine/supervisor.ts    启动、复用、按 id 对应请求和响应、超时、退避重启
packages/core/src/tools/backtest.ts           backtest_run、backtest_sweep：校验、调用 DataEngine、写运行记录、加 ref
packages/cli/src/main.ts                       backtest run|sweep --rule <yaml>（经由 daemon 调用）
```

---

### Task 1: 表结构移到 `dataengine/sql`，TS 改为读取文件

**Files:**
- Create: `dataengine/sql/schema_series.sql`、`dataengine/sql/schema_events.sql`
- Modify: `packages/core/src/store/series.ts`、`packages/core/src/store/events.ts`
- Test: 现有测试全部通过；`series-store.test.ts` 新增一条用例

**Interfaces:**
- Produces:
  - `schema_series.sql` 是 `series` 和 `observations` 两张表加索引的 DDL，内容和现在 `series.ts` 里的 `SCHEMA` 一字不差；
  - `schema_events.sql` 是 `news`、`news_symbols`、`calendar` 三张表加索引，即现在 `events.ts` 里的 `SCHEMA`；
  - 旧库迁移的代码（`calendar_v2` 那段）留在 TS 里，不进共用文件；
  - 两个 store 都用 `findSql("schema_*.sql")` 读取后执行。

- [ ] **Step 1: 写失败的测试**：`series-store.test.ts` 读 `schema_series.sql`，在空库里执行，再用 `SqliteSeriesStore` 打开同一个库并写入，行为不变。
- [ ] **Step 2:** 运行测试，确认失败（文件不存在）。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** `pnpm test && pnpm typecheck && pnpm lint` 全绿。
- [ ] **Step 5:** `git commit -m "refactor: move series and event table DDL into shared dataengine/sql"`

### Task 2: Python 骨架、JSON-RPC 循环和一致性测试

**Files:**
- Create: `dataengine/pyproject.toml`、`.python-version`、`uv.lock`、`src/houseview_dataengine/{__init__,__main__,rpc,db,pit}.py`、`sql/pit_rows.sql`、`tests/{conftest,test_rpc,test_conformance}.py`
- Modify: `.gitignore`；根目录 `package.json` 加脚本 `"test:py": "uv run --project dataengine --frozen pytest dataengine/tests -q"`

**Interfaces:**
- Produces:
  - 启动方式：`python -m houseview_dataengine --db <path>`。启动后每行读取一个 JSON-RPC 请求，按顺序处理，每个请求输出一行响应。stdin 关闭时退出码 0。
  - 方法 `ping`：返回 `{"version": <包版本>, "pandas": "3.1.2", "numpy": "2.5.5"}`。
  - 错误码：`-32700`、`-32600`、`-32601`、`-32602`（参数或规则错误）、`-32603`（内部错误，message 不带堆栈）。
  - 单行上限 1 MiB。
  - `db.open_ro(path) -> sqlite3.Connection`；`db.sql(name) -> str`，读取 `dataengine/sql/<name>`，找文件的方式和 TS 的 `findSql` 一样向上逐级找。
  - `pit_rows.sql` 的命名参数为 `:ids`（JSON 数组）和 `:as_of`。返回 `series_id, obs_date, value, available_at, vintage, fetched_at`，按 `series_id, obs_date, available_at, fetched_at` 排序。
  - `pit.view_at(rows, instant) -> dict[str, list[tuple[obs_date, value]]]`：对每个 obs_date 取 `available_at <= instant` 里最新的一条，同一时刻取 `fetched_at` 最大的。

- [ ] **Step 1: 写失败的测试**
  - `test_rpc.py` 用子进程启动服务，发 `ping` 得到版本号；发半行 JSON 得到 `-32700`；发未知方法得到 `-32601`；关闭 stdin 后进程以 0 退出。
  - `test_conformance.py`：
    - 对 `dataengine/tests/conformance/as_of.json` 的每条用例，用 `schema_series.sql` 现建库，执行 `as_of.sql`，结果和用例的期望一致；
    - 同一批行用 `pit_rows.sql` 取出，交给 `view_at` 处理，结果也一致；
    - `news_as_of.json` 和 `calendar_as_of.json` 用 `schema_events.sql` 加各自的 SQL 跑，和期望一致。
- [ ] **Step 2:** `uv run --project dataengine pytest dataengine/tests -q`，确认失败。
- [ ] **Step 3:** 实现。用 `uv init --lib` 建项目，`uv add pandas==3.1.2 numpy==2.5.5`，`uv add --dev pytest ruff`，最后提交 `uv.lock`。
- [ ] **Step 4:** `pnpm test:py` 通过；`uv run --project dataengine ruff check dataengine` 干净；`pnpm test` 仍然全绿。
- [ ] **Step 5:** `git commit -m "feat(dataengine): python package, json-rpc loop, shared-sql conformance"`

### Task 3: 表达式解析器

**Files:**
- Create: `dataengine/src/houseview_dataengine/expr.py`、`tests/test_expr.py`

**Interfaces:**
- Produces:
  - `parse(text: str, params: dict[str, float]) -> Node`，出错时抛 `ExprError(message, pos)`。
  - 节点类型都是 frozen dataclass：`Num(value)`、`Source(fn: "close"|"open"|"series", arg: str)`、`Window(fn, x: Source|Window, n: int)`、`Unary(op, x)`、`Binary(op, a, b)`。
  - 优先级从低到高：`or`、`and`、`not`、比较运算、`+ -`、`* /`、一元负号。
  - 字符串参数支持单引号和双引号。
  - `{name}` 在解析时展开：缺少这个参数、窗口参数不是整数、取值不在 1 到 2520 之间，都报错。
  - `sources(node) -> list[Source]`：按出现顺序去重。

- [ ] **Step 1: 写失败的测试**
  - spec 里的两个例子都能解析成预期的 AST；
  - `not a > 1 and b < 2` 的优先级正确；
  - 以下输入报错，并且错误里有正确的字符位置：
    - `__import__("os")`
    - `sma(close("A") + 1, 5)`（窗口函数的参数是算术表达式）
    - `sma(close("A"), 2.5)`
    - `{x}` 缺少参数
    - `close(A)`（参数没加引号）
    - 501 个字符的输入
  - `sources()` 去重并保持出现顺序。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 用手写的递归下降解析器实现，不用 `eval`、`ast` 模块和第三方解析库。
- [ ] **Step 4:** 测试通过，ruff 干净。
- [ ] **Step 5:** `git commit -m "feat(dataengine): signal expression parser"`

### Task 4: 时刻数据层：交易日历、asof(d)、拆股复权

**Files:**
- Modify: `dataengine/src/houseview_dataengine/pit.py`
- Test: `tests/test_pit.py`

**Interfaces:**
- Produces:
  - `asset_kind(sym, db) -> "equity"|"crypto"`：库里存在 `coinbase:<SYM>-USD:close` 就是加密货币，存在 `yahoo:<SYM>:close_raw` 就是股票，都没有就抛 `UnknownSource`。
  - `source_ids(fn, arg, kind)`，映射关系：
    - `close` 和 `open` 对股票映射到 `yahoo:<SYM>:close_raw` 和 `open_raw`，外加 `yahoo:<SYM>:split`；对加密货币映射到 `coinbase:<SYM>-USD:close` 和 `open`；
    - `series` 直接用 id 本身。
  - `trading_days(asset, start, end, rows) -> list[date]`：标的的收盘价行里，`obs_date` 落在区间内的日期。
  - `asof(d, kind) -> str`：股票用美东 16:00（用 `zoneinfo` 处理夏令时），加密货币用 `d+1` 日 00:00:00Z。
  - `class PitSource`，由某个取数函数的全部原始行构造，提供以下内容：
    - `.revised: bool`；
    - `.change_points: list[str]`，即所有不同的 `available_at`，排好序；
    - `.observations_at(instant) -> pandas.Series`：索引是 obs_date，值是那一刻的视图；对价格类序列，已经按当时已知的拆股复权，也就是 `raw_t ÷ Π(t < 除权日 <= instant 对应日期 的拆股比例)`。
  - `split_factor_between(t, d)`：给 Task 6 的持仓股数调整用。

- [ ] **Step 1: 写失败的测试**。在测试里用 `schema_series.sql` 建小库，构造三种情况：
  - 一条修订过的月度序列，有两个 vintage；
  - 一只股票：第 6 天 1 拆 4，拆股记录的 `available_at` 是除权日美东 09:30；
  - 一个加密货币标的。

  断言：
  - `observations_at(第 5 天的 asof)` 的价格没有复权；`observations_at(第 6 天的 asof)` 里，第 1 到 5 天的价格都已经除以 4；
  - 修订前后两个时刻的视图分别给出旧值和新值；
  - 2026-03-08（夏令时开始）前后的 `asof` 分别是 `21:00Z` 和 `20:00Z`；
  - 加密货币的 `asof` 是第二天 00:00Z；
  - 未知标的抛 `UnknownSource`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat(dataengine): point-in-time sources, calendars and split adjustment"`

### Task 5: 逐日求值器

**Files:**
- Create: `dataengine/src/houseview_dataengine/evaluate.py`、`tests/test_evaluate.py`

**Interfaces:**
- Consumes: Task 3 的 `Node`、`sources`；Task 4 的 `PitSource`、`asof`。
- Produces: `evaluate(node, sources: dict[Source, PitSource], days: list[date], kind) -> EvalResult`。
  - `EvalResult.signal: list[bool]`，和 `days` 一一对应。
  - `EvalResult.values: dict[str, list[float|None]]`，记录每个顶层比较运算两边的取值，供 `signals_eval` 展示。
  - `EvalResult.warmup_end: date|None`，是第一个所有取数函数都有值的日子。
- **算法**（必须满足的语义见 Global Constraints，这里只给要点）：
  - 对每个 Source/Window 子树，只在 `asof(d)` 跨过 `change_points` 时，用 `observations_at` 重新计算窗口结果，再取最后一个 obs 的值；两次重算之间沿用上一次的值。
  - 未修订的、非价格类的序列可以走快速路径：用完整序列算一次，结果和逐日重算一致。测试里两种算法要互相对照。
  - 算术、比较、逻辑运算在 days 网格上逐日计算，NaN 规则见 Global Constraints。

- [ ] **Step 1: 写失败的测试**。用 Task 4 的小库，期望值全部手工算出、写死在测试里：
  - `sma(close("S"), 3)` 在拆股前、跨拆股、拆股后各一天的取值；跨拆股时没有因为价格跳变出现穿越。
  - 修订过的序列 `series("M") > 2.1`：在修订发布前一天信号为 false，修订发布当天为 true，或者相反，按你构造的数据来。
  - 窗口不足时取值为 NaN，信号为 false，`warmup_end` 正确。
  - `ema`、`pct_change`、`rank_pct`、`lag` 各有一个手算用例。
  - 月度序列上的 `sma(series("M"), 2)` 按观测期数计算，不是按交易日计算。
  - 快速路径和逐日重算的结果在一条 300 天的随机游走序列上完全相等。随机游走用固定种子生成，并且只在测试里生成。
  - 某个交易日缺少标的价格时，那天的 `close` 沿用最近一个可见值，见 Global Constraints。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat(dataengine): point-in-time signal evaluator"`

### Task 6: 回测引擎和指标

**Files:**
- Create: `dataengine/src/houseview_dataengine/{backtest,metrics}.py`、`tests/{test_backtest,test_metrics}.py`
- Modify: `rpc.py`，加方法 `backtest_run`

**Interfaces:**
- Consumes: Task 5 的 `evaluate`。
- Produces:
  - `run_backtest(conn, rule: dict, as_of: str) -> dict`。
  - RPC 方法 `backtest_run`，参数为 `{rule, as_of}`。数据库里只用 `available_at <= as_of` 的行，`period.end` 不得晚于 `as_of` 对应的日期。
  - 返回结果：

    ```
    {asset, kind, period, days, warmup_end,
     metrics: {total_return, cagr, max_drawdown, sharpe, win_rate, trades, exposure},
     benchmark: {同一套指标},
     trades: [{entry_date, entry_price, exit_date|null, exit_price|null, shares, pnl, return, open: bool}],
     equity: [{date, value}], benchmark_equity: [{date, value}],
     warnings: [str], data: [{id, source, first_obs, last_obs, release_lag, revised, connector_hash}]}
    ```

    - `pnl` 和 `return` 都是扣除成本之后的数；
    - 未平仓交易的 `exit_*` 为 null，`open` 为 true。
  - 规则字段和取值都按 Global Constraints 校验，不合法的返回 `-32602`。

- [ ] **Step 1: 写失败的测试**
  - **手算的黄金用例**：一只 10 个交易日的股票，开盘价和收盘价全部写死；信号在第 2 天变真、第 6 天变假，第 8 天再变真并持有到期末；`fee_bps` 为 10，`slippage_bps` 为 10。逐项断言：
    - 两笔交易的成交日期和成交价，第一笔在第 3 天和第 7 天开盘成交；
    - 股数、每笔扣费后的盈亏；
    - 每天的资金、`total_return`、`max_drawdown`、`exposure`；
    - `win_rate` 只算已平仓的那 1 笔；
    - 未平仓的那笔 `open: true`。
  - **持仓中拆股**：同一份数据，在持仓期间的第 5 天 1 拆 4。股数乘以 4，第 4 到第 5 天的资金曲线没有跳变。
  - **前视**：把第 2 天的信号改成只在第 3 天收盘才看得到（修订序列），成交日随之推迟。
  - **成交日超出期末**：信号在 `period.end` 当天变真时，不产生交易。
  - **基准**：买入时点和成本正确。
  - **警告**：交易少于 20 笔时 `warnings` 包含固定文案；用到修订过的序列时也有对应文案。
  - **复现**：同一请求跑两次，`json.dumps(result)` 逐字节相同。
  - **未知序列**：返回 `-32602`，message 里包含该 id。
  - **sharpe 和 cagr**：用一段固定资金曲线，和按公式手算的结果对比，容差 1e-12。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过，ruff 干净。
- [ ] **Step 5:** `git commit -m "feat(dataengine): single-asset backtest engine and metrics"`

### Task 7: 参数扫描和信号求值

**Files:**
- Create: `dataengine/src/houseview_dataengine/sweep.py`、`tests/{test_sweep,test_signals}.py`
- Modify: `rpc.py`，加方法 `backtest_sweep` 和 `signals_eval`

**Interfaces:**
- Produces:
  - **`backtest_sweep {rule, grid, split: {train_end}, as_of}`**
    - `grid` 是 `{param: [numbers]}`，展开后最多 200 组。展开顺序：参数名按字典序，各自的取值按给定顺序，做笛卡尔积。
    - 训练段是 `[start, train_end]`，检验段是 `(train_end, end]`，两段各自从 10000 起算。检验段开始前的历史仍然可以用来计算窗口指标。
    - 在训练段上按 `sharpe` 选出最优组合；`sharpe` 为 NaN 的视为最差；并列时取网格顺序中靠前的那组。
    - 返回：

      ```
      {rows: [{params, train: metrics, test: metrics}], best: index,
       sensitivity: {test_sharpe_same_sign_fraction}, warnings}
      ```

      - `test_sharpe_same_sign_fraction` 是检验段 sharpe 和最优组合同号的组合所占比例。
      - 最优组合检验段的交易少于 20 笔时，加上样本太少的警告。
  - **`signals_eval {asset, signal, params?, as_of}`**
    - 返回 `{date, value, previous: {date, value}|null, parts}`。
    - `date` 是 `asof(date) <= as_of` 的最后一个交易日，`parts` 来自 `EvalResult.values`。
    - 回测和信号求值共用 Task 5 的求值器。

- [ ] **Step 1: 写失败的测试**
  - 3×2 的网格：展开顺序正确；最优组合的选择正确，包括构造出来的并列情况；
  - 训练段和检验段的指标，分别和单独对这两段跑 `run_backtest` 的结果一致；
  - 展开超过 200 组时返回 `-32602`；
  - `signals_eval` 在两个 `as_of` 下，分别返回信号翻转前后的值，`previous` 正确；
  - `signals_eval` 和 `backtest_run` 同一天的信号一致。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过。
- [ ] **Step 5:** `git commit -m "feat(dataengine): parameter sweep with train/test split and signal evaluation"`

### Task 8: TS 一侧的 protocol 和 DataEngine 监护器

**Files:**
- Create: `packages/protocol/src/backtest.ts`、`packages/core/src/dataengine/supervisor.ts`
- Test: `packages/protocol/test/backtest.test.ts`、`packages/core/test/dataengine-supervisor.test.ts`

**Interfaces:**
- Produces:
  - `zBacktestRule`、`zSweepArgs`，字段和约束见 Global Constraints。日期用 `zIsoDate`，且要求 `start < end`。另有 `zBacktestResult`，是 Task 6 返回结构的 zod 描述。
  - `class DataEngine`，构造参数为 `{dbPath, command?: string[], timeoutMs?: number /*默认 120000*/, restartBackoffMs?: (n) => number}`：
    - 默认 `command` 为 `["uv", "run", "--project", <仓库>/dataengine, "--frozen", "--quiet", "python", "-m", "houseview_dataengine", "--db", dbPath]`；
    - `call(method, params): Promise<unknown>`：第一次调用时启动子进程；请求依次写入 stdin，按响应的 id 对应回来；
    - 超时后杀掉子进程，当前请求和排队中的请求都以 `DataEngineUnavailable("超时")` 失败，下一次调用时重启；
    - 子进程意外退出时，挂起的请求以 `DataEngineUnavailable("进程退出")` 失败；按退避策略（默认 `min(1000·2^n, 30000)` 毫秒）允许下一次启动，成功一次后计数清零；
    - `close()` 关闭 stdin，等待 2 秒，仍未退出就 SIGKILL；
    - stderr 只保留最后 200 行，不会写到其他任何地方。

    stdout 混进非 JSON 的行时，按协议错误处理，杀掉子进程。
  - `DataEngineUnavailable` 和 `DataEngineError(code, message)`。后者对应 DataEngine 返回的 `-32602`，在工具层转成参数错误。

- [ ] **Step 1: 写失败的测试**
  - 用一个假的 DataEngine（测试里的小 Node 脚本，经 `command` 传入）验证以下行为：
    - 并发 3 个请求，响应乱序返回，每个都对应到正确的请求；
    - 卡住的请求超时后得到 `DataEngineUnavailable`，下一次调用能重启并成功；
    - 进程崩溃后挂起的请求失败，下一次调用恢复；
    - stdout 出现非 JSON 行时子进程被杀掉，请求失败；
    - `close()` 不会留下进程。
  - 用真实的 DataEngine（`uv` 存在时才跑）调用 `ping` 成功。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 测试通过；`pnpm test && pnpm typecheck && pnpm lint` 全绿。
- [ ] **Step 5:** `git commit -m "feat(core): dataengine supervisor and backtest protocol schemas"`

### Task 9: backtest 工具、运行记录、`bt` ref、接入 daemon

**Files:**
- Create: `packages/core/src/tools/backtest.ts`
- Modify: protocol 的 `tools.ts`（加两个工具）、`scopes.ts`（加 `backtest`）、`refs.ts`（加 `{kind:"bt", runId, pointer}`，编码为 `bt:<runId>:<encodeURIComponent(pointer)>`）；core 的 `tools/{context,registry,refs}.ts`、`daemon/server.ts`
- Test: `packages/core/test/tools-backtest.test.ts`，另在 `daemon.test.ts` 加一条用例

**Interfaces:**
- Produces:
  - `ToolContext` 增加 `dataengine: DataEngine`、`home: string`。`callTool` 本来就是 async。
  - 工具 `backtest_run {rule}`（scope 为 `backtest`）：
    1. 用 `zBacktestRule` 校验；
    2. `as_of` 取当前时刻；
    3. 调用 DataEngine；
    4. 用 `zBacktestResult` 校验返回值；
    5. 计算 `runId`；
    6. 原子写入 `runs/backtests/<runId>.json`，内容为 `{kind: "backtest_run", rule, asOf, result}`；文件已存在时跳过写入；
    7. 返回 Global Constraints 里规定的精简结果，数字写成 `{value, ref}`。
  - 工具 `backtest_sweep {rule, grid, split}`：流程相同，运行记录的 `kind` 为 `backtest_sweep`。
  - `resolveRef` 对 `bt` 类型的 ref：读取运行记录，按 JSON 指针取值；文件或者路径不存在时抛 `RefNotFound`。
  - 错误映射：
    - `DataEngineUnavailable` 对应 `-32003`，message 为 `DataEngine 不可用：<原因>`；
    - `DataEngineError(-32602)` 对应 `invalid_args`，message 原样透传，内容是我们自己写的。
  - daemon 在启动时创建 `DataEngine`（不立即启动子进程），`close()` 时关闭它。`startDaemon` 增加选项 `dataengineCommand?: string[]`，供测试注入。
  - `TOOL_SPECS` 一共 10 个工具，`listTools("all")` 包含 `backtest` 组。之前计划里写死的工具数，比如薄壳测试里的 8，要同步改成 10。

- [ ] **Step 1: 写失败的测试**
  - 用真实的 DataEngine 和测试里建好的小库（复用 Task 6 黄金用例的数据，写入 `series.sqlite`）调用 `backtest_run`，断言：
    - 指标的值和 Task 6 的黄金用例一致；
    - 每个 `{value, ref}` 都能通过 `resolveRef` 取回同样的值；
    - 运行记录文件存在；
    - 同一规则跑第二次得到同一个 `runId`，文件内容不变。
  - 不合法的规则返回 `invalid_args`。
  - 注入一个"假 DataEngine 一启动就退出"的命令时，工具返回 `-32003`，daemon 照常响应 `daemon.status`。
  - 带 `["series"]` 范围的 token 调用 `backtest_run`，返回 `-32002`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** `pnpm test && pnpm test:py && pnpm typecheck && pnpm lint` 全绿。
- [ ] **Step 5:** `git commit -m "feat: backtest tools with run records and resolvable refs"`

### Task 10: CLI、端到端测试和 spec 更新

**Files:**
- Modify: `packages/cli/src/main.ts`、`docs/plan.md`
- Test: `packages/cli/test/backtest-cli.test.ts`

**Interfaces:**
- CLI 命令：
  - `houseview backtest run --rule <yaml 文件>`：读取 YAML，通过 daemon 调用 `tools.call backtest_run`，打印结果 JSON；
  - `houseview backtest sweep --rule <yaml> --grid <json> --train-end <date>`。
  - 两个命令都要求 daemon 已经在运行，没在运行时提示 `DaemonNotRunning` 的文案。
- `docs/plan.md` 的改动，保持简洁、不丢信息：
  - "回测"一节第 3 条之后加一条"求值语义"：逐日按 `asof(d)` 取数、窗口函数按观测期数计算、拆股按 d 当时已知的情况复权、NaN 视为 false。
  - 第 6 条的指标后面补上精确定义：口径、年化系数、无风险利率为 0、价格收益不含股息、未平仓的处理。
  - 第 1 步"留给构建者"里删掉"回测统计指标的精确定义"。
  - DataEngine 段落补一句：开发时用 `uv run --project dataengine` 启动，正式安装见计划 6。

- [ ] **Step 1: 写失败的测试**：在临时 `HOUSEVIEW_HOME` 下用黄金用例的数据建库，`daemon start` 之后执行 `backtest run --rule golden.yaml`，输出里 `metrics.total_return.value` 等于黄金值；最后 `daemon stop`。
- [ ] **Step 2:** 运行测试，确认失败。
- [ ] **Step 3:** 实现，然后修改 `docs/plan.md`。
- [ ] **Step 4:** `pnpm test && pnpm test:py && pnpm typecheck && pnpm lint` 全绿。
- [ ] **Step 5:** `git commit -m "feat(cli): backtest commands; docs: backtest evaluation semantics and metrics"`
