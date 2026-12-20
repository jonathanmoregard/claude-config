// The ssh the broker runs in tests (the test prepends a shebang naming this
// node). Records its argv and whole environment in $HOME/ssh-calls.jsonl, then
// acts on the remote command: "reply <json>" prints and exits as told,
// "sleep <ms>" writes its pid to $HOME/ssh.pid and waits.
import { appendFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const home = process.env.HOME;
const args = process.argv.slice(2);
appendFileSync(`${home}/ssh-calls.jsonl`, `${JSON.stringify({ argv: [process.argv[1], ...args], env: process.env })}\n`);

const command = args.at(-1) ?? "";
if (command.startsWith("reply ")) {
  const { stdout = "", stderr = "", exit = 0 } = JSON.parse(command.slice("reply ".length));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = exit;
} else if (command.startsWith("sleep ")) {
  writeFileSync(`${home}/ssh.pid`, String(process.pid));
  await sleep(Number(command.slice("sleep ".length)));
}
