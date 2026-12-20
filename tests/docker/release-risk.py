"""Private synthetic policy fixtures, independent of the scanner and registry."""
import copy
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import sys
import tempfile

now = datetime.now(timezone.utc)
stamp = now.isoformat()
today = now.date()
marker = "private-marker"
names = ["node", "next", "better-sqlite3", "powershell", "tshark"]
packages = {"packages": [
    dict(name=name, versionInfo="1", externalRefs=[dict(referenceLocator="pkg:" + kind + "/" + name)])
    for name, kind in zip(names, ["generic", "npm", "npm", "nuget", "deb"])]}
kev = dict(count=1, vulnerabilities=[dict(cveID="CVE-2026-11111")])
match = dict(vulnerability=dict(id=marker, severity="High", fix=dict(state="not-fixed")),
             artifact=dict(name="tshark", type="deb", version="1"))
scan = dict(descriptor=dict(name="grype", timestamp=stamp, configuration={},
                            db=dict(status=dict(valid=True, built=stamp),
                                    providers=dict(github={}, ubuntu={}, kev={}))),
            distro=dict(name="ubuntu", version="26.04"), matches=[match])


runtime = {field: marker for field in ("next", "bundles", "node", "sqlite", "chromium", "powershell", "utilities")}
bundles = {"counts": dict(critical=0, high=1, moderate=0, low=0, info=0), "digest": "d"*64}


def run(channel="stable", report=scan, register=None, expected=1, catalog=kev, inventory=packages,
        installed=runtime, upstream=bundles):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        cmd = [sys.executable, "scripts/release-risk.py"]
        for name, value in (("scan", report), ("packages", inventory), ("kev", catalog)):
            path = root / name
            path.write_text(json.dumps(value))
            cmd.append(str(path))
        cmd += ["a"*40, "--channel", channel, "--template", str(root/"template")]
        for field, data in (("runtime", installed), ("bundles", upstream)):
            if data is not None:
                (root/field).write_text(json.dumps(data))
                cmd += ["--" + field, str(root/field)]
        if register is not None:
            (root/"register").write_text(json.dumps(register))
            cmd += ["--register", str(root/"register")]
        result = subprocess.run(cmd, text=True, capture_output=True)
        assert marker not in result.stdout + result.stderr
        assert result.returncode == expected, result
        if result.stdout:
            return json.loads(result.stdout), json.loads((root/"template").read_text())
        assert expected == 1


def reviewed(report=scan, action="mitigated", days=3):
    summary, private = run("development", report, expected=0)
    assert not summary["publicationEligible"]
    entry = dict(owner=marker, evidence=marker, default=marker, capture=marker,
                 reviewed=str(today), expires=str(today + timedelta(days=days)), decision=action,
                 findings={k: v["fingerprint"] for k, v in private["findings"].items()})
    return dict(scope=private["scope"], baseline=["previous"], reviews=[entry],
                stableApproval=dict(owner=marker, reviewed=str(today), securityTests=marker,
                                    recovery=marker, evidenceHandling=marker))


assert run()[0]["blockers"] == 2
assert run("preview")[0]["blockers"] == 1
ok = reviewed()
summary, _ = run(register=ok, expected=0)
assert summary["publicationEligible"] and summary["added"] == summary["resolved"] == 1
run(register=ok, installed=None)
run(register=ok, upstream=None)
run(register=ok, installed=dict(runtime, sqlite="changed"))
run(register=ok, upstream=dict(bundles, digest="f"*64))
run(register=ok, upstream=dict(bundles, counts={}))
run(register=reviewed(action="block"))
run(register=dict(ok, stableApproval={}))
run(register=dict(ok, stableApproval=dict(ok["stableApproval"], reviewed=str(today-timedelta(days=7)))))
run(report=dict(scan, matches=[]))
run("development", report=dict(scan, distro=dict(name="debian", version="13")))
run("development", report=dict(scan, distro=dict(name="ubuntu", version="24.04")))
wrong_provider = copy.deepcopy(scan)
wrong_provider["descriptor"]["db"]["providers"]["debian"] = wrong_provider["descriptor"]["db"]["providers"].pop("ubuntu")
run("development", report=wrong_provider)
run(register=reviewed(days=0))
run(register=reviewed(days=31))
run(register=reviewed(action="preview-only"))
run("preview", register=reviewed(action="preview-only"), expected=0)
run(register=dict(ok, scope="0"*64))
run(register=dict(ok, reviews=ok["reviews"]*2))
run(register=dict(ok, reviews=[dict(ok["reviews"][0], capture="")]))
run(catalog={})
run(inventory=dict(packages=packages["packages"][:-1]))
run(report=dict(scan, ignoredMatches=[match]))
run(report=dict(scan, descriptor=dict(scan["descriptor"], configuration={"only-fixed": True})))
run(report=dict(scan, descriptor=dict(scan["descriptor"], timestamp=(now-timedelta(days=2)).isoformat())))
for overrides in ({"valid": False}, {"built": (now - timedelta(days=6)).isoformat()}):
    cached = copy.deepcopy(scan)
    cached["descriptor"]["db"]["status"].update(overrides)
    for channel in ("development", "preview"):
        run(channel, report=cached, register=ok if channel == "preview" else None, expected=1)
run(report=dict(scan, matches=[{}]))
run(report=dict(scan, matches=[match, match]), register=ok)
for severity in ("Critical", "Unknown", "Medium", "Low", "Negligible"):
    other = copy.deepcopy(scan)
    other["matches"][0]["vulnerability"]["severity"] = severity
    run(report=other, register=ok)
    run("preview", report=other, expected=1 if severity in ("Critical", "Unknown") else 0)
    other["matches"][0]["relatedVulnerabilities"] = [{"id":"CVE-2026-11111"}]
    assert run(report=other)[0]["disposition"]["knownExploited"] == 1
    run(report=other, register=reviewed(other, "managed"))
    run(report=other, register=reviewed(other, days=4))
    run(report=other, register=reviewed(other), expected=0)
print("Verified private decisions, active exploitation, scope, expiry, drift and release channels")
