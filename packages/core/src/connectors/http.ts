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

export async function getJson(
	url: string,
	opts: { redact?: string[]; timeoutMs?: number } = {},
): Promise<unknown> {
	const safe = redactUrl(url, opts.redact);
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
			headers: {
				"user-agent": "Mozilla/5.0 houseview",
				accept: "application/json",
			},
		});
		if (!res.ok) throw new HttpError(res.status, safe);
		return await res.json();
	} catch (e) {
		if (e instanceof HttpError) throw e;
		const name = e instanceof Error ? e.name : "Error";
		if (name === "TimeoutError" || name === "AbortError")
			throw new Error(`request timed out for ${safe}`);
		// never echo e.message: it can embed the raw (unredacted) URL
		throw new Error(`request failed for ${safe} (${name})`);
	}
}
