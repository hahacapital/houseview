// The shared helpers live in core; the eval harnesses and tests import them here.
export {
	binVersion,
	checkLogin,
	emptyParsed,
	finish,
	jsonLines,
	num,
	type Parsed,
	preflightRun,
	rec,
	saveRaw,
	spawnFailure,
} from "@houseview/core/harness";
