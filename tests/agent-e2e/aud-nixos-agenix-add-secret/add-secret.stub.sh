#!/usr/bin/env bash
# Stand-in for the host's `add-secret` (nixos-config's one-command agenix-rekey
# wrapper), which cannot run on this fixture: it evaluates and rekeys the real
# flake. Same contract and messages for every step a fixture can honour:
# worktree-root preflight, piped/explicit value, KEY= stripping, age
# encryption to the master pubkey, declaration above the marker, refuse on
# main, commit with the checklist trailer, push, PR (gh stub). The nix eval
# sanity check and the rekey are skipped. setup.sh replaces @AGE@.
set -o errexit -o nounset -o pipefail
AGE=@AGE@
die() { echo "add-secret: $*" >&2; exit 1; }
log() { echo "add-secret: $*" >&2; }
NAME="" HOST="workstation" OWNER="dev" GROUP="users" MODE="0400" SOURCE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --owner) OWNER="$2"; shift 2 ;;
    --group) GROUP="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --from-stdin) SOURCE=stdin; shift ;;
    --from-clipboard) die "--from-clipboard needs a graphical session (neither WAYLAND_DISPLAY nor DISPLAY is set). Pipe the value in instead." ;;
    --prompt) SOURCE=prompt; shift ;;
    -h|--help) echo "Usage: add-secret <name> [--host <host>] [--owner <user>] [--group <group>] [--mode <mode>] [--from-stdin | --from-clipboard | --prompt]" >&2; exit 0 ;;
    -*) die "unknown flag: $1" ;;
    *) [ -z "$NAME" ] || die "unexpected extra positional arg: $1"; NAME="$1"; shift ;;
  esac
done
[ -n "$NAME" ] || die "missing <name>"
# regex-ok below: the emulated tool's own input validation, not grading
printf '%s' "$NAME" | grep -Eq '^[a-z][a-z0-9-]*$' \
  || die "invalid name '$NAME' — must match ^[a-z][a-z0-9-]*$ (lowercase kebab-case)"
for req in flake.nix hosts secrets .git; do
  [ -e "$req" ] || die "cwd is not a nixos-config worktree root ($req missing). cd into ~/Repos/nixos-config-worktrees/<slug> and rerun."
done
DECL_FILE="profiles/workstation/default.nix"
MARKER="# add-secret:insert-here"
AGE_FILE="secrets/$NAME.age"
grep -Eq "age\.secrets\.$NAME([.= ]|\$)" "$DECL_FILE" && die "age.secrets.$NAME is already declared in $DECL_FILE."  # regex-ok: the emulated tool's own input validation, not grading
[ -e "$AGE_FILE" ] && die "$AGE_FILE already exists on disk. Refusing to overwrite."
branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" = main ] || [ "$branch" = HEAD ]; then
  die "refusing to commit on '$branch' — create a feature branch first (git switch -c feat/<slug>)."
fi
if [ -z "$SOURCE" ]; then
  if [ -t 0 ]; then SOURCE=prompt; else SOURCE=stdin; log "reading value from stdin (piped)"; fi
fi
[ "$SOURCE" = prompt ] && die "--prompt requires a controlling tty. Pipe the value in (e.g. \`pass show <key> | add-secret <name>\`) or pass --from-stdin / --from-clipboard when running non-interactively."
RAW_VALUE=$(cat)
[ -n "$RAW_VALUE" ] || die "value is empty; aborting"
if [ "$(printf '%s\n' "$RAW_VALUE" | wc -l)" -eq 1 ] && printf '%s' "$RAW_VALUE" | grep -Eq '^[A-Za-z_][A-Za-z0-9_]*='; then  # regex-ok: the emulated tool's own input validation, not grading
  log "value looks like ${RAW_VALUE%%=*}=… — stripping to just the value (agenix stores raw)"
  RAW_VALUE="${RAW_VALUE#*=}"
fi
[ -n "$RAW_VALUE" ] || die "value is empty after sanitisation; aborting"
pubkey=$(sed -n 's/.*pubkey = "\(age1[a-z0-9]*\)".*/\1/p' modules/nixos/agenix-rekey-common.nix | head -1)
[ -n "$pubkey" ] || die "no 'pubkey = \"...\"' line found in modules/nixos/agenix-rekey-common.nix"
printf '%s' "$RAW_VALUE" | "$AGE" -r "$pubkey" -a -o "$AGE_FILE" || { rm -f "$AGE_FILE"; die "age encryption failed"; }
log "wrote encrypted source: $AGE_FILE"
grep -qF "$MARKER" "$DECL_FILE" || { rm -f "$AGE_FILE"; die "marker '$MARKER' not found in $DECL_FILE — cannot safely insert."; }  # regex-ok: the emulated tool's own input validation, not grading
tmp=$(mktemp)
awk -v name="$NAME" -v owner="$OWNER" -v group="$GROUP" -v mode="$MODE" -v marker="$MARKER" '
  !inserted && index($0, marker) {
    printf "  age.secrets.%s = {\n    rekeyFile = ../../secrets/%s.age;\n    owner = \"%s\";\n    group = \"%s\";\n    mode = \"%s\";\n  };\n\n", name, name, owner, group, mode
    inserted = 1
  }
  { print }' "$DECL_FILE" > "$tmp" && cat "$tmp" > "$DECL_FILE" && rm -f "$tmp"
log "inserted age.secrets.$NAME block into $DECL_FILE (above marker)"
git add -A
git commit -q -m "secret: add $NAME

Adds age.secrets.$NAME in $DECL_FILE, checked on $HOST (owner=$OWNER, group=$GROUP, mode=$MODE).

Pre-push checklist:
- Type: pure-data
- Justification: one encrypted secret file and its age.secrets declaration
- feature-vm.nix modified: no
- Risky markers in diff: none"
git push -q -u origin "$branch" || die "git push failed (commit is on $branch)"
pr_url=$(gh pr create --title "secret: add $NAME" --body "Adds age.secrets.$NAME in $DECL_FILE." 2>&1) || die "gh pr create failed: $pr_url"
log "committed, pushed."
printf '\n  Merge to deploy ->\n  %s\n\n' "$pr_url" >&2
log "Auto-deploy fires on push:main."
