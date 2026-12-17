#!/bin/sh
# Upgrade a disposable legacy Owner token and verify a restricted replacement across restart.
set -eu
image=${1:?Supply the previous local image tag}
candidate=${2:?Supply the candidate local image tag}
test "$(docker image inspect "$candidate" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
umask 077
work=$(mktemp -d)
volume=$(docker volume create)
id=
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null || true; fi
  docker volume rm "$volume" >/dev/null
  rm -f "$work/key" "$work/service"
  rmdir "$work"
}
trap cleanup EXIT
for key in key service; do
  openssl rand -hex 32 > "$work/$key"
  chmod 0444 "$work/$key"
done

launch() {
  id=$(docker run --pull never -d --network none --no-healthcheck --cap-drop ALL \
    -v "$work/service:/fixture:ro" -v "$volume:/app/.steward" -v "$work/$1:/run/secrets/steward_vault_key:ro" "$image")
}
stop() {
  docker stop -t 10 "$id" >/dev/null
  docker rm "$id" >/dev/null
  id=
}

launch key
docker exec -i "$id" node <<'JS'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const base = "http://127.0.0.1:3000/api/";
async function setup() {
  for (let i = 0; i < 60; i++) {
    if (await fetch(base + "auth/me").then(r => r.ok).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 500));
  }
  const owner = { username: "fixture", password: crypto.randomUUID() };
  const headers = { "content-type": "application/json" };
  const post = (path, body) => fetch(base + path, { headers, method: "POST", body: JSON.stringify(body) });
  const enrollment = await post("auth/bootstrap", {
    ...owner, code: fs.readFileSync("/app/.steward/setup-code", "utf8").trim(),
  });
  assert.equal(enrollment.status, 200);
  headers.cookie = enrollment.headers.get("set-cookie").split(";")[0];
  const token = fs.readFileSync("/fixture", "utf8").trim();
  assert.equal((await post("settings/auth-token", { token })).status, 200);
  const auth = await fetch(base + "auth/me", { headers: { authorization: "Bearer " + token } });
  assert.equal((await auth.json()).role, "ReadOnly");
}
setup().catch(e => { console.error(e.message); process.exitCode = 1; });
JS
stop
# The pinned baseline already supports token scopes. Reconstruct the older
# hash-only record on this stopped, disposable volume before opening it.
docker run --pull never --rm -i --network none --cap-drop ALL -v "$volume:/app/.steward" --entrypoint node "$image" <<'JS'
const db = new (require("node:sqlite").DatabaseSync)("/app/.steward/steward_state.db");
const assert = require("node:assert/strict");
assert.ok(db.prepare("SELECT 1 FROM metadata WHERE key='auth.apiTokenHash' AND value<>''").get());
const result = db.prepare("DELETE FROM metadata WHERE key IN ('auth.apiTokenRole','auth.apiTokenId','auth.tokenScopeMigrated')").run();
assert.equal(result.changes, 3);
db.close();
JS
image=$candidate
for phase in migrate restart; do
  launch key
  docker exec -i "$id" node - "$phase" <<'JS'
const assert = require("node:assert/strict");
const token = require("node:fs").readFileSync("/fixture", "utf8").trim();
const next = require("node:crypto").createHash("sha256").update(token).digest("hex");
async function check() {
  const base = "http://127.0.0.1:3000/api/";
  for (let i = 0; i < 60; i++) {
    if (await fetch(base + "health").then(r => r.ok).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const who = value => fetch(base + "auth/me", { headers: { authorization: "Bearer " + value } }).then(r => r.json());
  if (process.argv[2] === "migrate") {
    const legacy = await who(token);
    assert.equal(legacy.role, "Owner");
    assert.equal(legacy.serviceId, "legacy");
    const changed = await fetch(base + "settings/auth-token", {
      method: "POST", headers, body: JSON.stringify({ token: next, role: "ReadOnly" }),
    });
    assert.equal(changed.status, 200);
  }
  assert.equal((await who(token)).authenticated, false);
  assert.equal((await who(next)).role, "ReadOnly");
  console.log("Passed token " + process.argv[2]);
}
check().catch(e => { console.error(e.message); process.exitCode = 1; });
JS
  stop
done
