// Prepare the app-runner's private runtime view, then exec a fixed command.
//
// Usage: sandbox_exec.mts <home> -- <absolute command> [args...]
//
// Runs first inside the transient unit, on the server's own node; node
// builtins only, since the unit sees no node_modules of its own.
import { accessSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";

class SetupError extends Error {}

/** str(pathlib.Path(p)): repeated slashes and "." components collapse. */
const pathlibNormal = (p: string): string => `/${p.split("/").filter((c) => c !== "" && c !== ".").join("/")}`;

/** chmod without following a link: open the directory itself, then fchmod. */
function chmodNoFollow(path: string, mode: number): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

/** Tighten the synthetic user-runtime parent without following links. */
export function prepareRuntimeParent(path: string, expectedUid: number): void {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new SetupError("runtime parent is unavailable");
  }
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== expectedUid) {
    throw new SetupError("runtime parent must be an owned real directory");
  }
  let secured;
  try {
    chmodNoFollow(path, 0o700);
    secured = lstatSync(path);
  } catch {
    throw new SetupError("runtime parent could not be secured");
  }
  if (secured.uid !== expectedUid || (secured.mode & 0o7777) !== 0o700) {
    throw new SetupError("runtime parent permissions remain unsafe");
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** pathlib's mkdir(mode, parents=True, exist_ok=True): parents get the default mode. */
function mkdirParents(path: string, mode: number): void {
  try {
    mkdirSync(path, { mode });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && dirname(path) !== path) {
      mkdirParents(dirname(path), 0o777);
      try {
        mkdirSync(path, { mode });
      } catch (again) {
        if (!isDir(path)) throw again;
      }
      return;
    }
    if (!isDir(path)) throw e;
  }
}

/** Create the unit HOME as an owned private directory reached without links. */
export function prepareHome(raw: string, expectedUid: number): void {
  if (!raw.startsWith("/")) throw new SetupError("home must be absolute");
  const path = pathlibNormal(raw);
  let info;
  let canonical;
  try {
    mkdirParents(path, 0o700);
    info = lstatSync(path);
    canonical = realpathSync(path);
  } catch {
    throw new SetupError("home could not be created");
  }
  if (canonical !== path || !info.isDirectory() || info.uid !== expectedUid) {
    throw new SetupError("home must be an owned canonical directory");
  }
  chmodNoFollow(path, 0o700);
}

function main(argv: readonly string[]): never {
  if (argv.length < 4 || argv[2] !== "--") throw new SetupError("home and fixed command separator are required");
  const command = argv[3]!;
  if (!command.startsWith("/")) throw new SetupError("fixed command must be absolute");
  const uid = process.getuid?.() ?? -1;
  prepareRuntimeParent(`/run/user/${uid}`, uid);
  prepareHome(argv[1]!, uid);
  // process.execve aborts the process when exec fails; check first so a
  // missing command fails with a message, as os.execve's OSError did.
  accessSync(command, constants.X_OK);
  if (!statSync(command).isFile()) throw new Error(`${command} is not a regular file`);
  process.execve?.(command, argv.slice(3), process.env);
  throw new SetupError("fixed command did not exec");
}

if (import.meta.main) {
  try {
    main(process.argv.slice(1));
  } catch (e) {
    if (!(e instanceof SetupError)) throw e;
    process.stderr.write(`klaffat-app-runner sandbox setup failed: ${e.message}\n`);
    process.exit(126);
  }
}
