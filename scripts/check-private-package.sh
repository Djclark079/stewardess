#!/bin/sh
# A 404 can also mean that the workflow cannot see an existing package.
set -eu
test "${IMAGE:-}" = ghcr.io/djclark079/stewardess-amd64-review
visibility=$(gh api users/Djclark079/packages/container/stewardess-amd64-review --jq .visibility)
if [ "$visibility" != private ]; then
  echo "Refusing publication without confirmed private package visibility." >&2
  exit 1
fi
