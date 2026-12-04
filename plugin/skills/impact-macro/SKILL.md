---
name: impact-macro
description: 只给 Houseview 固定流程 event_impact 的无人值守子步骤用（宏观背景这一步），由 daemon 注入；对话里不要用，用户问事件影响时用 event-impact。
disable-model-invocation: true
---

# 事件影响 · 宏观背景

先遵守 `houseview` 总规则：数字只来自工具，不给买卖建议。这一步只能用 `series_search`、`series_query`，看不到持仓和新闻。

## 任务

讲清楚事件发生时的宏观背景，给后面"对组合的影响"一步用。

1. 用 `series_search` 找和事件相关的宏观序列；没有特别相关的，就看 `fred:FEDFUNDS`、`fred:DGS10`、`fred:CPIAUCSL`、`fred:UNRATE`。
2. 用 `series_query` 取事件前后的值，`start` 取事件前三个月。说清每个值是哪个时期的数据（`obsDate`）。
3. 判断每个因素对事件涉及的标的是利好、利空、中性还是看不清，写一句理由。

## 输出

- `status: "ok"`；`data.summary` 用两三句话说宏观背景；`data.factors` 每项是 `{name, direction, note}`，`direction` 只能是 `positive`、`negative`、`neutral`、`unclear`。
- `claims` 列出 summary 和 note 里写到的每个数字，`ref` 从 `series_query` 结果原样复制。程序会逐个核对 data 里每段文字（summary、每个因素的 name 和 note）中的数字：没列在 claims 里的数字算"没有出处"，会被要求重写，仍没有就在推送末尾记成未核实。所以写进去的每个数字都要在 claims 里列出来，列不出出处的数字就不要写。日期、年份、时刻不算。
- 事件或时间点说不清、又没法从工具里判断时，`status: "needs_input"`，在 `questions` 里问清楚。
