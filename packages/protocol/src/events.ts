import { z } from "zod";
import { zIsoDate, zUtc } from "./decimal.js";

export const zNewsItem = z.object({
	id: z.string(),
	source: z.string(),
	symbols: z.array(z.string()),
	title: z.string(),
	summary: z.string(),
	url: z.string(),
	publishedAt: zUtc,
	availableAt: zUtc,
	fetchedAt: zUtc,
});
export type NewsItem = z.infer<typeof zNewsItem>;

export const zCalendarEvent = z.object({
	id: z.string(),
	source: z.string(),
	symbol: z.string(),
	kind: z.literal("earnings"),
	eventDate: zIsoDate,
	timeOfDay: z.enum(["pre", "post", "unknown"]),
	fiscalPeriod: z.string().nullable(),
	epsForecast: z.number().nullable(),
	availableAt: zUtc,
	fetchedAt: zUtc,
});
export type CalendarEvent = z.infer<typeof zCalendarEvent>;
