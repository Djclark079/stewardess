from pathlib import Path
import runpy

module = runpy.run_path("scripts/verify-tshark.py")
check = module["check"]
recipe = Path("Dockerfile").read_text()
status = "[GNUPG:] VALIDSIG " + module["SIGNER"] + " 2026-12-16"
version = recipe.split("RUN version=")[1].split()[0]
digest = recipe.split("&& sha=")[1].split()[0]
line = f"SHA256(wireshark-{version}.tar.xz)={digest}\n"
check(recipe, status, line)
for signer, manifest in [(status, ""), ("", line), (status + "\n" + status, line),
                         (status.replace(module["SIGNER"], "0"*40), line),
                         (status, line.replace(version, "0.0.0")), (status, line + line),
                         (status, line.replace(digest, "a"*64))]:
    try:
        check(recipe, signer, manifest)
    except ValueError:
        continue
    raise AssertionError("Invalid source pin accepted")
