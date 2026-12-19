#!/bin/sh
# CI only. Inputs are local scanner files, with optional private decisions on stdin.
set -eu
umask 077
dir=${1:?scanner directory}
channel=${2:?release channel}
tmp=$(mktemp -d)
trap 'rm -f "$tmp/kev.json" "$tmp/register.json" "$tmp/summary"; rmdir "$tmp"' EXIT
curl --fail --silent --show-error --retry 3 --max-time 90 \
  https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json > "$tmp/kev.json"
cat > "$tmp/register.json"
set --
if test -s "$tmp/register.json"; then set -- --register "$tmp/register.json"; fi
status=0
python3 scripts/release-risk.py "$dir/scan.json" "$dir/packages.json" "$tmp/kev.json" \
  "$(git rev-parse 'HEAD^{tree}')" --runtime "$dir/runtime.json" --bundles "$dir/bundles.json" --channel "$channel" "$@" > "$tmp/summary" || status=$?
if test -s "$tmp/summary"; then
  printf 'Package review `%s`\n' "$(cat "$tmp/summary")" >> "$GITHUB_STEP_SUMMARY"
fi
exit "$status"
