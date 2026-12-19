#!/bin/sh
set -eu
ref=ghcr.io/djclark079/stewardess@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
rev=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
cosign() {
  case "$*" in
    *"--certificate-identity https://github.com/Djclark079/stewardess/.github/workflows/ci.yml@refs/heads/codex/stewardess-amd64-review --certificate-oidc-issuer https://token.actions.githubusercontent.com $ref") ;;
    *) exit 2 ;;
  esac
  case "$*" in
    "verify "*) step=signature ;;
    "verify-attestation --type spdxjson "*) step=inventory ;;
    "verify-attestation --type https://github.com/Djclark079/stewardess/build/v1 "*) step=build ;;
    *) exit 2 ;;
  esac
  test "$failure" != "$step" || exit 1
}
docker() {
  case "$*" in
    "pull --platform linux/amd64 $ref") test "$failure" != pull || exit 1 ;;
    "image inspect $ref "*) echo "$metadata" ;;
    *) exit 2 ;;
  esac
}
check() ( . scripts/verify-review.sh )
reject() {
  set +e
  check "$@"
  status=$?
  set -e
  test "$status" -ne 0
}
metadata="linux/amd64 $rev"
for failure in signature inventory build pull; do
  reject "$ref" "$rev"
done
failure=none
check "$ref" "$rev"
reject "$ref" "short"
reject "$ref:tag" "$rev"
metadata="linux/arm64 $rev"
reject "$ref" "$rev"
metadata="linux/amd64 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
reject "$ref" "$rev"
echo "Rejected invalid review inputs and failed verification steps"
