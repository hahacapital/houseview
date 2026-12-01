import { z } from "zod";
import { zUtc } from "./decimal.js";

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
});
export type Manifest = z.output<typeof zManifest>;
