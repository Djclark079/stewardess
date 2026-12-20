"""Exercise the CI handoff without a daemon or registry credentials."""
import os
import subprocess
import tempfile
from pathlib import Path

# Shell syntax checks skip the Node program passed to Chromium's container.
browser = Path("tests/docker/browser-smoke.sh").read_text()
program = browser.split("<<'JS'\n", 1)[1].split("\nJS\n", 1)[0]
subprocess.run(["node", "--check"], input=program, text=True, check=True)

workflow = Path(".github/workflows/ci.yml").read_text()
before_publish, publish = workflow.split("\n  publish-image:")
validate, replay = before_publish.split("\n  fleet-replay:")
assert "needs: [validate, fleet-replay]" in publish
assert "needs:" not in replay and "vitest.fleet.mts" in replay
assert "vitest.fleet.mts" not in validate and "parallel-smoke.sh" in validate
for job in (validate, publish):
    assert job.count("anchore/scan-action@") == job.count("cache-db: true") == 1
    assert job.index("anchore/sbom-action@") < job.index("anchore/scan-action@") < job.index("check-release-risk.sh")
assert "no-cache-filters:" in validate and "scope=stewardess-amd64" in validate
assert "branches:\n      - main\n  pull_request:" in validate
assert workflow.count("docker/build-push-action@") == 1
assert "npm run build" not in workflow and "docker build" not in publish
assert validate.index("token-migration.sh") < validate.index("ci-image.sh export")
assert "artifact-ids: ${{ needs.validate.outputs.artifact_id }}" in publish
for section in (validate.split("id: handoff")[1], replay, publish):
    for gate in ("github.event_name == 'push'", "github.ref == 'refs/heads/main'",
                 "github.repository == 'Djclark079/stewardess'", "[public-amd64] "):
        assert gate in section
assert publish.index("ci-image.sh import") < publish.index("check-release-risk.sh") < publish.index("docker login")

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    docker = root / "docker"
    docker.write_text("""#!/bin/sh
set -eu
echo "$*" >> "$log"
case "$1 $2" in
  'image inspect')
    if [ "$5" = '{{.Id}}' ]; then echo "$identity"
    else echo "$platform $commit $identity"; fi ;;
  'image save') echo candidate ;;
  'image load') grep -qx candidate ;;
  'run --rm') cat >/dev/null; echo "$fingerprint" ;;
  'tag '*) exit 0 ;;
  *) exit 1 ;;
esac
""")
    docker.chmod(0o700)
    archive = root / "image.tar.zst"
    log = root / "calls"
    revision = "a" * 40
    identity = "sha256:" + "b" * 64
    runtime = "c" * 64
    env = dict(os.environ, PATH=directory + os.pathsep + os.environ["PATH"],
               identity=identity, platform="linux/amd64", commit=revision,
               fingerprint=runtime, log=str(log))
    command = ["bash", "scripts/ci-image.sh"]
    output = subprocess.check_output(command + ["export", archive, revision], env=env, text=True)
    values = dict(line.split("=", 1) for line in output.splitlines())
    assert values["image_id"] == identity

    def check(success=False, before_load=False, **changes):
        log.write_text("")
        result = subprocess.run(command + ["import", archive, revision, values["checksum"],
                                identity, runtime, "test:release"], env={**env, **changes},
                                capture_output=True, text=True)
        assert (result.returncode == 0) == success, result.stderr
        calls = log.read_text()
        assert (f"tag {identity} test:release" in calls) == success
        if before_load:
            assert not calls

    check(success=True)
    check(platform="linux/arm64")
    check(commit="d" * 40)
    check(identity="sha256:" + "e" * 64)
    check(fingerprint="f" * 64)
    archive.write_bytes(b"corrupt")
    check(before_load=True)
    values["checksum"] = ""
    check(before_load=True)
print("Verified CI triggers, image identity and fail-closed handoff")

# The foreground fixtures must overlap the worker, and both lanes must finish.
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    fixtures = root / "tests/docker"
    fixtures.mkdir(parents=True)
    for name in ("capture", "profile", "worker", "browser", "backup"):
        (fixtures / f"{name}-smoke.sh").write_text("""#!/bin/sh
set -eu
test "$1" = test:amd64
name=$(basename "$0" -smoke.sh)
if [ "$name" = browser ]; then name=$2; fi
if [ "$name" = worker ]; then
  touch started
  while [ ! -f backup ]; do sleep 0.05; done
elif [ "$name" = capture ]; then
  while [ ! -f started ]; do sleep 0.05; done
fi
touch "$name"
test "$name" != "$fail"
""")
    cases = ("worker", "profile", "capture", "http", "https", "backup")
    for failure in ("", *cases):
        for flag in (*cases, "started"):
            (root / flag).unlink(missing_ok=True)
        result = subprocess.run(["sh", Path("tests/docker/parallel-smoke.sh").resolve(), "test:amd64"],
                                cwd=root, env=dict(os.environ, fail=failure), capture_output=True, timeout=8)
        assert result.returncode == int(bool(failure)), result
        assert all((root / flag).exists() for flag in cases)
print("Verified smoke test overlap, completion and failure propagation")
