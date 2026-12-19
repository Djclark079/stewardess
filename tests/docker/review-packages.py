"""Exercise aggregate reporting with synthetic data only."""
import json
import subprocess
import sys
import tempfile


def run(report, valid=True):
    with tempfile.NamedTemporaryFile(mode="w") as source:
        json.dump(report, source)
        source.flush()
        result = subprocess.run([sys.executable, "scripts/review-packages.py", source.name],
                                text=True, capture_output=True)
    assert "private-marker" not in result.stdout + result.stderr
    assert result.returncode == (0 if valid else 1)
    if valid:
        return json.loads(result.stdout)
    assert not result.stdout


def match(severity, state):
    return {"vulnerability": {"severity": severity, "id": "private-marker", "fix": {"state": state}}}


assert not run({"matches": []})["needsReview"]
assert run({"matches": [match("Unknown", "fixed")]})["needsReview"]
assert run({"matches": [match("High", "fixed"), match("Critical", "wont-fix"),
                        match("High", "not-fixed"), match("High", "private-marker")]}) == {
    "matchesBySeverity": {"High": 3, "Critical": 1},
    "highCriticalMatches": 4, "highCriticalIds": 1, "needsReview": True,
    "highCriticalFixState": {"fixed": 1, "wont-fix": 1, "not-fixed": 1, "unknown": 1},
}
for invalid in [{}, {"matches": {}}, {"matches": [{}]}, {"matches": [match("private-marker", "fixed")]}]:
    run(invalid, valid=False)
print("Verified private package summary and invalid report handling")
