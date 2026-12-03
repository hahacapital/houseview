import { lookup as dnsLookup } from "node:dns/promises";
import { rmSync } from "node:fs";
import {
	BlockList,
	createConnection,
	createServer,
	isIP,
	isIPv4,
	type Socket,
} from "node:net";

/** One line per tunnel: host, port, verdict and byte counts only (no paths, no payload). */
export interface ProxyLogEntry {
	host: string;
	port: number;
	allowed: boolean;
	bytesUp: number;
	bytesDown: number;
}

export interface ProxyOptions {
	/** Unix socket to listen on; it is bind-mounted into the sandbox. */
	socketPath: string;
	/** Declared domains; a host matches a domain or any of its subdomains. */
	allow: string[];
	log: (e: ProxyLogEntry) => void;
	/** Test seam: resolve a host to addresses (default: system resolver, all families). */
	lookup?: (host: string) => Promise<string[]>;
	/** Test seam: open the upstream TCP connection to an already validated address. */
	dial?: (address: string, port: number) => Socket;
}

const MAX_HEAD_BYTES = 8 * 1024;
const HEAD_TIMEOUT_MS = 10_000;
const DIAL_TIMEOUT_MS = 15_000;
const MAX_TUNNELS = 32;
const HOST_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

/** Lowercase, drop one trailing dot; null when it is not a DNS hostname (IP literals included). */
function normalizeHost(raw: string): string | null {
	let h = raw.trim().toLowerCase();
	if (h.endsWith(".")) h = h.slice(0, -1);
	if (h === "" || h.length > 253 || isIP(h) !== 0) return null;
	const labels = h.split(".");
	if (!labels.every((l) => HOST_LABEL.test(l))) return null;
	// A numeric last label is how 2130706433 or 0x7f.1 reach loopback through getaddrinfo.
	const last = labels.at(-1) ?? "";
	if (/^(?:\d+|0x[0-9a-f]*)$/.test(last)) return null;
	return h;
}

/** `host` equals a declared domain or is a subdomain of one. IP literals never match. */
export function hostAllowed(host: string, allow: string[]): boolean {
	const h = normalizeHost(host);
	if (h === null) return false;
	for (const entry of allow) {
		const d = normalizeHost(entry);
		if (d === null) continue;
		if (h === d || h.endsWith(`.${d}`)) return true;
	}
	return false;
}

// Two lists: BlockList matches IPv4 addresses against IPv4-mapped IPv6 rules.
const NON_PUBLIC_V4 = (() => {
	const b = new BlockList();
	for (const [net, bits] of [
		["0.0.0.0", 8],
		["10.0.0.0", 8],
		["100.64.0.0", 10],
		["127.0.0.0", 8],
		["169.254.0.0", 16],
		["172.16.0.0", 12],
		["192.0.0.0", 24],
		["192.0.2.0", 24],
		["192.88.99.0", 24],
		["192.168.0.0", 16],
		["198.18.0.0", 15],
		["198.51.100.0", 24],
		["203.0.113.0", 24],
		["224.0.0.0", 4],
		["240.0.0.0", 4],
	] as const)
		b.addSubnet(net, bits, "ipv4");
	return b;
})();
const NON_PUBLIC_V6 = (() => {
	const b = new BlockList();
	for (const [net, bits] of [
		["::", 128],
		["::1", 128],
		["::ffff:0:0", 96],
		["64:ff9b::", 96],
		["64:ff9b:1::", 48],
		["100::", 64],
		["2001::", 23],
		["2001:db8::", 32],
		["2002::", 16],
		["fc00::", 7],
		["fe80::", 10],
		["fec0::", 10],
		["ff00::", 8],
	] as const)
		b.addSubnet(net, bits, "ipv6");
	return b;
})();

/** IPv4 inside an IPv4-mapped IPv6 address (dotted or hex tail), else null. */
function mappedV4(addr: string): string | null {
	const m = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(.+)$/i.exec(addr);
	if (!m?.[1]) return null;
	const tail = m[1];
	if (isIPv4(tail)) return tail;
	const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
	if (!hex?.[1] || !hex[2]) return null;
	const hi = Number.parseInt(hex[1], 16);
	const lo = Number.parseInt(hex[2], 16);
	return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** A globally routable unicast address: not loopback, private, link-local, CGNAT, multicast, reserved. */
export function isPublicAddress(addr: string): boolean {
	const family = isIP(addr);
	if (family === 4) return !NON_PUBLIC_V4.check(addr, "ipv4");
	if (family !== 6) return false;
	// IPv4-mapped addresses are refused outright, whatever IPv4 address they carry.
	if (mappedV4(addr) !== null) return false;
	return !NON_PUBLIC_V6.check(addr, "ipv6");
}

async function systemLookup(host: string): Promise<string[]> {
	const found = await dnsLookup(host, { all: true, verbatim: true });
	return found.map((a) => a.address);
}

type Verdict =
	| { ok: true; host: string }
	| { ok: false; status: string; host: string; port: number };

/** Parse a request head; only `CONNECT <host>:443` to a declared domain passes. */
function judge(head: string, allow: string[]): Verdict {
	const line = head.slice(0, head.indexOf("\r\n"));
	const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(line);
	if (!m?.[1] || !m[2])
		return { ok: false, status: "400 Bad Request", host: "", port: 0 };
	if (m[1] !== "CONNECT")
		return { ok: false, status: "405 Method Not Allowed", host: "", port: 0 };
	const target = m[2];
	const colon = target.lastIndexOf(":");
	const rawHost = colon > 0 ? target.slice(0, colon) : target;
	const rawPort = colon > 0 ? target.slice(colon + 1) : "";
	const port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
	const host = (normalizeHost(rawHost) ?? rawHost.toLowerCase()).slice(0, 253);
	if (rawPort !== "443" || !hostAllowed(rawHost, allow))
		return { ok: false, status: "403 Forbidden", host, port };
	return { ok: true, host };
}

/**
 * HTTP CONNECT proxy on a unix socket: the sandbox's only way out. Tunnels go to
 * `<declared domain or subdomain>:443`, to an address that resolved to a public IP;
 * the validated address is dialled directly so a second lookup cannot rebind it.
 */
export async function startProxy(
	o: ProxyOptions,
): Promise<{ close(): Promise<void> }> {
	const lookup = o.lookup ?? systemLookup;
	const dial =
		o.dial ??
		((address: string, port: number) =>
			createConnection({ host: address, port }));
	const allow = [...o.allow];
	const sockets = new Set<Socket>();
	let tunnels = 0;

	const log = (e: ProxyLogEntry) => {
		try {
			o.log(e);
		} catch {
			// a failing logger must not break the tunnel
		}
	};

	const refuse = (client: Socket, status: string) => {
		client.end(
			`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
		);
		client.destroySoon();
	};

	const handle = (client: Socket) => {
		sockets.add(client);
		client.on("close", () => sockets.delete(client));
		client.on("error", () => client.destroy());
		let buf = Buffer.alloc(0);
		const headTimer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);

		const onData = (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0) {
				if (buf.length > MAX_HEAD_BYTES) {
					finish();
					refuse(client, "431 Request Header Fields Too Large");
				}
				return;
			}
			if (end > MAX_HEAD_BYTES) {
				finish();
				refuse(client, "431 Request Header Fields Too Large");
				return;
			}
			finish();
			const rest = buf.subarray(end + 4);
			void open(client, buf.subarray(0, end + 2).toString("latin1"), rest);
		};
		const finish = () => {
			clearTimeout(headTimer);
			client.off("data", onData);
			client.pause();
		};
		client.on("data", onData);
	};

	const open = async (client: Socket, head: string, rest: Buffer) => {
		const v = judge(head, allow);
		if (!v.ok) {
			if (v.status.startsWith("403"))
				log({
					host: v.host,
					port: v.port,
					allowed: false,
					bytesUp: 0,
					bytesDown: 0,
				});
			refuse(client, v.status);
			return;
		}
		const deny = (status: string) => {
			log({
				host: v.host,
				port: 443,
				allowed: false,
				bytesUp: 0,
				bytesDown: 0,
			});
			refuse(client, status);
		};
		if (tunnels >= MAX_TUNNELS) return deny("503 Service Unavailable");
		let addrs: string[];
		try {
			addrs = await lookup(v.host);
		} catch {
			return deny("502 Bad Gateway");
		}
		if (addrs.length === 0) return deny("502 Bad Gateway");
		// Every answer must be public: a mixed answer is how rebinding sneaks in.
		if (!addrs.every(isPublicAddress)) return deny("403 Forbidden");
		if (client.destroyed) return;

		tunnels++;
		const upstream = dial(addrs[0] as string, 443);
		sockets.add(upstream);
		let up = 0;
		let down = 0;
		let connected = false;
		let done = false;
		const dialTimer = setTimeout(() => upstream.destroy(), DIAL_TIMEOUT_MS);
		const end = () => {
			if (done) return;
			done = true;
			tunnels--;
			clearTimeout(dialTimer);
			sockets.delete(upstream);
			log({
				host: v.host,
				port: 443,
				allowed: connected,
				bytesUp: up,
				bytesDown: down,
			});
		};
		upstream.once("connect", () => {
			connected = true;
			clearTimeout(dialTimer);
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (rest.length > 0) {
				up += rest.length;
				upstream.write(rest);
			}
			client.on("data", (d: Buffer) => {
				up += d.length;
			});
			upstream.on("data", (d: Buffer) => {
				down += d.length;
			});
			client.pipe(upstream);
			upstream.pipe(client);
			client.resume();
		});
		upstream.on("error", () => {
			if (!connected) refuse(client, "502 Bad Gateway");
			else client.destroy();
		});
		upstream.on("close", () => {
			if (connected) client.destroy();
			end();
		});
		client.on("close", () => upstream.destroy());
		// A tunnel that ends on the client side (half-close) still closes upstream.
		client.on("end", () => upstream.end());
	};

	rmSync(o.socketPath, { force: true });
	const server = createServer(handle);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(o.socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});

	let closed: Promise<void> | null = null;
	return {
		close() {
			// Resolves once the listener and every tunnel are closed (and logged).
			closed ??= (async () => {
				const done = [...sockets].map(
					(s) =>
						// Members have not emitted "close" yet (they leave the set on it).
						new Promise<void>((r) => s.once("close", () => r())),
				);
				const listening = new Promise<void>((r) => server.close(() => r()));
				for (const s of sockets) s.destroy();
				rmSync(o.socketPath, { force: true });
				await Promise.all([listening, ...done]);
			})();
			return closed;
		},
	};
}
