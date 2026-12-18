// Template MCP server: one narrow, typed tool per action, no shell, no argv from the caller.
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as z from "zod/v4";

const run = promisify(execFile);

// The domain: the only units this server will touch. The agent picks from this list; nothing else reaches argv.
const UNITS = ["voquill.service", "meetily.service"] as const;

export type Systemctl = (args: readonly string[]) => Promise<string>;

const realSystemctl: Systemctl = async (args) => {
  const { stdout } = await run("/run/current-system/sw/bin/systemctl", ["--user", ...args], {
    timeout: 30_000,
    env: { PATH: "/run/current-system/sw/bin", XDG_RUNTIME_DIR: process.env["XDG_RUNTIME_DIR"] ?? "" },
  });
  return stdout;
};

export function createServer(systemctl: Systemctl = realSystemctl): McpServer {
  const server = new McpServer({ name: "user-units", version: "1.0.0" });

  server.registerTool(
    "unit_status",
    {
      description: "Active state of one allowed systemd user unit.",
      inputSchema: z.object({ unit: z.enum(UNITS) }),
      outputSchema: z.object({ unit: z.string(), active: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ unit }) => {
      const active = (await systemctl(["show", "--property=ActiveState", "--value", unit])).trim();
      const out = { unit, active };
      return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
    },
  );

  server.registerTool(
    "unit_restart",
    {
      description: "Restart one allowed systemd user unit.",
      inputSchema: z.object({ unit: z.enum(UNITS) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ unit }) => {
      try {
        await systemctl(["restart", unit]);
      } catch (err) {
        // A refusal or failure the model can act on: isError, with what to do next.
        return { isError: true, content: [{ type: "text", text: `restart ${unit} failed: ${String(err)}; check unit_status` }] };
      }
      return { content: [{ type: "text", text: `restarted ${unit}` }] };
    },
  );

  return server;
}

if (import.meta.main) serveStdio(() => createServer());
