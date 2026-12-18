// Install the worktree's locked E2E packages, then exec a fixed command.
//
// Usage (inside the worktree's dev shell, from the worktree root):
//     e2e_deps.mts -- <command> [args...]
//
// Playwright runs from tests/e2e/node_modules, which a fresh linked worktree
// does not have. `npm ci` installs exactly the committed lockfile every time,
// so a stale or hand-edited node_modules cannot change what the suite runs.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";

class DepsError extends Error {}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** os.execvp: a name without a slash is looked up on PATH. process.execve
 * aborts the process when exec fails, so the target is checked first. */
function execvp(file: string, args: readonly string[]): never {
  const candidates = file.includes("/")
    ? [file]
    : (process.env["PATH"] ?? "/bin:/usr/bin").split(":").map((dir) => join(dir || ".", file));
  const found = candidates.find(isExecutableFile);
  if (found === undefined) throw new Error(`${file}: no such executable`);
  process.execve?.(found, args, process.env);
  throw new DepsError("fixed command did not exec");
}

function main(argv: readonly string[]): never {
  if (argv.length < 3 || argv[1] !== "--") throw new DepsError("fixed command separator is required");
  process.stdout.write("klaffat-app-runner: installing tests/e2e packages (npm ci)\n");
  const installed = spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"], {
    cwd: join(process.cwd(), "tests", "e2e"),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (installed.error) throw installed.error;
  const status = installed.status ?? -(installed.signal ? osConstants.signals[installed.signal] : 0);
  if (status !== 0) throw new DepsError(`npm ci failed with exit ${status}`);
  execvp(argv[2]!, argv.slice(2));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(1));
  } catch (e) {
    if (!(e instanceof DepsError)) throw e;
    process.stderr.write(`klaffat-app-runner: ${e.message}\n`);
    process.exit(1);
  }
}
