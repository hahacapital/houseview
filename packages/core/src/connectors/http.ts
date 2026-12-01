export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly url: string,
	) {
		super(`HTTP ${status} for ${url}`);
		this.name = "HttpError";
	}
}

/** Replace the values of the listed query parameters with `***`. */
export function redactUrl(url: string, redact: string[] = []): string {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return "<invalid url>";
	}
	for (const k of redact) {
		if (u.searchParams.has(k)) u.searchParams.set(k, "***");
	}
	return u.toString().replace(/%2A%2A%2A/g, "***");
}

type GetOpts = {
	redact?: string[];
	timeoutMs?: number;
	headers?: Record<string, string>;
};

async function getBody<T>(
	url: string,
	opts: GetOpts,
	accept: string,
	read: (res: Response) => Promise<T>,
): Promise<T> {
	const safe = redactUrl(url, opts.redact);
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
			headers: {
				"user-agent": "Mozilla/5.0 houseview",
				accept,
				...opts.headers,
			},
		});
		if (!res.ok) throw new HttpError(res.status, safe);
		return await read(res);
	} catch (e) {
		if (e instanceof HttpError) throw e;
		const name = e instanceof Error ? e.name : "Error";
		if (name === "TimeoutError" || name === "AbortError")
			throw new Error(`request timed out for ${safe}`);
		// never echo e.message: it can embed the raw (unredacted) URL
		throw new Error(`request failed for ${safe} (${name})`);
	}
}

export function getJson(url: string, opts: GetOpts = {}): Promise<unknown> {
	return getBody(url, opts, "application/json", (r) => r.json());
}

export function getText(url: string, opts: GetOpts = {}): Promise<string> {
	return getBody(url, opts, "*/*", (r) => r.text());
}
