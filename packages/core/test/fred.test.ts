import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { runConnector } from "../src/connectors/base.js";
import { FredAlfred } from "../src/connectors/macro/fred.js";
import {
	EnvSecretProvider,
	MissingSecret,
	type SecretProvider,
} from "../src/secrets.js";
import { SqliteSeriesStore } from "../src/store/series.js";

const NOW = DateTime.fromISO("2024-07-01T00:00:00Z", { zone: "utc" });
const KEY = "sekret-key-123";
const secrets: SecretProvider = { get: () => KEY };
const fixture = JSON.parse(
	readFileSync(
		fileURLToPath(
			new URL("./fixtures/fred_cpi_vintages.json", import.meta.url),
		),
		"utf8",
	),
);

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
	server.resetHandlers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
afterAll(() => server.close());

async function load() {
	const store = new SqliteSeriesStore(":memory:");
	server.use(
		http.get("https://api.stlouisfed.org/fred/series/observations", () =>
			HttpResponse.json(fixture),
		),
	);
	await runConnector(
		new FredAlfred(["CPIAUCSL"], secrets),
		store,
		"2024-01-01",
		undefined,
		NOW,
	);
	return store;
}

describe("FredAlfred", () => {
	test("each vintage is a row", async () => {
		const store = await load();
		const id = "fred:CPIAUCSL";
		const before = store.query([id], "2024-06-01T00:00:00Z")[id] ?? [];
		expect(before).toMatchObject([{ obsDate: "2024-04-01", value: 313.207 }]);
		const after = store.query([id], "2024-07-01T00:00:00Z")[id] ?? [];
		expect(after).toMatchObject([
			{ obsDate: "2024-04-01", value: 313.225 },
			{ obsDate: "2024-05-01", value: 314.069 },
		]);
	});

	test("dot values skipped", async () => {
		const c = new FredAlfred(["CPIAUCSL"], secrets);
		server.use(
			http.get("https://api.stlouisfed.org/fred/series/observations", () =>
				HttpResponse.json(fixture),
			),
		);
		const obs = c.normalize(
			await c.fetch("2024-01-01"),
			"2024-07-01T00:00:00Z",
		);
		expect(obs).toHaveLength(3);
		expect(obs.some((o) => o.obsDate === "2024-06-01")).toBe(false);
	});

	test("CPI availableAt is 08:30 ET", async () => {
		const store = await load();
		const id = "fred:CPIAUCSL";
		const pts = store.query([id], "2024-05-15T12:30:00Z")[id] ?? [];
		expect(pts[0]?.availableAt).toBe("2024-05-15T12:30:00Z");
		expect(pts[0]?.vintage).toBe("2024-05-15");
	});

	test("request shape and series meta", async () => {
		let url: URL | undefined;
		server.use(
			http.get(
				"https://api.stlouisfed.org/fred/series/observations",
				({ request }) => {
					url = new URL(request.url);
					return HttpResponse.json({ observations: [] });
				},
			),
		);
		const c = new FredAlfred(["CPIAUCSL", "XYZ"], secrets);
		await c.fetch("2024-01-01");
		expect(url?.searchParams.get("realtime_start")).toBe("1776-07-04");
		expect(url?.searchParams.get("realtime_end")).toBe("9999-12-31");
		expect(url?.searchParams.get("observation_start")).toBe("2024-01-01");
		expect(url?.searchParams.get("file_type")).toBe("json");
		const m = c.series();
		expect(m[0]).toMatchObject({
			id: "fred:CPIAUCSL",
			unit: "Index 1982-1984=100",
			freq: "M",
			source: "fred",
		});
		expect(m[1]).toMatchObject({
			id: "fred:XYZ",
			name: "XYZ",
			unit: "",
			freq: "D",
		});
	});

	test("missing key throws MissingSecret", async () => {
		vi.stubEnv("FRED_API_KEY", "");
		vi.stubEnv("FRED_API_KEY", undefined);
		const p = new EnvSecretProvider();
		expect(() => p.get("fred", "test")).toThrow(MissingSecret);
		await expect(
			new FredAlfred(["CPIAUCSL"], p).fetch("2024-01-01"),
		).rejects.toBeInstanceOf(MissingSecret);
		vi.stubEnv("FRED_API_KEY", "abc");
		expect(p.get("fred", "test")).toBe("abc");
	});

	test("api key never appears in errors or logs", async () => {
		const spies = (["log", "info", "warn", "error", "debug"] as const).map(
			(k) => vi.spyOn(console, k).mockImplementation(() => {}),
		);
		server.use(
			http.get("https://api.stlouisfed.org/fred/series/observations", () =>
				HttpResponse.json({ error_message: "Bad Request" }, { status: 400 }),
			),
		);
		const c = new FredAlfred(["CPIAUCSL"], secrets);
		let msg = "";
		try {
			await c.fetch("2024-01-01");
		} catch (e) {
			msg = e instanceof Error ? `${e.message} ${e.stack ?? ""}` : String(e);
		}
		const t = await c.test();
		expect(msg).toContain("400");
		expect(msg).not.toContain(KEY);
		expect(t.ok).toBe(false);
		expect(t.detail).not.toContain(KEY);
		expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain(KEY);
	});
	test("pages with offset when count exceeds the returned observations", async () => {
		const offsets: string[] = [];
		server.use(
			http.get(
				"https://api.stlouisfed.org/fred/series/observations",
				({ request }) => {
					const off = Number(
						new URL(request.url).searchParams.get("offset") ?? "0",
					);
					offsets.push(String(off));
					return HttpResponse.json({
						...fixture,
						offset: off,
						limit: 2,
						observations: fixture.observations.slice(off, off + 2),
					});
				},
			),
		);
		const c = new FredAlfred(["CPIAUCSL"], secrets);
		const obs = c.normalize(
			await c.fetch("2024-01-01"),
			"2024-07-01T00:00:00Z",
		);
		expect(offsets).toEqual(["0", "2"]);
		expect(obs.map((o) => [o.obsDate, o.vintage])).toEqual([
			["2024-04-01", "2024-05-15"],
			["2024-04-01", "2024-06-12"],
			["2024-05-01", "2024-06-12"],
		]);
	});

	test("a short read against count is a clear error", async () => {
		server.use(
			http.get(
				"https://api.stlouisfed.org/fred/series/observations",
				({ request }) => {
					const off = Number(
						new URL(request.url).searchParams.get("offset") ?? "0",
					);
					return HttpResponse.json({
						count: 9,
						observations: off === 0 ? fixture.observations.slice(0, 2) : [],
					});
				},
			),
		);
		await expect(
			new FredAlfred(["CPIAUCSL"], secrets).fetch("2024-01-01"),
		).rejects.toThrow(/CPIAUCSL.*2 of 9/);
	});
});
