// A GitHub remote URL, parsed once into owner/name. Lower case: GitHub names
// are case-insensitive, and the status key must not split one repository in two.
//
// Hand-rolled on purpose: hosted-git-info and git-url-parse (measured
// 2026-12-20) both read a bare `o/r` as GitHub's owner/repo shorthand, which
// as a git remote is a relative local path, and both ignore a non-default port.

export interface GithubRepo {
  readonly owner: string;
  readonly name: string;
}

export const GITHUB_HOST = "github.com";
const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
const NAME = /^[a-z0-9._-]{1,100}$/;
/** scp-like syntax, `user@github.com:owner/name.git`; git reads it only without a scheme. */
const SCP = /^[^@/:]+@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

function repo(owner: string, name: string): GithubRepo | null {
  const o = owner.toLowerCase();
  const n = name.toLowerCase().replace(/\.git$/, "");
  return OWNER.test(o) && NAME.test(n) && n !== "." && n !== ".." ? { owner: o, name: n } : null;
}

export function parseGithubRemote(url: string): GithubRepo | null {
  const scp = SCP.exec(url);
  if (scp) return repo(scp[1] ?? "", scp[2] ?? "");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!["https:", "ssh:", "git:"].includes(parsed.protocol)) return null;
  // URL drops https's default port itself; ssh is not a special scheme, so its :22 stays.
  const defaultPort = parsed.port === "" || (parsed.protocol === "ssh:" && parsed.port === "22");
  if (parsed.hostname.toLowerCase() !== GITHUB_HOST || !defaultPort) return null;
  const parts = parsed.pathname.replace(/\/+$/, "").split("/");
  if (parts.length !== 3 || parts[0] !== "") return null;
  return repo(parts[1] ?? "", parts[2] ?? "");
}

export function slug(r: GithubRepo): string {
  return `${r.owner}/${r.name}`;
}
