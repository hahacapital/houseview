import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	PositionSnapshot,
	ReconcileResult,
	Transaction,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { expect, test } from "vitest";
import { stringify } from "../src/store/files.js";
import { Ledger } from "../src/store/ledger.js";

const tmp = () => mkdtempSync(join(tmpdir(), "hv-ledger-"));

const txn = (
	accountId: string,
	transactionId: string,
	tradeDate: string,
	units = "1",
): Transaction => ({
	accountId,
	transactionId,
	type: "BUY",
	tradeDate,
	symbol: "VTI",
	units: new Decimal(units),
	price: new Decimal("100.5"),
	amount: new Decimal("-100.5"),
	fee: new Decimal("0"),
	currency: "USD",
	description: "buy",
});

const snap = (stateDate: string, units: string): PositionSnapshot => ({
	accountId: "a1",
	stateDate,
	asOf: `${stateDate}T20:00:00Z`,
	positions: [
		{
			accountId: "a1",
			symbol: "BTC",
			kind: "crypto",
			units: new Decimal(units),
			price: null,
			costBasis: null,
			currency: "USD",
		},
	],
	cash: new Decimal("10.5"),
});

const lines = (home: string) =>
	readFileSync(join(home, "ledger/transactions.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean).length;

test("append dedupes across calls", () => {
	const home = tmp();
	const l = new Ledger(home);
	const batch = [txn("a1", "t1", "2026-01-02"), txn("a1", "t2", "2026-01-03")];
	expect(l.appendTransactions(batch)).toBe(2);
	expect(l.appendTransactions(batch)).toBe(0);
	expect(lines(home)).toBe(2);
});

test("append dedupes duplicates within one call", () => {
	const home = tmp();
	const l = new Ledger(home);
	const t = txn("a1", "t1", "2026-01-02");
	expect(l.appendTransactions([t, t])).toBe(1);
	expect(lines(home)).toBe(1);
});

test("same transactionId in different accounts is distinct", () => {
	const l = new Ledger(tmp());
	expect(
		l.appendTransactions([
			txn("a1", "t1", "2026-01-02"),
			txn("a2", "t1", "2026-01-02"),
		]),
	).toBe(2);
});

test("new instance sees existing ids", () => {
	const home = tmp();
	const batch = [txn("a1", "t1", "2026-01-02")];
	expect(new Ledger(home).appendTransactions(batch)).toBe(1);
	expect(new Ledger(home).appendTransactions(batch)).toBe(0);
	expect(lines(home)).toBe(1);
});

const T1 = "2026-01-02T23:00:00Z";
const T2 = "2026-01-03T01:00:00Z";
const posDir = (home: string) => join(home, "ledger", "positions");

const units = (s: PositionSnapshot[] | null) =>
	s?.[0]?.positions[0]?.units.toString();

test("snapshot latest version wins, missing -> null, dates ascending", () => {
	const l = new Ledger(tmp());
	expect(l.readSnapshot("2026-01-02")).toBeNull();
	l.writeSnapshot("2026-01-03", [snap("2026-01-03", "1")], T1);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "1")], T1);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "2")], T2);
	const r = l.readSnapshot("2026-01-02");
	expect(r).toHaveLength(1);
	expect(units(r)).toBe("2");
	expect(l.snapshotDates()).toEqual(["2026-01-02", "2026-01-03"]);
});

test("two syncs on one day append two versions; old versions stay readable", () => {
	const home = tmp();
	const l = new Ledger(home);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "1")], T1);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "2")], T2);
	expect(units(l.readSnapshot("2026-01-02"))).toBe("2");
	expect(units(l.readSnapshot("2026-01-02", { version: T1 }))).toBe("1");
	expect(units(l.readSnapshot("2026-01-02", { version: T2 }))).toBe("2");
	expect(
		l.readSnapshot("2026-01-02", { version: "2026-01-02T23:30:00Z" }),
	).toBeNull();
	expect(
		units(l.readSnapshot("2026-01-02", { visibleAt: "2026-01-03T00:00:00Z" })),
	).toBe("1");
	expect(units(l.readSnapshot("2026-01-02", { visibleAt: T2 }))).toBe("2");
	expect(
		l.readSnapshot("2026-01-02", { visibleAt: "2026-01-02T22:00:00Z" }),
	).toBeNull();
	expect(l.snapshotVersions("2026-01-02")).toEqual([T1, T2]);
	expect(l.snapshotVersions("2026-01-09")).toEqual([]);
	expect(readdirSync(posDir(home))).toEqual(["2026-01-02.jsonl"]);
});

test("rewriting the same syncedAt is a no-op (replayed sync)", () => {
	const home = tmp();
	const l = new Ledger(home);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "1")], T1);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "9")], T1);
	expect(l.snapshotVersions("2026-01-02")).toEqual([T1]);
	expect(units(l.readSnapshot("2026-01-02"))).toBe("1");
});

test("a version older than the newest one is refused", () => {
	const l = new Ledger(tmp());
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "1")], T2);
	expect(() =>
		l.writeSnapshot("2026-01-02", [snap("2026-01-02", "2")], T1),
	).toThrow(/out of order/);
	expect(l.snapshotVersions("2026-01-02")).toEqual([T2]);
});

test("legacy <date>.json is read as one version and migrated on the next write", () => {
	const home = tmp();
	mkdirSync(posDir(home), { recursive: true });
	const old = [
		snap("2026-01-02", "1"),
		{
			...snap("2026-01-02", "3"),
			accountId: "a2",
			asOf: "2026-01-02T21:00:00Z",
		},
	];
	writeFileSync(join(posDir(home), "2026-01-02.json"), stringify(old));
	const l = new Ledger(home);
	expect(l.snapshotDates()).toEqual(["2026-01-02"]);
	// syncedAt of a legacy file is the latest account asOf in it
	expect(l.snapshotVersions("2026-01-02")).toEqual(["2026-01-02T21:00:00Z"]);
	expect(units(l.readSnapshot("2026-01-02"))).toBe("1");
	expect(
		l.readSnapshot("2026-01-02", { version: "2026-01-02T21:00:00Z" }),
	).toHaveLength(2);
	expect(
		l.readSnapshot("2026-01-02", { visibleAt: "2026-01-02T20:30:00Z" }),
	).toBeNull();

	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "2")], T1);
	expect(readdirSync(posDir(home))).toEqual(["2026-01-02.jsonl"]);
	expect(l.snapshotVersions("2026-01-02")).toEqual([
		"2026-01-02T21:00:00Z",
		T1,
	]);
	const first = l.readSnapshot("2026-01-02", {
		version: "2026-01-02T21:00:00Z",
	});
	expect(stringify(first)).toBe(stringify(old));
	expect(units(l.readSnapshot("2026-01-02"))).toBe("2");
});

test("a legacy empty snapshot file migrates with a start-of-day version", () => {
	const home = tmp();
	mkdirSync(posDir(home), { recursive: true });
	writeFileSync(join(posDir(home), "2026-01-02.json"), "[]");
	const l = new Ledger(home);
	expect(l.snapshotVersions("2026-01-02")).toEqual(["2026-01-02T00:00:00Z"]);
	expect(l.readSnapshot("2026-01-02")).toEqual([]);
});

test("a torn last line is skipped on read and repaired before the next append", () => {
	const home = tmp();
	const l = new Ledger(home);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "1")], T1);
	const p = join(posDir(home), "2026-01-02.jsonl");
	appendFileSync(p, '{"syncedAt":"2026-01-03T00:00:00Z","snapsh');
	expect(l.snapshotVersions("2026-01-02")).toEqual([T1]);
	expect(units(l.readSnapshot("2026-01-02"))).toBe("1");
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "2")], T2);
	expect(l.snapshotVersions("2026-01-02")).toEqual([T1, T2]);
	expect(units(l.readSnapshot("2026-01-02"))).toBe("2");
});

test("snapshotDates empty when no dir", () => {
	expect(new Ledger(tmp()).snapshotDates()).toEqual([]);
});

test("decimal exact after roundtrip", () => {
	const l = new Ledger(tmp());
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "0.00012345")], T1);
	expect(
		l.readSnapshot("2026-01-02")?.[0]?.positions[0]?.units.toString(),
	).toBe("0.00012345");
	l.appendTransactions([txn("a1", "t1", "2026-01-02", "0.00012345")]);
	const t = l.transactions()[0];
	expect(t?.units.equals("0.00012345")).toBe(true);
	expect(t?.price?.toString()).toBe("100.5");
});

test("transactions filters by account and closed date range, in append order", () => {
	const l = new Ledger(tmp());
	l.appendTransactions([
		txn("a1", "t1", "2026-01-01"),
		txn("a2", "t2", "2026-01-02"),
		txn("a1", "t3", "2026-01-03"),
		txn("a1", "t4", "2026-01-05"),
	]);
	const ids = (f?: Parameters<Ledger["transactions"]>[0]) =>
		l.transactions(f).map((t) => t.transactionId);
	expect(ids()).toEqual(["t1", "t2", "t3", "t4"]);
	expect(ids({ accountId: "a1" })).toEqual(["t1", "t3", "t4"]);
	expect(ids({ start: "2026-01-02", end: "2026-01-03" })).toEqual(["t2", "t3"]);
	expect(ids({ accountId: "a1", start: "2026-01-03" })).toEqual(["t3", "t4"]);
	expect(ids({ end: "2026-01-01" })).toEqual(["t1"]);
});

test("accounts roundtrip; empty before write", () => {
	const l = new Ledger(tmp());
	expect(l.readAccounts()).toEqual({ accounts: [], authorizations: [] });
	const accounts = [
		{
			id: "a1",
			authorizationId: "z1",
			name: "n",
			institution: "i",
			number: "1",
		},
	];
	const authorizations = [
		{ id: "z1", brokerage: "B", disabled: false, disabledDate: null },
	];
	l.writeAccounts(accounts, authorizations);
	expect(l.readAccounts()).toEqual({ accounts, authorizations });
});

test("reconcile append and read", () => {
	const l = new Ledger(tmp());
	expect(l.readReconcile()).toEqual([]);
	const r: ReconcileResult = {
		target: "2026-01-03",
		baseline: "2026-01-02",
		checkedAt: "2026-01-03T21:00:00Z",
		issues: [
			{
				kind: "unit_mismatch",
				accountId: "a1",
				symbol: "VTI",
				expected: new Decimal("1.5"),
				actual: new Decimal("2"),
				delta: new Decimal("0.5"),
				hint: "split_without_activity",
			},
		],
	};
	l.appendReconcile(r);
	l.appendReconcile({ ...r, issues: [] });
	const back = l.readReconcile();
	expect(back).toHaveLength(2);
	expect(back[0]?.issues[0]?.delta?.toString()).toBe("0.5");
	expect(back[1]?.issues).toEqual([]);
});

test("failed append does not poison the id cache", () => {
	const home = tmp();
	const l = new Ledger(home);
	const dir = join(home, "ledger");
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o500);
	const batch = [txn("a1", "t1", "2026-01-02")];
	try {
		expect(() => l.appendTransactions(batch)).toThrow();
	} finally {
		chmodSync(dir, 0o700);
	}
	expect(l.appendTransactions(batch)).toBe(1);
	expect(lines(home)).toBe(1);
});

test("tiny exponent-form quantity roundtrips", () => {
	const l = new Ledger(tmp());
	l.appendTransactions([txn("a1", "t1", "2026-01-02", "0.00000001")]);
	l.writeSnapshot("2026-01-02", [snap("2026-01-02", "0.00000001")], T1);
	expect(l.transactions()[0]?.units.toFixed()).toBe("0.00000001");
	expect(l.readSnapshot("2026-01-02")?.[0]?.positions[0]?.units.toFixed()).toBe(
		"0.00000001",
	);
});
