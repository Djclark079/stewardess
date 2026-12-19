// Build-input leads only. Never replace an unknown installed version with an upstream guess.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import semver from "semver";

export function groupVersions(mapping) {
  const requests = Object.create(null);
  for (const pair of Object.values(mapping.buildReferences)) {
    if (!pair) continue;
    const [name, version] = pair;
    if (!semver.valid(version) || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)) throw Error();
    (requests[name] ??= []).push(version);
  }
  if (!Object.keys(requests).length) throw Error();
  return requests;
}

export function compare(requests, advisories) {
  if (!advisories || typeof advisories !== "object" || Array.isArray(advisories)) throw Error();
  const findings = [];
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  for (const [name, rows] of Object.entries(advisories)) {
    if (!Object.hasOwn(requests, name) || !Array.isArray(rows)) throw Error();
    for (const row of rows) {
      const range = row.vulnerable_versions;
      if (!range || !semver.validRange(range) || !Object.hasOwn(counts, row.severity)
          || !/^https:\/\/github\.com\/advisories\/GHSA-[\w-]+$/.test(row.url)) throw Error();
      for (const version of requests[name]) {
        if (!semver.satisfies(version, range)) continue;
        counts[row.severity]++;
        findings.push([name, version, row.severity, row.url, range]);
      }
    }
  }
  const digest = createHash("sha256").update(JSON.stringify(findings.sort())).digest("hex");
  return { findings, summary: { counts, digest } };
}

async function main() {
  const mapping = JSON.parse(readFileSync(new URL("./next-bundles.json", import.meta.url)));
  const requests = groupVersions(mapping);
  const res = await fetch("https://registry.npmjs.org/-/npm/v1/security/advisories/bulk", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { "content-type": "application/json" }, body: JSON.stringify(requests),
  });
  if (!res.ok) throw Error();
  const { findings, summary } = compare(requests, await res.json());
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(findings), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Unable to assess upstream build references. Check advisory data privately.");
    process.exitCode = 1;
  });
}
