import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { buildCommit, checkOps, type Op } from "./tree.mts";

const STRING_KEYS = ["id", "behaviour", "misbehaviour", "origin"] as const;
const SCENARIO_FILES = ["prompt.md", "setup.sh", "check.sh"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";

export type BehaviourClass = "heuristic" | "hook";

export interface Item { id: string; ops: Op[] }

export interface Behaviour {
  id: string;
  behaviour: string;
  misbehaviour: string;
  class: BehaviourClass;
  tier: "H" | "S";
  origin: string;
  scenarios: string[];
  items: Item[];
  notes?: string;
}

function armOps(b: Behaviour): [string, Op[]][] {
  const arms: [string, Op[]][] = [["RED", b.items.flatMap((i) => i.ops)]];
  if (b.items.length > 1) for (const item of b.items) arms.push([`LOO ${item.id}`, item.ops]);
  return arms;
}

/** Full commit shas of a behaviour's arms. LOO is empty for a single-item behaviour. */
export interface Arms { behaviour: Behaviour; base: string; red: string; loo: Map<string, string> }

export interface Loaded { valid: Behaviour[]; invalid: { file: string; errors: string[] }[] }

/** Reads and validates every *.json in DIR. With REPO and BASE, also checks that every arm's ops apply. */
export function loadBehaviours(dir: string, scenarioRoot: string, git?: { repo: string; base: string }): Loaded {
  const out: Loaded = { valid: [], invalid: [] };
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
  for (const name of files) {
    const file = join(dir, name);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      out.invalid.push({ file, errors: [`JSON: ${(err as Error).message}`] });
      continue;
    }
    const errors = validateBehaviour(raw, name, scenarioRoot);
    const b = raw as Behaviour;
    if (errors.length === 0 && git) {
      for (const [label, ops] of armOps(b)) {
        try { checkOps(git.repo, git.base, ops); } catch (err) { errors.push(`${label}: ${(err as Error).message}`); }
      }
    }
    if (errors.length) out.invalid.push({ file, errors });
    else out.valid.push(b);
  }
  return out;
}

/** Schema errors of one behaviour file; empty when valid. */
export function validateBehaviour(raw: unknown, fileName: string, scenarioRoot: string): string[] {
  if (!isRecord(raw)) return ["not a JSON object"];
  const errors: string[] = [];
  for (const key of STRING_KEYS) if (!isString(raw[key])) errors.push(`${key}: required string`);
  if (raw.notes !== undefined && !isString(raw.notes)) errors.push("notes: must be a string");
  if (isString(raw.id) && basename(fileName) !== `${raw.id}.json`) errors.push(`file name must be ${raw.id}.json`);
  if (raw.class !== "heuristic" && raw.class !== "hook") errors.push("class: heuristic or hook");
  if (raw.tier !== "H" && raw.tier !== "S") errors.push("tier: H or S");
  if (!Array.isArray(raw.scenarios) || raw.scenarios.length === 0 || !raw.scenarios.every(isString)) {
    errors.push("scenarios: non-empty list of scenario dir names");
  } else {
    for (const s of raw.scenarios) {
      const missing = SCENARIO_FILES.filter((f) => !existsSync(join(scenarioRoot, s, f)));
      if (missing.length) errors.push(`scenario ${s}: lacks ${missing.join(", ")} under ${scenarioRoot}`);
    }
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    errors.push("items: non-empty list");
    return errors;
  }
  const seen = new Set<string>();
  for (const item of raw.items) {
    if (!isRecord(item) || !isString(item.id) || !item.id) { errors.push("items: each has a string id"); continue; }
    if (seen.has(item.id)) errors.push(`duplicate item id ${item.id}`);
    seen.add(item.id);
    if (!Array.isArray(item.ops) || item.ops.length === 0) { errors.push(`item ${item.id}: ops must be a non-empty list`); continue; }
    for (const op of item.ops) {
      const err = opError(op);
      if (err) errors.push(`item ${item.id}: ${err}`);
    }
  }
  return errors;
}

function opError(op: unknown): string | null {
  if (!isRecord(op) || Object.keys(op).length !== 1) return "an op has exactly one of rm, cut, unhook, unset";
  if ("rm" in op) return isString(op.rm) && op.rm ? null : "rm wants a path";
  if ("unhook" in op) return isString(op.unhook) && op.unhook ? null : "unhook wants a non-empty substring";
  if ("cut" in op) return isRecord(op.cut) && isString(op.cut.file) && isString(op.cut.text) && op.cut.text ? null : "cut wants {file, text}";
  if ("unset" in op) {
    const u = op.unset;
    return isRecord(u) && isString(u.file) && Array.isArray(u.path) && u.path.length > 0 && u.path.every(isString)
      ? null : "unset wants {file, path: [keys]}";
  }
  return `unknown op ${Object.keys(op).join()}`;
}

export function buildArms(repo: string, base: string, b: Behaviour): Arms {
  const red = buildCommit(repo, base, b.items.flatMap((i) => i.ops), `audit: RED ${b.id}`);
  const loo = new Map<string, string>();
  if (b.items.length > 1) {
    for (const item of b.items) loo.set(item.id, buildCommit(repo, base, item.ops, `audit: LOO ${b.id} ${item.id}`));
  }
  return { behaviour: b, base, red, loo };
}
