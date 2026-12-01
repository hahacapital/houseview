import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function houseviewHome(): string {
	return process.env.HOUSEVIEW_HOME || join(homedir(), ".houseview");
}

const LAYOUT = [
	"config",
	"state",
	"vault",
	"ledger/positions",
	"series/connectors",
	"kb/user",
	"kb/official",
	"conclusions",
	"runs",
	"runs/backtests",
	"run",
	"logs",
	"mock",
];

export function ensureLayout(home: string): void {
	for (const d of LAYOUT) mkdirSync(join(home, d), { recursive: true });
}
