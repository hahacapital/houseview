---
name: portfolio
description: 回答持仓、市值、占比、盈亏、持仓变化、交易流水、对账差异、拆股和账户连接状态的问题。
---

# 持仓

先遵守 `houseview` 总规则：数字只来自工具，末尾列出处，不给买卖建议。

## 持仓和占比

- 用 `portfolio_get`。它已经跨账户按标的合并，股票和加密货币放在一起；总市值（`totalValue`）、各标的市值（`marketValue`）、占比（`weight`）、浮动盈亏（`unrealizedPnl`）都是预先算好的，直接引用对应的 ref，不要自己再算一遍。
- `weight` 是小数，0.042 写成 4.2%。
- 回答持仓总览时说明这是所有账户合并后的结果：股票、ETF 和加密货币合在一起算总市值和占比。
- 总览表默认只放市值和占比两列；用户问到股数、成本或盈亏时再加对应的列，或者只说盈亏最大的几只。每个数字都要有出处行，列越少越容易核对。
- 问某个标的在几个账户里一共多少：报合并后的 `units`，需要时用 `byAccount` 说明各账户分别多少。
- `unpriced` 里的标的没有价格，不计入市值；`nonUsd` 里的标的不是美元计价，没有合并进来。出现时要说明。

## 成本价

- 某个标的的 `costValue` 或 `unrealizedPnl` 为 null，说明缺成本价：直接说缺少成本价，因此无法计算盈亏。不要估，不要用其他价格代替。

## 连接状态

- 看 `accounts` 里每个账户的 `stale` 和 `staleReason`：
  - `disabled`：连接已失效，需要重新授权；
  - `old_snapshot`：数据停在旧的时点，没有更新；
  - `behind_others`：比其他账户晚一天；
  - `no_snapshot`：还没有任何持仓数据。
- 只要账户 `stale`，就说明它的数据可能不是最新的，并说出最后同步的时间（`snapshotAsOf`）和对应的持仓日期（`stateDate`）。连接失效时说明需要重新授权，这一版还不能通过对话重新授权。

## 对账

- 用 `reconcile_status`，逐条报出差异：账户、标的、预期（`expected`）、实际（`actual`）、差多少（`delta`），每个数字带 ref。
- 强调 Houseview 只提醒，不会自动修正持仓。
- 需要追查时用 `transactions_query` 查这个标的在 `baseline` 到 `target` 之间的流水。
- 四类问题：
  - `unit_mismatch`：持仓快照和"上次快照 + 期间流水"推出的股数对不上。`hint` 为 `split_without_activity` 时，可能是拆股但流水里没有拆股记录。
  - `missing_cost_basis`：券商没给这个标的的成本价，无法计算盈亏。
  - `no_baseline`：第一次同步，没有前一天的快照可比，属于正常情况。
  - `connection_disabled`：这个账户的连接已失效，数据停在旧时点，这次没有比对。
- `target` 为 null 表示还没有做过对账，如实说明，不要说"没有差异"。
- `target` 不为 null 且 `issues` 为空，才说最近一次对账没有发现差异，并说出对账的日期（`target`）。

## 持仓变化

- 用 `portfolio_changes(from, to)`，按 `unitsDelta` 报数量有变化的标的，按 `valueDelta` 报市值变化；结果里的 `transactions` 是期间的流水，可以用来解释变化。
- 某一天的持仓通常第二天早上同步后才看得到，所以发生在 D 日的变化会出现在包含 D+1 的区间里。问"过去一个月"时，`to` 用今天。
- 数量没变、只有市值变化的，是价格变动，不是交易。

## 拆股

- 股数突然成倍变化时，用 `transactions_query` 按这个标的查 `type` 为 `SPLIT` 的流水。
- 说明拆股比例（拆股后股数 ÷ 拆股前股数，例如 1 拆 3）、拆股日期（流水的 `tradeDate`），以及总市值不因拆股改变：股数变多，股价同比例变低。

## 假设计算

- 像"KO 跌 10% 组合少多少"这类问题：先用 `portfolio_get` 取 KO 的 `marketValue`，正文写明算法"KO 市值 × 10%"，出处行写成算式，ref 从工具结果原样复制，例如：

  ```
  - 2,345.67 美元：`pf:2026-11-30T14%3A30%3A00Z:KO:marketValue` × 10%
  ```

  算式里只写 ref 和数字，不写文字。
- 说明这是按当前市值的估算，不是预测。
