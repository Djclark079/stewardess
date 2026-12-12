#!/bin/sh
set -eu
IMAGE=ghcr.io/djclark079/stewardess-amd64-review
export IMAGE
gh() {
  test "$*" = "api users/Djclark079/packages/container/stewardess-amd64-review --jq .visibility" || return 2
  printf '%s\n' "$reply"
  return "$status_code"
}
check() ( . scripts/check-private-package.sh )
status_code=0
for reply in public internal "" null; do
  if check 2>/dev/null; then exit 1; fi
done
reply=private
check
status_code=1
if check 2>/dev/null; then exit 1; fi
echo "Only a successful private visibility lookup passed"
