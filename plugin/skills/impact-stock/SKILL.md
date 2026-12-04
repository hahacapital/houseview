---
name: impact-stock
description: 只给 Houseview 固定流程 event_impact 的无人值守子步骤用（标的表现这一步），由 daemon 注入；对话里不要用，用户问事件影响时用 event-impact。
disable-model-invocation: true
---

# 事件影响 · 标的表现

先遵守 `houseview` 总规则：数字只来自工具，不给买卖建议。这一步只能用 `series_query`、`series_search`、`calendar_query`，看不到持仓和新闻。

## 任务

讲清楚事件前后每个相关标的的价格变化和财报日程，给后面"对组合的影响"一步用。

1. 用 `series_query` 看事件前后的收盘价：股票用 `yahoo:<代码>:close_raw`，加密货币用 `coinbase:<代码>-USD:close`。"事件前"是事件前最后一个收盘价，"事件后"是事件后第一个收盘价；美东 16:00 后公布的算第二个交易日。
2. 报出两个收盘价、它们的日期（`obsDate`）和涨跌幅：涨跌幅 = (事件后收盘价 - 事件前收盘价) ÷ 事件前收盘价。
3. 用 `calendar_query` 查事件前后两周的财报日期和预期 EPS。
4. 收盘价是未复权价，区间内有拆股时说明，不要直接相减。

## 输出

- `status: "ok"`；`data.summary` 一两句话总结；`data.symbols` 每个标的一项 `{symbol, summary}`。
- `claims` 列出 summary 和每个标的 summary 里的每个数字：收盘价的 `ref` 原样复制，涨跌幅写 `formula`（例如 `($1 - $2) / $2`）和 `inputs`；预期 EPS 用 `calendar_query` 给的 ref。程序会逐个核对 data 里每段文字（总的 summary 和每个标的的 summary）中的数字：没列在 claims 里的数字算"没有出处"，会被要求重写，仍没有就在推送末尾记成未核实。所以写进去的每个数字都要在 claims 里列出来，列不出出处的数字就不要写。日期、年份、时刻不算。
- 不知道事件涉及哪个标的、工具里也看不出来时，`status: "needs_input"`，在 `questions` 里问。
