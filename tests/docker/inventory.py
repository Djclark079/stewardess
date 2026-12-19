import copy
import runpy

verify = runpy.run_path("scripts/check-inventory.py")["verify"]
package = {"versionInfo": "UNKNOWN", "name": "widget",
           "sourceInfo": "manifest: /app/node_modules/next/dist/compiled/widget/package.json"}
mapping = {"version": "1", "integrity": "abc", "buildReferences": {"widget": None}}
runtime = {"next": "1", "bundles": {"widget": {"name": "widget", "sha256": "1"*64}}}
lock = {"packages": {"node_modules/next": {"version": "1", "integrity": "abc"}}}
assert verify({"packages": [package]}, runtime, mapping, lock)["parentOnly"] == 1
mapping["buildReferences"]["widget"] = ["widget", "2"]
assert verify({"packages": [package]}, runtime, mapping, lock)["upstreamBuildReferences"] == 1
bad = copy.deepcopy(runtime)
bad["bundles"]["widget"]["sha256"] = "missing"
for packages, evidence in [([package], bad), ([package, package], runtime),
                           ([dict(package, name="wrong")], runtime), ([dict(package, sourceInfo="")], runtime),
                           ([package], dict(runtime, next="2"))]:
    try:
        verify({"packages": packages}, evidence, mapping, lock)
    except (ValueError, KeyError):
        continue
    raise AssertionError("Unverified package evidence")
print("Verified component mapping and rejection of missing or inconsistent evidence")
