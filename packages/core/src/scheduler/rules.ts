import { existsSync } from "node:fs";
import type { AlertRule, IsoDate, UtcString } from "@houseview/protocol";
import { makeRef } from "@houseview/protocol";
import { z } from "zod";
import type { DaemonServices } from "../daemon/services.js";
import {
	type DataEngine,
	DataEngineUnavailable,
} from "../dataengine/supervisor.js";
import type { JobEnv, JobResult } from "../jobs/registry.js";
import type { Job } from "../state/store.js";
import { atomicCreateText } from "../store/files.js";
import { etDate, isoUtc } from "../time.js";
import { escapeToken, runIdOf, runRecordPath } from "../tools/backtest.js";
import { type AlertMessage, fmtNum, type NumRef } from "./push.js";

const zSignalEval = z.object({
	date: z.string(),
	value: z.boolean(),
	previous: z.object({ date: z.string(), value: z.boolean() }).nullable(),
	parts: z.record(z.string(), z.number().nullable()).default({}),
});

/** The rule on the last trading day visible at as_of, and on the day before it. */
export type SignalEval = z.infer<typeof zSignalEval>;

/**
 * Typed `signals_eval` (the backtest's own signal evaluator, so an alert and a
 * backtest of the same rule never disagree). `parts` holds each comparison's
 * sides on `date`, keyed "<i>.lhs" / "<i>.rhs".
 */
export async function signalsEval(
	engine: DataEngine,
	a: {
		asset: string;
		signal: string;
		params?: Record<string, number>;
		as_of: UtcString;
	},
): Promise<SignalEval> {
	const r = await engine.call("signals_eval", {
		asset: a.asset,
		signal: a.signal,
		...(a.params ? { params: a.params } : {}),
		as_of: a.as_of,
	});
	return zSignalEval.parse(r);
}

/** Set while the DataEngine is down; the first success after it pushes "resumed". */
const ENGINE_DOWN = "rules:engine_down";

/**
 * Store one evaluation as a run record under runs/backtests/, so the numbers
 * in the alert resolve through `bt:` refs. The id is the hash of everything
 * but the result; a record is written once and never changed.
 */
function recordEval(
	home: string,
	rule: AlertRule,
	asOf: UtcString,
	r: SignalEval,
): string {
	const identity = {
		tool: "signals_eval",
		asOf,
		rule: {
			asset: rule.asset,
			signal: rule.signal,
			...(rule.params ? { params: rule.params } : {}),
		},
	};
	const runId = runIdOf(identity);
	const path = runRecordPath(home, runId);
	if (!existsSync(path))
		atomicCreateText(path, `${JSON.stringify({ ...identity, result: r })}\n`);
	return runId;
}

const ORDINAL = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

/** The alert text; each shown value is listed in refs with its `bt` ref. */
export function ruleMessage(
	rule: AlertRule,
	r: SignalEval,
	runId: string,
): AlertMessage {
	const refs: NumRef[] = [];
	const shown = (key: string): string | null => {
		const v = r.parts[key];
		if (v === null || v === undefined) return null;
		refs.push({
			value: v,
			ref: makeRef({
				kind: "bt",
				runId,
				pointer: `/result/parts/${escapeToken(key)}`,
			}),
		});
		return fmtNum(v, 4);
	};
	const indexes = [
		...new Set(Object.keys(r.parts).map((k) => k.split(".")[0] as string)),
	].sort((a, b) => Number(a) - Number(b));
	const lines = indexes.flatMap((i, k) => {
		const lhs = shown(`${i}.lhs`);
		const rhs = shown(`${i}.rhs`);
		if (lhs === null && rhs === null) return [];
		const name =
			indexes.length === 1
				? "比较"
				: `比较${ORDINAL[k] ?? `（第 ${k + 1} 个）`}`;
		return [`${name}：左边 ${lhs ?? "无数据"}，右边 ${rhs ?? "无数据"}`];
	});
	const note = rule.note ? `（${rule.note}）` : "";
	return {
		kind: "rule",
		title: `规则提醒：${rule.id}`,
		body: [
			`规则 ${rule.id}${note}在 ${r.date} 收盘后${r.value ? "成立" : "不成立"}（${rule.asset}）。`,
			...lines,
			"这是规则提醒，不是买卖建议。",
		].join("\n"),
		refs,
	};
}

/**
 * Job `rules.eval` (plan 6 E3, S24): evaluate every enabled rule in
 * rules.yaml as of now. A hit is written to the inbox as
 * `rule:<id>:<date>:<value>`, so evaluating again the same day alerts once;
 * the inbox handler pushes it. One failing rule does not stop the others; a
 * DataEngine that cannot start pauses all of them with one notice a day.
 */
export async function rulesEvalJob(
	svc: DaemonServices,
	_job: Job,
	env: JobEnv,
): Promise<JobResult> {
	const rules = (svc.config?.config().rules.items ?? []).filter(
		(r) => r.enabled,
	);
	if (rules.length === 0) return { status: "succeeded", detail: "没有规则" };
	const now = svc.runtime.clock();
	const asOf = isoUtc(now);
	const today: IsoDate = etDate(now);
	const st = svc.state;
	let hits = 0;
	const errors: string[] = [];
	for (const rule of rules) {
		let r: SignalEval;
		try {
			r = await signalsEval(svc.ctx.dataengine, {
				asset: rule.asset,
				signal: rule.signal,
				...(rule.params ? { params: rule.params } : {}),
				as_of: asOf,
			});
		} catch (e) {
			if (e instanceof DataEngineUnavailable) {
				st.kvSet(ENGINE_DOWN, today);
				env.push.enqueue(
					{
						kind: "system",
						title: "规则提醒暂停",
						body: `规则提醒暂停：DataEngine 不可用（${e.reason.slice(0, 200)}）。恢复后会再通知。`,
					},
					`rules:engine_down:${today}`,
				);
				env.log({ job: "rules.eval", error: e.message });
				return { status: "succeeded", detail: "DataEngine 不可用，本轮跳过" };
			}
			const msg = e instanceof Error ? e.message : String(e);
			errors.push(`${rule.id}：${msg.slice(0, 200)}`);
			env.log({ job: "rules.eval", rule: rule.id, error: msg });
			continue;
		}
		if (st.kvGet(ENGINE_DOWN) !== null) {
			env.push.enqueue(
				{
					kind: "system",
					title: "规则提醒已恢复",
					body: "DataEngine 已恢复，规则提醒照常运行。",
				},
				`rules:engine_up:${asOf}`,
			);
			st.kvDelete(ENGINE_DOWN);
		}
		const hit =
			rule.notify === "flip"
				? r.previous !== null && r.previous.value !== r.value
				: r.value;
		if (!hit) continue;
		const runId = recordEval(svc.runtime.home, rule, asOf, r);
		if (
			st.inboxPut("rule", `rule:${rule.id}:${r.date}:${r.value}`, {
				message: ruleMessage(rule, r, runId),
			})
		)
			hits++;
	}
	return {
		status: "succeeded",
		detail: `${rules.length} 条规则，新提醒 ${hits} 条${errors.length ? `；失败：${errors.join("；")}` : ""}`,
	};
}
