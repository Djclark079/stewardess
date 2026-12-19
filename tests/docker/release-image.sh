#!/bin/sh
set -eu
image=${1:?Supply an image}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
docker run --rm --network none --read-only --tmpfs /home/nextjs:rw,nosuid,nodev,noexec,uid=1001,gid=1001,mode=0700,size=16m --tmpfs /tmp:rw,nosuid,nodev,size=32m --cap-drop ALL -i --entrypoint node "$image" <<'JS'
const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.equal(process.arch, "x64");
assert.match(fs.readFileSync("/etc/os-release", "utf8"), /^VERSION_CODENAME=trixie$/m);
const { execFileSync } = require("node:child_process");
for (const tool of ["nmap", "snmpget", "tshark", "pwsh"]) {
  execFileSync(tool, [tool === "snmpget" ? "-V" : "--version"], { timeout: 15000, stdio: ["ignore", "ignore", "inherit"] });
}
// Check command availability without opening any remote session.
execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", [
  "$ErrorActionPreference = 'Stop'",
  "Get-Command New-PSSession, Invoke-Command, Remove-PSSession | Out-Null",
  "if (Get-Module -ListAvailable Microsoft.PowerShell.PSResourceGet) { exit 1 }",
].join("; ")], { timeout: 15000, stdio: ["ignore", "ignore", "inherit"] });
assert.ok(fs.existsSync("/usr/bin/tshark"));
for (const tool of ["wget", "gpg", "tiffcrop", "sqlite3"]) {
  for (const dir of ["/usr/bin", "/usr/local/bin", "/bin"]) assert(!fs.existsSync(dir + "/" + tool), tool);
}
assert.equal(process.getuid(), 1001);
assert.deepEqual(fs.readdirSync(".steward"), []);
const files = fs.readdirSync(".", {recursive: true});
let count = 0;
for (const file of files) {
  if (/(^|\/)(\.env(\..*)?|\.git|\.ssh|\.claude|\.docker|\.npmrc|vault\.(key|enc\.json|meta\.json)|SECURITY_AUDIT\.md)$|\.(db(-wal|-shm)?|sqlite3?|p12|pfx|key)$/i.test(file)) {
    throw new Error("Unexpected private file in application image");
  }
  if (file.endsWith(".node")) {
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.readUInt32BE(), 0x7f454c46);
    assert.equal(bytes.readUInt16LE(18), 62);
    count++;
  }
}
assert(count > 0);
console.log("Verified empty state and x86-64 native modules", count);
JS
