#!/bin/sh
# MODE: acquire (network available, no credentials), or verify (loopback only).
set -eu
if [ "$#" -lt 5 ]; then
  echo 'usage: container.sh MODE SOURCE TOOLS OUTPUT COMMAND...' >&2
  exit 2
fi
mode=$1
source_dir=$(realpath "$2")
tools_dir=$(realpath "$3")
output_dir=$(realpath "$4")
shift 4
case "$mode" in
  acquire) network=bridge ;;
  verify) network=none ;;
  *) echo 'unknown container mode' >&2; exit 2 ;;
esac
image=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["build_image"])' "$source_dir/security/toolchains.json")
exec docker run --rm --network "$network" --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --pids-limit 512 --memory 6g --cpus 2 \
  --tmpfs /tmp:rw,nosuid,nodev,size=1g \
  --mount "type=bind,src=$source_dir,dst=/src,readonly" \
  --mount "type=bind,src=$tools_dir,dst=/tools,readonly" \
  --mount "type=bind,src=$output_dir,dst=/build" \
  --workdir /src "$image" \
  /usr/bin/env -i PATH=/tools/rust/bin:/tools/lean/bin:/tools/cargo-deny:/usr/bin:/bin \
    CARGO_HOME=/build/cargo-home CARGO_TARGET_DIR=/build/target \
    CC=gcc RUSTFLAGS='-C linker=gcc' "$@"
