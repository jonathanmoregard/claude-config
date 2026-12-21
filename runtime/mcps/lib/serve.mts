import type { McpServerFactory } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

/**
 * Serves over stdio. The factory may return an McpServer or a low-level
 * Server, or a promise of one; out-of-band errors go to stderr, which the MCP
 * client logs.
 */
export function serve(factory: McpServerFactory): void {
  serveStdio(factory, { onerror: (e) => console.error(e) });
}
