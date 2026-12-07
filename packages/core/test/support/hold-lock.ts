// Child process for lock tests: takes the daemon lock for argv[2] and holds it until killed.
import { acquireLock } from "../../src/daemon/lock.js";

// Kept reachable: the lock is an open SQLite handle, and if the Lock were dropped a
// garbage collection would close it and free the lock while this process still runs.
const lock = acquireLock(process.argv[2] as string);
process.stdout.write("locked\n");
setInterval(() => lock.pid, 1000);
