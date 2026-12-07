import { z } from "zod";
import { zBacktestRule, zSweepArgs } from "../backtest.js";
import type { ToolSpec } from "./index.js";

export const BACKTEST_TOOLS: readonly ToolSpec[] = [
	{
		name: "backtest_run",
		scope: "backtest",
		readOnly: true,
		description:
			"按规则回测一个标的，每天只用当天能看到的历史数据，返回指标、基准、交易（超过 200 笔时只给最后 200 笔）和月末资金曲线，每个数字带 ref；结果只是历史回测，不是投资建议。",
		input: z.strictObject({ rule: zBacktestRule }),
	},
	{
		name: "backtest_sweep",
		scope: "backtest",
		readOnly: true,
		description:
			"对规则的参数网格逐个回测，按 split 分训练期和测试期，每天只用当天能看到的历史数据，返回每组参数的指标和稳定性；结果只是历史回测，不是投资建议。",
		input: zSweepArgs,
	},
];
