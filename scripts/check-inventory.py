"""Account for every unversioned SPDX record using exact installed file digests."""
import json
import re
import sys
from pathlib import Path


def verify(spdx, runtime, mapping, lock):
    parent = lock["packages"]["node_modules/next"]
    if parent["version"] != mapping["version"] or parent["integrity"] != mapping["integrity"]:
        raise ValueError("Refresh the compiled-module review after upgrading Next")
    if runtime["next"] != parent["version"]:
        raise ValueError("Unexpected framework version")
    seen = set()
    references = 0
    for pkg in spdx["packages"]:
        if pkg.get("versionInfo") not in (None, "", "UNKNOWN", "NOASSERTION"):
            continue
        path = pkg.get("sourceInfo", "").partition("/app/node_modules/next/dist/compiled/")[2]
        if not path.endswith("/package.json"):
            raise ValueError("Unclassified component")
        key = path.removesuffix("/package.json")
        evidence = runtime["bundles"][key]
        if key in seen or evidence["name"] != pkg["name"] or not re.fullmatch("[0-9a-f]{64}", evidence["sha256"]):
            raise ValueError("Mismatched bundled component")
        seen.add(key)
        references += int(mapping["buildReferences"][key] is not None)
    return {"fingerprinted": len(seen), "upstreamBuildReferences": references,
            "parentOnly": len(seen) - references}


if __name__ == "__main__":
    def read(path):
        return json.loads(Path(path).read_text(encoding="utf8"))
    try:
        print(json.dumps(verify(read(sys.argv[1]), read(sys.argv[2]), read("scripts/next-bundles.json"),
                                read("package-lock.json"))))
    except (KeyError, OSError, ValueError, IndexError, TypeError):
        sys.exit("Incomplete runtime inventory. Check the installed components privately.")
