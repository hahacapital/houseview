import { z } from "zod";
import { zIsoDate, zUtc } from "./decimal.js";

export const zSeriesMeta = z.object({
	id: z.string(),
	name: z.string(),
	source: z.string(),
	unit: z.string(),
	freq: z.enum(["D", "W", "M", "Q", "E"]),
	releaseLag: z.string().optional(),
	connectorHash: z.string().default(""),
	license: z.string().default(""),
});
export type SeriesMeta = z.infer<typeof zSeriesMeta>;

export const zObservation = z.object({
	seriesId: z.string(),
	obsDate: zIsoDate,
	availableAt: zUtc,
	value: z.number().nullable(),
	vintage: z.string().default(""),
	fetchedAt: zUtc,
});
export type Observation = z.infer<typeof zObservation>;

export const zPoint = z.object({
	obsDate: zIsoDate,
	value: z.number().nullable(),
	availableAt: zUtc,
	vintage: z.string(),
});
export type Point = z.infer<typeof zPoint>;
