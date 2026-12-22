import { join } from "node:path";

import type { Arms, BehaviourClass } from "./behaviours.mts";
import { N, looStatus, removedSkills, tallyRuns, unitVerdict, type LooStatus, type Tally, type UnitVerdict } from "./runs.mts";

export const armName = (sha: string): string => sha.slice(0, 12);

export interface UnitRow {
  behaviour: string;
  scenario: string;
  class: BehaviourClass;
  model: string;
  red: Tally;
  green: Tally;
  loo: Record<string, { tally: Tally; status: LooStatus }>;
  void: number;
  verdict: UnitVerdict;
}

export interface ItemRow {
  item: string;
  behaviour: string;
  scenario: string;
  models: Record<string, { verdict: UnitVerdict; loo?: LooStatus }>;
}

export interface Report { units: UnitRow[]; items: ItemRow[]; markdown: string }

/** One row of `inventory.tsv`: a skill, CLAUDE.md rule, hook, agent or setting, and the behaviours that test it. */
export interface InventoryRow { kind: string; id: string; status: string; detail: string; behaviours: string[]; untestable: string }

/** Columns: kind, id, status, detail, behaviours (comma separated), untestable_reason. The first line is the header. */
export function parseInventory(tsv: string): InventoryRow[] {
  return tsv.split("\n").slice(1).filter((line) => line.trim()).map((line) => {
    const [kind = "", id = "", status = "", detail = "", behaviours = "", untestable = ""] = line.split("\t");
    return { kind, id, status, detail, behaviours: behaviours.split(",").filter(Boolean), untestable };
  });
}

const STRONGEST_FIRST: UnitVerdict[] = ["weight", "harmful", "open", "no-effect", "no-test", "underpowered", "pending"];

/** Verdict counts over the cells (scenario and model) of the behaviours that test an item, strongest claim first. */
export function itemSummary(behaviours: readonly string[], units: readonly UnitRow[], model: string): string {
  const counts = new Map<UnitVerdict, number>();
  for (const u of units) {
    if (u.model === model && behaviours.includes(u.behaviour)) counts.set(u.verdict, (counts.get(u.verdict) ?? 0) + 1);
  }
  return STRONGEST_FIRST.filter((v) => counts.has(v)).map((v) => `${v} ${counts.get(v)}`).join(", ") || "-";
}

export function inventoryMarkdown(inventory: readonly InventoryRow[], units: readonly UnitRow[], models: string[]): string {
  const lines = [
    "## Inventory", "",
    "One row per skill, CLAUDE.md rule, hook, agent and setting. A model's cell counts the verdicts of the cells (scenario and model) of every behaviour whose cluster names the item; a verdict belongs to the cluster, not to the item alone.", "",
    `| # | kind | item | what | ${models.join(" | ")} | behaviours |`, `|---|---|---|---|${models.map(() => "---").join("|")}|---|`,
  ];
  inventory.forEach((row, i) => {
    const cells = row.behaviours.length
      ? models.map((m) => itemSummary(row.behaviours, units, m))
      : models.map(() => (row.status === "untestable" ? "untestable" : "not tested"));
    const last = row.behaviours.length ? row.behaviours.join(", ") : row.untestable;
    lines.push(`| ${i + 1} | ${row.kind} | ${row.id} | ${row.detail} | ${cells.join(" | ")} | ${last.replaceAll("|", "/")} |`);
  });
  return lines.join("\n") + "\n";
}

export function unitRow(root: string, model: string, scenario: string, arms: Arms): UnitRow {
  const b = arms.behaviour;
  const n = N[b.class];
  const dir = (sha: string) => join(root, model, scenario, armName(sha));
  const gone = removedSkills(b.items);
  const red = tallyRuns(dir(arms.red), n.full, gone);
  const green = tallyRuns(dir(arms.base), n.full);
  const verdict = unitVerdict(b.class, tallyRuns(dir(arms.red), n.stage1, gone), tallyRuns(dir(arms.base), n.stage1), red, green);
  const loo: UnitRow["loo"] = {};
  for (const [item, sha] of arms.loo) {
    const tally = tallyRuns(dir(sha), n.stage1, removedSkills(b.items.filter((i) => i.id === item)));
    if (tally.missing < n.stage1) loo[item] = { tally, status: looStatus(tally) };
  }
  const voids = red.void + green.void + Object.values(loo).reduce((s, l) => s + l.tally.void, 0);
  return { behaviour: b.id, scenario, class: b.class, model, red, green, loo, void: voids, verdict };
}

const rate = (t: Tally): string => `${t.pass}/${t.pass + t.fail}`;

function cell(u: UnitRow | undefined): string {
  if (!u) return "-";
  const green = u.green.missing === N[u.class].full ? "-" : rate(u.green);
  const inconclusive = u.red.inconclusive + u.green.inconclusive;
  const extra = [inconclusive ? `I${inconclusive}` : "", u.void ? `void ${u.void}` : ""].filter(Boolean).join(", ");
  return `RED ${rate(u.red)} -> GREEN ${green} ${u.verdict}${extra ? ` (${extra})` : ""}`;
}

export function buildReport(root: string, models: string[], allArms: Arms[]): Report {
  const units: UnitRow[] = [];
  const items: ItemRow[] = [];
  for (const arms of allArms) {
    for (const scenario of arms.behaviour.scenarios) {
      const mine = models.map((m) => unitRow(root, m, scenario, arms));
      units.push(...mine);
      for (const item of arms.behaviour.items) {
        const row: ItemRow = { item: item.id, behaviour: arms.behaviour.id, scenario, models: {} };
        for (const u of mine) {
          const loo = u.loo[item.id];
          row.models[u.model] = loo ? { verdict: u.verdict, loo: loo.status } : { verdict: u.verdict };
        }
        items.push(row);
      }
    }
  }
  items.sort((a, b) => a.item.localeCompare(b.item));
  return { units, items, markdown: markdown(units, items, models) };
}

function markdown(units: UnitRow[], items: ItemRow[], models: string[]): string {
  const head = (cols: string[]) => [`| ${cols.join(" | ")} |`, `|${cols.map(() => "---").join("|")}|`];
  const lines = [
    "# Setup audit results", "",
    "Cells: `RED pass/conclusive -> GREEN pass/conclusive verdict`; I = inconclusive runs, void = runs that read a claude-config checkout (excluded).", "",
    "## Behaviours", "",
    ...head(["#", "behaviour", "scenario", "class", ...models]),
  ];
  const seen = new Map<string, Map<string, UnitRow>>();
  for (const u of units) {
    const key = `${u.behaviour}\0${u.scenario}`;
    if (!seen.has(key)) seen.set(key, new Map());
    seen.get(key)?.set(u.model, u);
  }
  let i = 0;
  for (const byModel of seen.values()) {
    const first = byModel.values().next().value;
    if (!first) continue;
    lines.push(`| ${++i} | ${first.behaviour} | ${first.scenario} | ${first.class} | ${models.map((m) => cell(byModel.get(m))).join(" | ")} |`);
  }
  lines.push("", "## Items", "", "LOO (only for `weight` cells with more than one item): `necessary` = with only this item removed every run fails; `redundant-in-cluster` = every run still passes; `undecided` = mixed.", "",
    ...head(["#", "item", "behaviour", "scenario", ...models]));
  items.forEach((row, j) => {
    const cells = models.map((m) => {
      const r = row.models[m];
      return r ? `${r.verdict}${r.loo ? `; LOO ${r.loo}` : ""}` : "-";
    });
    lines.push(`| ${j + 1} | ${row.item} | ${row.behaviour} | ${row.scenario} | ${cells.join(" | ")} |`);
  });
  return lines.join("\n") + "\n";
}
