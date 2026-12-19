#!/bin/sh
# Verify the review baseline before executing any code from the image.
set -eu
ref=${1:?Provide the review digest reference}
revision=${2:?Provide the full source revision}
digest=${ref#ghcr.io/djclark079/stewardess@sha256:}
test "$ref" != "$digest"
test "${#digest}" -eq 64
test "${#revision}" -eq 40
case "$digest$revision" in *[!0123456789abcdef]*) exit 1 ;; esac
channel=${3:-legacy}
case "$channel" in
  legacy) branch=codex/stewardess-amd64-review ;;
  preview|stable) branch=main ;;
  *) exit 1 ;;
esac
identity=https://github.com/Djclark079/stewardess/.github/workflows/ci.yml@refs/heads/$branch
issuer=https://token.actions.githubusercontent.com
cosign verify --certificate-identity "$identity" --certificate-oidc-issuer "$issuer" "$ref" >/dev/null
cosign verify-attestation --type spdxjson --certificate-identity "$identity" \
  --certificate-oidc-issuer "$issuer" "$ref" >/dev/null
record=$(cosign verify-attestation --type https://github.com/Djclark079/stewardess/build/v1 \
  --certificate-identity "$identity" --certificate-oidc-issuer "$issuer" "$ref")
printf '%s\n' "$record" | python3 scripts/check-build-record.py "$digest" "$revision" "$channel"
docker pull --platform linux/amd64 "$ref"
actual=$(docker image inspect "$ref" --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}')
test "$actual" = "linux/amd64 $revision"
echo "Verified review baseline $revision"
