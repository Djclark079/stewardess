#!/bin/sh
# The restart test spends most of its time waiting for worker leadership.
# Give it its own lane, keeping the two Chromium runs sequential.
set -eu
image=${1:?Supply a local AMD64 image}
sh tests/docker/worker-smoke.sh "$image" &
worker=$!
status=0
run() {
  echo "Starting $*"
  script="tests/docker/$1-smoke.sh"
  shift
  if ! sh "$script" "$image" "$@"; then
    echo "Failed $script $*" >&2
    status=1
  fi
}
run capture
run profile
run browser http
run browser https
run backup
if ! wait "$worker"; then
  echo "Failed worker restart" >&2
  status=1
fi
exit "$status"
