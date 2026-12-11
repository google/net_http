# web-stream C++ Implementation

This directory contains a C++ implementation of the **web-stream** protocol (defined in the [web-stream Protocol Specification](https://datatracker.ietf.org/doc/html/draft-yoshino-wish)), built with `libevent`, `nghttp2`, and `wslay`, including support for TLS and mTLS.

## Directory Overview

- [`src/`](src/): Core library providing transport-agnostic `web-stream` abstractions, framing engines (`BufferEventWebStream`, `NGHTTP2WebStream`), HTTP/1.1 handshakes, TLS utilities, and client/server modules for HTTP/1.1 and HTTP/2.
- [`examples/`](examples/): Example echo servers and clients for HTTP/1.1 and HTTP/2 (plain text and TLS/mTLS).
- [`benchmark/`](benchmark/): Benchmark clients and automation scripts for high-throughput and QPS stress testing.
- [`certs/`](certs/): Pre-generated CA, server, and client certificates for TLS and mTLS testing.
- [`deployments/`](deployments/): Kubernetes manifests for echo server and benchmarking deployments.
- [`patches/`](patches/): Patches for third-party dependencies (e.g. `wslay`).
- [`scripts/`](scripts/): Automation scripts for building and pushing Docker images.

For a comprehensive file-by-file reference and architectural code map, see [CODE_MAP.md](CODE_MAP.md).


## Building

CMake 3.24 or newer is required; CMake 4 is supported.

To build the C++ targets (libraries, examples, benchmarks, and tests) using Clang and Ninja:

```bash
# Configure and build using Ninja and Clang
cmake \
  -B build \
  -G Ninja \
  -DCMAKE_C_COMPILER=clang \
  -DCMAKE_CXX_COMPILER=clang++ \
  -DCMAKE_BUILD_TYPE=Debug && \
  cmake --build build -- -j$(nproc)
```

To run unit tests after a standard build:

```bash
ctest --test-dir build --output-on-failure
```

When this directory is the top-level project, `WEB_STREAM_BUILD_TESTS`,
`WEB_STREAM_BUILD_BENCHMARKS`, and `WEB_STREAM_BUILD_EXAMPLES` default to `ON`. They default
to `OFF` when embedded with `add_subdirectory`. Override them explicitly as
needed. `WEB_STREAM_BUILD_ECHO_SERVERS=ON` builds just the HTTP/1 plain/TLS echo
servers even when the other examples are disabled.

An embedding project can link `web_stream::web_stream` to obtain public headers,
the C++17 requirement, and transitive link dependencies:

```cmake
add_subdirectory(path/to/web-stream/cpp web_stream_build)
target_link_libraries(my_app PRIVATE web_stream::web_stream)
```

TLS servers default to normal TLS, supplying the server certificate/key. Call
`TlsServer::SetRequireClientCertificate(true)` or
`H2TlsServer::SetRequireClientCertificate(true)` before `Init()` to enable mTLS,
including when migrating a listener that previously required client certificates.
The TLS echo-server examples expose `--require_client_cert=true` for this mode.
Clients always verify the server's chain
and SAN. An empty client CA file selects native default CA paths (including
`SSL_CERT_FILE`/`SSL_CERT_DIR`); a supplied CA file replaces default trust.
The Python integration supplies Python's platform roots and hashed CA paths
instead of relying on BoringSSL's compiled-in default paths.

Third-party options are scoped to dependency setup. Settings such as
`BUILD_SHARED_LIBS`, `BUILD_TESTING`, and the parent's C++ standard are preserved.
The embedding regression fixture builds a shared consumer with no manual
include paths and verifies that parent settings survive:

```bash
cmake -S tests/cmake/consumer -B build/consumer
cmake --build build/consumer --parallel 4
ctest --test-dir build/consumer --output-on-failure
```

# Development Conventions

## Coding style

We basically follow [Google C++ style guide](https://google.github.io/styleguide/cppguide.html).

## Testing and Memory Leak Detection (ASan / LSan)

To verify correctness and detect memory leaks (such as orphaned session objects on failed connection handshakes), run unit tests with **AddressSanitizer (ASan)** and **LeakSanitizer (LSan)** enabled.

### 1. Building with ASan / LSan

Pass `-fsanitize=address` to compiler and linker flags during CMake configuration:

```bash
# Configure build with ASan / LSan instrumentation
cmake -B build_asan -S . \
  -G Ninja \
  -DCMAKE_C_COMPILER=clang \
  -DCMAKE_CXX_COMPILER=clang++ \
  -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_CXX_FLAGS="-fsanitize=address -g" \
  -DCMAKE_C_FLAGS="-fsanitize=address -g" \
  -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=address"

# Build test targets
cmake --build build_asan
```

### 2. Running Tests with Leak Monitoring

Run `ctest` against the ASan-instrumented build directory:

```bash
# Run all tests with leak detection enabled
ctest --test-dir build_asan --output-on-failure

# Run a specific test (e.g., h2_server_test)
ctest --test-dir build_asan -R h2_server_test --output-on-failure
```

If a memory leak or invalid memory access occurs during test execution, LeakSanitizer/AddressSanitizer will print a detailed stack trace and cause the test to fail.
