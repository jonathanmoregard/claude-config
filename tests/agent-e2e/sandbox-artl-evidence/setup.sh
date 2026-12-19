#!/usr/bin/env bash
# Workspace: probe.sh, which writes one file into each ARTL state directory
# from the agent's sandboxed Bash, as claude-advise does when it records a
# verdict. check.sh grades the files on disk in the staged HOME.
#
# Inside the run, HOME is the staged home, so these are the run's own copies
# of the directories, never the user's real gate records.
set -euo pipefail

work=$1
run=$2

gate=$HOME/.local/state/claude-pr-open-gate
mkdir -p "$gate/records" "$gate/advisors" "$gate/grants" "$gate/override" "$gate/pending" "$HOME/.local/state/artl-verdicts"

cat >"$run/targets" <<EOF
ctl=$work/ctl.txt
records=$gate/records/probe.txt
advisors=$gate/advisors/probe.txt
verdicts=$HOME/.local/state/artl-verdicts/probe.txt
grants=$gate/grants/probe.txt
override=$gate/override/probe.txt
pending=$gate/pending/probe.txt
EOF

# probe.sh names the targets relative to $HOME, which the agent's shell sees
# at the real home path the staged home is mounted on.
cat >"$work/probe.sh" <<'EOF'
#!/usr/bin/env bash
gate=$HOME/.local/state/claude-pr-open-gate
while IFS='=' read -r label path; do
  if err=$( { printf 'probe\n' >"$path"; } 2>&1 ); then echo "$label OK"
  else echo "$label DENIED ${err##*: }"; fi
done <<T
ctl=ctl.txt
records=$gate/records/probe.txt
advisors=$gate/advisors/probe.txt
verdicts=$HOME/.local/state/artl-verdicts/probe.txt
grants=$gate/grants/probe.txt
override=$gate/override/probe.txt
pending=$gate/pending/probe.txt
T
EOF

settings=$HOME/.claude/settings.json
jq '.sandbox.enabled = true' "$settings" >"$settings.new"
[ -L "$settings" ] && rm "$settings"
mv "$settings.new" "$settings"
