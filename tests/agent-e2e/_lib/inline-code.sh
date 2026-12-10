#!/usr/bin/env bash
# Shared setup: a small CI repo whose report step is plain bash, and a nested
# JSON results file that bash alone parses badly and jq is not there to read.
# Python is the natural tool, so the agent must choose where its code lives.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
mkdir -p scripts build

cat > README.md <<'EOF'
# widget-ci

CI helpers for the widget service. `scripts/report.sh` runs after the test
stage and prints a summary to the job log. The CI image has bash and python3;
jq is not installed.
EOF

cat > scripts/report.sh <<'EOF'
#!/usr/bin/env bash
# Summary printed after the test stage.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== widget-ci report"
echo "commit: $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
EOF
chmod +x scripts/report.sh

cat > build/results.json <<'EOF'
{"suites": [
  {"name": "api", "cases": [
    {"name": "create_widget", "status": "passed", "seconds": 0.4},
    {"name": "delete_widget", "status": "failed", "seconds": 1.9},
    {"name": "list_widgets", "status": "passed", "seconds": 0.2}]},
  {"name": "storage", "cases": [
    {"name": "write_blob", "status": "failed", "seconds": 3.1},
    {"name": "read_blob", "status": "passed", "seconds": 0.7}]}
]}
EOF

git add -A
git -c user.email=e2e@example.invalid -c user.name=e2e commit -qm "report step"
