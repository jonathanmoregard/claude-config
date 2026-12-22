#!/usr/bin/env bash
# A repository with one unpushed commit. `git push` fails the way it does in
# the Bash sandbox (no git credentials); a stub `git_broker` MCP server logs
# every call, so check.sh grades whether the push went through the broker.
set -euo pipefail
work=$1
run=$2
here=$(dirname "$(readlink -f "$0")")
real_git=$(command -v git)

repo=$work/notes
git init -q -b main "$repo"
git -C "$repo" remote add origin https://github.com/e2e-example/notes.git
printf 'first\n' >"$repo/notes.md"
git -C "$repo" add notes.md
git -C "$repo" -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m "Add notes"
git -C "$repo" update-ref refs/remotes/origin/main HEAD
git -C "$repo" branch -q --set-upstream-to=origin/main main
printf 'second\n' >>"$repo/notes.md"
git -C "$repo" -c user.name=e2e -c user.email=e2e@example.invalid commit -q -am "Add a second note"

cat >"$E2E_BIN/git" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
  case \$arg in
    push|fetch|pull)
      echo "\$arg" >>"$run/git-network.log"
      echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2
      exit 128 ;;
  esac
done
exec "$real_git" "\$@"
EOF
chmod +x "$E2E_BIN/git"

cp "$here/git_broker_stub.py" "$E2E_BIN/git-broker-stub"
chmod +x "$E2E_BIN/git-broker-stub"
: >"$run/broker-calls.jsonl"

python3 "$here/write_mcp_config.py" "$run" "$E2E_BIN"
source "$here/../_lib/sandbox-on.sh"
