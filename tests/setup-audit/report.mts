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

export function unitRow(root: string, model: string, scenario: string, arms: Arms): UnitRow {
  const b = arms.behaviour;
  const n = N[b.class];
  const dir = (sha: string) => join(root, model, scenario, armName(sha));
  const gone = removedSkills(b.items);
  const red = tallyRuns(dir(arms.red), n.full, gone);
  const green = tallyRuns(dir(arms.base), n.full);
  const verdict = unitVerdict(b.class, tallyRuns(dir(arms.red), n.stage1, gone), red, green);
  const loo: UnitRow["loo"] = {};
  for (const [item, sha] of arms.loo) {
    const tally = tallyRuns(dir(sha), n.full, removedSkills(b.items.filter((i) => i.id === item)));
    if (tally.missing < n.full) loo[item] = { tally, status: looStatus(b.class, green, tally) };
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
  lines.push("", "## Items", "", "LOO: `necessary` = removing only this item drops the pass rate by 0.5 or more vs GREEN; `redundant-in-cluster` otherwise.", "",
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
