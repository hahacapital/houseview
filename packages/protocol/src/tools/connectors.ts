import { z } from "zod";
import { zSlug } from "../config.js";
import {
	CONNECTOR_TEST_TIMEOUT_SEC,
	MAX_CONNECTOR_CODE_BYTES,
	zConnectorSpec,
} from "../connectors.js";
import { zIsoDate } from "../decimal.js";
import type { ToolSpec } from "./index.js";

const zSha256 = z.string().regex(/^[0-9a-f]{64}$/, "64 位小写十六进制");

/** Agent-written sandboxed connectors (plan 6 part I). Main agent only. */
export const CONNECTORS_TOOLS: readonly ToolSpec[] = [
	{
		name: "connector_propose",
		scope: "connectors",
		mainOnly: true,
		description:
			"提交一个你写的另类数据连接器（还不会运行、不会入库）。code 是一个只用 Python 标准库的 main.py：从标准输入读 JSON {secrets, since, until, series}（secrets 只含 spec.secrets 里已授权给 agent:<id> 的 Vault 条目），只能用 HTTPS（443 端口）访问 spec.domains 里的域名及其子域（经 HTTPS_PROXY），标准输出每行一条 JSON {series_id, obs_date, value, available_at?, vintage?}。available_at 不写时按 obs_date + release_lag_days 的美东 0 点算，写了就必须是数据真实公开的时刻。序列存为 alt:<connector_id>:<series id>。返回 staging_sha256，下一步调 connector_test。",
		input: z.object({
			spec: zConnectorSpec,
			code: z
				.string()
				.min(1)
				.refine(
					(s) => Buffer.byteLength(s, "utf8") <= MAX_CONNECTOR_CODE_BYTES,
					{ message: `代码不能超过 ${MAX_CONNECTOR_CODE_BYTES / 1024} KB` },
				),
		}),
	},
	{
		name: "connector_test",
		scope: "connectors",
		mainOnly: true,
		description: `在沙箱里试跑一次 connector_propose 提交的连接器（最长 ${CONNECTOR_TEST_TIMEOUT_SEC} 秒），结果不入库：返回 ok、行数、每条序列的起止日期和条数、前 10 行样本、实际访问的域名、stderr 末尾和错误。ok 为 true 后才能用 config_propose {target: "connector_install"} 提议安装；把域名、历史长度、发布延迟的处理和样本告诉用户。沙箱不可用（macOS、没装 bubblewrap）时 ok 为 false 并说明原因，不会在沙箱外运行。`,
		input: z.object({
			id: zSlug,
			staging_sha256: zSha256,
			since: zIsoDate.optional(),
		}),
	},
];
