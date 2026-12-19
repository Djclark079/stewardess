#!/bin/sh
# Only anonymous temporary volumes and synthetic credentials. The restarted
# process must obtain leadership without even a Docker health request.
set -eu
image=${1:?Supply a local image tag}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
umask 077
work=$(mktemp -d)
volume=$(docker volume create)
id=
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null || true; fi
  docker volume rm "$volume" >/dev/null
  rm -f "$work/key" "$work/wrong"
  rmdir "$work"
}
trap cleanup EXIT
for key in key wrong; do
  openssl rand -hex 32 > "$work/$key"
  chmod 0444 "$work/$key"
done

launch() {
  id=$(docker run --pull never -d --network none --no-healthcheck --cap-drop ALL \
    -v "$volume:/app/.steward" -v "$work/$1:/run/secrets/steward_vault_key:ro" "$image")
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
  const get = async path => (await fetch(base + path, { headers })).json();
  assert.equal((await get("vault")).unlocked, true);
  const { settings } = await get("settings/runtime");
  assert.equal(settings.startWorkersOnBoot, false);
  assert.equal(settings.discoveryEnabled, false);
  assert.equal(settings.enablePacketIntel, false);
  assert.equal((await get("ready")).workers, "on-demand");
  const saved = await post("settings/runtime", { ...settings, startWorkersOnBoot: true, scannerIntervalMs: 15000 });
  assert.equal(saved.status, 200);
  assert.equal((await get("settings/runtime")).settings.startWorkersOnBoot, true);
  assert.equal((await post("agent/run", {})).status, 403);
  console.log("Passed opt-in persistence and disabled scanner gate");
}
setup().catch(e => { console.error(e.message); process.exitCode = 1; });
JS
stop

for key in wrong key; do
  launch "$key"
  docker exec -i "$id" node - "$key" <<'JS'
const { DatabaseSync } = require("node:sqlite");
const locked = process.argv[2] === "wrong";
const db = new DatabaseSync("/app/.steward/steward_state.db", {readOnly:true});
const read = db.prepare("SELECT name FROM runtime_leases WHERE expiresAt > ?");
async function observe() {
  for (let i = 0; i < (locked ? 10 : 60); i++) {
    const names = read.all(new Date().toISOString()).map(row => row.name);
    if (names.includes("scanner.cycle")) throw Error("Unexpected scanner lease");
    if (names.includes("control-plane.leader")) {
      if (locked) throw Error("Leader started with wrong key");
      console.log("Passed cold start without HTTP traffic");
      return;
    }
    await new Promise(r => setTimeout(r, 500));
  }
  if (!locked) throw Error("No worker leadership after 30 seconds");
}
observe().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.close());
JS
  if [ "$key" = wrong ]; then
    docker logs "$id" 2>&1 | grep -q '"status":"locked"'
    echo "Passed locked vault startup"
    stop
  fi
done

# Only the disposable fixture above. Preserve its volume and leave the lease untouched.
previous=$(docker exec "$id" node --no-warnings -e '
  const db = new (require("node:sqlite").DatabaseSync)("/app/.steward/steward_state.db", {readOnly:true});
  const lease = db.prepare("SELECT holder,expiresAt FROM runtime_leases WHERE name=?").get("control-plane.leader");
  if (!lease || !(Date.parse(lease.expiresAt) > Date.now())) process.exit(1);
  console.log(JSON.stringify(lease));
  db.close();')
docker kill --signal KILL "$id" >/dev/null
docker rm "$id" >/dev/null
id=
launch key
docker exec -i "$id" node - "$previous" <<'JS'
const { DatabaseSync } = require("node:sqlite");
const old = JSON.parse(process.argv[2]);
const expiry = Date.parse(old.expiresAt);
const db = new DatabaseSync("/app/.steward/steward_state.db", {readOnly:true, timeout: 5000});
const lease = db.prepare("SELECT holder,updatedAt,expiresAt FROM runtime_leases WHERE name=?");
async function observeTakeover() {
  const start = performance.now();
  for (;;) {
    if (performance.now() - start > 145000) throw Error("No takeover after lease expiry");
    const current = lease.get("control-plane.leader");
    if (lease.get("scanner.cycle")) throw Error("Unexpected scanner lease after crash");
    if (current && current.holder !== old.holder) {
      if (!(Date.parse(current.updatedAt) >= expiry && Date.parse(current.expiresAt) > Date.now())) {
        throw Error("Invalid replacement leadership interval");
      }
      if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw Error("Damaged state");
      console.log("Passed unattended post-crash takeover, milliseconds after expiry", Date.now() - expiry);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}
observeTakeover().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.close());
JS
stop
