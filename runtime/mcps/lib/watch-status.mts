import * as z from "zod";

// runtime/scripts/wait-for reads this file with jq and calls anything else
// invalid; these are its conditions.
const watching = z.object({
  state: z.literal("watching"),
  kind: z.string(),
  repo: z.string(),
  number: z.int().nonnegative(),
  watch_id: z.string().regex(/^[0-9a-f]{32}$/),
  started_at: z.int().nonnegative(),
  timeout_s: z.int().positive(),
});

export const WatchStatus = z.discriminatedUnion("state", [
  watching,
  watching.extend({
    state: z.literal("done"),
    exit: z.int().min(0).max(255),
    line: z.string(),
    finished_at: z.int().nonnegative(),
  }),
]);
export type WatchStatus = z.infer<typeof WatchStatus>;

export function renderWatchStatus(status: WatchStatus): string {
  return `${JSON.stringify(WatchStatus.parse(status))}\n`;
}
