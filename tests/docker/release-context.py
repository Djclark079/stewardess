"""Offline checks for the public release boundary."""
import runpy
import subprocess
import tempfile
from pathlib import Path

policy = runpy.run_path("scripts/release-context.py")
eligible = policy["eligible"]
for name in ("notes", "backups/data.tar", "node_modules/package/file", "scripts/local.sh", ".git/config"):
    assert not eligible(name)
for name in ("public/demo.png", "src/.env", "src/../secret.ts", "src/private/runtime.ts", "public/vault.key"):
    try:
        eligible(name)
    except ValueError:
        continue
    raise AssertionError("Accepted an unknown input")
for value in (b"SQLite format 3\x00", b"-----BEGIN " + b"PRIVATE KEY-----", b"ghp_" + b"x" * 36,
              b"/Users/" + b"fixture/project", b"sk-" + b"1" * 40, b"\x7fELF"):
    assert policy["SENSITIVE"].search(value)
with tempfile.TemporaryDirectory() as tmp:
    dest = Path(tmp) / "source"
    policy["stage"](dest)
    for file in dest.rglob("*"):
        if file.is_file():
            name = file.relative_to(dest).as_posix()
            assert eligible(name)
            assert file.read_bytes() == subprocess.check_output(["git", "show", "HEAD:" + name])
    assert (dest / "src/app/layout.tsx").is_file()
    assert not (dest / ".git").exists()
    print("Verified clean release context")
