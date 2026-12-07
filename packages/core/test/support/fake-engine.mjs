// Fake DataEngine: NDJSON JSON-RPC on stdio. Methods: echo, env, slow {ms}, hang, crash, garbage, pid, err, big {n}
// hold answers with its params once the test releases it: each SIGUSR2 releases one hold
// (the oldest waiting, or the next to arrive), so tests need no wall-clock sleeps.
// backtest_run answers with a valid synthetic result after --delay=<ms> (default 0) with --trades=<n>
// trades (default 1, the last one open); without --backtest it is left unanswered (hangs).
// backtest_sweep answers (with --backtest) with --rows=<n> rows (default 2), row i with params {n: i}.
import { createInterface } from "node:readline";

const arg = (name, dflt) => {
	const a = process.argv.find((x) => x.startsWith(`--${name}=`));
	return a === undefined ? dflt : Number(a.slice(name.length + 3));
};
const backtest = process.argv.includes("--backtest");

/** A result that passes zBacktestResult; trade i has entry_price 100 + i. */
function backtestResult(rule, n) {
	const trades = Array.from({ length: n }, (_, i) => {
		const open = i === n - 1;
		return {
			entry_date: "2026-01-05",
			entry_price: 100 + i,
			exit_date: open ? null : "2026-01-06",
			exit_price: open ? null : 101 + i,
			shares: 1,
			pnl: 1,
			return: i / 1000,
			open,
		};
	});
	const metrics = {
		total_return: 0.1,
		cagr: 0.2,
		max_drawdown: -0.05,
		sharpe: 1.5,
		win_rate: 1,
		trades: Math.max(0, n - 1),
		exposure: 0.5,
	};
	const equity = [
		{ date: "2026-01-05", value: 10000 },
		{ date: "2026-01-06", value: 11000 },
	];
	return {
		asset: rule.asset,
		kind: "equity",
		period: rule.period,
		days: 2,
		warmup_end: null,
		metrics,
		benchmark: metrics,
		trades,
		equity,
		benchmark_equity: equity,
		warnings: [],
		data: [],
	};
}

/** A result that passes zSweepResult; row i has params {n: i} and test sharpe i / 10. */
function sweepResult(n) {
	const m = (i) => ({
		total_return: 0.1,
		cagr: 0.2,
		max_drawdown: -0.05,
		sharpe: i / 10,
		win_rate: 0.5,
		trades: 30,
		exposure: 0.5,
	});
	return {
		rows: Array.from({ length: n }, (_, i) => ({
			params: { n: i },
			train: m(i),
			test: m(i),
		})),
		best: n - 1,
		sensitivity: { test_sharpe_same_sign_fraction: 1 },
		warnings: [],
	};
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let releases = 0;
const holders = [];
process.on("SIGUSR2", () => {
	const h = holders.shift();
	if (h) h();
	else releases++;
});
const released = () => {
	if (releases > 0) {
		releases--;
		return Promise.resolve();
	}
	return new Promise((r) => holders.push(r));
};
// Unlike the real engine this one answers concurrently, so tests can force out-of-order replies.
// With the "sequential" argument it handles one request at a time, like the real engine.
const sequential = process.argv.includes("sequential");
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
	if (!sequential) return handle(line);
	chain = chain.then(() => handle(line));
});
function handle(line) {
	const { id, method, params } = JSON.parse(line);
	if (sequential && (method === "slowseq" || method === "quick")) {
		return new Promise((r) =>
			setTimeout(() => {
				out({ jsonrpc: "2.0", id, result: params });
				r();
			}, params.ms),
		);
	}
	switch (method) {
		case "hold":
			return released().then(() => out({ jsonrpc: "2.0", id, result: params }));
		case "backtest_run":
			if (!backtest) return;
			return void setTimeout(
				() =>
					out({
						jsonrpc: "2.0",
						id,
						result: backtestResult(params.rule, arg("trades", 1)),
					}),
				arg("delay", 0),
			);
		case "backtest_sweep":
			if (!backtest) return;
			return out({ jsonrpc: "2.0", id, result: sweepResult(arg("rows", 2)) });
		case "echo":
			return out({ jsonrpc: "2.0", id, result: params });
		case "env":
			return out({ jsonrpc: "2.0", id, result: process.env });
		case "slow":
			return void setTimeout(
				() => out({ jsonrpc: "2.0", id, result: params }),
				params.ms,
			);
		case "hang":
			return;
		case "crash":
			return process.exit(3);
		case "garbage":
			return void process.stdout.write("not json\n");
		case "pid":
			return out({ jsonrpc: "2.0", id, result: process.pid });
		case "err":
			return out({
				jsonrpc: "2.0",
				id,
				error: { code: -32602, message: "bad rule" },
			});
		case "big":
			return out({ jsonrpc: "2.0", id, result: "x".repeat(params.n) });
		case "noise":
			console.error("line1\nline2");
			return out({ jsonrpc: "2.0", id, result: null });
	}
}
process.stdin.on("end", () => process.exit(0));
