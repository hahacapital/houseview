import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, describe, expect, test } from "vitest";
import { readChanges } from "../src/config/changes.js";
import { ConfigService } from "../src/config/service.js";
import { startDaemon } from "../src/daemon/server.js";
import { StateStore } from "../src/state/store.js";

const clock = () => DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const f of cleanup.splice(0).reverse()) await f();
});

function home(): string {
	const h = mkdtempSync(join(tmpdir(), "hv-cfgsvc-"));
	mkdirSync(join(h, "config"));
	cleanup.push(() => rmSync(h, { recursive: true, force: true }));
	return h;
}

describe("hand-edit detection", () => {
	test("runs at start and then on its interval", async () => {
		const h = home();
		writeFileSync(join(h, "config", "limits.yaml"), "monthly_usd: 40\n");
		const state = new StateStore(join(h, "state", "state.sqlite"), clock);
		cleanup.push(() => state.close());
		const svc = new ConfigService({ home: h, clock, state, checkMs: 20 });
		svc.start();
		cleanup.push(() => svc.close());
		expect(readChanges(h).map((c) => c.source)).toEqual(["manual_edit"]);
		expect(svc.config().limits.monthly_usd).toBe(40);
		writeFileSync(join(h, "config", "limits.yaml"), "monthly_usd: 45\n");
		await new Promise((r) => setTimeout(r, 120));
		expect(svc.config().limits.monthly_usd).toBe(45);
		expect(readChanges(h)).toHaveLength(2);
	});

	test("the daemon runs the config module by default", async () => {
		const h = home();
		writeFileSync(
			join(h, "config", "push.yaml"),
			"quiet_hours: {start: '23:00', end: '07:00'}\n",
		);
		const d = await startDaemon({ home: h, clock });
		cleanup.push(() => d.close());
		const ch = readChanges(h);
		expect(ch.map((c) => [c.file, c.source])).toEqual([
			["push", "manual_edit"],
		]);
	});
});
