"""Exercise the CI handoff without a daemon or registry credentials."""
import os
import subprocess
import tempfile
from pathlib import Path

workflow = Path(".github/workflows/ci.yml").read_text()
validate, publish = workflow.split("\n  publish-image:")
assert "branches:\n      - main\n  pull_request:" in validate
assert workflow.count("docker/build-push-action@") == 1
assert "npm run build" not in workflow and "docker build" not in publish
assert validate.index("token-migration.sh") < validate.index("ci-image.sh export")
assert "artifact-ids: ${{ needs.validate.outputs.artifact_id }}" in publish
for section in (validate.split("id: handoff")[1], publish):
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
