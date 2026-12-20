import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

/** Serves over stdio; out-of-band errors go to stderr, which the MCP client logs. */
export function serve(factory: () => McpServer): void {
  serveStdio(factory, { onerror: (e) => console.error(e) });
}
