import { z } from "zod";
import { zSlug } from "./config.js";
import { zIsoDate, zUtc } from "./decimal.js";
import { zVaultName } from "./vault.js";

/** Agent-written connectors (plan 6 I2, decision 13): one stdlib-only main.py. */

/** Longest main.py accepted by connector_propose, in UTF-8 bytes. */
export const MAX_CONNECTOR_CODE_BYTES = 100 * 1024;
/** Sandbox wall clock for connector_test (the shim waits a margin longer). */
export const CONNECTOR_TEST_TIMEOUT_SEC = 90;

/** A DNS name the connector may reach on 443: no IPs, no wildcards, no ports. */
export const zConnectorDomain = z
	.string()
	.min(3)
	.max(253)
	.regex(
		/^(?=.*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
		"只能写小写域名（如 api.example.com），不能写 IP、端口、协议或通配符",
	)
	.refine((d) => !/\.(?:local|localhost|internal|arpa)$/.test(d), {
		message: "不能是本机或内网域名",
	})
	.refine((d) => !/^\d+$/.test(d.split(".").at(-1) ?? ""), {
		message: "最后一段不能是数字",
	});

export const ALT_FREQS = ["daily", "weekly", "monthly", "quarterly"] as const;

export const zAltSeriesSpec = z.strictObject({
	/** Short id; stored as `alt:<connector_id>:<id>`. */
	id: zSlug,
	name: z.string().min(1).max(120),
	unit: z.string().min(1).max(40),
	freq: z.enum(ALT_FREQS),
	/** Days after obs_date the value is public; default available_at = obs_date + lag, 00:00 New York. */
	release_lag_days: z.int().min(0).max(365),
	/** Where the data comes from and on what terms it may be used. */
	license_note: z.string().min(1).max(500),
});
export type AltSeriesSpec = z.infer<typeof zAltSeriesSpec>;

export const zConnectorSpec = z.strictObject({
	id: zSlug,
	name: z.string().min(1).max(80),
	description: z.string().min(1).max(1000),
	domains: z.array(zConnectorDomain).min(1).max(10),
	series: z.array(zAltSeriesSpec).min(1).max(20),
	history_start: zIsoDate.optional(),
	/**
	 * Vault entries main.py reads from its input's `secrets`. Each must be
	 * granted to `agent:<id>` by its own vault_grant proposal; never implied
	 * by installing.
	 */
	secrets: z.array(zVaultName).max(5).optional(),
});
export type ConnectorSpec = z.infer<typeof zConnectorSpec>;

/** One stdout line of a connector. `series_id` is the short id (or the full alt: id). */
export const zAltObservation = z.object({
	series_id: z.string().min(1).max(200),
	obs_date: zIsoDate,
	value: z.number().refine(Number.isFinite),
	available_at: zUtc.optional(),
	vintage: z.string().max(64).optional(),
});
export type AltObservation = z.infer<typeof zAltObservation>;

/** The caller id agent-written connector `id` uses for vault grants and usage logs. */
export function agentCaller(id: string): string {
	return `agent:${id}`;
}

/** Stored series id of a connector's series. */
export function altSeriesId(connectorId: string, seriesId: string): string {
	return `alt:${connectorId}:${seriesId}`;
}
