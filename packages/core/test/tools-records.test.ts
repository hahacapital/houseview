import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RPC_ERR } from "@houseview/protocol";
import { DateTime } from "luxon";
import { afterEach, describe, expect, test } from "vitest";
import { parse } from "yaml";
import { type Daemon, startDaemon } from "../src/daemon/server.js";
import type { DaemonServices } from "../src/daemon/services.js";
import { StateStore } from "../src/state/store.js";
import type { ToolContext } from "../src/tools/context.js";
import { callTool, ToolError } from "../src/tools/registry.js";
import { VaultService } from "../src/vault/service.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary result shapes
type Loose = Record<string, any>;

/** 2026-12-04 03:00Z is still 2026-12-03 in New York. */
const NOW = DateTime.fromISO("2026-12-04T03:00:00Z", { zone: "utc" });
const ET_DAY = "2026-12-03";
const PASS = "hv-test-passphrase-42";

const cleanup: (() => unknown)[] = [];
const homes: string[] = [];
afterEach(async () => {
	for (const f of cleanup.splice(0).reverse()) await f();
	for (const h of homes.splice(0)) {
		expect(filesContaining(h, FAKE_SECRET)).toEqual([]);
		rmSync(h, { recursive: true, force: true });
	}
});

async function env(o: { vault?: boolean } = {}) {
	const home = mkdtempSync(join(tmpdir(), "hv-records-"));
	homes.push(home);
	const clock = () => NOW;
	const state = new StateStore(join(home, "state", "state.sqlite"), clock);
	cleanup.push(() => state.close());
	const ctx = { clock, home } as unknown as ToolContext;
	const services = { state, ctx } as unknown as DaemonServices;
	ctx.services = services;
	if (o.vault) {
		const vault = new VaultService({
			home,
			clock,
			kdf: KDF_TEST,
			keychain: null,
		});
		await vault.init(Buffer.from(PASS), false);
		await vault
			.store()
			.put(
				"fred_key",
				{ kind: "connector_key", connectors: [] },
				Buffer.from(FAKE_SECRET),
			);
		services.vault = vault;
		cleanup.push(() => vault.lock());
	}
	/** A queued job and a running attempt with a records token. */
	const attempt = (key = "brief:1", maxAttempts = 2) => {
		const job = state.enqueueJob({
			kind: "brief",
			key,
			payload: {},
			maxAttempts,
		});
		const { attempt: a, token } = state.startAttempt(job.id, {
			scopes: ["records", "portfolio"],
			ttlSec: 600,
		});
		const info = state.verifyToken(token);
		if (info === null) throw new Error("fresh token does not verify");
		return { job, attempt: a, token, info };
	};
	/** Calls a tool the way tools.call does: the token was verified first. */
	const call = (
		name: string,
		args: unknown,
		token?: ReturnType<typeof attempt>["info"],
	) =>
		callTool(
			ctx,
			name,
			args,
			token === undefined ? "all" : token.scopes,
			token === undefined ? {} : { token },
		) as Promise<Loose>;
	return { home, state, ctx, attempt, call };
}

async function codeOf(p: Promise<unknown>) {
	try {
		await p;
		return null;
	} catch (e) {
		if (e instanceof ToolError) return [e.code, e.rpcCode] as const;
		throw e;
	}
}

const lines = (path: string): Loose[] =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter((l) => l !== "")
				.map((l) => JSON.parse(l))
		: [];

function frontMatter(text: string): Loose {
	const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!m) throw new Error("no front matter");
	return parse(m[1] as string);
}

const conclusion = (slug = "nvda-q3", extra: Loose = {}) => ({
	slug,
	title: "NVDA 三季报对组合的影响",
	body_md: "NVDA 占组合 12.5%。",
	numbers: [
		{ value: "12.5%", ref: "pf:2026-12-03:NVDA:weight", unit: "pct" },
		{
			value: "3.0",
			formula: "$1-$2",
			inputs: ["pos:a:2026-12-03:NVDA:qty", "pf:2026-12-03:NVDA:weight"],
		},
	],
	...extra,
});

describe("research_append", () => {
	test("a running attempt's token writes to runs/<job>/research.jsonl", async () => {
		const t = await env();
		const { job, info } = t.attempt();
		const r = await t.call(
			"research_append",
			{ text: "NVDA 财报前一周涨了 8%", refs: ["series:NVDA.close:x"] },
			info,
		);
		expect(r).toEqual({ path: join("runs", job.id, "research.jsonl") });
		expect(lines(join(t.home, r.path))).toEqual([
			{
				at: "2026-12-04T03:00:00Z",
				job_id: job.id,
				attempt: 1,
				text: "NVDA 财报前一周涨了 8%",
				refs: ["series:NVDA.close:x"],
			},
		]);
	});

	test("after finishAttempt the same token gets -32001 and nothing is written", async () => {
		const t = await env();
		const { job, attempt, info } = t.attempt();
		await t.call("research_append", { text: "first" }, info);
		t.state.finishAttempt(attempt.id, { status: "succeeded" });
		// `info` was verified before the attempt ended: the handler's own check
		// inside the write transaction is what refuses it.
		expect(
			await codeOf(t.call("research_append", { text: "late" }, info)),
		).toEqual(["unauthorized", RPC_ERR.unauthorized]);
		const path = join(t.home, "runs", job.id, "research.jsonl");
		expect(lines(path).map((l) => l.text)).toEqual(["first"]);
	});

	test("attempt 1 timed out: its token is refused, attempt 2's is accepted", async () => {
		const t = await env();
		const first = t.attempt("brief:retry", 2);
		t.state.finishAttempt(first.attempt.id, {
			status: "failed",
			error: "超时",
		});
		const { attempt: a2, token } = t.state.startAttempt(first.job.id, {
			scopes: ["records"],
			ttlSec: 600,
		});
		const second = t.state.verifyToken(token);
		if (second === null) throw new Error("attempt 2 token does not verify");
		expect(
			await codeOf(t.call("research_append", { text: "late" }, first.info)),
		).toEqual(["unauthorized", RPC_ERR.unauthorized]);
		expect(
			await codeOf(t.call("conclusion_record", conclusion("late"), first.info)),
		).toEqual(["unauthorized", RPC_ERR.unauthorized]);
		await t.call("research_append", { text: "fresh" }, second);
		const rows = lines(join(t.home, "runs", first.job.id, "research.jsonl"));
		expect(rows.map((l) => [l.text, l.attempt])).toEqual([["fresh", a2.n]]);
		expect(a2.n).toBe(2);
		expect(existsSync(join(t.home, "conclusions"))).toBe(false);
	});

	test("a revoked token is refused even if verified earlier", async () => {
		const t = await env();
		const { info } = t.attempt();
		t.state.revokeToken(info.id);
		expect(
			await codeOf(t.call("research_append", { text: "x" }, info)),
		).toEqual(["unauthorized", RPC_ERR.unauthorized]);
	});

	test("a child token dies with its parent's attempt", async () => {
		const t = await env();
		const { attempt, token, job } = t.attempt();
		const child = t.state.verifyToken(
			t.state.issueToken({
				scopes: ["records"],
				ttlSec: 600,
				parentToken: token,
			}),
		);
		if (child === null) throw new Error("child token does not verify");
		await t.call("research_append", { text: "from sub-agent" }, child);
		expect(
			lines(join(t.home, "runs", job.id, "research.jsonl"))[0]?.job_id,
		).toBe(job.id);
		t.state.finishAttempt(attempt.id, { status: "failed", error: "超时" });
		expect(
			await codeOf(t.call("research_append", { text: "late" }, child)),
		).toEqual(["unauthorized", RPC_ERR.unauthorized]);
	});

	test("the main agent writes to runs/interactive/<ET date>/", async () => {
		const t = await env();
		const r = await t.call("research_append", { text: "看了 CPI" });
		expect(r.path).toBe(join("runs", "interactive", ET_DAY, "research.jsonl"));
		expect(lines(join(t.home, r.path))).toEqual([
			{
				at: "2026-12-04T03:00:00Z",
				job_id: null,
				attempt: null,
				text: "看了 CPI",
				refs: [],
			},
		]);
	});

	test("the fake secret is replaced with [vault:...] in text and refs", async () => {
		const t = await env({ vault: true });
		const { job, info } = t.attempt();
		await t.call(
			"research_append",
			{ text: `key is ${FAKE_SECRET}`, refs: [`x:${FAKE_SECRET}`] },
			info,
		);
		const [row] = lines(join(t.home, "runs", job.id, "research.jsonl"));
		expect(row?.text).toBe("key is [vault:fred_key]");
		expect(row?.refs).toEqual(["x:[vault:fred_key]"]);
	});

	test("limits: text ≤ 20000, refs ≤ 200", async () => {
		const t = await env();
		expect(
			await codeOf(t.call("research_append", { text: "x".repeat(20001) })),
		).toEqual(["invalid_args", RPC_ERR.params]);
		expect(
			await codeOf(
				t.call("research_append", {
					text: "x",
					refs: Array.from({ length: 201 }, (_, i) => `r${i}`),
				}),
			),
		).toEqual(["invalid_args", RPC_ERR.params]);
	});

	test("a token without the records scope is forbidden", async () => {
		const t = await env();
		const job = t.state.enqueueJob({ kind: "x", key: "x", payload: {} });
		const { token } = t.state.startAttempt(job.id, {
			scopes: ["news"],
			ttlSec: 600,
		});
		const info = t.state.verifyToken(token);
		if (info === null) throw new Error("no token");
		expect(
			await codeOf(t.call("research_append", { text: "x" }, info)),
		).toEqual(["forbidden", RPC_ERR.forbidden]);
	});
});

describe("conclusion_record", () => {
	test("writes conclusions/<ET date>-<slug>.md with a YAML head", async () => {
		const t = await env();
		const { job, info } = t.attempt();
		const r = await t.call("conclusion_record", conclusion(), info);
		expect(r).toEqual({ path: join("conclusions", `${ET_DAY}-nvda-q3.md`) });
		const text = readFileSync(join(t.home, r.path), "utf8");
		expect(frontMatter(text)).toEqual({
			title: "NVDA 三季报对组合的影响",
			job_id: job.id,
			attempt: 1,
			created_at: "2026-12-04T03:00:00Z",
			refs: ["pf:2026-12-03:NVDA:weight", "pos:a:2026-12-03:NVDA:qty"],
			numbers: conclusion().numbers,
		});
		expect(text).toMatch(
			/\n---\n\n# NVDA 三季报对组合的影响\n\nNVDA 占组合 12\.5%。\n$/,
		);
	});

	test("the same slug twice gives -2, and the first file is unchanged", async () => {
		const t = await env();
		const first = await t.call("conclusion_record", conclusion());
		const before = readFileSync(join(t.home, first.path), "utf8");
		const second = await t.call(
			"conclusion_record",
			conclusion("nvda-q3", { body_md: "改过的结论" }),
		);
		const third = await t.call("conclusion_record", conclusion());
		expect(second.path).toBe(join("conclusions", `${ET_DAY}-nvda-q3-2.md`));
		expect(third.path).toBe(join("conclusions", `${ET_DAY}-nvda-q3-3.md`));
		expect(readFileSync(join(t.home, first.path), "utf8")).toBe(before);
		expect(readFileSync(join(t.home, second.path), "utf8")).toContain(
			"改过的结论",
		);
		// No temp files are left behind.
		expect(readdirSync(join(t.home, "conclusions")).sort()).toEqual([
			`${ET_DAY}-nvda-q3-2.md`,
			`${ET_DAY}-nvda-q3-3.md`,
			`${ET_DAY}-nvda-q3.md`,
		]);
	});

	test("the main agent's head has null job_id and attempt", async () => {
		const t = await env();
		const r = await t.call("conclusion_record", conclusion());
		const head = frontMatter(readFileSync(join(t.home, r.path), "utf8"));
		expect([head.job_id, head.attempt]).toEqual([null, null]);
	});

	test("after finishAttempt the token is refused and no file appears", async () => {
		const t = await env();
		const { attempt, info } = t.attempt();
		t.state.finishAttempt(attempt.id, { status: "succeeded" });
		expect(
			await codeOf(t.call("conclusion_record", conclusion(), info)),
		).toEqual(["unauthorized", RPC_ERR.unauthorized]);
		expect(existsSync(join(t.home, "conclusions"))).toBe(false);
	});

	test("the fake secret is redacted in slug, title, body and numbers", async () => {
		const t = await env({ vault: true });
		const r = await t.call(
			"conclusion_record",
			conclusion(FAKE_SECRET, {
				title: `t ${FAKE_SECRET}`,
				body_md: `b ${FAKE_SECRET}`,
				numbers: [{ value: "1", ref: `x:${FAKE_SECRET}` }],
			}),
		);
		expect(r.path).toBe(join("conclusions", `${ET_DAY}-vault-fred-key.md`));
		const text = readFileSync(join(t.home, r.path), "utf8");
		expect(text).toContain("b [vault:fred_key]");
		const head = frontMatter(text);
		expect(head.title).toBe("t [vault:fred_key]");
		expect(head.refs).toEqual(["x:[vault:fred_key]"]);
	});

	test("rejects a slug that is not lower-case words and hyphens", async () => {
		const t = await env();
		for (const slug of ["../x", "A-B", "a_b", "-a", "a--b", "", "结论"])
			expect(
				await codeOf(t.call("conclusion_record", conclusion(slug))),
				slug,
			).toEqual(["invalid_args", RPC_ERR.params]);
	});
});

describe("through the daemon socket", () => {
	const daemons: Daemon[] = [];
	afterEach(async () => {
		for (const d of daemons.splice(0)) await d.close();
	});

	function rpc(d: Daemon, method: string, params: unknown): Promise<Loose> {
		return new Promise((resolve, reject) => {
			const sock = net.connect(d.socketPath);
			let buf = "";
			sock.on("data", (b) => {
				buf += b.toString();
				const i = buf.indexOf("\n");
				if (i < 0) return;
				sock.destroy();
				resolve(JSON.parse(buf.slice(0, i)));
			});
			sock.on("error", reject);
			sock.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`,
			);
		});
	}

	test("tools.call passes the token through; a finished attempt gets -32001", async () => {
		const home = mkdtempSync(join(tmpdir(), "hv-records-d-"));
		homes.push(home);
		const d = await startDaemon({ home, clock: () => DateTime.utc() });
		daemons.push(d);
		const store = new StateStore(join(home, "state", "state.sqlite"), () =>
			DateTime.utc(),
		);
		cleanup.push(() => store.close());
		const job = store.enqueueJob({ kind: "brief", key: "b", payload: {} });
		const { attempt, token } = store.startAttempt(job.id, {
			scopes: ["records"],
			ttlSec: 600,
		});
		const listed = await rpc(d, "tools.list", { token });
		expect(listed.result.tools.map((x: Loose) => x.name).sort()).toEqual([
			"conclusion_record",
			"research_append",
		]);
		const ok = await rpc(d, "tools.call", {
			token,
			name: "research_append",
			arguments: { text: "via socket" },
		});
		expect(ok.result.result.path).toBe(join("runs", job.id, "research.jsonl"));
		store.finishAttempt(attempt.id, { status: "succeeded" });
		const late = await rpc(d, "tools.call", {
			token,
			name: "research_append",
			arguments: { text: "late" },
		});
		expect(late.error?.code).toBe(RPC_ERR.unauthorized);
		expect(
			lines(join(home, "runs", job.id, "research.jsonl")).map((l) => l.text),
		).toEqual(["via socket"]);
	});
});
