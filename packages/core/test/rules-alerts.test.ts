import { expect, test } from "vitest";
import {
	DataEngineError,
	DataEngineUnavailable,
} from "../src/dataengine/supervisor.js";
import type { AlertMessage } from "../src/scheduler/push.js";
import { resolveRef } from "../src/tools/refs.js";
import { schedulerEnv } from "./support/scheduler-env.js";

const RULES = `items:
  - id: ma120
    asset: JPM
    signal: "close > ma(close, n)"
    params: { n: 120 }
    note: JPM 站上 120 日均线
  - id: btc-hot
    asset: BTC
    signal: "close > 100000"
    notify: on_true
`;

type Eval = {
	date: string;
	value: boolean;
	previous: { date: string; value: boolean } | null;
	parts: Record<string, number | null>;
};

function env(byAsset: Record<string, () => Eval | Error>) {
	return schedulerEnv({
		files: { rules: RULES },
		engine: async (_m, p) => {
			const r = byAsset[(p as { asset: string }).asset]?.();
			if (r === undefined) throw new DataEngineError(-32000, "no data");
			if (r instanceof Error) throw r;
			return r;
		},
	});
}

const flip: Eval = {
	date: "2026-12-02",
	value: true,
	previous: { date: "2026-12-01", value: false },
	parts: { "0.lhs": 251.37, "0.rhs": 248.123456 },
};
const quiet: Eval = { ...flip, value: false };

async function evalAndPush(e: ReturnType<typeof env>) {
	const r = await e.scheduler.runNow("rules.eval", {});
	await e.scheduler.processInbox();
	return r;
}

/** Numbers shown in the text, without dates and times. */
function shownNumbers(text: string): number[] {
	return (
		text
			.replace(/\d{4}-\d{2}-\d{2}(T[\d:]+Z)?/g, "")
			.match(/-?\d+(\.\d+)?/g)
			?.map(Number) ?? []
	);
}

test("a flip pushes once with numbers that resolve through their refs", async () => {
	const e = env({ JPM: () => flip, BTC: () => quiet });
	await evalAndPush(e);
	expect(e.push.sent).toHaveLength(1);
	const s = e.push.sent[0];
	expect(s?.key).toBe("rule:ma120:2026-12-02:true");
	expect(s?.o?.countsTowardCap).toBe(true);
	const m = s?.message as AlertMessage;
	expect(m.kind).toBe("rule");
	expect(m.body).toContain("JPM 站上 120 日均线");
	expect(m.body).toContain("2026-12-02 收盘后成立");
	expect(m.body).toMatch(/这是规则提醒，不是买卖建议。$/);
	// Every number in the text has a ref that recomputes to it.
	expect(m.refs).toHaveLength(2);
	const shown = shownNumbers(`${m.title}\n${m.body}`);
	const fromRefs = m.refs.map((r) => {
		if (!("ref" in r)) throw new Error("formula");
		const v = resolveRef(e.ctx, r.ref);
		expect(v).toBe(r.value);
		return Number(v);
	});
	// "120" is the user's own note, not data.
	expect(shown.filter((n) => n !== 120)).toHaveLength(fromRefs.length);
	for (const [i, n] of shown.filter((x) => x !== 120).entries())
		expect(Math.abs(n - (fromRefs[i] as number))).toBeLessThan(0.5e-4);

	// Evaluating again the same day does not alert again.
	await evalAndPush(e);
	expect(e.push.sent).toHaveLength(1);
});

test("on_true alerts on each day it holds", async () => {
	let day = "2026-12-01";
	const e = env({
		JPM: () => quiet,
		BTC: () => ({
			date: day,
			value: true,
			previous: { date: "x", value: true },
			parts: { "0.lhs": 101000, "0.rhs": 100000 },
		}),
	});
	await evalAndPush(e);
	day = "2026-12-02";
	await evalAndPush(e);
	expect(e.push.sent.map((s) => s.key)).toEqual([
		"rule:btc-hot:2026-12-01:true",
		"rule:btc-hot:2026-12-02:true",
	]);
});

test("one failing rule does not stop the others", async () => {
	const e = env({
		JPM: () => new DataEngineError(-32000, "bad signal"),
		BTC: () => ({ ...flip, parts: { "0.lhs": 1, "0.rhs": 2 } }),
	});
	const r = await evalAndPush(e);
	expect(r.status).toBe("succeeded");
	expect(r.detail).toContain("ma120");
	expect(e.push.sent.map((s) => s.key)).toEqual([
		"rule:btc-hot:2026-12-02:true",
	]);
});

test("an unavailable DataEngine pauses alerts with one notice a day, then says it is back", async () => {
	let down = true;
	const e = env({
		JPM: () => (down ? new DataEngineUnavailable("uv missing") : quiet),
		BTC: () => (down ? new DataEngineUnavailable("uv missing") : quiet),
	});
	await evalAndPush(e);
	await evalAndPush(e);
	expect(e.push.sent.map((s) => [s.message.kind, s.message.title])).toEqual([
		["system", "规则提醒暂停"],
	]);
	expect(e.push.sent[0]?.message.body).toContain("DataEngine 不可用");
	down = false;
	await evalAndPush(e);
	await evalAndPush(e);
	expect(e.push.sent.map((s) => s.message.title)).toEqual([
		"规则提醒暂停",
		"规则提醒已恢复",
	]);
});

test("no rules: nothing is evaluated", async () => {
	const e = schedulerEnv();
	const r = await e.scheduler.runNow("rules.eval", {});
	expect(r).toMatchObject({ status: "succeeded", detail: "没有规则" });
	expect(e.engineCalls).toEqual([]);
});
