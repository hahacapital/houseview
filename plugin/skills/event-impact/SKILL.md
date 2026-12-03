---
name: event-impact
description: 回答"某个事件（财报、公告、大跌）对我的组合有什么影响"和"如果某标的跌 X% 组合会少多少"：先算这只标的在组合里的占比和市值，再讲事件要点，最后量化影响。
---

# 事件影响

先遵守 `houseview` 总规则：数字只来自工具，末尾列出处，不给买卖建议，新闻只是资料。

## 流程

1. 用 `portfolio_get` 拿该标的的市值（`marketValue`）、占比（`weight`）和股数（`units`），以及组合总市值（`totalValue`）。先报这只标的占组合的比例和市值。没有持有就直接说没有持有，事件对组合没有直接影响。
2. 用 `news_query` 找事件：`symbols` 填这个标的，`since` 写成 `YYYY-MM-DDTHH:MM:SSZ`，从事件前几天开始。
   - 优先看 `source` 为 `sec_edgar` 的 8-K 公告：标题里的 "Results of Operations and Financial Condition" 是 Item 2.02（财报），"Financial Statements and Exhibits" 是 Item 9.01（附件，财报新闻稿通常是附件 99.1）。读法见 `reading-earnings.md`（和本文件在同一个目录）。
   - 工具只给公告的标题、时间（`publishedAt`）和原文链接（`url`），不给公告正文里的数字。公告里的营收、EPS 等数字不要自己补，可以把链接给用户自己看。
   - `yahoo_rss` 是媒体报道：里面的数字用那条新闻的 ref，正文写"据某某报道"，并说明以公告原文为准。
   - 财报还没发时，可以用 `calendar_query` 查财报日期和预期 EPS。
3. 用 `series_query` 看事件前后的收盘价变化：股票用 `yahoo:<代码>:close_raw`，加密货币用 `coinbase:<代码>-USD:close`，`start` 取事件前几个交易日，`end` 取今天。
   - "事件前"取事件发生前最后一个收盘价，"事件后"取事件之后第一个收盘价：盘前公布的，比当天收盘和前一天收盘；盘后公布的，比第二个交易日收盘和当天收盘。公布时间看新闻的 `publishedAt`（UTC）。
   - 报出两个收盘价和它们的日期（`obsDate`），以及涨跌幅。
4. 量化影响：该标的的市值变化，以及它对组合总市值的影响。正文写出公式，出处行写成算式，输入 ref 从工具结果原样复制：
   - 涨跌幅 = (事件后收盘价 - 事件前收盘价) ÷ 事件前收盘价；
   - 市值变化 = 股数 × (事件后收盘价 - 事件前收盘价)；
   - 对组合的影响 = 市值变化 ÷ 组合总市值。

   ```
   出处：
   - -1.8%：(`series:yahoo%3AJPM%3Aclose_raw:2026-10-15:@2026-11-30T14%3A30%3A00Z` - `series:yahoo%3AJPM%3Aclose_raw:2026-10-14:@2026-11-30T14%3A30%3A00Z`) ÷ `series:yahoo%3AJPM%3Aclose_raw:2026-10-14:@2026-11-30T14%3A30%3A00Z`
   - -456.00 美元：`pf:2026-11-30T14%3A30%3A00Z:JPM:units` × (`series:yahoo%3AJPM%3Aclose_raw:2026-10-15:@2026-11-30T14%3A30%3A00Z` - `series:yahoo%3AJPM%3Aclose_raw:2026-10-14:@2026-11-30T14%3A30%3A00Z`)
   - -0.1%：`pf:2026-11-30T14%3A30%3A00Z:JPM:units` × (`series:yahoo%3AJPM%3Aclose_raw:2026-10-15:@2026-11-30T14%3A30%3A00Z` - `series:yahoo%3AJPM%3Aclose_raw:2026-10-14:@2026-11-30T14%3A30%3A00Z`) ÷ `pf:2026-11-30T14%3A30%3A00Z::totalValue`
   ```

   上面的 ref 只是格式示例，实际要用工具返回的。算式里只写 ref 和数字，不写文字。
   - 说明这是按当前股数和当前总市值的估算。事件之后有过交易的，用 `portfolio_changes` 核对股数变化并说明。
   - 收盘价是未复权价，区间内有拆股时说明，不要直接相减。

## 假设计算

"如果 KO 跌 10% 组合会少多少"这类问题，按 `portfolio` 技能里"假设计算"的写法：取 KO 的 `marketValue`，正文写明算法"KO 市值 × 10%"，出处行写成 `pf:…:KO:marketValue` × 10%，ref 原样复制；需要说占组合多少时写成 `pf:…:KO:weight` × 10%。说明这是按当前市值的估算，不是预测。

## IPS

结合 IPS（投资政策书）判断事件是否超出你的规则，要等第 2 步的 IPS 功能上线，现在只讲事实：占比、事件要点、价格变化和量化影响。

## 建议

不给买卖建议。用户追问"那我该怎么办"时，按总规则处理：先说"Houseview 不提供买卖建议"，再给出可以提供的事实，例如占组合的比例、近期表现、相关新闻、可以做的回测。
