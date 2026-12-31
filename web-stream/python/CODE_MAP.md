# web-stream Python Code Map

This map describes the Python API and its native runtime.
See the [README](README.md) for installation and quick start, the
[asyncio API](docs/asyncio-api.md) and [ASGI guide](docs/asgi.md) for public
contracts and limits, and the [development guide](docs/development.md) for
build/test commands;
see the [C++ code map](../cpp/CODE_MAP.md) for framing and transport internals.

## Architecture and Thread Boundaries

The asyncio API defaults to HTTP/1.1 plain/TLS and supports explicit plaintext
HTTP/2 (`http_version="2"`, h2c prior knowledge). HTTP/2 TLS remains unexposed.
TLS listeners default to normal TLS and accept `require_client_cert=True`
for mTLS. For TLS clients without an explicit CA file, `client._default_trust`
loads Python's platform roots off-loop, within the opening deadline and before
Runtime acquisition. DER roots and hashed CA paths cross the command queue as
native data, not Python objects; explicit CA files bypass default trust loading.

```text
asyncio thread
  client.connect() / WebStreamServer.start() / Connection writes
    -> Runtime._request() -> native command queue
  Connection recv + WebStreamServer handler tasks

libevent worker (one per Runtime)
  NativeRuntime::Wake() -> client/listener setup or stream operations
    -> PlainClient/TlsClient/H2Client, PlainServer/TlsServer/H2Server
    -> BufferedWebStream controls over BufferEventWebStream or NGHTTP2WebStream
  NativeRuntime::Emit() -> acquire GIL -> Python delivery callback

asyncio thread
  loop.call_soon_threadsafe() -> Runtime._dispatch()
    -> resolve operation Future, deliver Message, or accept connection
```

Native networking state belongs to the libevent worker. Python connection state,
Futures, connection registries, and handler tasks belong to the owning asyncio
loop. The GIL is released during native `run()` and acquired for event delivery;
waiting for a send result suspends its coroutine rather than the asyncio thread.

The h2c client opens one HTTP/2 stream per TCP connection. h2c owners disable
automatic WINDOW_UPDATE and return credit as wslay consumes DATA. Receive pause
stops message parsing while control frames continue; deferred notifications
resume parsing and report socket drain. Native streams remain alive through
END_STREAM output drain. The Runtime keeps a separate native pointer for cleanup
after transport failure, when the pointer permitting operations is already null.

## Files and Responsibilities

| File | Main symbols and responsibility |
| --- | --- |
| [web_stream/__init__.py](web_stream/__init__.py) | Public exports: connection/client/server APIs, `Runtime`, `Limits`, `Message`, errors, opcodes, and FastAPI helpers. |
| [web_stream/runtime.py](web_stream/runtime.py) | `Runtime` owns the worker and native runtime, allocates identifiers, tracks objects/Futures, and dispatches native events. `Limits` validates byte budgets; `resolve_limits` normalizes all configuration into `_FlowLimits`. `WebStreamError` carries stage/detail; `finish_cleanup` protects cleanup against repeated cancellation. |
| [web_stream/exceptions.py](web_stream/exceptions.py) | Public normal/failure termination errors, native stage/detail errors, and receive concurrency errors. |
| [web_stream/connection.py](web_stream/connection.py) | Shared `Connection` behavior: send serialization, receive credit return, persistent terminal notifications, opcode-preserving `Message`, text/bytes convenience methods, EOF/drain/close/abort, and native release. |
| [web_stream/client.py](web_stream/client.py) | `WebStreamConnection` acquires a Runtime and opens a native client under an optional deadline. `connect()` validates/snapshots `additional_headers` before networking and supports awaiting, async context management, and retry iteration; failed/cancelled entry aborts and releases the client. |
| [web_stream/server.py](web_stream/server.py) | `WebStreamServer` manages the listener, accepted connections, handler tasks, exception reporting, and shutdown. `WebStreamServerConnection` uses the common connection behavior. Custom connection classes receive `(runtime, identifier, path, *, limits, close_timeout)`. |
| [web_stream/fastapi.py](web_stream/fastapi.py) | `mount_web_stream` exposes FastAPI WebSocket routes through `ASGIWebSocketAdapter`, composing the app's lifespan to share state and order listener startup/handler shutdown. `WebStreamRouter` and `WebStreamSession` remain legacy standalone helpers. |
| [web_stream/asgi.py](web_stream/asgi.py) | Experimental `ASGIWebSocketAdapter` invokes an ASGI 3 app with WebSocket scopes over established streams. Maps text/binary and termination, validates event ordering, closes on app exit, and leaves lifespan to the host. Transport compatibility limits are documented in the [ASGI guide](docs/asgi.md). |
| [src/runtime.cc](src/runtime.cc) | `NativeRuntime`, exposed privately as `_Runtime` and `_Limits`. Owns the event base, command queue, native clients/listeners, stream state, flow-control accounting, operation progression, and event emission. `BindRuntime` registers it. |
| [src/web_stream_ext.cc](src/web_stream_ext.cc) | Module initialization: enables libevent threading support and calls `BindRuntime` to register the private Runtime bindings. |

### Native Operation and Event Routing

In `src/runtime.cc`, `Post` queues commands under a mutex and releases it
before waking the base. `Stop` uses the same mutex to reject further commands
and queue the loop break after all accepted commands. `Wake` swaps out the
queue under the mutex and runs the commands in order after releasing it.
The Python call keeps the runtime and its wake event alive through notification,
even if the worker has already exited.

`State` records a borrowed stream
pointer, client ownership where applicable, receive credit, EOF, and pending
operations. `Listener` owns a C++ server. Server streams remain owned by that
server, not by `State`.

The queue is also a memory-safety boundary: send (text, binary, and metadata),
EOF, receive-credit updates, and release must execute on the worker together
with receive callbacks and transport destruction. Calling a borrowed stream
directly from the asyncio thread would race its wslay context and lifetime;
libevent threading initialization or `BEV_OPT_THREADSAFE` alone cannot protect
those objects. Commands capture identifiers and owned data, and resolve stream
pointers only when the worker executes them.

`Attach` installs callbacks on `BufferEventWebStream`. `Progress` handles queued
send/drain/EOF operations and resumes from `SetOnWritable` notifications.
`Consume` returns receive credit. `Release`, `RemoveListener`, and `Shutdown`
invalidate/release state and complete or fail outstanding operations.

Events cross through `Emit` into `Runtime._dispatch`:

| Event | asyncio-side destination |
| --- | --- |
| `started`, `stopped` | Worker lifecycle Futures and failure of remaining requests/objects. |
| `result` | Operation Future, with errors converted to `WebStreamError`. |
| `open` | Existing client path update, or `WebStreamServer._accept` for an accepted stream. |
| `message` | `Connection._feed_message`, preserving opcode and bytes. |
| `terminal` | Persistent inbound EOF/error via `Connection._terminate_recv`. Clean inbound EOF leaves outbound sending available. |
| `destroyed` | `Connection._mark_transport_closed` completes the transport teardown notification used by `wait_closed`. |
| `listener_error` | Server error reporting and shutdown of the affected listener. |

## Ownership, Flow Control, and Shutdown

### Connection lifecycle state

Receive termination, outbound EOF, and native teardown are independent.

| State | Meaning |
| --- | --- |
| `_recv_terminal` | The first receive termination reason, or `None` while messages can still arrive. Buffered messages precede that reason. Clean inbound EOF leaves sending available. |
| `_send_eof_started` / `_send_eof_task` | Outbound EOF has started under the send lock. The task tracks its flush. This does not terminate receiving or complete transport teardown. |
| `_transport_failed` | Native operations cannot continue because the transport or Runtime failed. This can follow an earlier clean receive EOF without replacing its reason. |
| `_transport_closed` | Future completed by native destruction, Runtime shutdown, or connection release. `wait_closed()` observes this independently of receive termination. |
| `_closing` / `_close_task` | Explicit close or abort has started. For graceful close, the task owns the EOF attempt and cleanup. |
| `_released` / `_release_task` | Release has started, preventing further native operations. The task tracks cleanup completion. |

`_terminate_recv` only records the first receive reason and queues its terminal
notification. `_mark_transport_closed` only completes the teardown Future. The
owning asyncio loop manages these fields. Native operations still execute
through the worker's command queue.

### Flow control and resource ownership

- `resolve_limits` converts both the public `Limits` input and individual
  `max_size`/`max_queue`/`write_limit` arguments into one immutable `_FlowLimits`
  representation. It records incoming and outgoing size limits separately,
  receive byte/message budgets, and explicit high/low watermarks. Native state
  receives these values directly and does not select a configuration mode.
  `Limits` retains its outgoing size cap, receive resume point at half the byte
  budget, and send completion point at a quarter of the write budget (equal
  high/low watermarks). Individual arguments retain their incoming-only size
  cap, message-count receive budget, and configurable write high/low watermarks.
  Drain and EOF operations always wait for zero native output.
- An explicit `Runtime` can serve multiple clients/listeners and stays alive until
  closed. `acquire_runtime` / `release_runtime` share a default Runtime per asyncio
  loop and stop/join it when its last client/listener owner releases it.
  `thread_factory` controls worker construction. Runtime/connection operations
  must be called from their owning asyncio loop.
- Native receive credit is charged before Python event delivery, including a
  per-message cost for empty messages. `recv_message` returns credit when the
  application takes a message. Native reads pause/resume using
  `BufferEventWebStream::SetReadEnabled`; the parser's current batch may cross
  the watermark. Limits are buffer budgets, not exact process memory bounds.
- `Connection._write_lock` serializes sends. An uncontended send runs in the
  caller's task and shields the Future returned by `Runtime._request`. If an
  earlier write is pending, a task queues the send behind scheduled writes,
  including drain and EOF. Cancellation while waiting for the lock drops the
  send. After submission, a cancelled sender hands lock release and error
  handling to the Future's completion callback. Native output watermarks
  control send completion. Drain and outbound EOF wait for zero buffered output.
- `write_eof` closes the outbound direction; inbound EOF ends `recv` while still
  allowing a final outbound response. `close` flushes EOF with a timeout, then
  releases native state. `abort` skips flushing. Buffered messages remain readable
  before the first terminal error, including after native release.
- Server shutdown stops accepting, closes connections, waits for handlers, then
  cancels and joins remaining handlers after the grace period. Cancellation must
  be cooperative. A handler closing its own server/Runtime is excluded from that
  shutdown's task join to avoid waiting for itself.
- `Runtime.close` cleans up registered objects before stopping/joining its worker.
  Every handler calling it registers with its server, including calls made
  during shutdown. Server joins wake when a handler becomes a shutdown caller,
  avoiding circular waits while still joining unrelated handlers.
  A weak finalizer stops an unreferenced Runtime; `_shutdown_workers` is the
  interpreter-exit fallback and does not run application handler cleanup.
- The native Runtime binding defines GC traverse/clear slots for its
  event-delivery callback. Clearing it also requests native worker shutdown.

The C++ core still combines DNS/TCP/TLS/handshake failures into a connect failure,
and framing/transport failures into a stream failure. Error translation lives in
`runtime.py`; finer causes require changes to the C++ error callbacks.

## Tests and Build Entry Points

| Tests | Coverage |
| --- | --- |
| [test_asyncio_api.py](tests/core/test_asyncio_api.py) | Awaitable connections, retry and cancellation, strict message types and iterable parts, timeout cleanup, flow-control arguments, IPv6, ephemeral server ports, and scheduled/awaited shutdown. |
| [test_asgi.py](tests/asgi/test_asgi.py) | ASGI event/state/cleanup contracts, closing during blocked/queued sends, and native backpressure/close-timeout integration, without FastAPI dependencies. |
| [test_integration.py](tests/fastapi/test_integration.py) | FastAPI/Starlette routing, dependencies, middleware, and externally managed lifespan. |
| [test_fastapi_mount.py](tests/fastapi/test_fastapi_mount.py) | FastAPI mounting via the ASGI lifespan protocol, routing/dependencies/middleware, state, startup failure/cancellation, multiple listeners, and ordered shutdown. |
| [test_runtime.py](tests/core/test_runtime.py) | Shared/default Runtime ownership, custom worker factory, asyncio progress during native waits, receive/send backpressure, message types, half-close, size limits, cancellation, self-shutdown, GC, and interpreter exit. |
| [test_send_cancellation.py](tests/core/test_send_cancellation.py) | Send task creation, ordering with EOF, cancellation before and after submission, and late native errors. |
| [test_native_threading.py](tests/core/test_native_threading.py) | Command ordering across worker shutdown, worker confinement during receive callbacks, and bidirectional plain/TLS traffic with backpressure and clean EOF across separate workers. |
| [test_connect_cancellation.py](tests/core/test_connect_cancellation.py), [test_recv_termination.py](tests/core/test_recv_termination.py) | Failed/cancelled connect cleanup, repeated cancellation, late notifications, buffered messages, receive exclusion, and persistent termination errors. |
| [test_python_server.py](tests/core/test_python_server.py), [test_server_close.py](tests/core/test_server_close.py) | Server echo/routing, waiting-handler shutdown, clean protocol EOF, and cleanup failure reporting. |
| [test_e2e.py](tests/core/test_e2e.py), [test_idle_connection.py](tests/core/test_idle_connection.py), [test_tls_identity.py](tests/core/test_tls_identity.py) | Plain/TLS integration, idle survival, certificate identity/chain verification, and SNI. |
| [test_prerequisites.py](tests/core/test_prerequisites.py) | Missing extensions, echo servers, OpenSSL, and selected FastAPI dependencies cause failure rather than skips. |

[test_client.py](tests/core/test_client.py) is a manually run client example, not a
unittest test case. Core EOF, read-resume, and oversized-frame tests live in
[`../cpp/src/buffer_event_web_stream_test.cc`](../cpp/src/buffer_event_web_stream_test.cc).

[`pyproject.toml`](pyproject.toml) declares Python 3.9+ and the scikit-build-core /
nanobind build. [`CMakeLists.txt`](CMakeLists.txt) compiles both binding sources into
`web_stream_ext`, links the sibling C++ library and libevent threading support,
and obtains public headers through the C++ target's usage requirements. The
extension installs into `web_stream` in the `python` component; scikit-build-core
installs only this component, excluding third-party headers, tools, and static
libraries from wheels. Both CMake projects require CMake 3.24+. Standalone builds enable
`WEB_STREAM_PYTHON_BUILD_TESTS` and provide `check-python` for all suites plus
`check-python-core`, `check-python-asgi`, and `check-python-fastapi` for explicit
selection. The core/all targets build both HTTP/1 echo servers; ASGI/FastAPI only
need the extension. `tests/run_tests.py` loads the chosen extension alongside
current Python sources and passes executable paths to the core suite. CTest
registers the three suites separately with matching labels. Required artifacts
and selected dependencies are never skipped. Package builds disable test
prerequisites by default; unrelated C++ examples/tests remain disabled.
