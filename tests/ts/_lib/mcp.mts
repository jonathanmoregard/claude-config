import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const SERVE = new URL("./serve.mts", import.meta.url).pathname;

/** A client on a server started as `node ...args`, over stdio. */
export async function connect(args: string[], env?: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "tests-ts", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args, stderr: "inherit", ...(env ? { env } : {}) }));
  return client;
}

/** A client on SERVER's createServer(deps), served by serve.mts. */
export function connectWith(server: string, deps: object): Promise<Client> {
  return connect([SERVE, server, JSON.stringify(deps)]);
}

/** The text blocks of a tool result, joined. */
export function textOf(result: { content?: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("");
}
