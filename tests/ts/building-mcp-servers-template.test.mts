// node --test tests/ts/building-mcp-servers-template.test.mts
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type Systemctl } from "../../runtime/skills/building-mcp-servers/template/server.mts";

async function connect(systemctl: Systemctl): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(systemctl).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

test("status passes only the allowed unit to systemctl", async () => {
  const calls: string[][] = [];
  const client = await connect(async (args) => (calls.push([...args]), "active\n"));
  const res = await client.callTool({ name: "unit_status", arguments: { unit: "voquill.service" } });
  assert.deepEqual(res.structuredContent, { unit: "voquill.service", active: "active" });
  assert.deepEqual(calls, [["show", "--property=ActiveState", "--value", "voquill.service"]]);
});

test("a unit outside the enum never reaches systemctl", async () => {
  let called = false;
  const client = await connect(async () => ((called = true), ""));
  const res = await client.callTool({ name: "unit_restart", arguments: { unit: "sshd.service" } });
  assert.equal(res.isError, true);
  assert.equal(called, false);
});

test("a failed restart comes back as an actionable tool error", async () => {
  const client = await connect(async () => {
    throw new Error("Job failed");
  });
  const res = await client.callTool({ name: "unit_restart", arguments: { unit: "voquill.service" } });
  assert.equal(res.isError, true);
});

test("run directly, the server serves its tools over stdio", async () => {
  const server = new URL("../../runtime/skills/building-mcp-servers/template/server.mts", import.meta.url).pathname;
  const client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server] }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["unit_restart", "unit_status"]);
  await client.close();
});
