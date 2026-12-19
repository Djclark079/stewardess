"""Evaluate private package decisions. Only aggregates go to stdout."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import re
import sys

LEVELS = ("Critical", "High", "Unknown", "Medium", "Low", "Negligible")
CHANNELS = ("development", "preview", "stable")


def require(condition):
    if not condition:
        raise ValueError()


def unique(items):
    result = {}
    for k, v in items:
        require(k not in result)
        result[k] = v
    return result


def read(path):
    with open(path, encoding="utf8") as source:
        return json.load(source, object_pairs_hook=unique)


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def fresh(timestamp, now, days):
    age = now - datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    require(-timedelta(minutes=10) <= age <= timedelta(days=days))


def inventory(scan, spdx, kev, context, now):
    require(re.fullmatch("[0-9a-f]{40,64}", context))
    desc = scan["descriptor"]
    db = desc["db"]
    require(desc["name"] == "grype" and db["status"]["valid"] is True)
    fresh(db["status"]["built"], now, 5)
    fresh(desc["timestamp"], now, 1)
    require(all(k in db["providers"] for k in ("ubuntu", "github", "kev")))
    require(not scan.get("ignoredMatches") and isinstance(scan["matches"], list))
    config = desc["configuration"]
    require(not any(config.get(k) for k in ("only-fixed", "only-notfixed", "ignore-wontfix",
                                             "exclude", "vex-documents")))
    require(not any(i.get("vulnerability") for i in config.get("ignore") or []))
    require(scan["distro"]["name"] == "ubuntu" and scan["distro"]["version"] == "26.04")
    # An empty result for this full Ubuntu image needs independent verification.
    require(scan["matches"])
    packages = spdx["packages"]
    require(isinstance(packages, list))
    installed = {(p["name"], p.get("versionInfo")) for p in packages}
    require({"tshark", "node", "next", "powershell", "better-sqlite3"} <= {name for name, _ in installed})
    purls = sorted(ref["referenceLocator"] for p in packages for ref in p.get("externalRefs", [])
                   if ref["referenceLocator"].startswith("pkg:") and not ref["referenceLocator"].startswith("pkg:oci/"))
    for kind in ("deb", "npm", "nuget"):
        require(any(p.startswith("pkg:" + kind + "/") for p in purls))
    exploited = {v["cveID"] for v in kev["vulnerabilities"]}
    require(len(exploited) == kev["count"] > 0 and all(re.fullmatch(r"CVE-\d{4}-\d+", x) for x in exploited))
    groups = defaultdict(list)
    for item in scan["matches"]:
        vuln, package = item["vulnerability"], item["artifact"]
        key, severity = vuln["id"], vuln["severity"]
        require(severity in LEVELS and isinstance(key, str) and key.strip())
        require(all(isinstance(package[k], str) and package[k].strip() for k in ("type", "name", "version")))
        require((package["name"], package["version"]) in installed)
        aliases = {v["id"] for v in item.get("relatedVulnerabilities") or []} | {key}
        known = bool(exploited.intersection(aliases) or vuln.get("knownExploited"))
        fix = vuln.get("fix") or {}
        groups[key].append([package["type"], package["name"], package["version"], severity,
                            known, fix.get("state") or "unknown", sorted(fix.get("versions") or [])])
    identities = sorted((p["name"], p.get("versionInfo") or "") for p in packages
                        if not any(ref["referenceLocator"].startswith("pkg:oci/")
                                   for ref in p.get("externalRefs", [])))
    scope = fingerprint([context, purls, identities])
    return scope, {key: sorted(rows) for key, rows in groups.items()}


def template(scope, groups):
    return {"scope": scope, "baseline": [], "reviews": [], "findings": {
        key: {"fingerprint": fingerprint([key, rows]), "matches": rows} for key, rows in groups.items()}}


def evaluate(scope, groups, register, channel, today, unknown_versions=0):
    decisions = {}
    baseline = None
    if register is not None:
        require(register["scope"] == scope)
        if "baseline" in register:
            baseline = set(register["baseline"])
            require(isinstance(register["baseline"], list) and all(isinstance(k, str) for k in baseline))
        require(isinstance(register["reviews"], list))
        for entry in register["reviews"]:
            require(entry["decision"] in ("block", "mitigated", "managed", "unaffected", "preview-only"))
            for field in ("owner", "evidence", "default", "capture"):
                require(isinstance(entry[field], str) and entry[field].strip())
            require(isinstance(entry["findings"], dict) and entry["findings"])
            for key, digest in entry["findings"].items():
                require(key not in decisions and re.fullmatch("[a-f0-9]{64}", digest))
                decisions[key] = (entry, digest)
    counts = Counter()
    if channel == "stable":
        approval = (register or {}).get("stableApproval", {})
        required = ["owner", "securityTests", "recovery", "evidenceHandling"]
        if unknown_versions:
            required.append("inventoryGaps")
        if not all(isinstance(approval.get(k), str) and approval[k].strip() for k in required):
            counts["missingApproval"] = 1
        else:
            approved = datetime.strptime(approval["reviewed"], "%Y-%m-%d").date()
            if not approved <= today < approved + timedelta(days=7):
                counts["missingApproval"] = 1
    severity = Counter()
    fixes = Counter()
    for key, rows in groups.items():
        top = min((r[3] for r in rows), key=LEVELS.index)
        severity[top] += 1
        known = any(r[4] for r in rows)
        counts["knownExploited"] += int(known)
        fixes.update(r[5] for r in rows)
        if key not in decisions:
            counts["unreviewed" if known or top in LEVELS[:3] else "routine"] += 1
            continue
        entry, digest = decisions[key]
        action = entry["decision"]
        if digest != fingerprint([key, rows]):
            counts["changed"] += 1
            continue
        start, end = (datetime.strptime(entry[k], "%Y-%m-%d").date() for k in ("reviewed", "expires"))
        limit = 90
        if action != "unaffected":
            limit = 3 if known else {"Critical": 7, "High": 30, "Unknown": 7}.get(top, 90)
        if not start <= today < end <= start + timedelta(days=limit):
            counts["expiredOrInvalid"] += 1
        elif action == "block" or (known and action not in ("mitigated", "unaffected")):
            counts["blocked"] += 1
        elif action == "preview-only" and channel != "preview":
            counts["blocked"] += 1
        else:
            counts[action] += 1
    blockers = sum(counts[k] for k in ("unreviewed", "changed", "expiredOrInvalid", "blocked", "missingApproval"))
    return dict(channel=channel, unknownVersions=unknown_versions, matches=sum(fixes.values()), advisoryIds=len(groups),
                byHighestSeverity=dict(severity), fixStates=dict(fixes), disposition=dict(counts),
                added=None if baseline is None else len(groups.keys() - baseline),
                resolved=None if baseline is None else len(baseline - groups.keys()),
                blockers=blockers, publicationEligible=channel != "development" and blockers == 0)


def main():
    parser = argparse.ArgumentParser()
    for field in ("scan", "spdx", "kev", "context"):
        parser.add_argument(field)
    parser.add_argument("--channel", choices=CHANNELS, default="development")
    parser.add_argument("--runtime")
    parser.add_argument("--bundles")
    parser.add_argument("--register")
    parser.add_argument("--template")
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    spdx = read(args.spdx)
    scope, groups = inventory(read(args.scan), spdx, read(args.kev), args.context, now)
    require(args.channel == "development" or (args.runtime and args.bundles))
    if args.runtime:
        runtime = read(args.runtime)
        require(all(runtime[k] for k in ("next", "bundles", "node", "sqlite", "chromium", "powershell", "utilities")))
        scope = fingerprint([scope, runtime])
    if args.bundles:
        review = read(args.bundles)
        require(re.fullmatch("[a-f0-9]{64}", review["digest"]))
        require(set(review["counts"]) == {"critical", "high", "moderate", "low", "info"})
        require(all(type(v) is int and v >= 0 for v in review["counts"].values()))
        scope = fingerprint([scope, review])
    gaps = sum(p.get("versionInfo") in (None, "", "UNKNOWN", "NOASSERTION") for p in spdx["packages"])
    if args.template:
        with os.fdopen(os.open(args.template, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as output:
            json.dump(template(scope, groups), output, indent=2)
    reg = read(args.register) if args.register else None
    result = evaluate(scope, groups, reg, args.channel, now.date(), gaps)
    print(json.dumps(result, sort_keys=True))
    if args.channel != "development" and not result["publicationEligible"]:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except (AttributeError, IndexError, KeyError, OSError, TypeError, ValueError, OverflowError):
        sys.exit("Invalid or incomplete package evidence. Review the private inputs.")
