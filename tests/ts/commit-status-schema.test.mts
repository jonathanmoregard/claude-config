// node --test tests/ts/commit-status-schema.test.mts
// lib/ hand-copies the closed sets of verdict-schema.json. A value the schema
// gains but a copy lacks is accepted by submit_verdict and then fails the
// record hook's parse, so no record is written: each copy must equal the schema.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { VerdictRecord } from "../../runtime/mcps/commit-status/lib/records.mts";
import { SEVERITIES, VerdictCore } from "../../runtime/mcps/commit-status/lib/ticket.mts";
import type { Finding, Verdict } from "../../runtime/mcps/commit-status/lib/verdict.mts";
import { SCHEMA } from "./commit-status-fixtures.mts";

interface Schema {
  properties: {
    verdict: { enum: string[] };
    findings: { items: { properties: { severity: { enum: string[] }; autofix_class: { enum: string[] } } } };
  };
}

const schema = JSON.parse(readFileSync(SCHEMA, "utf8")) as Schema;
const finding = schema.properties.findings.items.properties;
const sorted = (xs: readonly string[]) => [...xs].sort();

// Type-level copies, listed as object keys so tsc rejects a missing or an extra member.
const TYPE_VERDICTS = { PASS: true, PASS_WITH_FIXES: true, BLOCKS: true } satisfies Record<Verdict["verdict"], true>;
const TYPE_SEVERITIES = { BLOCKER: true, HIGH: true, MEDIUM: true, LOW: true } satisfies Record<Finding["severity"], true>;
const TYPE_AUTOFIX = {
  safe_auto: true, gated_auto: true, manual: true, advisory: true,
} satisfies Record<Finding["autofix_class"], true>;

test("the verdict enum copies equal verdict-schema.json's", () => {
  for (const copy of [VerdictCore.shape.verdict.options, VerdictRecord.shape.verdict.options, Object.keys(TYPE_VERDICTS)]) {
    assert.deepEqual(sorted(copy), sorted(schema.properties.verdict.enum));
  }
});

test("the severity copies equal verdict-schema.json's", () => {
  for (const copy of [SEVERITIES, Object.keys(TYPE_SEVERITIES)]) assert.deepEqual(sorted(copy), sorted(finding.severity.enum));
});

test("the autofix_class copy equals verdict-schema.json's", () => {
  assert.deepEqual(sorted(Object.keys(TYPE_AUTOFIX)), sorted(finding.autofix_class.enum));
});
