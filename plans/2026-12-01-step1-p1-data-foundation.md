# Houseview 第 1 步 · 计划 1：数据底座 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本机数据底座。包括：
- 数据目录和带 `as_of` 的时间序列库；
- 行情和宏观连接器；
- 符合 SnapTrade 结构的模拟券商和场景生成器；
- 成交同步和每日对账；
- 评测用的冻结快照导出。

全部能用 CLI 跑通。

**Architecture:**
- **存储**：都在 `HOUSEVIEW_HOME` 里。时间序列存 SQLite，每条观测带 `available_at` 和 `vintage`。"当时能看到什么"只在 `dataengine/sql/as_of.sql` 定义一次，TS 现在用，Python 的 DataEngine 以后用。成交只追加，持仓按日快照。
- **模拟券商**：返回 SnapTrade 原样的 JSON，用钉住的 OpenAPI spec 校验。下游只认标准化后的内部模型，第 2 步换真 SnapTrade 时只换客户端。
- **场景**：生成器是纯函数（剧本加行情加日期），按日播种，往前走不改历史。

**Tech Stack:**
- TypeScript（strict），Node 22 LTS，pnpm workspace；
- 运行依赖：zod、better-sqlite3、decimal.js、luxon、yaml、uuid、commander；
- 测试：vitest、msw、ajv 加 ajv-formats；
- lint：biome。

**Spec:** `docs/plan.md`，主要是这几节：架构（含 DataEngine 和代码结构）、数据目录、数据接入（含"第 1 步的模拟券商""其他数据源"）、调度事件推送里的"对账"、评测里的"场景"。

**这份计划的范围：** 只覆盖第 1 步构建顺序的第 1 项。后面按这个顺序各写一份计划：
- 计划 2：daemon、薄壳、只读工具、新闻和财报日历连接器；
- 计划 3：DataEngine 和回测；
- 计划 4：评测框架和第一批用例；
- 计划 5：skill、方法库、本机小事实集、`kb_search`；
- 计划 6：对话配置、Vault、调度、Telegram、运行器、S10、出处核对、沙箱、自检。

本计划不做的事：
- DBnomics 和盘中行情，分别放到第一次需要它们的计划里（计划 3 和计划 6）。
- 密钥：先用环境变量提供者顶上，接口和 `vault.get(name, caller)` 一致，计划 6 换成 Vault。
- `sources.yaml`：用代码里的默认来源清单顶上，计划 6 换成对话配置。

## Global Constraints

- Node `>=22`，pnpm workspace，TypeScript `strict: true`。先支持 Linux 和 macOS。
- 数据根目录取环境变量 `HOUSEVIEW_HOME`，默认 `~/.houseview`。目录结构严格按 spec 的"数据目录"。
- 本机数据库只用 SQLite（better-sqlite3），开 WAL。存储放在 `SeriesStore` 接口后面，以后可以加 Postgres 实现。
- 时间：所有时间戳存为 UTC，格式固定为 `YYYY-MM-DDTHH:MM:SSZ`（字典序就是时间序）；日期是 `YYYY-MM-DD` 字符串。市场规则按 `America/New_York` 计算（luxon），不用 JS `Date` 做时区换算。
- `observations` 的查询语义：对每个 `(series_id, obs_date)`，只取 `available_at <= as_of` 的行里 `available_at` 最大的那条，同时刻取 `fetched_at` 最大的。SQL 只放在 `dataengine/sql/as_of.sql`，代码里不另写一份。没有不带 `as_of` 的查询路径。
- 成交 `transactions.jsonl` 只追加，按 `(account_id, transaction_id)` 去重。
- 对账不修改任何数据，只追加 `reconcile.jsonl`。
- 账本里的金额和数量一律用 decimal.js 的 `Decimal`，任何时候都不经过 JS `number`。写 JSON 时存成十进制字符串（和 SnapTrade 一致）。时间序列的 `value` 可以是 `number`。
- 模拟 SnapTrade 的响应必须通过 `passiv/snaptrade-sdks` `api.yaml` 的校验，spec 固定在提交 `d3236933aaa0`。只模拟这几个接口：
  - `/authorizations`
  - `/accounts`
  - `/accounts/{id}/positions/all`
  - `/accounts/{id}/balances`
  - `/accounts/{id}/transactions`

  不用 `/activities`。
- 成交 T+1 才出现在 `/transactions`。
- 模拟组合是虚构的通用组合，生成器只读自己的剧本和公开行情，不读任何外部持仓文件，也不引用 financial-frontline 的任何东西。
- 单元测试不联网，HTTP 一律用 msw 和测试目录里手写的小 JSON。联网冒烟测试放在 `*.live.test.ts`，默认不跑，用 `pnpm test:live` 才跑。
- 冻结快照不进 git，`evals/scenarios/` 加进 `.gitignore`。
- 以后 app 要用的数据形状（内部模型、对账结果、快照清单）定义在 `packages/protocol` 的 zod schema 里，`core` 从这里取类型。

## Review Focus

1. **非交易日和缺价**（周末、假日、Yahoo 当天收盘返回 `null`）：生成器跳过这些天，不在这些天成交；持仓价格取 `<=` 那天的最近一个原始收盘价；完全没有价格时 `price` 为 `null`，不报错。对应测试放在 Task 3 和 Task 8。
2. **同一天重复同步，或崩溃后重跑**：成交不重复；当天的快照文件原子覆盖；对账结果可以重复追加，但内容一致。对应测试放在 Task 10。
3. **卖出数量的正负号**：真实券商的 SELL `units` 可能是负数。标准化时一律按方向取绝对值，BUY 为正、SELL 为负，不靠原始符号。对应测试放在 Task 6。
4. **拆股后的历史价格**：Yahoo 返回的历史收盘已经按之后的拆股复权过，入库前必须还原成当时的原始价。请求一律取到"现在"，确保窗口之后的拆股也在 events 里。对应测试放在 Task 3。
5. **Decimal 精度往返**：碎股（4 位小数）、加密货币（8 位小数）写进 JSONL 再读回，必须逐位相等。任何解析路径都不能先变成 `number`（`JSON.parse` 读出来是字符串，再由 zod 转成 `Decimal`）。对应测试放在 Task 1 和 Task 9。

---

## File Structure

```
package.json · pnpm-workspace.yaml · tsconfig.base.json · biome.json · vitest.config.ts · .nvmrc(22)
.gitignore                               追加 node_modules/、dist/、evals/scenarios/
dataengine/sql/as_of.sql                 "当时能看到什么"的唯一定义（TS 和 Python 共用）
dataengine/tests/conformance/as_of.json  两边都要通过的用例；Python 那边在计划 3 接上
packages/protocol/src/
  decimal.ts                             zDecimal（字符串 ↔ Decimal）、zIsoDate、zUtc
  series.ts                              SeriesMeta、Observation、Point
  brokerage.ts                           Authorization、Account、Position、PositionSnapshot、Transaction
  reconcile.ts                           Issue、ReconcileResult
  snapshot.ts                            Manifest
packages/core/src/
  paths.ts · time.ts · rng.ts
  store/files.ts · store/series.ts · store/ledger.ts
  secrets.ts
  connectors/base.ts · connectors/http.ts
  connectors/market/yahoo.ts · connectors/market/coinbase.ts
  connectors/macro/fred.ts
  connectors/registry.ts
  connectors/brokerage/client.ts · connectors/brokerage/normalize.ts
  connectors/mock-snaptrade/script.ts · prices.ts · generator.ts · client.ts
  connectors/mock-snaptrade/scenarios/baseline.yaml · split_2024.yaml
  ledger/sync.ts · ledger/reconcile.ts
  snapshot.ts
packages/core/test/
  fixtures/snaptrade-api-d3236933aaa0.yaml   钉住的 spec（从上游该提交原样下载）
  fixtures/yahoo_*.json · coinbase_*.json · fred_*.json
  support/snaptrade-spec.ts                  validate(schemaName, instance)
  support/dict-prices.ts                     内存版 PriceSource
  *.test.ts                                  每个 Task 一个
packages/cli/src/main.ts                     bin `houseview`：init / series fetch|query / mock init|sync / snapshot export
packages/cli/test/cli.test.ts
```

---

### Task 1: monorepo 骨架、路径、时间、文件原语

**Files:**
- Create: 根目录的 `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`biome.json`、`vitest.config.ts`、`.nvmrc`
- Create: `packages/{protocol,core,cli}/package.json`、`tsconfig.json`
- Create: `packages/protocol/src/decimal.ts`、`packages/core/src/{paths,time,rng}.ts`、`packages/core/src/store/files.ts`
- Modify: `.gitignore`
- Test: `packages/core/test/{files,time,rng}.test.ts`

**Interfaces:**
- Produces:
  - `protocol/decimal.ts`：
    - `zDecimal`：zod schema，输入十进制字符串（`/^-?\d+(\.\d+)?$/`），输出 `Decimal`；拒绝 `number`。
    - `zIsoDate`：`YYYY-MM-DD`
    - `zUtc`：`YYYY-MM-DDTHH:MM:SSZ`
    - `type IsoDate = string`、`type UtcString = string`
  - `core/paths.ts`：
    - `houseviewHome(): string`
    - `ensureLayout(home: string): void`，建这些目录：`config/`、`vault/`、`ledger/positions/`、`series/connectors/`、`kb/user/`、`kb/official/`、`conclusions/`、`runs/`、`run/`、`logs/`、`mock/`
  - `core/time.ts`：
    - `ET = "America/New_York"`
    - `isoUtc(dt: DateTime): UtcString`
    - `parseUtc(s: UtcString): DateTime`
    - `atEt(d: IsoDate, hhmm: string): DateTime`（UTC）
    - `etDate(now: DateTime): IsoDate`
    - `addDays(d: IsoDate, n: number): IsoDate`
    - `stateDate(now: DateTime): IsoDate`：ET 时间 ≥16:00 取当天，否则取前一天
    - `type Clock = () => DateTime`
  - `core/rng.ts`：
    - `rngFor(key: string): () => number`：用 mulberry32，种子取 `sha256(key)` 前 4 字节（uint32，大端）
    - `choice<T>(r: () => number, xs: T[]): T`
  - `core/store/files.ts`：
    - `atomicWriteText(path: string, text: string): void`（写同目录临时文件，fsync，再 `rename`）
    - `appendJsonl(path: string, records: unknown[]): number`
    - `readJsonl(path: string): unknown[]`（文件不存在返回 `[]`）
    - `stringify(x: unknown): string`（Decimal 靠自带的 `toJSON` 输出字符串）

- [ ] **Step 1: 写失败的测试**

```ts
test("decimal roundtrip exact", () => {
  appendJsonl(p, [{ u: new Decimal("0.00012345"), v: new Decimal("12.3456") }]);
  const r = z.object({ u: zDecimal, v: zDecimal }).parse(readJsonl(p)[0]);
  expect(r.u.equals("0.00012345")).toBe(true);
  expect(readJsonl(p)[0]).toEqual({ u: "0.00012345", v: "12.3456" });
});
test("zDecimal rejects numbers", () => expect(() => zDecimal.parse(1.5)).toThrow());
test("atomic write replaces, leaves no temp", () => { /* 写两次，内容是第二次，目录里只有这一个文件 */ });
test("atEt handles DST", () => {
  expect(isoUtc(atEt("2026-01-05", "16:00"))).toBe("2026-01-05T21:00:00Z");
  expect(isoUtc(atEt("2026-07-06", "16:00"))).toBe("2026-07-06T20:00:00Z");
});
test("stateDate", () => {
  expect(stateDate(atEt("2026-03-10", "15:59"))).toBe("2026-03-09");
  expect(stateDate(atEt("2026-03-10", "16:00"))).toBe("2026-03-10");
});
test("rngFor is deterministic and key-sensitive", () => {
  expect(rngFor("a")()).toBe(rngFor("a")());
  expect(rngFor("a")()).not.toBe(rngFor("b")());
});
test("ensureLayout", () => { /* ledger/positions 和 kb/official 都存在 */ });
```

- [ ] **Step 2: 运行，确认失败**：`pnpm install && pnpm test`，预期找不到模块。
- [ ] **Step 3: 实现**：
  - 根 `package.json` 的 scripts：
    - `test`：`vitest run --exclude '**/*.live.test.ts'`
    - `test:live`：`vitest run live`
    - `typecheck`：`tsc -b`
    - `lint`：`biome check`
  - 包之间用 `workspace:*` 引用。
- [ ] **Step 4: 运行，确认通过**：`pnpm test && pnpm typecheck && pnpm lint`
- [ ] **Step 5: Commit**：`git commit -m "feat: monorepo skeleton, paths, time, atomic file primitives"`

---

### Task 2: 时间序列库和共享的 as_of 查询

**Files:**
- Create: `dataengine/sql/as_of.sql`、`dataengine/tests/conformance/as_of.json`
- Create: `packages/protocol/src/series.ts`、`packages/core/src/store/series.ts`
- Test: `packages/core/test/series-store.test.ts`

**Interfaces:**
- Produces:
  - `protocol/series.ts`（zod 加推导出的类型）：
    - `SeriesMeta`：
      - `id: string`、`name: string`、`source: string`、`unit: string`
      - `freq: "D"|"W"|"M"|"Q"|"E"`（`E` 表示事件）
      - `releaseLag?: string`、`connectorHash: string`（默认 `""`）、`license: string`（默认 `""`）
    - `Observation`：
      - `seriesId: string`、`obsDate: IsoDate`
      - `availableAt: UtcString`、`value: number | null`
      - `vintage: string`（默认 `""`）、`fetchedAt: UtcString`
    - `Point = { obsDate, value, availableAt, vintage }`
  - `as_of.sql`：命名参数 `:ids`（JSON 数组字符串，配合 `json_each`）、`:as_of`、`:start`、`:end`（后两个可以为 NULL）。用 `ROW_NUMBER() OVER (PARTITION BY series_id, obs_date ORDER BY available_at DESC, fetched_at DESC)` 取第 1 行，按 `series_id, obs_date` 排序。better-sqlite3 和 Python sqlite3 都能直接执行。
  - `interface SeriesStore`：
    - `upsertSeries(m: SeriesMeta): void`
    - `getMeta(id: string): SeriesMeta | null`
    - `search(q: string): SeriesMeta[]`
    - `addObservations(obs: Observation[]): number`
    - `query(ids: string[], asOf: UtcString, start?: IsoDate, end?: IsoDate): Record<string, Point[]>`
  - `class SqliteSeriesStore implements SeriesStore`，`constructor(path: string, opts?: { readonly?: boolean })`：
    - `observations` 主键为 `(series_id, obs_date, vintage)`，重复插入用 `INSERT OR IGNORE`；`addObservations` 返回新插入的行数。
    - 建索引 `(series_id, available_at)`。
    - `query` 在运行时读取 `as_of.sql` 文件。路径用相对仓库根目录的方式解析，打包时再处理。
    - `search` 对 id 和 name 做不区分大小写的 LIKE。
  - `as_of.json` 的格式是 `[{ name, rows: Observation[], query: {ids, asOf, start?, end?}, expect: Record<string, Point[]> }]`，至少包含这几组：
    - 未到 `available_at` 时看不到；
    - 两个 vintage 时取当时最新的那个；
    - 同一 `available_at` 时按 `fetched_at` 取；
    - 日期区间是闭区间；
    - 多个 id 混查。

- [ ] **Step 1: 写失败的测试**

```ts
const cases = JSON.parse(readFileSync(CONFORMANCE, "utf8"));
test.each(cases)("conformance: $name", ({ rows, query, expect: want }) => {
  const s = new SqliteSeriesStore(":memory:");
  s.addObservations(rows);
  expect(s.query(query.ids, query.asOf, query.start, query.end)).toEqual(want);
});
test("duplicate insert ignored", () => {
  expect(s.addObservations([o])).toBe(1);
  expect(s.addObservations([o])).toBe(0);
});
test("search matches id or name case-insensitively", () => { /* upsert 之后 search("cpi") 能找到 */ });
test("readonly store refuses writes", () => { /* 用 readonly 打开后调 addObservations 会抛错 */ });
```

- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: as_of-aware SQLite series store with shared SQL and conformance cases"`

---

### Task 3: 连接器接口和 Yahoo 日线

**Files:**
- Create: `packages/core/src/connectors/{base,http}.ts`、`packages/core/src/connectors/market/yahoo.ts`
- Test: `packages/core/test/yahoo.test.ts`、`packages/core/test/yahoo.live.test.ts`、`fixtures/yahoo_split.json`

**Interfaces:**
- Consumes: `SeriesStore`、`Observation`、`SeriesMeta`（Task 2）；`atEt`、`Clock`（Task 1）
- Produces:
  - `TestResult = { ok: boolean; detail: string }`
  - `interface Connector`：
    - 属性 `id: string`
    - `series(): SeriesMeta[]`
    - `fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]>`
    - `normalize(rows: unknown[], fetchedAt: UtcString): Observation[]`
    - `test(): Promise<TestResult>`
  - `runConnector(c: Connector, store: SeriesStore, since: IsoDate, until: IsoDate | undefined, now: DateTime): Promise<number>`：依次调用 upsert 所有 meta、fetch、normalize、add，返回新插入的行数。
  - `http.ts`：
    - `getJson(url: string, opts?: { redact?: string[] }): Promise<unknown>`，用原生 fetch。非 2xx 抛 `HttpError`，错误信息和日志里的 URL 要把 `redact` 列出的查询参数替换成 `***`。
  - `class YahooDaily implements Connector`，`constructor(symbols: string[], now: Clock)`，`id = "yahoo"`。
    - 请求 `https://query1.finance.yahoo.com/v8/finance/chart/{sym}?period1={since 的 epoch}&period2={now() 的 epoch}&interval=1d&events=div,split`。**period2 永远取现在**。
    - 每个 symbol 产出 4 个序列：

      | 序列 id | 含义 | `availableAt` |
      |---|---|---|
      | `yahoo:{SYM}:open_raw` | 原始开盘价 | 当天 09:30 ET |
      | `yahoo:{SYM}:close_raw` | 原始收盘价 | 当天 16:00 ET |
      | `yahoo:{SYM}:split` | 拆股比例 numerator/denominator，`freq="E"` | 拆股当天 09:30 ET |
      | `yahoo:{SYM}:dividend_raw` | 每股现金分红，`freq="E"` | 除息日 09:30 ET |

    - 原始价 = Yahoo 的值 × 该日之后（`>` 该日）所有拆股比例的乘积，四舍五入到 6 位小数。分红按同样方法还原。
    - Yahoo 返回 `null` 的价格跳过。只保留 `[since, until]` 内的行。`vintage=""`。

- [ ] **Step 1: 写失败的测试**。fixture 写 5 个交易日：
  - 第 3 天有 3:1 拆股；
  - 第 5 天收盘为 `null`；
  - 第 2 天有分红 0.2（Yahoo 已复权的口径）。

```ts
test("unadjusts prices before split", async () => {
  server.use(http.get(/\/chart\/WMT/, () => HttpResponse.json(load("yahoo_split.json"))));
  await runConnector(new YahooDaily(["WMT"], () => NOW), store, D1, undefined, NOW);
  const pts = store.query(["yahoo:WMT:close_raw"], isoUtc(NOW))["yahoo:WMT:close_raw"];
  expect(pts[0].value).toBeCloseTo(3 * 60.0);   // 拆股前按 3 倍还原
  expect(pts[2].value).toBeCloseTo(61.0);       // 拆股当天及以后不变
  expect(pts).toHaveLength(4);                  // null 那天被跳过
  expect(store.query(["yahoo:WMT:dividend_raw"], isoUtc(NOW))["yahoo:WMT:dividend_raw"][0].value).toBeCloseTo(0.6);
});
test("request always reaches now", async () => { /* 拦截请求，断言 period2 >= NOW 的 epoch，即使传了 until */ });
test("close availableAt is 16:00 ET", async () => { /* close_raw 的 availableAt 等于 isoUtc(atEt(d, "16:00")) */ });
test("http errors redact secrets", async () => { /* 返回 500 时，错误信息里不出现 redact 列表里参数的值 */ });
```

  live 测试取 SPY 最近 10 天，断言至少 5 个点。
- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: connector interface and Yahoo daily with split un-adjustment"`

---

### Task 4: Coinbase 日线

**Files:**
- Create: `packages/core/src/connectors/market/coinbase.ts`
- Test: `packages/core/test/coinbase.test.ts`、`fixtures/coinbase_btc.json`

**Interfaces:**
- Consumes: `Connector`、`getJson`（Task 3）
- Produces: `class CoinbaseDaily implements Connector`，`constructor(products: string[], now: Clock)`，`id = "coinbase"`。
  - 请求 `https://api.exchange.coinbase.com/products/{p}/candles?granularity=86400&start=ISO&end=ISO`。每次最多 300 根，窗口超过就分段请求。返回行是 `[time, low, high, open, close, volume]`，按时间倒序。
  - 产出两个序列：

    | 序列 id | `availableAt` |
    |---|---|
    | `coinbase:{P}:open` | 当天 00:00 UTC |
    | `coinbase:{P}:close` | 次日 00:00 UTC |

- [ ] **Step 1: 写失败的测试**：
  - `chunks requests over 300 days`：400 天的窗口要发 2 次请求，且两段区间不重叠。
  - `close available next UTC midnight`：`close` 的 `availableAt` 是次日 00:00 UTC。
  - `normalized rows ascending`：标准化后按日期升序。
- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: Coinbase daily candles connector"`

---

### Task 5: FRED/ALFRED 宏观和密钥提供者

**Files:**
- Create: `packages/core/src/secrets.ts`、`packages/core/src/connectors/macro/fred.ts`
- Test: `packages/core/test/fred.test.ts`、`fixtures/fred_cpi_vintages.json`

**Interfaces:**
- Produces:
  - `interface SecretProvider { get(name: string, caller: string): string }`。签名和以后的 `vault.get` 一致。
  - `class MissingSecret extends Error`
  - `class EnvSecretProvider`，`constructor(mapping = { fred: "FRED_API_KEY" })`：环境变量没设就抛 `MissingSecret`。
  - `class FredAlfred implements Connector`，`constructor(seriesIds: string[], secrets: SecretProvider)`，`id = "fred"`。
    - 请求 `https://api.stlouisfed.org/fred/series/observations?series_id=X&api_key=K&file_type=json&realtime_start=1776-07-04&realtime_end=9999-12-31&observation_start={since}`，`getJson` 的 `redact` 传 `["api_key"]`。
    - 每行带 `realtime_start` 和 `value`：`vintage = realtime_start`；`availableAt = atEt(realtime_start, RELEASE_TIMES[id] ?? "23:59")`；`value === "."` 的行跳过。
    - `RELEASE_TIMES = { CPIAUCSL: "08:30", PAYEMS: "08:30", UNRATE: "08:30" }`。
    - 序列 id 为 `fred:{ID}`。
    - meta 取自 `connectors/registry.ts` 的 `DEFAULT_MACRO`：CPIAUCSL、UNRATE、PAYEMS、FEDFUNDS、DGS10，各带名称和单位。

- [ ] **Step 1: 写失败的测试**：
  - `each vintage is a row`：同一个 obsDate 有两个 vintage，入库 2 行；配合 Task 2 的查询，修订前后各自可见。
  - `dot values skipped`：值为 `"."` 的行不入库。
  - `CPI availableAt is 08:30 ET`：CPI 的 `availableAt` 是发布日 08:30 ET。
  - `missing key throws MissingSecret`：没设环境变量时抛 `MissingSecret`。
  - `api key never appears in errors or logs`：用 msw 返回 400，捕获错误信息和 console 输出，断言不包含 key。
- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: FRED/ALFRED vintages connector and env secret provider"`

---

### Task 6: 券商内部模型、客户端接口、标准化

**Files:**
- Create: `packages/protocol/src/brokerage.ts`
- Create: `packages/core/src/connectors/brokerage/{client,normalize}.ts`
- Create: `packages/core/test/fixtures/snaptrade-api-d3236933aaa0.yaml`（从 `https://raw.githubusercontent.com/passiv/snaptrade-sdks/d3236933aaa0/api.yaml` 原样下载）
- Create: `packages/core/test/support/snaptrade-spec.ts`
- Test: `packages/core/test/normalize.test.ts`

**Interfaces:**
- Produces:
  - `interface SnapTradeClient`，方法都返回 SnapTrade 原样的 JSON：
    - `listAuthorizations(): Promise<unknown[]>`
    - `listAccounts(): Promise<unknown[]>`
    - `getPositions(accountId: string): Promise<unknown>`（`AllAccountPositionsResponse`）
    - `getBalances(accountId: string): Promise<unknown[]>`
    - `getTransactions(accountId: string, q?: { startDate?: IsoDate; endDate?: IsoDate; offset?: number; limit?: number }): Promise<unknown>`（`AccountTransactionsResponse`，`limit` 默认 1000）
  - `protocol/brokerage.ts`（zod 加类型，数量和金额用 `zDecimal`）：
    - `Authorization`：`id`、`brokerage`、`disabled: boolean`、`disabledDate: IsoDate | null`
    - `Account`：`id`、`authorizationId`、`name`、`institution`、`number`
    - `Position`：`accountId`、`symbol`、`kind: "stock"|"etf"|"crypto"|"cash"|"other"`、`units`、`price: Decimal | null`、`costBasis: Decimal | null`、`currency`
    - `PositionSnapshot`：`accountId`、`stateDate`、`asOf: UtcString`、`positions: Position[]`、`cash: Decimal | null`
    - `Transaction`：`accountId`、`transactionId`、`type: string`、`tradeDate: IsoDate`、`symbol: string | null`、`units`、`price: Decimal | null`、`amount`、`fee`、`currency`、`description`
  - `normalize.ts`：
    - `toAuthorization(raw)`
    - `toAccount(raw)`
    - `toPositions(accountId, raw, stateDate): PositionSnapshot`（`asOf` 取 `data_freshness.as_of`；`instrument.kind` 不在内部五类里的归为 `other`）
    - `toTransaction(accountId, raw)`
    - `unitEffect(t: Transaction): Decimal`：BUY、REI、STOCK_DIVIDEND、EXTERNAL_ASSET_TRANSFER_IN 取 `+|units|`；SELL、EXTERNAL_ASSET_TRANSFER_OUT 取 `-|units|`；SPLIT 取 `units` 原值（含义是新增的股数，第 2 步对真实 SnapTrade 核实）；其他类型取 0。
  - `support/snaptrade-spec.ts`：`validate(schemaName: string, instance: unknown): void`，`schemaName` 末尾带 `[]` 时逐个元素校验。
    - 读入 spec，把 `components.schemas` 按下面三条转换后，加载进 `Ajv({ strict: false })` 并挂上 ajv-formats：
      1. `nullable: true` 改成 `anyOf: [{ type: "null" }, <原 schema>]`；
      2. 带 `discriminator.mapping` 的 `oneOf` 改成：`required: [propertyName]`、`properties.{propertyName}.enum` 等于 mapping 的全部 key，再对每个 key 加一组 `allOf` 的 `if: { properties: { kind: { const: k } } }, then: { $ref }`；
      3. 删除 `example`、`discriminator`。

      第 2 条是必须的：stock、etf、crypto 三个 schema 形状相同，直接用 `oneOf` 一定会同时匹配多个而失败。

- [ ] **Step 1: 写失败的测试**

```ts
test.each(["5", "-5"])("SELL is negative regardless of raw sign (%s)", (u) => {
  expect(unitEffect(toTransaction("acc", rawActivity({ type: "SELL", units: u }))).equals(-5)).toBe(true);
});
test("unknown instrument kind becomes other", () => { /* ... */ });
test("positions asOf from data_freshness", () => { /* ... */ });
test("decimals parsed from strings exactly", () => {
  expect(toTransaction("acc", rawActivity({ units: "0.00012345" })).units.toString()).toBe("0.00012345");
});
test("spec validator rejects missing required", () => expect(() => validate("Activity", { type: "BUY" })).toThrow());
test("spec validator rejects stock instrument with wrong kind", () => { /* kind 为 "banana" 时校验失败 */ });
test("rawActivity default passes spec", () => validate("Activity", rawActivity({})));
```

- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: brokerage models, SnapTrade client interface, normalization"`

---

### Task 7: 场景剧本、价格源、生成器

**Files:**
- Create: `packages/core/src/connectors/mock-snaptrade/{script,prices,generator}.ts`
- Create: `packages/core/src/connectors/mock-snaptrade/scenarios/{baseline,split_2024}.yaml`
- Create: `packages/core/test/support/dict-prices.ts`
- Test: `packages/core/test/generator.test.ts`

**Interfaces:**
- Consumes: `SeriesStore.query`（Task 2）；序列 id 规则见 Task 3 和 Task 4；`rngFor`、`choice`（Task 1）
- Produces:
  - `script.ts`：zod 定义的 `ScenarioScript`，`loadScript(path): ScenarioScript`。字段：
    - `name`、`seed: number`、`startDate: IsoDate`
    - `accounts: AccountScript[]`
    - `faults: Fault[]`
  - `AccountScript` 的字段：
    - `key`（ibkr、robinhood 或 coinbase）、`name`、`institution`、`brokerageSlug`
    - `assetKind: "equity"|"crypto"`
    - `fractional: boolean`
    - `initialCash: Decimal`
    - `initialPositions: {symbol, kind, units, costPerUnit}[]`
    - `universe: string[]`
    - `monthlyContribution?: {day, amount}`
    - `tradeProb: number`
    - `fee: {perTrade: Decimal, pct: Decimal}`
  - `Fault`：
    - `kind: "position_mismatch"|"missing_cost_basis"|"auth_disabled"`
    - `account`、`symbol?`、`start: IsoDate`、`end?: IsoDate`、`delta?: Decimal`
  - `prices.ts`：
    - `interface PriceSource`：
      - `rawClose(sym, d): Decimal | null`（只取当天）
      - `lastClose(sym, d): Decimal | null`（取 `<= d` 的最近一个）
      - `dividend(sym, d): Decimal | null`
      - `splitRatio(sym, d): Decimal | null`
    - `class SeriesPriceSource implements PriceSource`，`constructor(store: SeriesStore, asOf: UtcString)`：股票和 ETF 走 `yahoo:{SYM}:*`；BTC、ETH 走 `coinbase:{SYM}-USD:close`。
  - `generator.ts`：
    - `MockEvent`（readonly）：`accountKey`、`transactionId`、`type`、`tradeDate`、`symbol | null`、`units`、`price | null`、`amount`、`fee`
    - `interface ScenarioState`：
      - `script`、`events: MockEvent[]`
      - `holdings(accountKey, d): Map<string, { units: Decimal; totalCost: Decimal }>`
      - `cash(accountKey, d): Decimal`
    - `generate(script: ScenarioScript, prices: PriceSource, through: IsoDate): ScenarioState`
  - ID 规则：`uuidv5(\`${script.name}:${key}:${kind}\`, HV_NS)` 生成授权和账户的 id；`uuidv5(\`${script.name}:${key}:${tradeDate}:${seq}\`, HV_NS)` 生成成交 id。`HV_NS = "6f1c2a52-6b1e-4d0e-9a51-2a7a4f3b9c10"`。
- 生成算法（签名和测试决定不了，所以写在这里）：

```
期初：startDate 用 CONTRIBUTION 记入 initialCash；每个 initialPosition 记一条 BUY，价格 = costPerUnit
for d in startDate+1 .. through（按日历日）:
  for acct in accounts:
    r = rngFor(`${seed}:${acct.key}:${d}`)                 // 按日播种，往后加天数不改变过去
    traded = 该账户 universe 里任一 symbol 在 d 有 rawClose（加密货币每天都有）
    if not traded: continue
    月度入金：d 是当月 >= day 的第一个交易日 → CONTRIBUTION
    for sym in 持有的 symbol（按字母序）:
      splitRatio(sym, d) → SPLIT，units = 持有数量 × (ratio-1)，price 和 amount 为 0，总成本不变
      dividend(sym, d) → DIVIDEND，amount = 持有数量 × 每股分红
    if r() < tradeProb:
      sym = choice(r, universe 中 d 有价格的)；price = rawClose(sym, d)
      买入条件：现金 >= price×1（碎股账户 >= 1 美元），且（未持有或 r() < 0.6）；否则如果持有就卖出
      买入数量 = 现金 × (0.05 + 0.15·r()) / price；碎股量化到 0.0001，加密货币量化到 0.00000001，否则向下取整（为 0 就跳过）
      卖出数量 = 持有数量 × (0.1 + 0.4·r())，按同样精度向下量化
      fee = perTrade + pct × 金额；现金扣减或增加；按平均成本更新总成本
```

  所有算术都用 Decimal；`r()` 的结果用 `new Decimal(r())` 转换后再参与运算。
- **剧本里的组合〔请你确认〕**：用通用的大盘 ETF 和蓝筹股，加 BTC、ETH。**这些代码要你确认和你的真实持仓、关注标的都不重合**，有重合的告诉我，换掉就行。
  - `baseline.yaml`：`startDate: 2025-12-01`，`seed: 20261201`。
    - Mock IBKR：VTI、VXUS、BND、JNJ、PG、KO、XOM；每股 1 美元手续费；每月 1 日入金 1000。
    - Mock Robinhood：碎股；JPM、HD、VTI。
    - Mock Coinbase：BTC、ETH；手续费 0.6%。
    - faults：
      - `position_mismatch`：ibkr KO，2026-03-10 到 2026-03-20，delta −5；
      - `missing_cost_basis`：robinhood HD，从 2026-05-01 起；
      - `auth_disabled`：coinbase，2026-07-14 到 2026-07-18。
  - `split_2024.yaml`：`startDate: 2023-12-01`，IBKR 持有 WMT，覆盖 2024-02-26 那次 3:1 拆股，其余同 baseline。拆股只来自真实行情，剧本里不造假拆股。
- [ ] **Step 1: 写失败的测试**（用 `DictPrices`）

```ts
test("deterministic", () => expect(generate(S, P, D).events).toEqual(generate(S, P, D).events));
test("extending through keeps past", () => {
  const a = generate(S, P, "2026-03-01").events, b = generate(S, P, "2026-04-01").events;
  expect(b.slice(0, a.length)).toEqual(a);
});
test("no trades on days without price", () => { /* 周末没有 BUY 或 SELL */ });
test("split adds units, keeps cost", () => {
  const st = generate(SPLIT, P_3FOR1, AFTER);
  const h0 = st.holdings("ibkr", BEFORE).get("WMT")!, h1 = st.holdings("ibkr", AFTER).get("WMT")!;
  expect(h1.units.equals(h0.units.times(3))).toBe(true);
  expect(h1.totalCost.equals(h0.totalCost)).toBe(true);
});
test("fractional quantization", () => { /* robinhood 的数量最多 4 位小数，coinbase 最多 8 位 */ });
test("cash never negative", () => { /* ... */ });
test("baseline universe is fixed", () => {   // 防止有人把真实持仓混进剧本
  const s = loadScript(BASELINE);
  expect(new Set(s.accounts.flatMap((a) => a.universe))).toEqual(
    new Set(["VTI","VXUS","BND","JNJ","PG","KO","XOM","JPM","HD","BTC","ETH"]));
});
```

- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: deterministic mock scenario generator"`

---

### Task 8: 模拟 SnapTrade 客户端

**Files:**
- Create: `packages/core/src/connectors/mock-snaptrade/client.ts`
- Test: `packages/core/test/mock-client.test.ts`

**Interfaces:**
- Consumes: `ScenarioState`、`PriceSource`（Task 7）；`SnapTradeClient`、`validate`（Task 6）；`stateDate`、`Clock`（Task 1）
- Produces: `class MockSnapTradeClient implements SnapTradeClient`，`constructor(state: ScenarioState, prices: PriceSource, now: Clock)`。
- 规则：
  - **持仓**：等于 `state.holdings(key, stateDate(now()))`。
    - `price` 取 `lastClose(sym, stateDate)`，没有就是 `null`。
    - `cost_basis` 是每单位平均成本，用十进制字符串。
    - `instrument.kind` 按剧本取 `stock`、`etf` 或 `crypto`。
    - `data_freshness.as_of = isoUtc(now())`。
  - **成交**：只返回 `tradeDate <= etDate(now()) - 1天` 的事件，按 `startDate` 和 `endDate` 过滤，按 `offset` 和 `limit` 分页，`pagination.total` 是过滤后的总数。SELL 的 `units` 输出为正数。
  - **余额**：`[{ currency: {...USD}, cash, buying_power }]`，形状以 spec 为准。
  - **faults**：窗口一律按 `stateDate(now())` 判断，`end` 含当天。
    - `position_mismatch`：在 `[start, end]` 内，该 symbol 的持仓 `units` 加上 `delta`，成交不变。
    - `missing_cost_basis`：从 `start` 起，该 symbol 的 `cost_basis` 为 `null`。
    - `auth_disabled`：在区间内 `disabled: true`，`disabled_date` 取 `start`；持仓返回 `start - 1` 的状态，`data_freshness.as_of` 冻结在 `start - 1` 的 16:00 ET；成交不再新增。

- [ ] **Step 1: 写失败的测试**

```ts
test.each([
  ["BrokerageAuthorization[]", (c) => c.listAuthorizations()],
  ["Account[]", (c) => c.listAccounts()],
  ["AllAccountPositionsResponse", (c) => c.getPositions(ACC)],
  ["Balance[]", (c) => c.getBalances(ACC)],
  ["AccountTransactionsResponse", (c) => c.getTransactions(ACC)],
])("%s matches pinned spec", async (schema, call) => validate(schema, await call(clientAt(D))));

test("transactions appear T+1", async () => {
  const id = firstTradeOn(D);
  expect(ids(await clientAt(atEt(D, "20:00")).getTransactions(ACC))).not.toContain(id);
  expect(ids(await clientAt(atEt(addDays(D, 1), "07:00")).getTransactions(ACC))).toContain(id);
});
test("position mismatch fault window", async () => { /* 窗口内 KO 少 5 股，窗口前后一致 */ });
test("missing cost basis is null", async () => { /* ... */ });
test("auth disabled freezes data", async () => { /* disabled 为 true，as_of 冻结，成交数不变 */ });
test("price null when no market data", async () => { /* ... */ });
```

- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: mock SnapTrade client with clock, T+1 and faults"`

---

### Task 9: 账本存储

**Files:**
- Create: `packages/core/src/store/ledger.ts`
- Test: `packages/core/test/ledger.test.ts`

**Interfaces:**
- Consumes: `files.*`（Task 1）；`Account`、`Authorization`、`PositionSnapshot`、`Transaction`（Task 6）
- Produces: `class Ledger`，`constructor(home: string)`，方法如下：

  | 方法 | 说明 |
  |---|---|
  | `writeAccounts(accounts: Account[], auths: Authorization[]): void` | 原子写 `ledger/accounts.json`，格式 `{ accounts, authorizations }` |
  | `readAccounts(): { accounts: Account[]; authorizations: Authorization[] }` | |
  | `appendTransactions(txns: Transaction[]): number` | 按 `(accountId, transactionId)` 去重，返回新增条数 |
  | `transactions(f?: { accountId?: string; start?: IsoDate; end?: IsoDate }): Transaction[]` | 区间是闭区间 |
  | `writeSnapshot(stateDate: IsoDate, snaps: PositionSnapshot[]): void` | 原子写 `ledger/positions/<date>.json`，同日覆盖 |
  | `readSnapshot(stateDate: IsoDate): PositionSnapshot[] \| null` | |
  | `snapshotDates(): IsoDate[]` | 升序 |
  | `appendReconcile(r: ReconcileResult): void` | |
  | `readReconcile(): ReconcileResult[]` | |

  所有读取都经过 protocol 里的 zod schema 解析，数量和金额因此是 `Decimal`。

- [ ] **Step 1: 写失败的测试**：
  - `append dedupes across calls`：同一批成交追加两次，第二次返回 0，文件行数不变。
  - `snapshot overwrite same day`：同日写两次，只留最后一次。
  - `decimal exact after roundtrip`：数量 `0.00012345` 读回逐位相等。
  - `transactions filters`：按账户和日期过滤。
  - `new instance sees existing ids`：新建一个 `Ledger` 实例后再追加同一批成交，仍然去重。
- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**：已知 id 集合在首次读文件时建立并缓存在实例里。
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: append-only ledger store"`

---

### Task 10: 同步

**Files:**
- Create: `packages/core/src/ledger/sync.ts`
- Test: `packages/core/test/sync.test.ts`

**Interfaces:**
- Consumes: `SnapTradeClient`、`normalize.*`（Task 6）；`Ledger`（Task 9）；`stateDate`（Task 1）
- Produces:
  - `SyncReport = { stateDate: IsoDate; accounts: number; newTransactions: number; staleAccounts: string[] }`
  - `syncBrokerage(client: SnapTradeClient, ledger: Ledger, now: DateTime): Promise<SyncReport>`，步骤：
    1. 读授权和账户，写 `accounts.json`。
    2. 每个账户拉持仓，拼成 `stateDate(now)` 的快照文件。
    3. 拉成交，`startDate` 取该账户已知最晚 `tradeDate - 7天`，没有就不传；遍历所有分页，追加。
    4. 授权 `disabled` 的账户记进 `staleAccounts`。快照照写，`asOf` 保留券商给的冻结值。

- [ ] **Step 1: 写失败的测试**，用 Task 8 的 mock 加 `DictPrices`：
  - `rerun same day is idempotent`：同一天跑两次，第二次 `newTransactions === 0`，快照内容相同。
  - `daily sync over a month matches generator`：一个月里每天 07:00 ET 跑一次，账本里的成交集合等于生成器里截至最后一天 `-1` 的事件。
  - `disabled account reported stale`
  - `pagination followed`：mock 的 `limit` 设为 2，也能拉全。
- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: brokerage sync into append-only ledger"`

---

### Task 11: 每日对账

**Files:**
- Create: `packages/protocol/src/reconcile.ts`、`packages/core/src/ledger/reconcile.ts`
- Test: `packages/core/test/reconcile.test.ts`

**Interfaces:**
- Consumes: `Ledger`（Task 9）；`unitEffect`（Task 6）；`PriceSource.splitRatio`（Task 7）
- Produces:
  - `protocol/reconcile.ts`：
    - `Issue`：
      - `kind: "unit_mismatch"|"missing_cost_basis"|"connection_disabled"|"no_baseline"`
      - `accountId`、`symbol: string | null`
      - `expected`、`actual`、`delta`：都是 `Decimal | null`
      - `hint: "split_without_activity" | null`
    - `ReconcileResult`：`target: IsoDate`、`baseline: IsoDate | null`、`issues: Issue[]`、`checkedAt: UtcString`
  - `reconcile(ledger: Ledger, target: IsoDate, splits?: PriceSource, now?: DateTime): ReconcileResult`：
    - 基准取 `< target` 的最近一个快照；预期数量 = 基准数量 + Σ `unitEffect`（成交日期在 `(baseline, target]` 内）。
    - 和 `target` 快照逐个 `(account, symbol)` 比较，差值绝对值大于 `1e-8` 就记 `unit_mismatch`。
    - 如果这个 symbol 在区间内有 `splitRatio` 但账本里没有 SPLIT，`hint` 设为 `split_without_activity`。
    - 已断开的账户只报 `connection_disabled`，跳过数量比较。
    - 持仓里 `costBasis` 为空的，报 `missing_cost_basis`。
  - `runDailyReconcile(ledger: Ledger, now: DateTime, splits?: PriceSource): ReconcileResult | null`：`target` 取 `<= etDate(now) - 1天` 的最近一个快照日期；没有就返回 null。结果追加进 `reconcile.jsonl`。

- [ ] **Step 1: 写失败的测试**

```ts
test("clean month has no issues", () => { /* ... */ });
test("mismatch fault detected, then reverses when it clears", () => {
  expect(reconcile(L, "2026-03-10").issues.map((i) => [i.kind, i.symbol, i.delta?.toString()]))
    .toEqual([["unit_mismatch", "KO", "-5"]]);
  expect(reconcile(L, "2026-03-15").issues).toEqual([]);   // 窗口内基准和目标都少 5 股，一致
  expect(reconcile(L, "2026-03-21").issues.map((i) => i.delta?.toString())).toEqual(["5"]); // 故障消失当天反向出现
  expect(reconcile(L, "2026-03-22").issues).toEqual([]);
});
test("split with activity is clean", () => { /* ... */ });
test("split without activity is hinted", () => { /* 从账本里删掉 SPLIT 那一行后再对账 */ });
test("disabled reports connection only", () => { /* ... */ });
test("reconcile never modifies ledger", () => {
  const before = hashTree(join(home, "ledger"), { exclude: ["reconcile.jsonl"] });
  runDailyReconcile(L, NOW);
  expect(hashTree(join(home, "ledger"), { exclude: ["reconcile.jsonl"] })).toBe(before);
});
```

- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**
- [ ] **Step 5: Commit**：`git commit -m "feat: daily reconciliation that never modifies data"`

---

### Task 12: CLI、冻结快照导出、端到端

**Files:**
- Create: `packages/core/src/connectors/registry.ts`、`packages/core/src/snapshot.ts`、`packages/protocol/src/snapshot.ts`
- Create: `packages/cli/src/main.ts`
- Test: `packages/core/test/snapshot-e2e.test.ts`、`packages/cli/test/cli.test.ts`

**Interfaces:**
- Consumes: 前面所有 Task
- Produces:
  - `registry.defaultConnectors(script: ScenarioScript, secrets: SecretProvider, now: Clock): Connector[]`：剧本里的股票走 Yahoo，加密货币走 Coinbase 的 `{SYM}-USD`，再加 `DEFAULT_MACRO` 的 FRED。FRED 缺 key 时跳过，并在 stderr 打一条警告。
  - `protocol/snapshot.ts` 的 `Manifest`：`scenario`、`seed`、`asOf`、`specCommit: "d3236933aaa0"`、`createdAt`、`seriesCount`、`files: Record<string, string>`（相对路径到 sha256）
  - `exportSnapshot(script: ScenarioScript, seriesHome: string, asOf: UtcString, out: string): Promise<Manifest>`，步骤：
    1. 在 `out/home` 建新目录结构。
    2. 把 `seriesHome` 里 `available_at <= asOf` 的序列行复制到 `out/home/series/series.sqlite`（`ATTACH` 后 `INSERT ... SELECT`）。
    3. 从 `startDate` 到 `asOf` 的 ET 日期，每天 07:00 ET 对新库调用一次 `syncBrokerage` 和 `runDailyReconcile`。价格源是 `new SeriesPriceSource(新库, 那天 07:00)`。
    4. 写 `out/manifest.json`。
  - CLI（commander），bin 名为 `houseview`：

    | 命令 | 做什么 |
    |---|---|
    | `houseview init` | 建 `HOUSEVIEW_HOME` 目录结构 |
    | `houseview series fetch --since DATE [--until DATE]` | 拉默认来源 |
    | `houseview series query ID [--start] [--end] [--as-of ISO]` | 打印 JSON，`--as-of` 默认现在 |
    | `houseview mock init --scenario baseline\|split_2024` | 把剧本复制到 `$HOUSEVIEW_HOME/mock/scenario.yaml`；试跑前在这个副本里加带日期的 fault |
    | `houseview mock sync [--at ISO]` | 依次 generate、sync、对账，打印 SyncReport 和对账结果的 JSON |
    | `houseview snapshot export --as-of ISO --out DIR [--scenario PATH]` | 导出冻结快照 |

- [ ] **Step 1: 写失败的测试**

```ts
test("snapshot has no future data", async () => {
  await exportSnapshot(BASELINE, seriesHomeWithFixtures, AS_OF, out);
  const db = new Database(join(out, "home/series/series.sqlite"), { readonly: true });
  expect(db.prepare("select count(*) n from observations where available_at > ?").get(AS_OF)).toEqual({ n: 0 });
  const cutoff = addDays(etDate(parseUtc(AS_OF)), -1);
  expect(new Ledger(join(out, "home")).transactions().every((t) => t.tradeDate <= cutoff)).toBe(true);
});
test("snapshot detects baseline faults", async () => {
  const kinds = new Set(new Ledger(join(out, "home")).readReconcile()
    .flatMap((r) => r.issues.map((i) => `${r.target}:${i.kind}`)));
  expect(kinds).toContain("2026-03-10:unit_mismatch");
  expect(kinds).toContain("2026-07-14:connection_disabled");
  expect([...kinds].some((k) => k.endsWith(":missing_cost_basis"))).toBe(true);
});
test("manifest hashes match files", async () => { /* ... */ });
test("cli init and mock sync", async () => { /* HOUSEVIEW_HOME 指到临时目录，用 execa 调用构建好的 bin */ });
```

  e2e 用的序列数据，由一个 fixture 用 `SqliteSeriesStore` 直接写入合成行情：每个交易日、每个标的都有一条。这里不走 HTTP。
- [ ] **Step 2: 运行，确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行，确认通过**：`pnpm test && pnpm typecheck && pnpm lint`
- [ ] **Step 5: 手工冒烟**（需要联网，FRED key 可选），依次运行：
  1. `pnpm houseview init`
  2. `pnpm houseview series fetch --since 2025-11-01`
  3. `pnpm houseview mock init --scenario baseline`
  4. `pnpm houseview mock sync`
  5. `pnpm houseview snapshot export --as-of 2026-03-12T12:00:00Z --out evals/scenarios/baseline-2026-03-12`

  预期：对账里出现 KO 的 `unit_mismatch`，`git status` 看不到 `evals/scenarios/`。
- [ ] **Step 6: Commit**：`git commit -m "feat: CLI and frozen scenario snapshot export"`
