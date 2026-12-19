#!/bin/sh
set -eu
ref=ghcr.io/djclark079/stewardess@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
rev=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
branch=codex/stewardess-amd64-review
cosign() {
  case "$*" in
    *"--certificate-identity https://github.com/Djclark079/stewardess/.github/workflows/ci.yml@refs/heads/$branch --certificate-oidc-issuer https://token.actions.githubusercontent.com $ref") ;;
    *) exit 2 ;;
  esac
  case "$*" in
    "verify "*) step=signature ;;
    "verify-attestation --type spdxjson "*) step=inventory ;;
    "verify-attestation --type https://github.com/Djclark079/stewardess/build/v1 "*) step=build ;;
    *) exit 2 ;;
  esac
  test "$failure" != "$step" || exit 1
  if [ "$step" = build ]; then
    python3 - "$failure" <<'PY'
import base64, json, sys
failure = sys.argv[1]
record = dict(revision="b"*40, platform="linux/amd64", spdxSha256="c"*64,
              workflow="Djclark079/stewardess/.github/workflows/ci.yml@refs/heads/codex/stewardess-amd64-review",
              run="https://github.com/Djclark079/stewardess/actions/runs/123")
if failure == "main":
    record["workflow"] = record["workflow"].split("@")[0] + "@refs/heads/main"
    record["channel"] = "preview"
statement = dict(predicate=record, predicateType="https://github.com/Djclark079/stewardess/build/v1",
                 subject=[dict(digest=dict(sha256="a"*64))])
def emit():
    print(json.dumps(dict(payload=base64.b64encode(json.dumps(statement).encode()).decode())))
if failure == "empty":
    sys.exit()
if failure == "conflict":
    emit()
    failure = "revision"
if failure in record:
    record[failure] = "invalid"
if failure == "subject":
    statement["subject"][0]["digest"]["sha256"] = "b"*64
if failure == "type":
    statement["predicateType"] = "unknown"
emit()
PY
  fi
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
for failure in signature inventory build pull empty revision platform workflow run spdxSha256 subject type conflict; do
  reject "$ref" "$rev"
done
failure=none
check "$ref" "$rev"
branch=main
failure=main
check "$ref" "$rev" preview
reject "$ref" "$rev" stable
reject "$ref" "$rev" invalid
branch=codex/stewardess-amd64-review
failure=none
reject "$ref" "short"
reject "$ref:tag" "$rev"
metadata="linux/arm64 $rev"
reject "$ref" "$rev"
metadata="linux/amd64 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
reject "$ref" "$rev"
echo "Rejected invalid review inputs and failed verification steps"
