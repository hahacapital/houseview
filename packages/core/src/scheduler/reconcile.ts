import { createHash } from "node:crypto";
import type { DaemonServices } from "../daemon/services.js";
import type { JobEnv, JobResult } from "../jobs/registry.js";
import type { Job } from "../state/store.js";
import { type IssueView, reconcileStatus } from "../tools/portfolio.js";
import type { AlertMessage, NumRef } from "./push.js";

/** Hashes of the differences in the last reconcile result that was looked at. */
const PUSHED = "reconcile:pushed";

/** A difference counts as the same one tomorrow when these match. */
function issueHash(i: IssueView): string {
	return createHash("sha256")
		.update(
			JSON.stringify([i.kind, i.accountId, i.symbol, i.hint, i.delta.value]),
		)
		.digest("hex")
		.slice(0, 16);
}

function accountNames(svc: DaemonServices): Map<string, string> {
	try {
		return new Map(
			svc.ctx.ledger.readAccounts().accounts.map((a) => [a.id, a.name]),
		);
	} catch {
		return new Map();
	}
}

/** One line of the push, its numbers added to `refs`. */
function line(i: IssueView, name: string, refs: NumRef[]): string {
	const n = (v: IssueView["expected"]) => {
		refs.push({ value: v.value as string, ref: v.ref });
		return v.value as string;
	};
	switch (i.kind) {
		case "unit_mismatch":
			return `${name} ${i.symbol}：按成交推算应有 ${n(i.expected)}，快照里是 ${n(i.actual)}，差 ${n(i.delta)}${
				i.hint === "split_without_activity"
					? "（这段时间有拆股，但没有对应的拆股记录）"
					: ""
			}`;
		case "connection_disabled":
			return `${name}：连接已失效，持仓停在旧数据`;
		case "missing_cost_basis":
			return `${name} ${i.symbol}：缺成本价`;
		default:
			return `${name}${i.symbol ? ` ${i.symbol}` : ""}：${i.kind}`;
	}
}

/**
 * Daily chain step `reconcile.push` (plan 6 E2): push the differences in the
 * latest reconcile result that were not in the previous one looked at. Text
 * is written by code; every number carries its `rec` ref. A first sync's
 * "no baseline" is not a difference worth a push.
 */
export async function reconcilePushJob(
	svc: DaemonServices,
	_job: Job,
	env: JobEnv,
): Promise<JobResult> {
	const st = reconcileStatus(svc.ctx);
	if (st.target === null)
		return { status: "succeeded", detail: "还没有对账结果" };
	const issues = st.issues.filter((i) => i.kind !== "no_baseline");
	const hashes = issues.map(issueHash);
	const before = new Set(
		JSON.parse(svc.state.kvGet(PUSHED) ?? "[]") as string[],
	);
	const fresh = issues.filter((_, k) => !before.has(hashes[k] as string));
	if (fresh.length > 0) {
		const names = accountNames(svc);
		const refs: NumRef[] = [];
		const lines = fresh.map((i) =>
			line(i, names.get(i.accountId) ?? i.accountId, refs),
		);
		const m: AlertMessage = {
			kind: "reconcile",
			title: "对账发现新差异",
			body: `${st.target} 的持仓和成交记录对不上：\n${lines.map((l) => `• ${l}`).join("\n")}\n数据没有被改动，请核对券商记录。`,
			refs,
		};
		env.push.enqueue(m, `reconcile:${st.checkedAt}`, { countsTowardCap: true });
	}
	svc.state.kvSet(PUSHED, JSON.stringify(hashes));
	return {
		status: "succeeded",
		detail: `${issues.length} 条差异，新出现 ${fresh.length} 条`,
	};
}
