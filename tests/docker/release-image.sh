#!/bin/sh
set -eu
image=${1:?Supply an image}
test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
docker run --rm --network none --read-only --tmpfs /home/nextjs:rw,nosuid,nodev,noexec,uid=1001,gid=1001,mode=0700,size=16m --tmpfs /tmp:rw,nosuid,nodev,size=32m --cap-drop ALL -i --entrypoint node "$image" <<'JS'
const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.equal(process.arch, "x64");
assert.equal(typeof require("ssh2").Client, "function");
assert.equal(process.versions.node.split(".")[0], "26");
assert.ok(process.release.lts);
assert.match(fs.readFileSync("/etc/os-release", "utf8"), /^VERSION_CODENAME=resolute$/m);
const { execFileSync } = require("node:child_process");
assert.equal(fs.existsSync("/usr/bin/pebble"), false);
assert.equal(fs.existsSync("/usr/bin/Xvfb"), false);
const query = name => execFileSync("dpkg-query", ["-W", "-f=${Version}", name], {encoding:"utf8"});
execFileSync("dpkg", ["--compare-versions", query("gnu-coreutils"), "ge", "9.7-3ubuntu2.1"]);
const version = query("tshark").split("-")[0];
execFileSync("dpkg", ["--compare-versions", version, "ge", "4.6.11"]);
assert(execFileSync("tshark", ["-v"], {encoding:"utf8"}).split("\n")[0].split(" ").includes(version));
// One offline Ethernet/IPv4/UDP DNS question. No live interface or capture capabilities.
const packet = Buffer.from("ffffffffffff02000000000108004500003a0001000040110000c0000201c0000202" +
  "abcd003500260000123401000001000000000000047465737407696e76616c69640000010001", "hex");
const header = Buffer.from("d4c3b2a1020004000000000000000000ffff00000100000000000000000000000000000000000000", "hex");
header.writeUInt32LE(packet.length, 32);
header.writeUInt32LE(packet.length, 36);
// TShark requires a regular file here. The container's tmpfs is discarded on exit.
const fixture = "/tmp/question.pcap";
fs.writeFileSync(fixture, Buffer.concat([header, packet]), {flag:"wx", mode:0o600});
assert.equal(execFileSync("tshark", ["-n", "-r", fixture, "-T", "fields", "-e", "dns.qry.name"],
  {encoding:"utf8", timeout:15000}).trim(), "test.invalid");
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

# Validate the worker boundary and refusal path without capture privileges or network traffic.
docker compose -f docker-compose.yml -f compose.capture.yml config --quiet
docker run --rm -i --network none --cap-drop ALL --read-only --security-opt no-new-privileges \
  --memory 384m --cpus 0.5 --pids-limit 32 --tmpfs /run/steward-capture:uid=1001,gid=1001,mode=0700,size=1m \
  --entrypoint node "$image" --experimental-strip-types --input-type=module <<'JS'
import {serve, requestCapture} from "/usr/lib/stewardess/capture-worker.ts";
import {existsSync, statSync} from "node:fs";
import assert from "node:assert/strict";
assert(!existsSync("/run/secrets/steward_vault_key"));
serve();
await new Promise(resolve => setTimeout(resolve, 100));
assert.equal(statSync("/run/steward-capture/worker.sock").mode & 0o777, 0o600);
assert.equal(await requestCapture({name:"any",durationSec:1,maxPackets:100}, AbortSignal.timeout(2000)), null);
process.exit(0);
JS
