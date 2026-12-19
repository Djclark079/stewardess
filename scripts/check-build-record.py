"""Check claims from Cosign's verified build envelopes before pulling a review image."""
import base64
import json
import re
import sys

KIND = "https://github.com/Djclark079/stewardess/build/v1"
WORKFLOW = "Djclark079/stewardess/.github/workflows/ci.yml@refs/heads/codex/stewardess-amd64-review"


def matches(envelope, digest, revision, channel="legacy"):
    if channel not in ("legacy", "preview", "stable"):
        return False
    workflow = WORKFLOW if channel == "legacy" else WORKFLOW.split("@")[0] + "@refs/heads/main"
    statement = json.loads(base64.b64decode(envelope["payload"], validate=True))
    if statement["predicateType"] != KIND:
        return False
    subjects = statement["subject"]
    if len(subjects) != 1 or subjects[0]["digest"]["sha256"] != digest:
        return False
    record = statement["predicate"]
    return (
        record["revision"] == revision
        and record["workflow"] == workflow
        and record.get("channel", "legacy") == channel
        and record["platform"] == "linux/amd64"
        and re.fullmatch(r"https://github\.com/Djclark079/stewardess/actions/runs/[1-9][0-9]*", record["run"])
        and re.fullmatch(r"[0-9a-f]{64}", record["spdxSha256"])
    )


try:
    records = [json.loads(line) for line in sys.stdin if line.strip()]
    if not records or not all(matches(item, *sys.argv[1:]) for item in records):
        raise ValueError
except (TypeError, KeyError, ValueError, IndexError):
    sys.exit("Missing, inconsistent or invalid verified AMD64 build record")
