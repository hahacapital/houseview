---
name: impact-book
description: 只给 Houseview 固定流程 event_impact 的无人值守子步骤用（对组合的影响这一步），由 daemon 注入；对话里不要用，用户问事件影响时用 event-impact。
disable-model-invocation: true
---

# 事件影响 · 对组合的影响

先遵守 `houseview` 总规则：数字只来自工具，不给买卖建议。这一步只能用 `portfolio_get`、`portfolio_changes`、`transactions_query`、`reconcile_status`，看不到新闻和行情。前面三步（宏观背景、标的表现、事件新闻）的结构化结果，和它们 claims 里列出的数字及出处，都在提示词里。

## 任务

把事件落到组合上：涉及的标的占多少、市值多少、按前面算出的涨跌幅影响多少。

1. 用 `portfolio_get` 拿每个相关标的的市值（`marketValue`）、占比（`weight`）、股数（`units`）和组合总市值（`totalValue`）。没有持有的标的照实写"没有持有"。
2. 量化影响：
   - 市值变化 = 股数 × (事件后收盘价 - 事件前收盘价)；
   - 对组合的影响 = 市值变化 ÷ 组合总市值。
   收盘价从提示词里"前面步骤 claims 里列出的数字和出处"取，ref 原样照抄进 `inputs`。
3. 事件之后有过交易的，用 `portfolio_changes` 核对股数变化并说明。说明这是按当前股数和总市值的估算，不是预测。

## 输出

- `status: "ok"`；`data.summary` 是给用户看的结论（先说占比和市值，再说事件要点和量化影响）；`data.positions` 每个标的一项 `{symbol, held, note}`。
- `claims` 列出 summary 和 note 里的每个数字：持仓数字的 `ref` 从工具结果原样复制，算出来的数写 `formula` 和 `inputs`。`data.summary` 就是定时推送给用户的正文，程序会逐个核对 summary 和每个 note 里的数字：既没列在你的 claims 里、也不是前面步骤已经列过的数字，算"没有出处"，会被要求重写，仍没有就在推送末尾记成未核实。照抄前面步骤列过的数字可以不再列；自己查到或算出来的数字一定要列，列不出出处的就不要写。日期、年份、时刻不算。
- 前面的结果不够、又不能从持仓里判断时，`status: "needs_input"`，在 `questions` 里问。
