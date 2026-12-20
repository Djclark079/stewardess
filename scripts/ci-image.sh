#!/usr/bin/env bash
# Only the final image crosses jobs. Keep its expected identity outside the archive.
set -euo pipefail
archive=${2:?archive}
revision=${3:?revision}
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
ref=stewardess:local

verify() {
  local metadata
  metadata=$(docker image inspect "$ref" --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Id}}')
  [[ "$metadata" == "linux/amd64 $revision $id" ]] || {
    echo "Unexpected platform, revision or image ID" >&2
    exit 1
  }
}

case "$1" in
  export)
    id=$(docker image inspect "$ref" --format '{{.Id}}')
    [[ "$id" =~ ^sha256:[0-9a-f]{64}$ ]]
    verify
    docker image save "$ref" | zstd -T0 -3 -o "$archive"
    checksum=$(sha256sum "$archive")
    echo "checksum=${checksum%% *}"
    echo "image_id=$id"
    ;;
  import)
    checksum=${4:?checksum}
    id=${5:?image ID}
    runtime=${6:?fingerprint}
    target=${7:?target}
    [[ "$checksum" =~ ^[0-9a-f]{64}$ && "$id" =~ ^sha256:[0-9a-f]{64}$ && "$runtime" =~ ^[0-9a-f]{64}$ ]]
    echo "$checksum  $archive" | sha256sum --check -
    zstd -dc "$archive" | docker image load
    verify
    actual=$(sh tests/docker/runtime-fingerprint.sh "$id")
    [[ "$actual" == "$runtime" ]] || { echo "Runtime fingerprint changed" >&2; exit 1; }
    docker tag "$id" "$target"
    ;;
  *) exit 2 ;;
esac
