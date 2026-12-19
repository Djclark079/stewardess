"""Summarize an existing Grype JSON report without emitting individual findings."""
import collections
import json
import sys


def summarize(report):
    matches = report["matches"]
    if not isinstance(matches, list):
        raise ValueError
    counts = collections.Counter()
    fixes = collections.Counter()
    ids = set()
    for item in matches:
        vulnerability = item["vulnerability"]
        severity = vulnerability["severity"]
        identifier = vulnerability["id"]
        if severity not in ("Critical", "High", "Medium", "Low", "Negligible", "Unknown"):
            raise ValueError
        if not isinstance(identifier, str) or not identifier.strip():
            raise ValueError
        counts[severity] += 1
        if severity in ("High", "Critical"):
            ids.add(identifier)
            fix = vulnerability.get("fix") or {}
            state = fix.get("state")
            fixes[state if state in ("fixed", "not-fixed", "wont-fix") else "unknown"] += 1
    return {
        "matchesBySeverity": dict(counts),
        "highCriticalMatches": sum(fixes.values()),
        "highCriticalIds": len(ids),
        "highCriticalFixState": dict(fixes),
        "needsReview": bool(ids or counts["Unknown"]),
    }


if __name__ == "__main__":
    try:
        with open(sys.argv[1], encoding="utf8") as source:
            result = summarize(json.load(source))
    except (AttributeError, IndexError, KeyError, OSError, TypeError, ValueError):
        sys.exit("Cannot summarize the package scan. Check the report privately.")
    print(json.dumps(result, sort_keys=True))
