// A broker that dies mid-git, for tests/ts/agent-e2e-broker.test.mts: it takes
// the mirror lock, then runs a git that stalls past its 2s timeout; the test
// SIGKILLs this process while that git still holds the lock.
import { Broker } from "../../../runtime/mcps/agent-e2e-broker/server.mts";

type Arg = { path: string[]; stateDir: string; mirror: string; lock: string; started: string };
const arg = JSON.parse(process.argv[2] ?? "{}") as Arg;
const broker = new Broker();
const policy = { path: arg.path, stateDir: arg.stateDir, mirror: arg.mirror, mirrorFd: broker.openLock(arg.lock) };
if (!(await broker.tryLock(policy.mirrorFd, policy))) process.exit(75);
await broker.gitRun(policy, ["-c", `alias.stall=!touch ${arg.started}; sleep 60`, "stall"], 2);
