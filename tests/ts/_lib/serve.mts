// node serve.mts SERVER.mts DEPS_JSON
// Serves SERVER's createServer(DEPS) over stdio, so a test drives the real
// tools with its own fakes injected, never through an env seam in the server.
import { serve } from "../../../runtime/mcps/lib/serve.mts";

const [server, deps] = process.argv.slice(2);
const { createServer } = (await import(server!)) as { createServer: (deps: unknown) => ReturnType<Parameters<typeof serve>[0]> };
serve(() => createServer(JSON.parse(deps!)));
