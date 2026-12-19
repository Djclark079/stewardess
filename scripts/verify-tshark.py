"""Check the Dockerfile against an authenticated upstream release manifest."""
import re
import subprocess
import sys
from pathlib import Path

SIGNER = "5A5ADBA7DBEA6C3F87224F1982244A78E6FEAEEA"


def check(recipe, status, plaintext):
    signatures = [line.split() for line in status.splitlines() if line.startswith("[GNUPG:] VALIDSIG ")]
    if len(signatures) != 1 or signatures[0][2] != SIGNER:
        raise ValueError("Unexpected release signer")
    version, = re.findall(r"^RUN version=(\d+\.\d+\.\d+) ", recipe, re.M)
    digest, = re.findall(r"^    && sha=([a-f0-9]{64}) ", recipe, re.M)
    prefix = f"SHA256(wireshark-{version}.tar.xz)="
    if [line for line in plaintext.splitlines() if line.startswith(prefix)] != [prefix + digest]:
        raise ValueError("Source digest missing, ambiguous or different")


if __name__ == "__main__":
    keyring, manifest = sys.argv[1:]
    # Parse only the verified payload, never unsigned text surrounding it.
    verified = subprocess.run(["gpgv", "--keyring", str(Path(keyring).resolve()),
                               "--status-fd", "2", "--output", "-", manifest],
                              check=True, capture_output=True, text=True)
    check(Path("Dockerfile").read_text(), verified.stderr, verified.stdout)
    print("Verified TShark source pin and release signer")
