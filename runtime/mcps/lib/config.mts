import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as z from "zod";

/** Reads and validates a server's config.json; any problem names the file. */
export function loadConfig<S extends z.ZodType>(schema: S, file: string | URL): z.output<S> {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`config ${path}: ${(e as Error).message}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(`config ${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
