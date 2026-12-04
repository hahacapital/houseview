/** Where the crash drill (plan 6 J2) can kill the daemon. */
export type CrashPoint =
	/** The scheduler wrote due fires to the inbox; no job made from them yet. */
	| "after_schedule_inbox"
	/** A harness process was spawned; its pid is not recorded yet. */
	| "after_spawn_before_pid"
	/** Telegram accepted a push; nothing recorded yet (not remote_id, not done). */
	| "after_push_http"
	/** A push's remote_id is recorded; the outbox row is not done yet. */
	| "after_push_recorded";

/**
 * Test seam: SIGKILLs this process when HOUSEVIEW_TEST_CRASH_AT names
 * `point`, and only under NODE_ENV=test. A no-op otherwise.
 */
export function crashPoint(point: CrashPoint): void {
	if (process.env.NODE_ENV !== "test") return;
	if (process.env.HOUSEVIEW_TEST_CRASH_AT !== point) return;
	process.kill(process.pid, "SIGKILL");
}
