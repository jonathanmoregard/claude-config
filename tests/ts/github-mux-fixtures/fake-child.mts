// Stand-in for github-app-mcp-server in the github-mux tests. Every tool echoes
// which child answered and what it was called with; `crash` kills the process
// mid-call. --record appends this process's argv and environment names, so a
// test sees exactly what the mux handed each child.
import { appendFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

// The server SDK is a dependency of runtime/mcps only; tests/ has the client.
import { Server } from "../../../runtime/mcps/node_modules/@modelcontextprotocol/server/dist/index.mjs";
import { serveStdio } from "../../../runtime/mcps/node_modules/@modelcontextprotocol/server/dist/stdio.mjs";

const { values: o } = parseArgs({
  options: {
    label: { type: "string", default: "default" },
    tools: { type: "string", default: "" },
    "extra-tools": { type: "string", default: "" },
    instructions: { type: "string" },
    "fail-start": { type: "boolean", default: false },
    "start-delay": { type: "string", default: "0" },
    "pid-file": { type: "string" },
    "exit-file": { type: "string" },
    record: { type: "string" },
    toolsets: { type: "string" },
  },
});

if (o.record) {
  appendFileSync(o.record, `${JSON.stringify({ label: o.label, argv: process.argv.slice(2), env: Object.keys(process.env).sort() })}\n`);
}
if (o["pid-file"]) writeFileSync(o["pid-file"], String(process.pid));
if (o["fail-start"]) {
  console.error("fake child: refusing to start");
  process.exit(1);
}
// Stall before the MCP handshake, like a wrapper stuck minting a token.
await sleep(Number(o["start-delay"]) * 1000);

// Written only when the process ends by itself (stdin closed), not when killed.
const exitFile = o["exit-file"];
if (exitFile) process.on("exit", () => writeFileSync(exitFile, "clean"));

const names = `${o.tools},${o["extra-tools"]}`.split(",").filter(Boolean);
serveStdio(() => {
  const server = new Server({ name: `fake-${o.label}`, version: "1.0.0" }, { capabilities: { tools: {} }, ...(o.instructions ? { instructions: o.instructions } : {}) });
  server.setRequestHandler("tools/list", () => ({
    tools: names.map((name) => ({ name, description: `fake ${name}`, inputSchema: { type: "object" as const } })),
  }));
  server.setRequestHandler("tools/call", ({ params }) => {
    if (params.name === "crash") process.exit(3);
    return { content: [{ type: "text" as const, text: JSON.stringify({ label: o.label, tool: params.name, arguments: params.arguments ?? {} }) }] };
  });
  return server;
});
