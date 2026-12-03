import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	hostAllowed,
	isPublicAddress,
	type ProxyLogEntry,
	startProxy,
} from "../src/sandbox/proxy.js";

/** Send raw bytes on the proxy socket and return the status line and the socket. */
async function connectVia(
	socketPath: string,
	request: string,
): Promise<{ status: string; sock: Socket; rest: Buffer }> {
	const sock = createConnection(socketPath);
	await new Promise<void>((res, rej) => {
		sock.once("connect", () => res());
		sock.once("error", rej);
	});
	sock.write(request);
	let buf = Buffer.alloc(0);
	return await new Promise((res, rej) => {
		const onData = (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			const end = buf.indexOf("\r\n\r\n");
			if (end >= 0) {
				sock.off("data", onData);
				sock.off("end", onEnd);
				res({
					status: buf.subarray(0, buf.indexOf("\r\n")).toString("latin1"),
					sock,
					rest: buf.subarray(end + 4),
				});
			}
		};
		const onEnd = () =>
			buf.length > 0
				? res({
						status: buf.toString("latin1").split("\r\n")[0] ?? "",
						sock,
						rest: Buffer.alloc(0),
					})
				: rej(new Error("closed without a response"));
		sock.on("data", onData);
		sock.on("end", onEnd);
		sock.on("error", rej);
	});
}

function readExactly(
	sock: Socket,
	n: number,
	initial: Buffer,
): Promise<Buffer> {
	let buf = initial;
	if (buf.length >= n) return Promise.resolve(buf.subarray(0, n));
	return new Promise((res, rej) => {
		const onData = (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			if (buf.length >= n) {
				sock.off("data", onData);
				res(buf.subarray(0, n));
			}
		};
		sock.on("data", onData);
		sock.once("error", rej);
	});
}

function waitClosed(sock: Socket): Promise<void> {
	return new Promise((res) => {
		if (sock.destroyed) return res();
		sock.once("close", () => res());
	});
}

describe("hostAllowed", () => {
	const allow = ["example.com", "Data.Gov."];
	it.each([
		["example.com", true],
		["api.example.com", true],
		["a.b.example.com", true],
		["API.EXAMPLE.COM.", true],
		["data.gov", true],
		["x.data.gov", true],
		["example.com.evil.net", false],
		["notexample.com", false],
		["evil.net", false],
		["example.co", false],
		["", false],
		["1.2.3.4", false],
		["2130706433", false],
		["0x7f.1", false],
		["::1", false],
		["[::1]", false],
		["exa mple.com", false],
		["example.com/x", false],
		["-a.example.com", false],
	])("%s → %s", (host, ok) => {
		expect(hostAllowed(host, allow)).toBe(ok);
	});

	it("an allow entry that is an IP or empty never matches", () => {
		expect(hostAllowed("1.2.3.4", ["1.2.3.4"])).toBe(false);
		expect(hostAllowed("example.com", [""])).toBe(false);
	});
});

describe("isPublicAddress", () => {
	it.each([
		["93.184.216.34", true],
		["1.1.1.1", true],
		["2606:2800:220:1:248:1893:25c8:1946", true],
		["127.0.0.1", false],
		["127.8.9.10", false],
		["10.1.2.3", false],
		["172.16.0.1", false],
		["172.31.255.255", false],
		["192.168.1.1", false],
		["169.254.169.254", false],
		["100.64.0.1", false],
		["0.0.0.0", false],
		["224.0.0.1", false],
		["255.255.255.255", false],
		["::1", false],
		["::", false],
		["fe80::1", false],
		["fd00::1", false],
		["fc00::1", false],
		["::ffff:127.0.0.1", false],
		["::ffff:7f00:1", false],
		["::ffff:10.0.0.1", false],
		["64:ff9b::a00:1", false],
		["ff02::1", false],
		["not-an-ip", false],
	])("%s → %s", (addr, ok) => {
		expect(isPublicAddress(addr)).toBe(ok);
	});
});

describe("startProxy", () => {
	let dir: string;
	let socketPath: string;
	let echo: Server;
	let echoPort: number;
	let logs: ProxyLogEntry[];
	let lookups: string[];
	let dials: { address: string; port: number }[];
	let close: (() => Promise<void>) | undefined;
	let resolved: Record<string, string[]>;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "hv-proxy-"));
		socketPath = join(dir, "proxy.sock");
		logs = [];
		lookups = [];
		dials = [];
		resolved = {
			"api.example.com": ["93.184.216.34"],
			"example.com": ["93.184.216.34"],
			"internal.example.com": ["127.0.0.1"],
			"meta.example.com": ["169.254.169.254"],
			"mixed.example.com": ["93.184.216.34", "10.0.0.5"],
			"v6loop.example.com": ["::ffff:127.0.0.1"],
			"nxdomain.example.com": [],
		};
		echo = createServer((s) => s.pipe(s));
		await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
		echoPort = (echo.address() as { port: number }).port;
		const proxy = await startProxy({
			socketPath,
			allow: ["example.com"],
			log: (e) => logs.push(e),
			lookup: async (host) => {
				lookups.push(host);
				return resolved[host] ?? [];
			},
			// The "public" target is the local echo server standing in for a TLS port.
			dial: (address, port) => {
				dials.push({ address, port });
				return createConnection(echoPort, "127.0.0.1");
			},
		});
		close = proxy.close;
	});

	afterEach(async () => {
		await close?.();
		await new Promise<void>((r) => echo.close(() => r()));
		rmSync(dir, { recursive: true, force: true });
	});

	it("tunnels CONNECT to an allowed subdomain on 443 and logs host and bytes", async () => {
		const { status, sock, rest } = await connectVia(
			socketPath,
			"CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n",
		);
		expect(status).toMatch(/^HTTP\/1\.1 200 /);
		sock.write("hello tunnel");
		const back = await readExactly(sock, 12, rest);
		expect(back.toString()).toBe("hello tunnel");
		sock.end();
		await waitClosed(sock);
		await close?.();
		close = undefined;
		expect(lookups).toEqual(["api.example.com"]);
		// The validated address is the one dialled (no second resolution).
		expect(dials).toEqual([{ address: "93.184.216.34", port: 443 }]);
		const ok = logs.filter((l) => l.allowed);
		expect(ok).toHaveLength(1);
		expect(ok[0]).toMatchObject({
			host: "api.example.com",
			port: 443,
			allowed: true,
			bytesUp: 12,
			bytesDown: 12,
		});
		// Only host, port, verdict and byte counts are logged.
		expect(Object.keys(ok[0] ?? {}).sort()).toEqual(
			["allowed", "bytesDown", "bytesUp", "host", "port"].sort(),
		);
	});

	it("allows the declared domain itself", async () => {
		const { status, sock } = await connectVia(
			socketPath,
			"CONNECT example.com:443 HTTP/1.1\r\n\r\n",
		);
		expect(status).toMatch(/ 200 /);
		sock.destroy();
	});

	it.each([
		["example.com.evil.net:443", "403"],
		["notexample.com:443", "403"],
		["1.2.3.4:443", "403"],
		["[::1]:443", "403"],
		["2130706433:443", "403"],
		["example.com:80", "403"],
		["example.com:4430", "403"],
		["example.com", "403"],
		["api.example.com:0443", "403"],
	])("refuses CONNECT %s", async (target, code) => {
		const { status, sock } = await connectVia(
			socketPath,
			`CONNECT ${target} HTTP/1.1\r\n\r\n`,
		);
		expect(status).toBe(`HTTP/1.1 ${code} Forbidden`);
		await waitClosed(sock);
		expect(dials).toEqual([]);
		expect(lookups).toEqual([]);
		expect(logs.at(-1)).toMatchObject({ allowed: false, bytesUp: 0 });
	});

	it.each([
		"internal.example.com",
		"meta.example.com",
		"mixed.example.com",
		"v6loop.example.com",
		"nxdomain.example.com",
	])(
		"refuses %s, which resolves to a non-public address or nothing",
		async (host) => {
			const { status, sock } = await connectVia(
				socketPath,
				`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`,
			);
			expect(status).toMatch(/^HTTP\/1\.1 (403|502) /);
			await waitClosed(sock);
			expect(dials).toEqual([]);
			expect(logs.at(-1)).toMatchObject({ host, allowed: false });
		},
	);

	it("refuses methods other than CONNECT", async () => {
		const { status, sock } = await connectVia(
			socketPath,
			"GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
		);
		expect(status).toBe("HTTP/1.1 405 Method Not Allowed");
		await waitClosed(sock);
		expect(dials).toEqual([]);
	});

	it("refuses an oversized request head", async () => {
		const { status, sock } = await connectVia(
			socketPath,
			`CONNECT api.example.com:443 HTTP/1.1\r\nX: ${"a".repeat(20_000)}\r\n\r\n`,
		);
		expect(status).toBe("HTTP/1.1 431 Request Header Fields Too Large");
		await waitClosed(sock);
		expect(dials).toEqual([]);
	});

	it("reports 502 when the upstream cannot be reached", async () => {
		await close?.();
		const p = await startProxy({
			socketPath,
			allow: ["example.com"],
			log: (e) => logs.push(e),
			lookup: async () => ["93.184.216.34"],
			dial: () => {
				const s = new Socket();
				queueMicrotask(() => s.destroy(new Error("ECONNREFUSED")));
				return s;
			},
		});
		close = p.close;
		const { status, sock } = await connectVia(
			socketPath,
			"CONNECT api.example.com:443 HTTP/1.1\r\n\r\n",
		);
		expect(status).toBe("HTTP/1.1 502 Bad Gateway");
		await waitClosed(sock);
	});

	it("close() ends open tunnels and removes the socket file", async () => {
		const { sock } = await connectVia(
			socketPath,
			"CONNECT api.example.com:443 HTTP/1.1\r\n\r\n",
		);
		expect(existsSync(socketPath)).toBe(true);
		await close?.();
		close = undefined;
		await waitClosed(sock);
		expect(existsSync(socketPath)).toBe(false);
	});
});
