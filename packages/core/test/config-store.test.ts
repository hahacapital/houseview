import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT_DEFAULTS } from "@houseview/protocol";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import { readChanges } from "../src/config/changes.js";
import { ABSENT, ConfigStore } from "../src/config/store.js";

function mk() {
	const home = mkdtempSync(join(tmpdir(), "hv-config-"));
	mkdirSync(join(home, "config"));
	let now = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
	const store = new ConfigStore(home, () => now);
	return {
		home,
		store,
		file: (n: string) => join(home, "config", `${n}.yaml`),
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
	};
}

describe("ConfigStore.load", () => {
	test("an empty home loads every default and records nothing", () => {
		const { home, store } = mk();
		const r = store.load();
		expect(r.errors).toEqual([]);
		expect(r.config.limits).toEqual({ version: 1, ...LIMIT_DEFAULTS });
		expect(r.config.schedules).toEqual({ version: 1, items: [] });
		expect(r.config.rules.items).toEqual([]);
		expect(r.config.push.channels).toEqual({});
		expect(r.config.push.event_alerts).toEqual({ enabled: false, move_pct: 5 });
		expect(r.config.sources.agent_connectors).toEqual([]);
		expect(store.hash("limits")).toBe(ABSENT);
		expect(readChanges(home)).toEqual([]);
	});

	test("a valid hand edit is recorded once as manual_edit", () => {
		const { home, store, file } = mk();
		store.load();
		writeFileSync(file("limits"), "version: 1\nmonthly_usd: 50\n");
		const reloads: string[] = [];
		store.onReload((_c, f) => reloads.push(f));
		const r = store.load();
		expect(r.errors).toEqual([]);
		expect(store.current().limits.monthly_usd).toBe(50);
		const ch = readChanges(home);
		expect(ch).toHaveLength(1);
		expect(ch[0]).toMatchObject({
			file: "limits",
			source: "manual_edit",
			before_sha256: ABSENT,
			after_sha256: store.hash("limits"),
		});
		expect(
			(ch[0]?.before as { monthly_usd: number } | undefined)?.monthly_usd,
		).toBe(30);
		expect(
			(ch[0]?.after as { monthly_usd: number } | undefined)?.monthly_usd,
		).toBe(50);
		expect(reloads).toEqual(["limits"]);
		// Nothing new on the next check.
		store.load();
		expect(readChanges(home)).toHaveLength(1);
	});

	test("an invalid hand edit keeps the old value and is recorded once", () => {
		const { home, store, file } = mk();
		writeFileSync(file("limits"), "version: 1\nmonthly_usd: 50\n");
		store.load();
		writeFileSync(file("limits"), 'version: 1\nmonthly_usd: "abc"\n');
		const r = store.load();
		expect(r.errors).toHaveLength(1);
		expect(r.errors[0]?.file).toBe("limits");
		expect(r.errors[0]?.message).toContain("monthly_usd");
		expect(store.current().limits.monthly_usd).toBe(50);
		const ch = readChanges(home);
		expect(ch.map((c) => c.source)).toEqual([
			"manual_edit",
			"invalid_manual_edit",
		]);
		expect(ch[1]?.after_sha256).toBe(store.hash("limits"));
		store.load();
		expect(readChanges(home)).toHaveLength(2);
		// Still reported as invalid while the file stays broken.
		expect(store.errors().map((e) => e.file)).toEqual(["limits"]);
	});

	test("a cron croner rejects is an invalid edit, so it never reaches memory", () => {
		const { home, store, file } = mk();
		writeFileSync(
			file("schedules"),
			"items:\n  - {id: bad, kind: brief, cron: '61 8 * * *'}\n",
		);
		const r = store.load();
		expect(r.errors[0]?.file).toBe("schedules");
		expect(r.errors[0]?.message).toContain("cron");
		expect(store.current().schedules.items).toEqual([]);
		expect(readChanges(home)[0]?.source).toBe("invalid_manual_edit");
	});

	test("unparseable YAML is an invalid edit too", () => {
		const { home, store, file } = mk();
		writeFileSync(file("rules"), "items: [\n");
		expect(store.load().errors[0]?.file).toBe("rules");
		expect(readChanges(home)[0]?.source).toBe("invalid_manual_edit");
	});

	test("deleting a file is a hand edit back to the defaults", () => {
		const { home, store, file } = mk();
		store.write(
			"limits",
			{ ...store.current().limits, monthly_usd: 40 },
			{
				source: "proposal",
				proposal_id: "p1",
			},
		);
		rmSync(file("limits"));
		store.load();
		expect(store.current().limits.monthly_usd).toBe(30);
		const last = readChanges(home).at(-1);
		expect(last).toMatchObject({
			source: "manual_edit",
			after_sha256: ABSENT,
		});
	});
});

describe("ConfigStore.write", () => {
	test("writes YAML in schema key order, records the change and reloads once", () => {
		const { home, store, file } = mk();
		store.load();
		const reloads: string[] = [];
		store.onReload((_c, f) => reloads.push(f));
		const rec = store.write(
			"schedules",
			{
				version: 1,
				items: [
					{
						enabled: true,
						cron: "0 8 * * 1-5",
						kind: "brief",
						id: "morning",
						catchup_minutes: 120,
						args: {},
					},
				],
			},
			{ source: "proposal", proposal_id: "p1" },
		);
		expect(reloads).toEqual(["schedules"]);
		const text = readFileSync(file("schedules"), "utf8");
		const keys = [...text.matchAll(/^\s*-?\s*(\w+):/gm)].map((m) => m[1]);
		expect(keys).toEqual([
			"version",
			"items",
			"id",
			"kind",
			"cron",
			"catchup_minutes",
			"enabled",
			"args",
		]);
		expect(rec).toMatchObject({
			file: "schedules",
			source: "proposal",
			proposal_id: "p1",
			before_sha256: ABSENT,
			after_sha256: store.hash("schedules"),
		});
		expect(readChanges(home)).toEqual([rec]);
		// A fresh store reads the same thing, and sees no hand edit.
		const again = new ConfigStore(home, () => DateTime.utc());
		expect(again.load().config.schedules).toEqual(store.current().schedules);
		expect(readChanges(home)).toHaveLength(1);
	});

	test("refuses a value that fails the schema", () => {
		const { store, file } = mk();
		expect(() =>
			store.write(
				"limits",
				{ version: 1, monthly_usd: -1 },
				{ source: "proposal" },
			),
		).toThrow();
		expect(existsSync(file("limits"))).toBe(false);
	});

	test("before/after go through the redactor", () => {
		const { home, store } = mk();
		store.setRedactor((v) =>
			JSON.parse(JSON.stringify(v).replaceAll("bot_main", "[vault:x]")),
		);
		store.write(
			"push",
			{
				...store.current().push,
				channels: { telegram: { vault_entry: "bot_main", chat_id: null } },
			},
			{ source: "proposal" },
		);
		const raw = readFileSync(join(home, "config", "changes.jsonl"), "utf8");
		expect(raw).not.toContain("bot_main");
		expect(raw).toContain("[vault:x]");
	});
});

describe("readChanges", () => {
	test("skips a torn last line", () => {
		const { home, store } = mk();
		store.write(
			"limits",
			{ ...store.current().limits, monthly_usd: 40 },
			{
				source: "proposal",
			},
		);
		appendFileSync(join(home, "config", "changes.jsonl"), '{"id":"x","at');
		expect(readChanges(home)).toHaveLength(1);
	});
});
