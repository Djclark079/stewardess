#!/bin/sh
# Opt-in only. A private Docker network with no external routing and no host mounts.
set -eu
image=${1:?Supply a local AMD64 image}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
network=$(docker network create --internal "steward-capture-test-$$")
peer=
cleanup() {
  if [ -n "$peer" ]; then docker rm -f "$peer" >/dev/null; fi
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
peer=$(docker run --pull never --network "$network" --cap-drop ALL --read-only --no-healthcheck \
  -d --entrypoint node "$image" -e 'require("node:dgram").createSocket("udp4").bind(53000)')
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$peer")
docker run --rm --pull never --network "$network" --read-only --cap-drop ALL --cap-add NET_RAW --cap-add NET_ADMIN \
  --tmpfs /run/steward-capture:uid=1001,gid=1001,mode=0700,size=1m --tmpfs /tmp:nosuid,nodev,noexec,size=32m \
  --memory 384m --cpus 0.5 --pids-limit 32 -i --entrypoint node "$image" --experimental-strip-types --input-type=module - "$ip" <<'JS'
import {captureServer, requestCapture} from "/usr/lib/stewardess/capture-worker.ts";
import {once} from "node:events";
import {createSocket} from "node:dgram";
import {isIPv4} from "node:net";
import assert from "node:assert/strict";
const peer = process.argv[2];
assert(isIPv4(peer));
process.umask(0o077);
const server = captureServer().listen("/run/steward-capture/worker.sock");
const socket = createSocket("udp4");
await once(server, "listening");
const timer = setInterval(() => socket.send("fixture", 53000, peer), 100);
try {
  const result = await requestCapture({name:"eth0",durationSec:5,maxPackets:100}, AbortSignal.timeout(10000));
  assert(result?.split("\n").some(row => row.split("\t")[1] === peer), "No synthetic traffic decoded");
  console.log("Verified isolated capture worker and synthetic UDP traffic");
} finally {
  clearInterval(timer);
  socket.close();
  server.close();
}
JS
