import { zRunArgs, zSweepArgs } from "../backtest.js";
import type { ToolSpec } from "./index.js";

export const BACKTEST_TOOLS: readonly ToolSpec[] = [
	{
		name: "backtest_run",
		scope: "backtest",
		readOnly: true,
		description:
			"按规则回测一个标的，每天只用当天能看到的历史数据，返回指标、一直持有的基准指标、交易和资金曲线，每个数字带 ref；结果只是历史回测，不是投资建议。" +
			"默认只给最近 5 笔交易（最新的在前，持仓中的那笔 open 为真）和每年年末的资金曲线（策略 strategy 和一直持有 buy_and_hold 并列，最后一天也算一个点）。" +
			"要看更多交易时传 trades：order 为 latest（最新在前）、earliest（最早在前）、best（收益最高在前）或 worst（收益最低在前），offset 跳过前几笔，limit 每次最多 20 笔；trades_more 为真表示后面还有。" +
			"要看更细的资金曲线时传 equity：every 为 year、quarter 或 month，from、to 限定日期，最多 60 个点（超过时只给最后 60 个，equity_truncated 为真）。",
		input: zRunArgs,
	},
	{
		name: "backtest_sweep",
		scope: "backtest",
		readOnly: true,
		description:
			"对规则的参数网格逐个回测，按 split 分训练期和测试期，每天只用当天能看到的历史数据，返回每组参数的指标和稳定性，每个数字带 ref；结果只是历史回测，不是投资建议。" +
			"best 是训练期夏普最高的那组的序号，best_row 给出它训练期和测试期的全部指标。" +
			"rows 按网格顺序列出各组，默认前 10 组，每组只有参数、训练期夏普、测试期夏普和测试期交易次数；rows_more 为真表示后面还有。" +
			"要看后面的组传 rows.offset，rows.limit 每次最多 50 组；要看各组全部指标传 rows.full 为真，这时 limit 最多 10。",
		input: zSweepArgs,
	},
];
