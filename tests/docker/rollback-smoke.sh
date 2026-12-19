#!/bin/sh
# Rehearse a stopped-volume rollback with disposable, unenrolled state.
set -eu
old=${1:?Provide the previous image}
new=${2:?Provide the candidate image}
for image in "$old" "$new"; do
  test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
done
umask 077
work=$(mktemp -d)
id=
original=
restored=
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null || true; fi
  for volume in "$original" "$restored"; do
    if [ -n "$volume" ]; then docker volume rm "$volume" >/dev/null; fi
  done
  rm -f "$work/snapshot.tar" "$work/key"
  rmdir "$work"
}
trap cleanup EXIT
original=$(docker volume create)
restored=$(docker volume create)
openssl rand -hex 32 > "$work/key"
chmod 0444 "$work/key"
boot() {
  id=$(docker run --pull never -d --network none --no-healthcheck --cap-drop ALL \
    -v "$2:/app/.steward" -v "$work/key:/run/secrets/steward_vault_key:ro" "$1")
  docker exec -i "$id" node <<'JS'
const assert = require("node:assert/strict");
async function check() {
  const base = "http://127.0.0.1:3000/api/";
  for (let i = 0; i < 60; i++) {
    const response = await fetch(base + "auth/me").catch(() => null);
    if (response?.ok) {
      const status = await response.json();
      assert.equal(status.usersCount, 0);
      assert.equal(status.requiresBootstrap, true);
      assert.equal((await fetch(base + "state")).status, 401);
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/app/.steward/steward_state.db", { readOnly: true });
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      db.close();
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw Error("Startup timeout");
}
check().catch(e => { console.error(e.message); process.exitCode = 1; });
JS
  docker stop -t 10 "$id" >/dev/null
  docker rm "$id" >/dev/null
  id=
  docker run --rm -i --pull never --network none --cap-drop ALL -v "$2:/app/.steward" \
    --entrypoint node "$1" --input-type=module - "$3" /app/.steward < tests/docker/rollback-state.mjs
}
boot "$old" "$original" seed
docker run --rm --network none --user 0:0 -v "$original:/state:ro" --entrypoint tar "$old" -C /state -cf - . > "$work/snapshot.tar"
tar tf "$work/snapshot.tar" | grep -q 'steward_state.db'
boot "$new" "$original" upgrade
docker run --rm -i --network none --user 0:0 -v "$restored:/state" --entrypoint tar "$old" -C /state -xf - < "$work/snapshot.tar"
boot "$old" "$restored" restore
echo "Passed isolated upgrade and rollback to restored state"
