// Read the installed runtime from an isolated image. Do not infer a package version from its parent.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, lstatSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const load = createRequire(join(process.cwd(), "package.json"));
const manifest = path => JSON.parse(readFileSync(path, "utf8"));
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const root = "node_modules/next/dist/compiled";
const bundles = {};
for (const path of readdirSync(root, { recursive: true }).sort()) {
  if (!path.endsWith("/package.json")) continue;
  const pkg = manifest(join(root, path));
  if (pkg.version || !pkg.name) continue;
  const dir = dirname(path);
  const base = join(root, dir);
  const digest = createHash("sha256");
  for (const name of readdirSync(base, { recursive: true }).sort()) {
    const file = join(base, name);
    if (lstatSync(file).isFile()) digest.update(JSON.stringify([name, hash(file)]));
  }
  bundles[dir] = { name: pkg.name, sha256: digest.digest("hex") };
}
const result = { next: manifest("node_modules/next/package.json").version, bundles };
if (!process.argv.includes("--bundles-only")) {
  const binary = load("playwright").chromium.executablePath();
  const version = file => execFileSync(file, ["--version"], { encoding: "utf8", timeout: 15000 }).trim();
  const db = load("better-sqlite3")(":memory:");
  result.sqlite = db.prepare("SELECT sqlite_version() AS version, sqlite_compileoption_used('ENABLE_FTS5') AS fts5, sqlite_compileoption_used('ENABLE_SESSION') AS session").get();
  db.close();
  result.node = process.version;
  result.chromium = { version: version(binary), sha256: hash(binary) };
  result.powershell = version("/usr/bin/pwsh");
  result.utilities = Object.fromEntries(["tiffcrop", "sqlite3", "infocmp", "getfacl", "setfacl", "snmpd",
    "krb5kdc", "cupsd", "Xvfb", "wget", "gpg"].map(tool => [tool,
    ["/bin", "/usr/bin", "/usr/sbin", "/usr/local/bin"].some(dir => existsSync(join(dir, tool)))]));
}
console.log(JSON.stringify(result));
