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
identity=https://github.com/Djclark079/stewardess/.github/workflows/ci.yml@refs/heads/codex/stewardess-amd64-review
issuer=https://token.actions.githubusercontent.com
cosign verify --certificate-identity "$identity" --certificate-oidc-issuer "$issuer" "$ref" >/dev/null
for kind in spdxjson https://github.com/Djclark079/stewardess/build/v1; do
  cosign verify-attestation --type "$kind" --certificate-identity "$identity" \
    --certificate-oidc-issuer "$issuer" "$ref" >/dev/null
done
docker pull --platform linux/amd64 "$ref"
actual=$(docker image inspect "$ref" --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}')
test "$actual" = "linux/amd64 $revision"
echo "Verified review baseline $revision"
