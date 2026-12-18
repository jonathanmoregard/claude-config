// Stand-in for github-app-mcp-server in the github-mux tests.
//
// A tiny stdio MCP server on the same SDK. Every tool echoes which child
// answered and what it was called with, so a test can see where the mux routed
// a call. Tool `crash` kills the process mid-call; `--fail-start` exits before
// the MCP handshake.
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    label: { type: "string", default: "personal" },
    tools: { type: "string" },
    "extra-tools": { type: "string", default: "" },
    instructions: { type: "string", default: "" },
    "fail-start": { type: "boolean", default: false },
    "start-delay": { type: "string", default: "0" },
    "pid-file": { type: "string" },
    "exit-file": { type: "string" },
  },
});
if (values.tools === undefined) throw new Error("--tools is required");
const label = values.label;
const names = `${values.tools},${values["extra-tools"]}`.split(",").filter((n) => n);

if (values["pid-file"]) writeFileSync(values["pid-file"], String(process.pid));
if (values["fail-start"]) {
  console.error("fake child: refusing to start");
  process.exit(1);
}
// Stall before the MCP handshake, like a wrapper stuck minting a token.
await sleep(Number(values["start-delay"]) * 1000);

const server = new Server(
  { name: `fake-${label}`, version: "1.0.0" },
  { capabilities: { tools: {} }, instructions: values.instructions },
);
server.setRequestHandler("tools/list", () => ({
  tools: names.map((name) => ({ name, description: `fake ${name}`, inputSchema: { type: "object" as const } })),
}));
server.setRequestHandler("tools/call", (request) => {
  if (request.params.name === "crash") process.exit(3);
  const payload = { label, tool: request.params.name, arguments: request.params.arguments ?? {} };
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
});
// Reached only on a graceful MCP stdio shutdown (stdin closed), not a kill.
const exitFile = values["exit-file"];
if (exitFile) server.onclose = () => writeFileSync(exitFile, "clean");
await server.connect(new StdioServerTransport());
