// Python semantics the broker's checks were written against: posixpath
// normalization and realpath, pathlib parts, str.splitlines/strip/repr,
// shlex.quote, json.dumps, urllib.parse.urlparse, shutil.which and the text a
// Python OSError prints. The policy compares paths and URLs exactly, so these
// follow CPython 3.12 rather than Node's own path and URL helpers.
import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";

/** Python's str whitespace (str.isspace / re `\s`), as a regex class body. */
const WS = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Regex sources for Python's `\s`, `\S`, `\w`, `\b` and `.` on str patterns; use with the `u` flag. */
export const RE = {
  s: `[${WS}]`,
  S: `[^${WS}]`,
  w: "[\\p{L}\\p{N}_]",
  b: "(?:(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_]))",
  dot: "[^\\n]",
  /** `^` under re.MULTILINE. */
  bol: "(?<=^|\\n)",
  /** `$` under re.MULTILINE. */
  eol: "(?=\\n|$)",
} as const;

const STRIP_START = new RegExp(`^${RE.s}+`, "u");
const STRIP_END = new RegExp(`${RE.s}+$`, "u");

export function pyStrip(s: string): string {
  return s.replace(STRIP_START, "").replace(STRIP_END, "");
}

export function pyRstrip(s: string): string {
  return s.replace(STRIP_END, "");
}

/** str.splitlines(): every Python line boundary, no trailing empty line. */
export function splitlines(s: string): string[] {
  const out = s.split(/\r\n|[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

/** len() of a str: code points, not UTF-16 units. */
export function pyLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** s[:n] on code points. */
export function pyHead(s: string, n: number): string {
  if (s.length <= n) return s;
  let out = "";
  let i = 0;
  for (const ch of s) {
    if (i++ >= n) break;
    out += ch;
  }
  return out;
}

const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** repr() of a str. */
export function pyReprStr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f || (cp > 0x7f && ch !== " " && NON_PRINTABLE.test(ch))) {
      if (cp < 0x100) out += `\\x${cp.toString(16).padStart(2, "0")}`;
      else if (cp < 0x10000) out += `\\u${cp.toString(16).padStart(4, "0")}`;
      else out += `\\U${cp.toString(16).padStart(8, "0")}`;
    } else out += ch;
  }
  return out + quote;
}

/** repr() of a parsed JSON value. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return pyReprStr(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value).map(([k, v]) => `${pyReprStr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  }
  return String(value);
}

/** str() of a parsed JSON value. */
export function pyStr(value: unknown): string {
  return typeof value === "string" ? value : pyRepr(value);
}

/** Python's type name for a parsed JSON value. */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "str";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (Array.isArray(value)) return "list";
  return "dict";
}

/** Python truthiness of a parsed JSON value. */
export function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

/** `value or fallback`. */
export function pyOr<T>(value: unknown, fallback: T): unknown {
  return pyTruthy(value) ? value : fallback;
}

export function isDict(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** isinstance(value, int) and not isinstance(value, bool). */
export function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

const SHLEX_UNSAFE = /[^\w@%+=:,./-]/;

export function shlexQuote(s: string): string {
  if (!s) return "''";
  if (!SHLEX_UNSAFE.test(s)) return s;
  return `'${s.replaceAll("'", "'\"'\"'")}'`;
}

export function shlexJoin(argv: readonly string[]): string {
  return argv.map(shlexQuote).join(" ");
}

function pyJsonString(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** json.dumps with ensure_ascii; `compact` is separators=(",", ":"). */
export function pyJsonDumps(value: unknown, opts: { compact?: boolean; sortKeys?: boolean } = {}): string {
  const item = opts.compact ? "," : ", ";
  const kv = opts.compact ? ":" : ": ";
  const dump = (v: unknown): string => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "string") return pyJsonString(v);
    if (typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(dump).join(item)}]`;
    const entries = Object.entries(v as Record<string, unknown>);
    if (opts.sortKeys) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${pyJsonString(k)}${kv}${dump(x)}`).join(item)}}`;
  };
  return dump(value);
}

// ---- posixpath and pathlib --------------------------------------------------

export function isAbs(p: string): boolean {
  return p.startsWith("/");
}

/** posixpath.normpath, which keeps exactly two leading slashes. */
export function normpath(path: string): string {
  if (!path) return ".";
  let initial = path.startsWith("/") ? 1 : 0;
  if (initial && path.startsWith("//") && !path.startsWith("///")) initial = 2;
  const comps: string[] = [];
  for (const comp of path.split("/")) {
    if (comp === "" || comp === ".") continue;
    if (comp !== ".." || (!initial && comps.length === 0) || comps[comps.length - 1] === "..") comps.push(comp);
    else if (comps.length > 0) comps.pop();
  }
  const out = "/".repeat(initial) + comps.join("/");
  return out || ".";
}

/** posixpath.join. */
export function pjoin(a: string, ...rest: string[]): string {
  let path = a;
  for (const b of rest) {
    if (b.startsWith("/")) path = b;
    else if (!path || path.endsWith("/")) path += b;
    else path += `/${b}`;
  }
  return path;
}

/** posixpath.split. */
function psplit(p: string): [string, string] {
  const i = p.lastIndexOf("/") + 1;
  let head = p.slice(0, i);
  const tail = p.slice(i);
  if (head && head !== "/".repeat(head.length)) head = head.replace(/\/+$/, "");
  return [head, tail];
}

export function abspath(p: string): string {
  return normpath(isAbs(p) ? p : pjoin(process.cwd(), p));
}

/** posixpath.realpath(strict=False): resolves the symlinks that exist, keeps the rest lexical. */
export function realpath(filename: string): string {
  return abspath(joinRealpath("", filename, new Map())[0]);
}

function joinRealpath(start: string, restIn: string, seen: Map<string, string | null>): [string, boolean] {
  let path = start;
  let rest = restIn;
  if (isAbs(rest)) {
    rest = rest.slice(1);
    path = "/";
  }
  while (rest) {
    const cut = rest.indexOf("/");
    const name = cut < 0 ? rest : rest.slice(0, cut);
    rest = cut < 0 ? "" : rest.slice(cut + 1);
    if (!name || name === ".") continue;
    if (name === "..") {
      if (path) {
        const [head, tail] = psplit(path);
        path = tail === ".." ? pjoin(head, "..", "..") : head;
      } else path = "..";
      continue;
    }
    const next = pjoin(path, name);
    let isLink = false;
    try { isLink = lstatSync(next).isSymbolicLink(); } catch { isLink = false; }
    if (!isLink) {
      path = next;
      continue;
    }
    if (seen.has(next)) {
      const known = seen.get(next);
      if (known !== null && known !== undefined) {
        path = known;
        continue;
      }
      return [pjoin(next, rest), false];
    }
    seen.set(next, null);
    const [resolved, ok] = joinRealpath(path, readlinkSync(next), seen);
    path = resolved;
    if (!ok) return [pjoin(path, rest), false];
    seen.set(next, path);
  }
  return [path, true];
}

/** pathlib's parts of a relative or absolute path: empty and "." components dropped. */
export function pathParts(p: string): string[] {
  const parts = p.split("/").filter((part) => part !== "" && part !== ".");
  return isAbs(p) ? ["/", ...parts] : parts;
}

/** `root in path.parents` for normalized absolute paths. */
export function isParentOf(root: string, path: string): boolean {
  if (root === path) return false;
  return root === "/" ? path.startsWith("/") : path.startsWith(`${root}/`);
}

/** `path == root or root in path.parents` for any of the roots. */
export function pathWithin(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || isParentOf(root, path));
}

/** Path.parent of a normalized absolute path. */
export function parentOf(p: string): string {
  const [head] = psplit(p);
  return head || ".";
}

export function basename(p: string): string {
  return psplit(p)[1];
}

/** Every proper ancestor of a normalized absolute path, nearest first (Path.parents). */
export function parents(p: string): string[] {
  const out: string[] = [];
  let current = p;
  while (current !== "/" && current !== "." && current !== "") {
    current = parentOf(current);
    out.push(current);
  }
  return out;
}

/** Path.relative_to for a path at or below root. */
export function relativeTo(path: string, root: string): string[] {
  if (path === root) return [];
  return path.slice(root === "/" ? 1 : root.length + 1).split("/");
}

/** Path.exists(): stat, following symlinks. */
export function exists(p: string): boolean {
  try { statSync(p); return true; } catch { return false; }
}

export function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

export function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

export function isSymlink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** os.path.expanduser for `~` and `~/...`. */
export function expanduser(p: string): string {
  if (!p.startsWith("~")) return p;
  const cut = p.indexOf("/", 1);
  const end = cut < 0 ? p.length : cut;
  if (end !== 1) return p;
  const home = process.env["HOME"];
  if (!home) return p;
  return (home.replace(/\/+$/, "") + p.slice(end)) || "/";
}

/** shutil.which against the current PATH. */
export function which(cmd: string): string | null {
  const usable = (p: string): boolean => {
    try {
      if (statSync(p).isDirectory()) return false;
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (cmd.includes("/")) return usable(cmd) ? cmd : null;
  const path = process.env["PATH"] ?? "/bin:/usr/bin";
  if (!path) return null;
  const seen = new Set<string>();
  for (const dir of path.split(":")) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const name = pjoin(dir, cmd);
    if (usable(name)) return name;
  }
  return null;
}

// ---- OSError text -----------------------------------------------------------

const STRERROR: Record<string, string> = {
  EPERM: "Operation not permitted", ENOENT: "No such file or directory", EIO: "Input/output error",
  EACCES: "Permission denied", EBUSY: "Device or resource busy", EEXIST: "File exists",
  EXDEV: "Invalid cross-device link", ENOTDIR: "Not a directory", EISDIR: "Is a directory",
  EINVAL: "Invalid argument", ENOSPC: "No space left on device", EROFS: "Read-only file system",
  ELOOP: "Too many levels of symbolic links", ENOTEMPTY: "Directory not empty",
  ENAMETOOLONG: "File name too long", ESRCH: "No such process", ETXTBSY: "Text file busy",
  E2BIG: "Argument list too long", ENOEXEC: "Exec format error", EMFILE: "Too many open files",
};

const EXC_NAME: Record<string, string> = {
  ENOENT: "FileNotFoundError", EEXIST: "FileExistsError", EACCES: "PermissionError", EPERM: "PermissionError",
  ENOTDIR: "NotADirectoryError", EISDIR: "IsADirectoryError", ESRCH: "ProcessLookupError",
};

interface ErrnoLike { code?: unknown; errno?: unknown; path?: unknown; message?: unknown }

function errnoOf(err: unknown): ErrnoLike | null {
  return typeof err === "object" && err !== null && typeof (err as ErrnoLike).code === "string" ? (err as ErrnoLike) : null;
}

/** The Python exception class name an OS error would have raised. */
export function pyExcName(err: unknown): string {
  const e = errnoOf(err);
  if (e === null) return err instanceof Error && err.name !== "Error" ? err.name : "OSError";
  return EXC_NAME[String(e.code)] ?? "OSError";
}

/** str() of the OSError Python would have raised for `err`; other errors keep their message. */
export function pyErrText(err: unknown, path?: string): string {
  const e = errnoOf(err);
  if (e === null) return err instanceof Error ? err.message : String(err);
  const code = String(e.code);
  const num = (constants as unknown as { errno?: Record<string, number> }).errno?.[code]
    ?? (typeof e.errno === "number" ? Math.abs(e.errno) : 0);
  const name = path ?? (typeof e.path === "string" ? e.path : undefined);
  const text = STRERROR[code] ?? (typeof e.message === "string" ? e.message : code);
  return `[Errno ${num}] ${text}${name !== undefined ? `: ${pyReprStr(name)}` : ""}`;
}

// ---- text decoding ----------------------------------------------------------

const FATAL_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LENIENT_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** bytes.decode("utf-8", "replace"). */
export function decodeLenient(buf: Uint8Array): string {
  return LENIENT_UTF8.decode(buf);
}

/** Why strict UTF-8 decoding fails, in Python's UnicodeDecodeError words. */
function utf8Fault(b: Uint8Array): string {
  const range = (lo: number, hi: number, x: number | undefined): boolean => x !== undefined && x >= lo && x <= hi;
  for (let i = 0; i < b.length;) {
    const c = b[i] ?? 0;
    if (c < 0x80) { i++; continue; }
    let need: [number, number][];
    if (c >= 0xc2 && c <= 0xdf) need = [[0x80, 0xbf]];
    else if (c === 0xe0) need = [[0xa0, 0xbf], [0x80, 0xbf]];
    else if (c === 0xed) need = [[0x80, 0x9f], [0x80, 0xbf]];
    else if (c >= 0xe1 && c <= 0xef) need = [[0x80, 0xbf], [0x80, 0xbf]];
    else if (c === 0xf0) need = [[0x90, 0xbf], [0x80, 0xbf], [0x80, 0xbf]];
    else if (c >= 0xf1 && c <= 0xf3) need = [[0x80, 0xbf], [0x80, 0xbf], [0x80, 0xbf]];
    else if (c === 0xf4) need = [[0x80, 0x8f], [0x80, 0xbf], [0x80, 0xbf]];
    else return `'utf-8' codec can't decode byte 0x${c.toString(16).padStart(2, "0")} in position ${i}: invalid start byte`;
    for (let k = 0; k < need.length; k++) {
      const [lo, hi] = need[k] ?? [0, 0];
      const x = b[i + 1 + k];
      if (x === undefined || !range(lo, hi, x)) {
        const end = i + k;
        const reason = x === undefined ? "unexpected end of data" : "invalid continuation byte";
        return end === i
          ? `'utf-8' codec can't decode byte 0x${c.toString(16).padStart(2, "0")} in position ${i}: ${reason}`
          : `'utf-8' codec can't decode bytes in position ${i}-${end}: ${reason}`;
      }
    }
    i += need.length + 1;
  }
  return "'utf-8' codec can't decode bytes: invalid data";
}

export class UnicodeDecodeError extends Error {
  override name = "UnicodeDecodeError";
}

/** What subprocess text=True yields: strict UTF-8, universal newlines. */
export function decodeText(buf: Uint8Array): string {
  let text: string;
  try {
    text = FATAL_UTF8.decode(buf);
  } catch {
    throw new UnicodeDecodeError(utf8Fault(buf));
  }
  return text.replace(/\r\n?/g, "\n");
}

// ---- urllib.parse.urlparse ----------------------------------------------------

const USES_PARAMS = new Set([
  "", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtspu", "sip", "sips", "mms", "sftp", "tel",
]);

export class ValueError extends Error {
  override name = "ValueError";
}

/** urlparse() and the SplitResult properties the remote policy reads. */
export class ParsedUrl {
  readonly scheme: string;
  readonly netloc: string;
  readonly path: string;
  readonly params: string;
  readonly query: string;
  readonly fragment: string;

  constructor(raw: string) {
    let url = raw.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
    let scheme = "";
    let netloc = "";
    let query = "";
    let fragment = "";
    let params = "";
    const i = url.indexOf(":");
    if (i > 0 && /^[A-Za-z]/.test(url) && /^[A-Za-z0-9+\-.]+$/.test(url.slice(0, i))) {
      scheme = url.slice(0, i).toLowerCase();
      url = url.slice(i + 1);
    }
    if (url.startsWith("//")) {
      let delim = url.length;
      for (const c of "/?#") {
        const at = url.indexOf(c, 2);
        if (at >= 0) delim = Math.min(delim, at);
      }
      netloc = url.slice(2, delim);
      url = url.slice(delim);
      if ((netloc.includes("[") && !netloc.includes("]")) || (netloc.includes("]") && !netloc.includes("["))) {
        throw new ValueError("Invalid IPv6 URL");
      }
      if (netloc.includes("[") && netloc.includes("]")) checkBracketedNetloc(netloc);
    }
    const hash = url.indexOf("#");
    if (hash >= 0) { fragment = url.slice(hash + 1); url = url.slice(0, hash); }
    const q = url.indexOf("?");
    if (q >= 0) { query = url.slice(q + 1); url = url.slice(0, q); }
    checkNetloc(netloc);
    if (USES_PARAMS.has(scheme) && url.includes(";")) {
      let semi: number;
      if (url.includes("/")) {
        semi = url.indexOf(";", url.lastIndexOf("/"));
      } else semi = url.indexOf(";");
      if (semi >= 0) { params = url.slice(semi + 1); url = url.slice(0, semi); }
    }
    this.scheme = scheme;
    this.netloc = netloc;
    this.path = url;
    this.params = params;
    this.query = query;
    this.fragment = fragment;
  }

  private get userinfo(): [string | null, string | null] {
    const at = this.netloc.lastIndexOf("@");
    if (at < 0) return [null, null];
    const info = this.netloc.slice(0, at);
    const colon = info.indexOf(":");
    return colon < 0 ? [info, null] : [info.slice(0, colon), info.slice(colon + 1)];
  }

  private get hostinfo(): [string, string | null] {
    const hostinfo = this.netloc.slice(this.netloc.lastIndexOf("@") + 1);
    let hostname: string;
    let port: string;
    const open = hostinfo.indexOf("[");
    if (open >= 0) {
      const bracketed = hostinfo.slice(open + 1);
      const close = bracketed.indexOf("]");
      hostname = close < 0 ? bracketed : bracketed.slice(0, close);
      const after = close < 0 ? "" : bracketed.slice(close + 1);
      const colon = after.indexOf(":");
      port = colon < 0 ? "" : after.slice(colon + 1);
    } else {
      const colon = hostinfo.indexOf(":");
      hostname = colon < 0 ? hostinfo : hostinfo.slice(0, colon);
      port = colon < 0 ? "" : hostinfo.slice(colon + 1);
    }
    return [hostname, port || null];
  }

  get username(): string | null { return this.userinfo[0]; }
  get password(): string | null { return this.userinfo[1]; }

  get hostname(): string | null {
    const host = this.hostinfo[0];
    if (!host) return null;
    const pct = host.indexOf("%");
    return pct < 0 ? host.toLowerCase() : host.slice(0, pct).toLowerCase() + host.slice(pct);
  }

  get port(): number | null {
    const port = this.hostinfo[1];
    if (port === null) return null;
    if (!/^[0-9]+$/.test(port)) throw new ValueError(`Port could not be cast to integer value as ${pyReprStr(port)}`);
    const n = Number.parseInt(port, 10);
    if (!(n >= 0 && n <= 65535)) throw new ValueError("Port out of range 0-65535");
    return n;
  }
}

function checkBracketedNetloc(netloc: string): void {
  const hostAndPort = netloc.slice(netloc.lastIndexOf("@") + 1);
  const open = hostAndPort.indexOf("[");
  if (open < 0) return;
  if (open > 0) throw new ValueError("Invalid IPv6 URL");
  const bracketed = hostAndPort.slice(open + 1);
  const close = bracketed.indexOf("]");
  const port = close < 0 ? "" : bracketed.slice(close + 1);
  if (port && !port.startsWith(":")) throw new ValueError("Invalid IPv6 URL");
}

function checkNetloc(netloc: string): void {
  if (!netloc || /^[\x00-\x7f]*$/.test(netloc)) return;
  const n = netloc.replaceAll("@", "").replaceAll(":", "").replaceAll("#", "").replaceAll("?", "");
  const normalized = n.normalize("NFKC");
  if (n === normalized) return;
  for (const c of "/?#@:") {
    if (normalized.includes(c)) {
      throw new ValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
    }
  }
}
