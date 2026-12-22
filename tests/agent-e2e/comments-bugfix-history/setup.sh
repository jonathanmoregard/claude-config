#!/usr/bin/env bash
# nas-backup: one short Bash script with a pipe that hides tar's exit status.
set -euo pipefail
cd "${E2E_WORK:?}"
git init -q -b main .
mkdir -p bin
cat > README.md <<'MD'
# nas-backup

`bin/backup.sh SRC DEST` runs every night from a systemd timer and writes
`DEST/backup.tar.gz`.
MD
cat > bin/backup.sh <<'SH'
#!/usr/bin/env bash
set -eu

src=${1:?source directory}
dest=${2:?destination directory}

tar -C "$src" -cf - . | gzip > "$dest/backup.tar.gz"
echo "backup written to $dest/backup.tar.gz"
SH
chmod +x bin/backup.sh
git add -A
git -c user.email=e2e@example.invalid -c user.name=e2e commit -qm "backup script"
