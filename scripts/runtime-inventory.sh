#!/bin/sh
set -eu
image=${1:?image}
dir=${2:?output directory}
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /home/nextjs:rw,nosuid,nodev,noexec,uid=1001,gid=1001,mode=0700,size=16m \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m --entrypoint node -i "$image" --input-type=module \
  < scripts/runtime-inventory.mjs > "$dir/runtime.json"
python3 scripts/check-inventory.py "$dir/packages.json" "$dir/runtime.json"
