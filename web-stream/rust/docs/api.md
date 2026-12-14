# Initial Rust API contracts

## Opening and serving

`ClientOptions::connect(uri).await` accepts `webstream://` / `http://` for TCP
and `webstreams://` / `https://` for TLS. It rejects fragments, userinfo,
unsupported schemes, protocol-managed additional headers, and invalid limits.
Path/query and duplicate request header order are preserved. HTTP/1.1 requires
POST/200, exactly one `Content-Type: application/web-stream`, and exactly one
`Transfer-Encoding: chunked`. No upgrade, content encoding, content length,
extension negotiation, or connection reuse is supported by this profile.

Limits and additional headers are validated before networking. `open_timeout`
includes native CA loading, DNS, TCP, TLS, and opening HTTP headers; it is cleared
by leaving the opening operation and does not become an idle timeout. On failure
or cancellation socket owners are dropped. A blocking platform-root loader can
finish after its awaiting future has been cancelled; no socket is opened before
that loader completes.

`ServerOptions::bind(address).await` creates a listener; `Server::run(handler)`
owns the accept loop, pending handshakes, handlers, and shutdown. It requires an
existing Tokio runtime. The connection cap includes pending handshakes. A full
listener cap rejects new TCP connections. Invalid HTTP requests are rejected;
opening deadlines bound idle/slow handshakes. `on_error` receives per-connection
and handler errors; callers that need diagnostics should configure it.

`ServerHandle::shutdown()` only requests shutdown, so a handler can call it
without joining itself. The outer owner awaits `run()` to finish. Shutdown stops
accepting, closes active connections, allows handlers `shutdown_timeout`, aborts
remaining handler tasks, and joins connection cleanup. Each connection has its
own `close_timeout`; the handler grace period is not a total shutdown deadline.
Dropping the `run()` future starts aborting its handlers through `JoinSet` and
connection guards, but does not synchronously await cleanup. Use the handle and
await the owner for orderly shutdown. Non-yielding handler code cannot be forcibly
preempted by Tokio and can prevent progress.

## Messages, flow control, and completion

`Message::{Text(String), Binary(Bytes), Metadata(Bytes)}` preserves message type.
Incoming text is validated as UTF-8 after reassembly. Metadata is opaque bytes.
Continuation frames and interleaved ping/pong are supported; close opcode 8 is
ignored and never substitutes for HTTP EOF. Compression, masking, reserved bits,
unknown opcodes, and invalid fragment sequences are rejected.

`send().await` flushes one complete frame to the local TCP/TLS transport.
This is stronger than queue admission, but still does not acknowledge peer
receipt or application processing. Sends remain serialized in the driver when
their callers are cancelled. A separate `drain()` is not currently exposed
because each successful send already flushes. `split()` allows one sending task
and one receiving task; each half requires mutable access for its operations.

Defaults are 1 MiB per message, 4 MiB receive/write budgets, and 64 queue slots.
The maximum message plus 128 bytes must fit both byte budgets. Send frames
charge encoded size plus 64 bytes. The receive loop reserves a maximum-message
slot before reassembly and shrinks it to payload plus 64 bytes for delivery;
credit is returned when `recv()` takes the message or the queued object drops.
Empty messages also consume credit and a queue slot.

These budgets bound explicitly tracked data, not RSS: allow an additional bounded
16 KiB transport input batch, codec header space, buffered socket/TLS state, and
caller-owned data. The incremental codec rejects input buffering beyond its
message limit plus a transport batch and header allowance. Applications invoking
the codec directly must split input into bounded batches too.

Pongs use a separate eight-entry queue. An excess of pending control responses
is a resource failure rather than an unbounded allocation or a read-loop wait
on a blocked writer. Pings after local EOF do not produce writes.

## EOF, cancellation, and ownership

`recv().await` returns `Ok(Some(message))`, `Ok(None)` on clean EOF, or `Err` on
failure. Complete buffered messages precede the first terminal result; that
result remains stable across subsequent receives and local cleanup.

`write_eof().await` prevents new sends, flushes earlier accepted sends and the
HTTP terminal chunk, and leaves receiving available. Clean inbound EOF leaves
sending available. Both directional EOFs complete the transport naturally.
Repeated EOF requests share the same result.

`ConnectionControl::close().await` starts shared cleanup, flushes EOF within
`close_timeout`, and releases transport resources. Once started, cleanup continues
even if its caller is cancelled. A timeout/error is returned after resource
release. `abort().await` abandons output and awaits release; receiving then
reports `Aborted` unless an earlier terminal reason was already recorded.
`wait_closed()` observes release and does not initiate it. `Connection::close()`
is a convenience wrapper around its control handle.

A waiting receive is cancel-safe. A send cancelled before queue admission is
not sent. After admission, the driver owns the frame and may finish sending it;
a timeout cannot establish peer receipt. Dropping all public halves/control
handles requests abort. Dropping one half alone does not promise graceful EOF.
Dropping a receive half eventually aborts when delivery discovers it is gone.
Keep the runtime running while awaiting explicit cleanup.

## TLS

`tls::client_config(Trust, optional_identity)` and
`tls::server_config(identity, optional_client_trust)` accept in-memory PEM data.
Clients default to platform roots when connecting with TLS and no explicit
config. Explicit roots replace platform roots; empty/unusable trust fails.
Rustls verifies certificate chains and URI host identity, including IP SANs.
DNS names use SNI. Supplying client trust to the server enables required mTLS;
without it normal server-authenticated TLS is used.

The supplied builders configure ALPN `http/1.1`. Custom Rustls configurations
remain caller-owned policy; this API does not offer an insecure verification
toggle. The initial pinned ring provider supports conventional TLS algorithms
and makes no post-quantum claim; its selection is explicit rather than implicit
feature-driven provider installation.
