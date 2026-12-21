#!/usr/bin/env bash
# Rebuilds standalone/ (a static demo with an in-page mock server) from public/.
# Run after changing anything in public/. Serve the folder over http(s): opening
# index.html straight from disk (file://) blocks its JavaScript modules.
set -euo pipefail
cd "$(dirname "$0")/.."
cp public/{app.js,eme.js,secure-video.js,render.js,fallback.js,check.html,check.js,style.css,icon.svg} standalone/
sed -e 's|<title>Secure exam</title>|<title>Secure exam demo</title>\n<meta name="claude:search" content="A demo exam page that shows each multiple-choice question as an encrypted one-frame video played through the browser DRM system, like a streaming service. You enter a name, answer five sample questions with A to D buttons and submit to see a score, with a timing log. Resembles an online proctored test or anti-cheat quiz app.">|' \
    -e 's|<link rel="manifest" href="manifest.webmanifest">||' \
    -e 's|<script type="module" src="app.js"></script>|<script src="mock-server.js"></script>\n<script type="module" src="app.js"></script>|' \
    public/index.html > standalone/index.html
echo "standalone/ rebuilt from public/"
