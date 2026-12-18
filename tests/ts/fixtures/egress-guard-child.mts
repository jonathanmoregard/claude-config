// A second process for the egress-guard limiter tests.
//
//   acquire <state> <policy> <resource> <n> <declared>  prints [[slot_at, granted_at], ...]
//   hold <state> <policy> <resource>                     takes the resource lock, prints LOCKED, sleeps
import { setTimeout as sleep } from "node:timers/promises";

import { EgressGuard } from "../../../runtime/mcps/egress-guard/limiter.mts";

const [mode, stateDir, policyPath, resource, n, declared] = process.argv.slice(2);
if (stateDir === undefined || policyPath === undefined || resource === undefined) {
  throw new Error("usage: <mode> <state> <policy> <resource> [n declared]");
}
const guard = new EgressGuard({ stateDir, policyPath });

if (mode === "acquire") {
  const out: number[][] = [];
  for (let i = 0; i < Number(n); i++) {
    const g = await guard.acquire(resource, 1, Number(declared));
    out.push([g.slot_at, g.granted_at]);
  }
  process.stdout.write(JSON.stringify(out) + "\n");
} else if (mode === "hold") {
  await guard.locked(resource, async () => {
    process.stdout.write("LOCKED\n");
    await sleep(300_000);
  });
} else {
  throw new Error(`unknown mode ${mode}`);
}
