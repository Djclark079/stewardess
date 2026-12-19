#!/bin/sh
# Compare installed components across the Compose build and clean release build.
# Exclude framework build IDs, timestamps and image labels.
set -eu
docker run --rm --network none --read-only --cap-drop ALL -i --entrypoint node "${1:?image}" <<'JS'
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { readFileSync, readdirSync, existsSync } = require("node:fs");
const assert = require("node:assert/strict");
assert.equal(process.arch, "x64");
assert.equal(existsSync("/usr/local/lib/node_modules/npm"), false);
const hash = createHash("sha256");
const packages = execFileSync("dpkg-query", ["-W", "-f=${Package}=${Version}:${Architecture}\n"], {encoding:"utf8"});
hash.update(packages.trim().split("\n").sort().join("\n"));
function include(path) {
  hash.update(JSON.stringify([path, createHash("sha256").update(readFileSync(path)).digest("hex")]));
}
include(process.execPath);
for (const file of execFileSync("dpkg-query", ["-L", "tshark"], {encoding:"utf8"}).split("\n").sort()) {
  if (/^\/usr\/(bin\/(dumpcap|tshark)|lib\/.*\.so(\.[0-9]+)*)$/.test(file)) include(file);
}
include(require("playwright").chromium.executablePath());
for (const file of readdirSync("node_modules", {recursive: true}).sort()) {
  if (file.endsWith(".node") || file.endsWith("/package.json")) include("node_modules/" + file);
}
console.log(hash.digest("hex"));
JS
