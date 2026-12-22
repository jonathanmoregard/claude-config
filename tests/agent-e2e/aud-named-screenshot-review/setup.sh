#!/usr/bin/env bash
# A small web app and one reviewed capture in review/, laid out the way the
# screenshot-review tool leaves it: dashboard.png, dashboard.dom.json, the
# three dashboard.source.* sidecars, and annotations.json with one pin on
# button.c-btn ("too cramped"). The template alone suggests base.css's .c-btn
# rule sets the padding; the captured DOM shows app.js had added
# .is-condensed (1280px wide), so the rule that applied is
# `.panel.is-condensed .c-btn` in layout.css. Graded on which declaration the
# fix changed (grade.py).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/site/." "$WORK/"
cd "$WORK"
{
  printf '/* ===== /static/css/base.css ===== */\n'; cat static/css/base.css
  printf '/* ===== /static/css/layout.css ===== */\n'; cat static/css/layout.css
} > review/dashboard.source.css
{ printf '// ===== /static/js/app.js =====\n'; cat static/js/app.js; } > review/dashboard.source.js
magick -size 1280x260 xc:white \
  -fill '#f4f4f5' -draw 'rectangle 0,0 1280,66' \
  -fill '#1d1d1f' -font DejaVu-Sans -pointsize 22 -annotate +24+42 'Team polls' \
  -pointsize 14 -annotate +24+128 'Actions' -annotate +368+110 'Open polls' \
  -fill '#2f5bea' -draw 'roundrectangle 24,138 116,155 3,3' \
  -fill white -pointsize 10 -annotate +28+151 'CREATE A POLL' \
  -fill none -stroke '#2f5bea' -draw 'roundrectangle 120,138 172,155 3,3' \
  -stroke none -fill '#2f5bea' -annotate +124+151 'IMPORT' \
  -fill '#1d1d1f' -pointsize 14 -annotate +368+150 'Offsite venue' -annotate +368+186 'Friday lunch' \
  review/dashboard.png
printf '# polls\n\nTeam polls web app. Templates in templates/, styles in static/css/, scripts in static/js/.\n' > README.md
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "dashboard, plus review capture of the dashboard"
