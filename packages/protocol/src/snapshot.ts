import { z } from "zod";
import { zUtc } from "./decimal.js";

export const zFixtureNews = z.strictObject({
	id: z.string().regex(/^fixture:[a-z0-9-]{1,60}$/),
	symbols: z.array(z.string()).min(1).max(10),
	title: z.string().min(1).max(300),
	summary: z.string().max(2000),
	url: z.string().url(),
	published_at: zUtc,
});
export type FixtureNews = z.output<typeof zFixtureNews>;

export const zManifest = z.object({
	scenario: z.string(),
	/** sha256 hex of the scenario script file's bytes. */
	scenarioSha256: z.string().regex(/^[0-9a-f]{64}$/),
	seed: z.number().int(),
	asOf: zUtc,
	specCommit: z.literal("d3236933aaa0"),
	createdAt: zUtc,
	seriesCount: z.number().int().nonnegative(),
	/** Relative path (posix) to sha256 hex of the file. */
	files: z.record(z.string(), z.string()),
	/** What the snapshot holds; absent in manifests written before it existed. */
	content: z
		.object({
			/** Sorted by id. */
			series: z.array(
				z.object({
					id: z.string(),
					source: z.string(),
					rows: z.number().int().nonnegative(),
				}),
			),
			/** News row count per source. */
			news: z.record(z.string(), z.number().int().nonnegative()),
			calendar: z.number().int().nonnegative(),
		})
		.optional(),
	/** Ids of injected fixture news, sorted. */
	fixtures: z.array(z.string()).optional(),
});
export type Manifest = z.output<typeof zManifest>;
