"""Stage only reviewed Git blobs. Never copy from a developer's working tree."""
import re
import subprocess
import sys
from pathlib import Path

REQUIRED = set("""
Dockerfile .dockerignore LICENSE package.json package-lock.json tsconfig.json
tools/offline-state.mjs tools/profile-runner.mjs
next.config.ts postcss.config.mjs components.json
scripts/ensure-network-tools.mjs scripts/ensure-playwright.mjs
scripts/ensure-remote-desktop-runtime.mjs
public/file.svg public/globe.svg public/next.svg public/vercel.svg public/window.svg
src/app/favicon.ico src/lib/discovery/oui-seed.json
""".split())
SOURCE = re.compile(r"src/(?:[\w@()\[\]-]+/)*[\w.\[\]-]+\.(?:ts|tsx|css)")
SENSITIVE = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[\w]{40,}"
    rb"|sk-[\w-]{32,}|AKIA[A-Z0-9]{16}|/Users/[^/\s]+/|/home/[^/\s]+/"
    rb"|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|https?://[^/\s:@]+:[^/\s@]+@"
    rb"|SQLite format 3\x00|\x7fELF"
)


def eligible(name):
    if name in REQUIRED:
        return True
    if name.startswith(("src/", "public/")):
        if not SOURCE.fullmatch(name) or "/." in name or "/private/" in name:
            raise ValueError("Unexpected application path")
        return True
    return False


def stage(dest):
    listing = subprocess.check_output(["git", "ls-tree", "-rz", "HEAD"])
    remaining = REQUIRED.copy()
    dest.mkdir(mode=0o700)
    count = 0
    for record in listing.split(b"\0"):
        if not record:
            continue
        meta, path = record.split(b"\t", 1)
        mode, kind, oid = meta.split()
        name = path.decode()
        if name.lower().endswith(("security_audit.md", ".db", ".key", ".pem", ".sqlite", ".p12", ".pfx")) or any(
            part in (".steward", ".ssh", ".docker", "settings.local.json", "vault.enc.json", "vault.meta.json")
            or part.startswith(".env") for part in name.split("/")
        ):
            raise ValueError("Private material in release tree")
        if not eligible(name):
            continue
        if mode not in (b"100644", b"100755") or kind != b"blob":
            raise ValueError("Invalid release file type")
        data = subprocess.check_output(["git", "cat-file", "blob", oid])
        if SENSITIVE.search(data):
            raise ValueError("Review sensitive content in " + name)
        target = dest / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        remaining.discard(name)
        count += 1
    if remaining:
        raise ValueError("Missing required release input")
    print("Approved", count, "committed build inputs")


if __name__ == "__main__":
    stage(Path(sys.argv[1]))
