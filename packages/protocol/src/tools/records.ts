import { z } from "zod";
import { zNumberUse } from "../runs.js";
import type { ToolSpec } from "./index.js";

/** Longest text a record tool accepts in one call. */
export const RECORD_TEXT_MAX = 20000;

const zRef = z.string().min(1).max(500);

/** A conclusion file name part: lower-case ASCII words joined by "-". */
export const zConclusionSlug = z
	.string()
	.min(1)
	.max(60)
	.regex(
		/^[a-z0-9]+(?:-[a-z0-9]+)*$/,
		"slug 只能是小写字母、数字和连字符，如 nvda-earnings-q3",
	);

/**
 * Write tools a token may carry: research_append, conclusion_record (plan 6
 * part F4). Each write checks again, in the same transaction, that the
 * token's attempt is still running, so late writes from an ended attempt are
 * refused with -32001.
 */
export const RECORDS_TOOLS: readonly ToolSpec[] = [
	{
		name: "research_append",
		scope: "records",
		description:
			"把一段研究笔记（中间发现、查过的数据、待核实的点）追加到本次运行的研究记录里，refs 写这段用到的工具 ref。只追加、不能改。返回写到哪个文件。",
		input: z.object({
			text: z.string().min(1).max(RECORD_TEXT_MAX),
			refs: z.array(zRef).max(200).optional(),
		}),
	},
	{
		name: "conclusion_record",
		scope: "records",
		description:
			"把一条结论存成 conclusions/<美东日期>-<slug>.md。body_md 是正文（Markdown）；numbers 列出正文里用到的每个数字：value 照正文写法，ref 是工具返回的 ref，算出来的数写 formula 和 inputs。同名文件已存在时另存为 -2、-3，不覆盖。返回文件路径。",
		input: z.object({
			slug: zConclusionSlug,
			title: z.string().min(1).max(200),
			body_md: z.string().min(1).max(RECORD_TEXT_MAX),
			numbers: z.array(zNumberUse).max(200),
		}),
	},
];
