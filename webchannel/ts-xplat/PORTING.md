# Java structure and JS semantics

## Source correspondence

`src/xplat/` follows `../java/src/main/java/com/google/net/webchannel/client/xplat/`.
The Java implementation is the structural reference; `../js/imported_src/` and
the archived original JS bundle are the browser/runtime reference.

TS filenames use lowercase concatenated names to match the JS naming convention;
the Java filenames and class identifiers below keep their original casing.

| Java file/class | Experimental TypeScript | Treatment |
| --- | --- | --- |
| `Support.java` | `xplat/support.ts`, `support/browsersupport.ts` | Abstract platform boundary and self-contained default adapter |
| `Channel.java` | `xplat/channel.ts` | Protocol/request interface, without Java's opaque `Object` codec type |
| `ChannelError.java` | `xplat/channelerror.ts` | Request error enum |
| `ConnectionState.java` | `xplat/connectionstate.ts` | Connection state accessors |
| `Wire.java` | `xplat/wire.ts` | Protocol constants, queued map and context |
| `WireV8.java` | `xplat/wirev8.ts` | Same queue-offset/reorder/encoding loop; JS object values serialize via Support |
| `ForwardChannelRequestPool.java` | `xplat/forwardchannelrequestpool.ts` | Same single/pool/pending-message operations; browser multiplex detection restored |
| `ChannelRequest.java` | `xplat/channelrequest.ts` | Same HTTP operation, chunk decoder, watchdog and completion sequence |
| `NetUtils.java` | `xplat/netutils.ts` | Same callback/timeout/result-once structure; browser image/Fetch probes supplied through Support |
| `WebChannelBase.java` | `xplat/webchannelbase.ts` | Same state machine, forward/backchannel lifecycle, retries and acknowledgements |
| `WebChannelBase.Handler` | `xplat/webchannelhandler.ts` | Separate TS class because TS has no Java-style nested class declarations |
| `WebChannelBaseTransport`, `InternalChannel`, runtime properties and handler | `xplat/webchannelbasetransport.ts` | Same separation; JS public message/event API replaces Java's string-only async facade |
| `WebChannelTransports.java` | `xplat/webchanneltransports.ts` | `createTransport(support)` injection entry point |

Java overloads become default/union parameters. Java primitive/boxed numeric
types become JS numbers, preserving JS coercion where the original codec uses
it. Error codes exposed to browser users retain the JS numeric values rather
than Java enum ordinals. Small local List/StringMap/StringBuilder adapters keep
Java operations visible; they implement the subset used by this port, not all
of `java.util`. No Java code is executed or generated at runtime.

## Browser additions and precedence

These are explicit departures from Java because the browser JS implements more
behavior, or because Java and JS differ:

| Area | JS source / restored behavior |
| --- | --- |
| HTTP transport | `channelrequest.js` and `WebChannelBase.createXhrIo`: native XHR/custom factory, or Fetch/ReadableStream with incremental UTF-8 decoding; HTTP details live in BrowserSupport |
| Multiplexing | `forwardchannelrequestpool.js`: initially one slot unless browser protocol detection succeeds; handshake headers can upgrade to the configured limit. Java assumes multiplexing |
| Task scheduling | `webchannelbase.js`: async microtasks for starting forward/backchannel work, timers for retry/watchdogs; Support owns both kinds |
| HTTP headers | `open_`, `makeForwardChannelRequest_`, `startBackChannel_`: extra/init header mixing, URL overwrite parameter and encoded body headers |
| Handshake | Raw GET `$req` / `SID=null`, initial response header and stream promotion; blocking handshake; session-routing header; keepalive-derived timeout |
| Browser routing | Relative input is a root path as in JS, secondary host prefix, handler override and allow-prefix setting; credentials are configured in the HTTP adapter |
| Receive behavior | UTF-16 frame lengths, duplicate/older AID suppression, optional batch handler, noop/stop/close and metadata/header events |
| Long polling | `forceLongPolling`, `TO` deadline and proxy-detection switch from streaming |
| Request controls | Configurable batch size and INTERACTIVE ready-state throttling through Support; COMPLETE bypasses the throttle |
| Failure details | Terminal HTTP failure status/headers, rather than Java's last status on every response |
| Network diagnostics | JS default image probe or configured Fetch probe, rather than Java's endpoint-relative `/test?MODE=network` |
| Public events/lifetime | JS event API, disposal and shared `Symbol.dispose`; Java uses application callbacks instead |
| Encoding and exception policy | JS object/Map values and JSON through Support; `Number` frame prefixes, negotiated version behavior and request-data callback isolation follow JS |

The original compiled bundle and the maintained Closure compiler configuration
use native JSON (`goog.json.USE_NATIVE_JSON=true`). BrowserSupport therefore
uses native JSON, not the alternative Closure Serializer selected by that
library's unconfigured source default.

## Closure dependencies

Every external Closure dependency in the imported production modules has a
replacement or an explicit scope decision:

| Dependency | Replacement / scope |
| --- | --- |
| `goog.Uri` | Support.Uri/UriBuilder; browser adapter handles parsing, root-relative paths, query values, host/port and immutable URI snapshots |
| `goog.net.XhrIo`, `XmlHttp`, `XmlHttpFactory`, `FetchXmlHttpFactory` | Support.HttpRequest; native XHR/Fetch adapters, custom XHR factory precedence, CORS-visible headers and abort/reader cleanup |
| `goog.json`, `goog.json.NativeJsonProcessor` | Support JSON encoder/decoder and stringify; protocol array conversion and payload unwrapping |
| `goog.net.rpc.HttpCors` | Header-overwrite formatting in the core and URL/value encoding via Support |
| `goog.async.run`, request-stat timers | Support.run/setTimeout/clearTimeout, including failure recovery context |
| `goog.async.Throttle` | Support.newThrottle; leading/trailing execution and disposal |
| `goog.asserts`, `goog.log`, `WebChannelDebug` | Support.Debugger and assertions; default browser debugger is silent. Applications can inject their own logging/redaction policy |
| `goog.events.Event`, `EventTarget`, `EventHandler`, `goog.dispose` | Local event/disposal adapter exposed via Support; direct HTTP callback registration/cleanup replaces EventHandler |
| `requestStats` | Support notification methods and local shared event target with original numeric event values |
| `goog.array`, `goog.object`, `goog.collections.maps`, `goog.string` | Local collections/live map views and native language operations; URI/JSON encoding stays in Support |
| `environment` and protocol sniffing | BrowserSupport; modern XHR streaming is the browser target, with protocol sniffing equivalent to the JS pool |
| `goog.net.WebChannel`, `WebChannelTransport` | Local typed public API, constants, wrapper and runtime properties |
| Core Closure modules (`Channel`, `Wire`, request/pool/base/connection state) | Corresponding local TS modules above |
| Module loader, compiler runtime helpers and general polyfills | Native ES2022 modules/classes and agreed modern browser target; only the targeted `Symbol.dispose` polyfill is retained |

Java Support's unused Base64/JsonEncoder extension points are retained; native
browser Base64 adapters are provided, although protocol v8 does not call them.
No browser protocol behavior relies on a package from npm at runtime.

This is not a reimplementation of the complete Closure Library API. The local
event adapter supports the channel's listen/listenOnce/unlisten/dispose paths,
not every Closure event wrapper, parent-target/bubbling feature or debugging
utility. Legacy IE/old Gecko/WebKit polling workarounds are excluded under the
previously agreed Vite browser target. Origin Trials remain disabled, matching
the imported compiler define; `requestRefreshThresholds` has no algorithm in
the imported source either. Java-only async facade/binary option plumbing is not
a browser feature to copy.

## Deliberate limits and differences requiring review

The prototype is **not certified as fully equivalent**. In particular:

- A chunk length which would leave the parser at or before its previous offset
  is rejected, instead of reproducing the original JS's potential non-advancing
  loop. Other Number-compatible prefixes are preserved.
- Pending microtasks are cancellable and callback-triggered close/dispose is
  guarded before further receive/start work. This preserves the earlier TS
  cleanup behavior and Java's cancellable scheduling, but fixes races in the
  original JS. The callback-close case is tested explicitly, not labeled an
  exact legacy comparison.
- Diagnostic requests/timers are released on the first result, including abort
  after timeout. Logging is silent by default and custom redaction is delegated
  to Support. CORS headers are enumerated without unsafe absent-header probes.
- URL escaping/order/cache-buster strings can differ from Closure. Differential
  wire tests compare parsed URL parameters, HTTP method, body, headers and
  credentials, omitting `zx`; they do not establish byte-identical request URLs.
- The full Closure event API, minimum-version browsers, Safari/Firefox,
  unload reliability, intermediary buffering and negotiated HTTP/2/3 still need
  separate validation. Passing tests does not replace reviewer acceptance of
  these compatibility choices.

## Validation

Run from this directory:

```sh
npm run typecheck
npm test
npm run demo:build
npm run test:browser -- --playwright /path/to/playwright/index.mjs
```

The Node suite includes the archived-original JS comparisons, Fetch split-UTF-8
and cancellation cases, real local HTTP streaming/long-polling/fast-handshake
with Unicode messages, targeted browser/encoding parity cases, and Support
injection/contract checks. The injection check makes URL/HTTP/timer/clock/JSON
globals unusable while running the core through a supplied backend.

The six optional Playwright scenarios exercise this experiment's demo using
Chromium: generator streaming, forced long polling, map messages,
disconnect/reconnect, three echoes, and freshly built static output. They fail
on console/page errors and save no evidence artifacts. The static build and
all tests are separate from the active JS/TS package and its CI.
