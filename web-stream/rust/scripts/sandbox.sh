#!/bin/sh
# Linux user/mount/network/PID namespaces; no Docker socket or credentials.
set -eu
if [ "$#" -lt 4 ]; then
  echo 'usage: sandbox.sh SOURCE TOOLS CARGO_HOME OUTPUT [COMMAND...]' >&2
  exit 2
fi
source_dir=$(realpath "$1")
tools_dir=$(realpath "$2")
cargo_cache=$(realpath "$3")
output_dir=$(realpath "$4")
shift 4
mkdir -p "$output_dir/cargo-home"
cp -a "$cargo_cache/registry" "$output_dir/cargo-home/"
sandbox_root=$(mktemp -d)
trap 'rmdir "$sandbox_root"' EXIT
# Arguments are positional; never interpolate paths or commands into shell code.
env -i PATH=/usr/bin:/usr/sbin:/bin:/sbin unshare --user --map-root-user --mount --net --pid --fork \
  /bin/sh -eu -c '
    root=$1; source=$2; tools=$3; output=$4; shift 4
    mount --make-rprivate /
    ip link set lo up
    mount -t tmpfs -o nosuid,nodev tmpfs "$root"
    mkdir -p "$root/usr" "$root/tools" "$root/src" "$root/build" \
      "$root/tmp" "$root/proc" "$root/dev" "$root/etc"
    printf "127.0.0.1 localhost\n::1 localhost\n" > "$root/etc/hosts"
    printf "nameserver 127.0.0.1\n" > "$root/etc/resolv.conf"
    for pair in "usr:/usr" "tools:$tools" "src:$source"; do
      destination=${pair%%:*}; original=${pair#*:}
      mount --bind "$original" "$root/$destination"
      mount -o remount,bind,ro,nosuid,nodev "$root/$destination"
    done
    mount --bind "$output" "$root/build"
    ln -s usr/bin "$root/bin"
    ln -s usr/sbin "$root/sbin"
    ln -s usr/lib "$root/lib"
    ln -s usr/lib64 "$root/lib64"
    for device in null zero random urandom; do
      touch "$root/dev/$device"
      mount --bind "/dev/$device" "$root/dev/$device"
    done
    mount -t proc -o nosuid,nodev,noexec proc "$root/proc"
    cd "$root"
    # pivot_root also removes the old root from the namespace. chroot alone
    # would leave host mounts visible through /proc/self/mountinfo.
    mkdir oldroot
    pivot_root . oldroot
    cd /
    umount -l /oldroot
    rmdir /oldroot
    cd /src
    exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs \
      env -i PATH=/tools/rust/bin:/tools/lean/bin:/tools/cargo-deny:/usr/bin:/bin \
      CARGO_HOME=/build/cargo-home CARGO_TARGET_DIR=/build/target \
      CC=gcc RUSTFLAGS="-C linker=gcc" LAKE_BUILD_DIR=/build/lean "$@"
  ' sandbox "$sandbox_root" "$source_dir" "$tools_dir" "$output_dir" "$@"
