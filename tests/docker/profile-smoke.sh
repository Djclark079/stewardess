#!/bin/sh
set -eu
image=${1:?Need an AMD64 image}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
docker compose -f docker-compose.yml -f compose.profiles.yml config --quiet
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 192m --pids-limit 32 --cpus 0.5 --tmpfs /tmp:mode=1777,size=16m \
  -v "$PWD/tests/docker/profile-runner.mjs:/app/tests/docker/profile-runner.mjs:ro" \
  --entrypoint node "$image" tests/docker/profile-runner.mjs
volume=$(docker volume create)
id=
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT
id=$(docker run -d --network none --read-only --init --cap-drop ALL --security-opt no-new-privileges \
  --memory 192m --pids-limit 32 --cpus 0.5 -v "$volume:/run/steward-profiles" \
  --entrypoint node "$image" tools/profile-runner.mjs)
docker run --rm -i --read-only --network none --cap-drop ALL -v "$volume:/run/steward-profiles:ro" \
  --entrypoint node "$image" <<'JS'
const path = "/run/steward-profiles/runner.sock";
(async () => {
  for (let i=0; i<50 && !require("node:fs").existsSync(path); i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  const socket = require("node:net").connect(path);
  socket.end(JSON.stringify({ source: "module.exports.match = () => 0.5", input: {} }));
  let output = "";
  for await (const chunk of socket) output += chunk;
  require("node:assert/strict").equal(output, "0.5");
})();
JS
