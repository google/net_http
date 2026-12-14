#!/bin/sh
# Fail before compilation if the runner did not establish the intended boundary.
set -eu
isolation_caps=missing
isolation_nnp=missing
while read -r isolation_key isolation_value isolation_rest; do
  case "$isolation_key" in
    CapEff:) isolation_caps=$isolation_value ;;
    NoNewPrivs:) isolation_nnp=$isolation_value ;;
  esac
done < /proc/self/status
if [ "$isolation_caps" != 0000000000000000 ] || [ "$isolation_nnp" != 1 ]; then
  echo 'effective capabilities or privilege escalation remain enabled' >&2
  exit 1
fi
for isolation_file in /src/Cargo.toml /tools/rust/bin/rustc; do
  if ( : >> "$isolation_file" ) 2>/dev/null; then
    echo "expected a read-only mount: $isolation_file" >&2
    exit 1
  fi
done
if [ -e /var/run/docker.sock ] || [ -n "${SSH_AUTH_SOCK+x}" ] || \
   [ -n "${GH_TOKEN+x}" ] || [ -n "${GITHUB_TOKEN+x}" ] || \
   [ -n "${AWS_ACCESS_KEY_ID+x}" ]; then
  echo 'credential/socket exposure in verification environment' >&2
  exit 1
fi
# An isolated verification namespace must not have an external IPv4 route.
while read -r isolation_interface isolation_rest; do
  case "$isolation_interface" in
    Iface|lo) ;;
    *) echo 'external network interface route in verification environment' >&2; exit 1 ;;
  esac
done < /proc/net/route
echo 'Verification isolation: no capabilities, no new privileges, read-only inputs, loopback only'
