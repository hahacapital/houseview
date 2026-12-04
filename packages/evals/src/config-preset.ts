import { ConfigStore } from "@houseview/core";
import type { DateTime } from "luxon";
import type { CaseConfig } from "./cases.js";

/** Files in the order they are written; the last one is what config_undo takes first. */
const ORDER = ["schedules", "rules", "push", "limits"] as const;

/**
 * Writes a case's preset configuration into <home>/config the way the daemon
 * writes an applied proposal (file plus a changes.jsonl record dated `at`), so
 * the daemon starting on this home sees no hand edit and config_history /
 * config_undo see an ordinary earlier change.
 */
export function writeCaseConfig(
	home: string,
	config: CaseConfig,
	at: DateTime,
): void {
	if (!ORDER.some((f) => config[f] !== undefined)) return;
	const store = new ConfigStore(home, () => at);
	for (const f of ORDER) {
		const value = config[f];
		if (value !== undefined) store.write(f, value, { source: "proposal" });
	}
}
