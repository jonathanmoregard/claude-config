// node group-watchdog.mts LIMIT_SEC CMD [ARGS...]
//
// Runs CMD in this process's group, which the broker starts it leading, and
// SIGKILLs the whole group, itself included, after LIMIT_SEC. Otherwise exits
// with CMD's status, a signal death as 128 + signal. CMD gets fds 0-3: fd 3 is
// the mirror lock, so the lock is held while anything in the group lives, and
// this is what bounds that once the broker is gone. Not coreutils timeout: the
// uutils one signals the command alone, and its children kept the lock.
import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";
import { constants } from "node:os";

const [limit, cmd, ...args] = process.argv.slice(2);
let lock: number | "ignore" = 3;
try {
  fstatSync(3);
} catch {
  lock = "ignore";
}
setTimeout(() => process.kill(0, "SIGKILL"), Number(limit) * 1000);
spawn(cmd!, args, { stdio: ["inherit", "inherit", "inherit", lock] })
  .on("error", (e) => {
    console.error(`${cmd}: ${e.message}`);
    process.exit(127);
  })
  .on("exit", (code, signal) => process.exit(code ?? 128 + constants.signals[signal!]));
