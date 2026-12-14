# Rust implementation and verification boundaries

| Location | Responsibility |
| --- | --- |
| `src/lib.rs` | Public message, error, header, and limit types; exports. |
| `src/codec.rs` | Incremental transport-independent frame/message decoder and encoder. |
| `src/model.rs` | Pure lifecycle/accounting transitions and effects, used by the driver. |
| `src/connection.rs` | Async read/write driver, bounded queues, credit ownership, persistent receive result, shared cleanup. |
| `src/http1.rs` | Bounded opening headers using httparse, HTTP/1.1 chunk bodies, explicit write/flush. |
| `src/transport.rs` | Owned TCP/TLS stream split into independent read/write halves. |
| `src/client.rs` | URI/options validation, opening deadline, TCP/TLS/HTTP opening. |
| `src/server.rs` | Listener, handshake cap, handler ownership, shutdown and transport joining. |
| `src/tls.rs` | Explicit Rustls provider, roots, identities, TLS/mTLS configurations. |
| `tests/properties.rs` | Codec batch invariance, fragmentation/control interleaving, invalid inputs, lifecycle traces. |
| `tests/client_server.rs` | Actual TCP/TLS/mTLS, headers, directional EOF, opening and receiving cancellation. |
| `src/connection.rs` tests | Deterministic bounded I/O for cancelled submitted sends, flush timeout, sticky errors. |
| `verification/Lifecycle.lean` | Abstract lifecycle/accounting model and kernel-checked proofs. |
| `verification/Trace.lean`, `tests/lean_model.rs` | Executable Lean reference and differential PBT against Rust transitions. |
| `scripts/` and `security/` | Tool bootstrap, dependency gate, isolation, verification runner, optional interop. |

## Ownership and cancellation

The root connection task owns both I/O futures. Public controls/halves retain an
owner guard; dropping its last reference requests abort. Internal tasks retain
state but not public owner guards, so they do not keep an abandoned connection
alive. The write driver owns admitted frames and their budget permits, independent
of the submitting future. Receive permits remain with reassembly/queued messages
and return credit on delivery/drop, including cancellation/unwind paths.

Receive termination is recorded before dropping the read future/channel. This
ordering matters on multi-thread runtimes: a woken receiver must not observe a
closed channel before its persistent terminal reason is visible. Transport release
is announced only after both I/O futures drop. A shared close task waits for EOF
flush and requests root teardown even after its caller stops awaiting it.

The server registry retains controls for handlers whose tasks panic or are aborted
until their transport cleanup completes. Its shutdown owner also joins controls
from handshakes completing during shutdown. Handler-initiated shutdown is a request;
the owner outside the handler performs the join.

## Proof scope

Lean models independent receive terminal state, outbound EOF, transport release,
and a u64-bounded credit counter. It proves first-terminal preservation, rejection
of new sends after EOF/release, receive EOF preserving send state, receive-cancel
identity, idempotent EOF/release effects, bounded credit charging, over-consumption
rejection, and no credit overflow for arbitrary finite event traces. Error payloads
are abstracted to clean/failed. No `sorry`, custom axioms, Aeneas, or external Lean
dependencies are used.

The Lean model is maintained separately from Rust. Differential PBT checks generated
event sequences against its executable behavior; it does **not** prove Rust/Lean
refinement. The model does not prove the codec, async scheduling, actual semaphore
accounting, flush interpretation, HTTP parser, TLS, compiler, memory usage of
dependencies, or whole-program termination. Those boundaries have tests and remain
explicit trusted/unchecked components. Liveness requires environmental progress
and yielding handlers; safety proofs alone do not establish deadlock freedom.

The HTTP/1.1 adapter uses httparse rather than Hyper in this increment to keep
directional terminal-chunk write/flush completion observable through AsyncWrite.
This is an implementation choice, not a claim that Hyper cannot support web-stream.
HTTP/2 and its receive-window accounting remain a separate future increment.
