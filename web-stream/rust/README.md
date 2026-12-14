# web-stream for Rust

An initial Tokio client/server implementation of web-stream over HTTP/1.1,
with plain TCP, TLS, mTLS, text/binary/metadata messages, independent directional
EOF, bounded queues, and explicit connection cleanup. It interoperates with
the sibling C++/Python protocol; it is not an RFC 6455 WebSocket implementation.

This first increment implements HTTP/1.1 only. HTTP/2, connection pooling,
automatic reconnection, compression, and automatic ping keepalive are not
implemented. The package is not published. Aeneas is not used.

## Verified development tools

The reviewed bootstrap currently supports Linux x86_64. It requires system
Python 3.11.8+ and `zstd`; the CI-style verification below also needs Docker.
It installs into `.tools`, without
rustup/elan, global toolchain changes, floating versions, or remote shell scripts.
Read [the supply-chain policy](docs/security.md) before changing dependencies or
tool pins. Tool downloads total approximately 700 MB, mainly the Lean release.

From this directory:

```sh
python3 scripts/test-security.py
python3 scripts/bootstrap.py
python3 scripts/check-dependencies.py --cargo-home .cargo-home --policy-only
image=$(python3 -c 'import json; print(json.load(open("security/toolchains.json"))["build_image"])')
docker pull "$image"
mkdir -p .security-cache/acquire/cargo-home .security-cache/build/cargo-home
sh scripts/container.sh acquire "$PWD" "$PWD/.tools" "$PWD/.security-cache/acquire" cargo fetch --locked
python3 scripts/check-dependencies.py --cargo-home .security-cache/acquire/cargo-home
sh scripts/container.sh acquire "$PWD" "$PWD/.tools" "$PWD/.security-cache/acquire" cargo-deny check advisories sources licenses bans
python3 scripts/check-dependencies.py --cargo-home .security-cache/acquire/cargo-home --online
cp -a .security-cache/acquire/cargo-home/registry .security-cache/build/cargo-home/
sh scripts/container.sh verify "$PWD" "$PWD/.tools" "$PWD/.security-cache/build" sh scripts/check.sh
```

The local sandbox requires unprivileged Linux user/mount/network/PID namespaces
and `ip`, plus the host C compiler. It fails if isolation cannot be established.
For example, after acquisition and inspection:

```sh
sh scripts/sandbox.sh "$PWD" "$PWD/.tools" "$PWD/.security-cache/acquire/cargo-home" "$PWD/.security-cache/build" sh scripts/check.sh
```

CI uses the digest-pinned container commands above. Both allow loopback for
integration tests and keep source/tool installations read-only. No untrusted
build artifacts are restored from a shared CI cache.

`check.sh` checks formatting and Clippy, runs Rust tests, checks the Lean proofs,
and explicitly runs the otherwise-ignored Rust/Lean differential PBT. Bare
`cargo test` does not check Lean. The [code map](CODE_MAP.md) describes verification
boundaries; [API contracts](docs/api.md) describe cancellation and EOF.

## A local echo exchange

After the verification steps, build examples inside the sandbox by replacing
`sh scripts/check.sh` with `cargo build --frozen --examples` in the command above.
In two terminals, run:

```sh
.security-cache/build/target/debug/examples/echo_server 127.0.0.1:8080
.security-cache/build/target/debug/examples/exchange http://127.0.0.1:8080/echo
```

The server prints its bound address. Press Enter in its terminal to request
graceful shutdown. Applications can use `ClientOptions::connect()` and
`ServerOptions::bind()` directly on their own Tokio runtime.

An optional smoke test exercises both directions against an already-built Python
package, including its C++ native core:

```sh
python3 scripts/interop.py \
  --python-package ../python/venv/lib/python3.13/site-packages \
  --binaries "$PWD/.security-cache/build/target/debug/examples"
```

That package is a separate prerequisite; the Rust workflow does not install or
download Python dependencies. Run it in an isolated environment when checking
new dependencies.
