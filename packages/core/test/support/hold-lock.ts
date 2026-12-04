// Child process for lock tests: takes the daemon lock for argv[2] and holds it until killed.
import { acquireLock } from "../../src/daemon/lock.js";

acquireLock(process.argv[2] as string);
process.stdout.write("locked\n");
setInterval(() => {}, 1000);
