// submit_verdict's verdict schema: the shared verdict-schema.json (the one
// source of truth codex-advise.sh also reads), converted with zod's
// fromJSONSchema, plus the coherence rules claude-advise adds on top
// (VERDICT_RULES there). The SDK runs it before the handler, so a schema
// violation or an incoherent verdict is an isError result and never reaches
// the handler.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

import { BLOCKING } from "./ticket.mts";

/**
 * Resolved against server.mts's directory, and true in both layouts: the
 * source tree (runtime/mcps/commit-status/ next to runtime/skills/) and the
 * nixos-config package, which installs the file at the same relative path.
 */
export const VERDICT_SCHEMA_RELATIVE = "../../skills/advice-refine-test-loop/verdict-schema.json";
export const DEFAULT_VERDICT_SCHEMA = fileURLToPath(new URL(`../${VERDICT_SCHEMA_RELATIVE}`, import.meta.url));

export interface Finding {
  severity: "BLOCKER" | "HIGH" | "MEDIUM" | "LOW";
  autofix_class: "safe_auto" | "gated_auto" | "manual" | "advisory";
  file: string;
  line: number;
  rationale: string;
  unverifiable: boolean | null;
}

export interface Verdict {
  verdict: "PASS" | "PASS_WITH_FIXES" | "BLOCKS";
  verdict_reason: string;
  findings: Finding[];
}

/** PASS: no findings. BLOCKS: at least one BLOCKER or HIGH. PASS_WITH_FIXES: at least one, all MEDIUM or LOW. */
export function incoherence(v: Verdict): string | null {
  const blocking = v.findings.filter((f) => BLOCKING.has(f.severity)).length;
  switch (v.verdict) {
    case "PASS":
      return v.findings.length === 0 ? null : "PASS takes no findings";
    case "BLOCKS":
      return blocking > 0 ? null : "BLOCKS needs at least one BLOCKER or HIGH finding";
    case "PASS_WITH_FIXES":
      if (v.findings.length === 0) return "PASS_WITH_FIXES needs at least one finding";
      return blocking === 0 ? null : "PASS_WITH_FIXES takes only MEDIUM or LOW findings; a BLOCKER or HIGH makes it BLOCKS";
  }
}

export function verdictSchema(schemaPath: string = DEFAULT_VERDICT_SCHEMA): z.ZodType<Verdict> {
  const json = JSON.parse(readFileSync(schemaPath, "utf8")) as z.core.JSONSchema.JSONSchema;
  // The JSON file declares exactly this shape; fromJSONSchema cannot carry the static type.
  const shape = z.fromJSONSchema(json) as z.ZodType<Verdict>;
  return shape.superRefine((v, ctx) => {
    const problem = incoherence(v);
    if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["verdict"] });
  });
}
