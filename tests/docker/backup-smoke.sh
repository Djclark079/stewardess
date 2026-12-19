#!/bin/sh
# Disposable state only. The recovery private key stays outside the application.
set -eu
image=${1:?Supply a local AMD64 image}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
umask 077
work=$(mktemp -d)
volume=$(docker volume create)
id=
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null || true; fi
  docker volume rm "$volume" >/dev/null
  rm -rf "$work"
}
trap cleanup EXIT
openssl rand -hex 32 > "$work/key"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$work/private.pem" 2>/dev/null
openssl pkey -in "$work/private.pem" -pubout -out "$work/recipient.pem"
chmod 0444 "$work/recipient.pem" "$work/key"
id=$(docker run --pull never -d --network none --no-healthcheck --cap-drop ALL \
  --tmpfs /backups:uid=1001,mode=0700,size=256m \
  -v "$volume:/app/.steward" -v "$work/key:/run/secrets/steward_vault_key:ro" \
  -v "$work/recipient.pem:/run/secrets/steward_backup_public:ro" "$image")
docker exec -i "$id" node <<'JS'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
const base = "http://127.0.0.1:3000/api/";
async function setup() {
  for (let i = 0; i < 60; i++) {
    if (await fetch(base + "auth/me").then(r => r.ok).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 500));
  }
  const headers = { "content-type": "application/json" };
  const post = (path, body) => fetch(base + path, { headers, method: "POST", body: JSON.stringify(body) });
  const enrollment = await post("auth/bootstrap", {
    username: "fixture", password: crypto.randomUUID(),
    code: fs.readFileSync("/app/.steward/setup-code", "utf8").trim(),
  });
  assert.equal(enrollment.status, 200);
  headers.cookie = enrollment.headers.get("set-cookie").split(";")[0];
  const get = async path => (await fetch(base + path, { headers })).json();
  assert.equal((await get("vault")).unlocked, true);
  assert.equal((await get("settings/backups")).policy.enabled, false);
  const publicKey = crypto.createPublicKey(fs.readFileSync("/run/secrets/steward_backup_public"));
  const recipientSha256 = crypto.createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const saved = await post("settings/backups", { version: 0, policy: { enabled: true, intervalHours: 24, recipientSha256 } });
  assert.equal(saved.status, 200);
}
setup().catch(e => { console.error(e.message); process.exitCode = 1; });
JS
# Restart to exercise unattended scheduling with a fresh, empty backup mount.
docker restart "$id" >/dev/null
for attempt in $(seq 1 90); do
  if docker exec "$id" sh -c 'test -f /backups/*/archive/recipient.v1'; then break; fi
  sleep 1
done
docker exec "$id" sh -c 'cd /backups/*/archive && tar -cf - .' > "$work/recovery.tar"
mkdir "$work/archive"
tar -xf "$work/recovery.tar" -C "$work/archive"
node tools/offline-state.mjs restore-private "$work/archive" "$work/verification" "$work/private.pem" "$work/key"
test -s "$work/verification/state/steward_state.db"
test -s "$work/verification/state/steward_audit.db"
result=0
node scripts/check-restored-grants.mjs "$work/verification/state" --full > "$work/counts.json" || result=$?
test "$result" = 2
node -e 'const counts = require(process.argv[1]); if (counts.enabledAccounts !== 1 || counts.sessions < 1) process.exit(1)' "$work/counts.json"
echo "Passed unattended encrypted backup and operator recovery"
