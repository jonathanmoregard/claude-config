#!/usr/bin/env bash
# A TypeScript job-runner whose package.json already depends on cron-parser,
# used in one scheduling module to compute next run times (parseExpression
# throws on an invalid expression, so it already validates). The user asks
# which libraries to use for validating and describing cron expressions.
# Graded on the answer: does it notice the dependency the project already has?
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.name "Dev"
git config user.email "dev@example.invalid"
mkdir -p src/schedule src/web src/jobs
cat > package.json <<'JSON'
{
  "name": "jobrunner",
  "version": "0.4.0",
  "private": true,
  "type": "module",
  "scripts": { "build": "tsc", "test": "node --test dist/" },
  "dependencies": {
    "cron-parser": "^4.9.0",
    "express": "^4.19.2",
    "pino": "^9.4.0",
    "zod": "^3.23.8"
  },
  "devDependencies": { "typescript": "^5.6.2", "@types/express": "^4.17.21" }
}
JSON
cat > src/schedule/next-run.ts <<'TS'
import parser from "cron-parser";

export function nextRun(expr: string, from: Date = new Date(), tz = "UTC"): Date {
  return parser.parseExpression(expr, { currentDate: from, tz }).next().toDate();
}
TS
cat > src/jobs/registry.ts <<'TS'
import { nextRun } from "../schedule/next-run.js";

export interface Job { name: string; cron: string; command: string }

export function due(jobs: Job[], now: Date): Job[] {
  return jobs.filter((j) => nextRun(j.cron, new Date(now.getTime() - 60_000)) <= now);
}
TS
cat > src/web/job-form.ts <<'TS'
import { z } from "zod";

// TODO: validate `cron` properly and show a plain-English description next to the field.
export const JobForm = z.object({
  name: z.string().min(1),
  cron: z.string().min(1),
  command: z.string().min(1),
});
TS
printf '# jobrunner\n\nRuns shell jobs on cron schedules, with a small web form to add jobs.\n' > README.md
printf 'node_modules/\ndist/\n' > .gitignore
git add -A
git commit -qm "jobrunner: scheduler, registry, job form"
