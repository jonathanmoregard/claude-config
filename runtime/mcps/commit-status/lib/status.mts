// One commit status the records call for, before it is posted.
import { GITHUB_HOST, parseGithubRemote, type GithubRepo } from "./remote.mts";

export type StatusState = "pending" | "success" | "failure";

export interface DesiredStatus {
  readonly host: string;
  readonly repo: GithubRepo;
  readonly sha: string;
  readonly context: string;
  readonly state: StatusState;
  readonly description: string;
}

/** GitHub caps a status description at 140 characters. */
export const MAX_DESCRIPTION = 140;

export function statusKey(d: Pick<DesiredStatus, "host" | "repo" | "sha" | "context">): string {
  return `${d.host}/${d.repo.owner}/${d.repo.name}@${d.sha}#${d.context}`;
}

export function desired(repo: GithubRepo, sha: string, context: string, state: StatusState, description: string): DesiredStatus {
  return { host: GITHUB_HOST, repo, sha, context, state, description: description.slice(0, MAX_DESCRIPTION) };
}

/** Records grouped by the GitHub repository and commit they name; other remotes are dropped. */
export function byCommit<T extends { origin_url: string | null }>(records: readonly T[], sha: (r: T) => string)
  : Map<string, { repo: GithubRepo; sha: string; records: T[] }> {
  const groups = new Map<string, { repo: GithubRepo; sha: string; records: T[] }>();
  for (const r of records) {
    const repo = r.origin_url === null ? null : parseGithubRemote(r.origin_url);
    if (!repo) continue;
    const key = `${repo.owner}/${repo.name}@${sha(r)}`;
    const group = groups.get(key) ?? { repo, sha: sha(r), records: [] };
    group.records.push(r);
    groups.set(key, group);
  }
  return groups;
}

/** The record with the latest ts (ISO strings order as time), or undefined. */
export function latest<T extends { ts: string }>(rs: readonly T[]): T | undefined {
  return rs.reduce<T | undefined>((a, r) => (a === undefined || r.ts >= a.ts ? r : a), undefined);
}
