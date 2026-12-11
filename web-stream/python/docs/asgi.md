# FastAPI and ASGI integration

This guide describes the FastAPI helper and experimental ASGI WebSocket adapter,
including their supported behavior and transport compatibility limits. See the
[README](../README.md) for installation, the [asyncio API](asyncio-api.md) for
Runtime, TLS, flow-control, and shutdown options, and the
[development guide](development.md) for build and test commands.

- [Compatibility at a glance](#compatibility-at-a-glance)
- [FastAPI integration](#fastapi-integration)
- [Experimental ASGI WebSocket adapter](#experimental-asgi-websocket-adapter)

Run installation and test commands from `web-stream/python`.

## Compatibility at a glance

Use the asyncio connection API directly when your protocol needs metadata or
directional EOF. Use this adapter when an existing ASGI 3 WebSocket application
fits the following constraints. The detailed contracts remain in the sections
below; `websocket` scope/event names describe the application interface, while
the client still speaks web-stream on the wire.

| Application requirement | Current behavior |
| --- | --- |
| Text/binary WebSocket routes, routing and path/query dependencies | Supported through the app's usual routing and middleware. |
| Request headers/cookies, Origin/Host checks | Request headers reach the normal ASGI interfaces, including duplicate fields; the client can supply `additional_headers`. The application owns validation/authentication. |
| Peer address authentication | Peer/listener addresses remain unavailable (`None`). |
| Accept/reject during the HTTP handshake | The handshake is already complete before the app runs. A rejection closes the established stream; HTTP denial responses are unavailable. |
| Selected subprotocols, accept headers, extensions | No subprotocols or extensions advertised; nonempty accept headers or a selected subprotocol raise `ValueError`. |
| WebSocket close codes/reasons sent to the peer | Unavailable; locally recorded codes/reasons are not transmitted. |
| Metadata, half-close, ping/pong keepalive | Metadata terminates the adapter; inbound EOF ends the adapted connection. Python ping/pong support is pending. |
| App startup, shared resources, lifespan state | `mount_web_stream()` composes the host's lifespan; standalone adapter use requires an explicit lifespan owner. |
| Multiple host workers on a fixed web-stream port | Each worker creates a listener; distinct ports or external routing are required. |

## FastAPI integration

Install the optional framework dependency with `pip install '.[fastapi]'`.
`mount_web_stream(app, port=...)` exposes the app's normal WebSocket routes over
web-stream through `ASGIWebSocketAdapter`. Requests pass through FastAPI routing,
dependencies, and ASGI middleware. Register routes with `@app.websocket()` or a
FastAPI `APIRouter.websocket()` as usual.

`mount_web_stream(app, port, tls=False, ca_file="", cert_file="", key_file="",
*, require_client_cert=False, **server_options) -> WebStreamServer` configures the listener but does not start
it immediately. Pass `host`, `runtime`, limits, and timeouts as
[server options](asyncio-api.md#server-serve-and-webstreamserver). The host's
lifespan starts/stops the returned server; applications should not separately
start it before app startup. Install an ASGI host separately (for this example,
`python -m pip install uvicorn`).

```python
from contextlib import asynccontextmanager
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from web_stream import mount_web_stream

@asynccontextmanager
async def lifespan(app):
    # Initialize shared resources here, before either listener handles requests.
    yield {"prefix": "Echo"}
    # Mounted stream handlers have finished before resource cleanup here.

app = FastAPI(lifespan=lifespan)

@app.websocket("/stream")
async def stream(websocket: WebSocket):
    await websocket.accept()
    try:
        while True:
            text = await websocket.receive_text()
            await websocket.send_text(f"{websocket.state.prefix}: {text}")
    except WebSocketDisconnect:
        pass

stream_server = mount_web_stream(app, port=8081, host="127.0.0.1")
# Save as app.py and run: uvicorn app:app --port 8080
```

The host serves ordinary HTTP/WebSocket on its configured port; web-stream
clients connect to `webstream://127.0.0.1:8081/stream`. Both listeners invoke the
same application in the same worker's asyncio loop. The helper wraps the existing
lifespan rather than registering deprecated `on_event` hooks: custom lifespan
and default startup/shutdown handlers keep working. Startup initializes the app
before the stream listener starts. Shutdown stops that listener and joins its
handlers before releasing app resources. State yielded by the app's lifespan is
shallow-copied into each stream's scope. No duplicate ASGI lifespan is started.

Call `mount_web_stream` after configuring the app/routers/lifespan and before the
host runs the app. The host must enable lifespan. The returned server supports
one lifespan run; construct a fresh app/server for another run. Options such as
`tls`, `runtime`, `limits`, and `shutdown_timeout` pass to `WebStreamServer`.
With multiple host workers, each worker creates a listener: allocate distinct
ports or arrange external routing; a shared fixed web-stream port is not
automatically supported. No Uvicorn plugin or shared HTTP listener is installed.
The experimental adapter's compatibility limits below still apply, including
missing peer addresses and unsupported handshake negotiation.

For normal TLS, pass `tls=True` with the server's `cert_file` and `key_file`;
clients can omit their own certificates. Client certificates are not required
by default. Set `require_client_cert=True` and a trusted client CA file to enable
mTLS, including when migrating an existing mTLS listener. A client with an
empty `ca_file` uses Python's default CA trust; a private CA still needs an
explicit CA file. See [TLS setup](asyncio-api.md#tls-identity-verification).

Migration from the previous FastAPI helper:

- Replace `mount_web_stream(app, router, port=...)` with
  `mount_web_stream(app, port=...)`.
- Replace `@router.web_stream(path)` with `@app.websocket(path)` (or use a normal
  FastAPI `APIRouter` and `app.include_router()`).
- Replace the `WebStreamSession` argument with a FastAPI `WebSocket`. Explicitly
  `await websocket.accept()` and use its send/receive methods and
  `WebSocketDisconnect` handling. Metadata and half-close have no representation
  in this interface.

`WebStreamRouter` and `WebStreamSession` remain available as legacy **standalone**
stream helpers. Their `create_server()` path remains independent of ASGI and
does not provide FastAPI middleware or dependencies. Use `mount_web_stream()`
for FastAPI integration.

## Experimental ASGI WebSocket adapter

`ASGIWebSocketAdapter` calls an ASGI 3 application with a `websocket` scope for
each established web-stream connection. Existing FastAPI/Starlette WebSocket
routes can handle text and binary messages, including their normal routing,
dependencies, and ASGI middleware. Clients still use web-stream, not RFC 6455
WebSocket. This is an application compatibility experiment, **not full ASGI
WebSocket protocol conformance**.

`ASGIWebSocketAdapter(app, *, scheme="ws", root_path="", state=None)` accepts an
ASGI 3 async callable `app(scope, receive, send)`. `scheme` must be `"ws"` or
`"wss"` when using the adapter directly as a handler; `create_server()` infers
it from the server's TLS option. `root_path` defaults to an empty string;
`state` is an optional dictionary shallow-copied into each connection scope.
`create_server(port, **server_options)` returns an unstarted `WebStreamServer`;
its caller owns startup and shutdown. The adapter itself does not own lifespan.

```python
import asyncio
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from web_stream import ASGIWebSocketAdapter

app = FastAPI()

@app.websocket("/echo/{room}")
async def echo(ws: WebSocket, room: str):
    await ws.accept()
    try:
        while True:
            await ws.send_text(f"{room}: {await ws.receive_text()}")
    except WebSocketDisconnect:
        pass

async def main():
    # For this standalone example, explicitly enter FastAPI's lifespan context.
    # An existing host must own lifespan instead when sharing its app instance.
    async with app.router.lifespan_context(app) as state:
        adapter = ASGIWebSocketAdapter(app, state=state)
        async with adapter.create_server(8080, host="127.0.0.1") as server:
            await server.serve_forever()

asyncio.run(main())
```

Connect with `web_stream.connect("webstream://127.0.0.1:8080/echo/room")`.
`create_server(port, **server_options)` forwards Runtime, TLS, flow-control, and
shutdown options to `WebStreamServer`, and infers `ws`/`wss` for the scope from
TLS. Alternatively, install the adapter using
`server.set_stream_handler(ASGIWebSocketAdapter(app, scheme="wss"))` on an existing
TLS server (`scheme="ws"` is the default). No FastAPI dependency is needed for a
plain ASGI callable. The adapter itself is a stream handler, not an ASGI app.

The first receive returns `websocket.connect`; later receives wait for accept or
close. Sends await the existing transport flow control. A concurrent
`websocket.close` starts transport shutdown even while a send is blocked by
backpressure; the connection's `close_timeout` bounds graceful flushing before
transport release. Queued and later sends fail with `OSError`, and a transport
close timeout remains observable to the caller. App return, exceptions,
and cancellation close the connection, and retained callbacks cannot communicate
after app return. The host's existing server shutdown grace period applies.
The adapter never drives lifespan: run it only after host startup completes and
stop its server before host shutdown. A supplied `state` dict is shallow-copied
into each scope. The optional `root_path` is scope metadata; it does not rewrite
the request path. When sharing an app, use the same owning asyncio loop.

Compatibility boundaries:

- The native HTTP opening handshake has already completed before the app runs.
  `accept` permits application message delivery; it does not complete a deferred
  handshake. Closing before accept (including an unknown route) closes an
  established web-stream; it cannot return HTTP 403. HTTP denial-response
  extensions are not advertised or supported.
- Path decoding, raw path, and query bytes come from the request target. Request
  headers are passed as lowercase name/value byte pairs, preserving duplicates
  and order. HTTP/2 pseudo-headers are removed and `:authority` becomes `host`.
  `web_stream.connect(..., additional_headers={"Authorization": "Bearer ..."})`
  can supply authentication headers or Cookie; FastAPI/Starlette handlers use
  their normal `websocket.headers` and `websocket.cookies` interfaces. Validation
  remains the application's responsibility. Authentication rejection closes the
  established stream; it does not return an HTTP 401/403 response.
  Peer/listener addresses and offered subprotocols remain unavailable: scopes
  use empty `subprotocols` and `None` addresses. Peer-address authentication and
  subprotocol-dependent apps therefore cannot be assumed compatible.
  Nonempty accept headers and any selected subprotocol raise `ValueError` rather
  than being silently discarded. The `ws`/`wss` scheme describes the compatibility
  interface, not the wire protocol. No extensions are advertised.
- Clean inbound EOF maps to disconnect code 1005 (no peer close code); transport
  failure maps to 1006. Inbound EOF ends the whole adapted connection: web-stream
  half-close semantics are unavailable through this interface. A local close's
  code/reason are retained for local disconnect notifications but are **not sent
  to the peer**. WebSocket close frames/codes are not available on this transport.
- Metadata messages are not converted to binary messages: they terminate the
  adapted connection with local disconnect code 1003. Invalid UTF-8 text uses
  local code 1007. Neither code is transmitted. Ping/pong keepalive remains a
  transport feature pending in the existing Python API.
- `asgi.version=3.0` and `spec_version=2.5` describe the application event format
  implemented by the adapter, including disconnect reasons. They do not remove
  the transport limitations above. ASGI 2 callables are not supported.
