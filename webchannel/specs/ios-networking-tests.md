# iOS WebChannel networking failure tests (current client behavior)

This spec defines tests and measurements for the current Objective-C WebChannel
client on iOS (`webchannel/objc`) under network failures. It covers client-side
behavior only. It needs no client or server changes: run it against the code on
`main` and the hosted staging endpoint.

The results confirm (or correct) the expected behavior below. They are an input
to planned client changes that follow the principles in
[networking-failures.md](networking-failures.md).

## 1. Setup

- **Device:** a physical iPhone (iOS 17+). Simulator results don't count, because
  the simulator uses the Mac's network stack. Record the iOS version, device model,
  Wi-Fi network and cellular carrier.
- **App:** the demo app in
  [`webchannel/objc/demo/WebChanneliOSDemo`](../objc/demo/WebChanneliOSDemo/README.md),
  built from `main`.
- **Endpoint:** the hosted staging generator endpoint, the app's default:
  `https://webchannel.sandbox.google.com/staging/channel/generator`.
  This host serves HTTP/2 only (see §9). For the HTTP/3 runs, use
  `https://webchannel.googleapis.com/staging/channel/generator` instead.
- **Options:** the defaults (all `WCOptions` toggles off), unless a test says
  otherwise. In particular, `failFast` is off.
- **Repetitions:** at least 3 runs per test. Report each run, not only the average.

## 2. Fault injection

| Fault | How |
| --- | --- |
| Blackhole (silent loss; the interface stays up) | Network Link Conditioner on the device (Settings > Developer), with a custom profile of 100% loss in both directions. Alternatively, drop all traffic for the device on the Wi-Fi router or access point. Record the start time and duration of each fault. |
| L3 down (no network) | Airplane mode, or Wi-Fi off with cellular data disabled for the app |
| L3 up | Undo the above. Record the time. |
| Wi-Fi → cellular | Turn Wi-Fi off, or walk out of range, with cellular data on |
| Cellular → Wi-Fi | Turn Wi-Fi on, or come into range, while on cellular |
| Wi-Fi → cellular with broken cellular | Cellular shows as available but carries no traffic, e.g. with a Network Link Conditioner profile on cellular |
| App suspension | Send the app to the background and wait until iOS suspends it, then bring it back after X seconds. Don't use the Xcode debugger's pause; it doesn't suspend the app the way iOS does. |

Start each fault after the channel is open, unless the test says "during the
handshake".

## 3. Traffic patterns

| Pattern | How (demo app, Generator tab) |
| --- | --- |
| Idle stream | Connect and send nothing. The server sends only keep-alive noops. |
| Server streaming | Start the streaming generator with many messages and a short interval (e.g. `num_messages` 1000, `message_interval` 1000 ms) |
| Client pending writes | Send a message right after the fault starts. Variant for M5: send one message every 5 s for the whole test. |

## 4. What to record

For every run, record:

- **Request timeline:** for every WebChannel request (handshake, forward POST,
  back-channel GET), the start time, first byte, completion, timeout, and retry
  attempt.
  - The demo app's `TestAppLogger` (a `WCLogger`) already logs each request with its
    attempt number and the response status. Add timestamps.
  - Back-channel GETs carry `RID=rpc`. Forward POSTs carry a numeric `RID`.
- **Channel events:** open, close and error times. Record the error code
  (`WCWebChannelClientError`), the last HTTP status, and the underlying `NSError`
  domain and code where available (e.g. `-1009`, `-1005`).
- **Message delivery:** non-acked messages reported at close (count). Check that
  server messages delivered after a recovery have no gaps or duplicates.
- **Transport metrics:** `URLSessionTaskMetrics` per transaction:
  - `networkProtocolName`;
  - `isReusedConnection`;
  - `isCellular`;
  - local and remote address.

  They are available through `WCDefaultSupport.taskMetricsHandler`.
- **Path changes:** an `NWPathMonitor` trace in the app: status, interface type and
  the time of each update.
- **WebChannel events:** `kWCEventNotificationName` notifications (handshake RTT).
- **Optional:** a packet capture (`rvictl` + Wireshark) for M4 and M6.

## 5. Current client parameters (expected values)

| Parameter | Value |
| --- | --- |
| Server keep-alive `K` (noop interval) | 30 s. Sent in the handshake response (first array, index 5). Measure it in M1. |
| Back-channel GET timeout | 1.5 × `K` = 45 s. Restarts on every received chunk. |
| Forward POST timeout | Random, 10–20 s |
| Handshake timeout | 45 s, never retried |
| Back-channel retries | 3, with delays 0, 5–15 and 10–30 s |
| Forward retries | 2, with delays 0 and 5–15 s. A new send resets the forward count (see M5). |
| Classification | Any HTTP status other than 200 is fatal (no retry). No response (status 0), a timeout or bad data is retried. The client doesn't use the `NSError` to classify. |
| Server session lifetime (for reference) | The server keeps a session about 60–120 s after the client goes silent (at least 60 s). A later resume gets HTTP 404 or 400 ("Unknown SID"), which the client treats as fatal. |

In the tables below, times are measured from the start of the fault.

## 6. Test cases

### 6.1 Blackhole

| ID | Scenario | Expected client behavior | Measure |
| --- | --- | --- | --- |
| T1 | Idle stream, blackhole < 15 s | No timeout or retry; the stream continues. | No errors and no new handshake |
| T2 | Idle stream, 15–60 s | The back-channel GET times out at 15–45 s. A retry at 0 s succeeds once the blackhole ends, with the same session and no new handshake. | Detection time, recovery time after the blackhole ends, message gaps or duplicates |
| T3 | Idle stream, 60–120 s | As T2. A resume may get 404/400 and fail the channel. | Outcome vs. blackhole length |
| T4 | Idle stream, 120–225 s | Retries continue. The resume gets 404/400 and fails the channel. | Error code and time |
| T5 | Idle stream, > 225 s | The channel fails at about 165–225 s (request failed); non-acked messages are reported. | Abort time |
| T6 | Server streaming | Detection about 45 s after the last received chunk, then as T2–T5 | Detection time vs. the last chunk |
| T7 | Client pending writes | The forward POST times out at 10–20 s. With retries, the channel fails at about 35–75 s. | Abort time, non-acked count |
| T8 | Blackhole during the handshake | The channel fails at 45 s, with no retry. | Abort time |

### 6.2 Network off and on (L3)

| ID | Scenario | Expected client behavior | Measure |
| --- | --- | --- | --- |
| T9 | Idle stream; L3 down, then up after X | Requests fail immediately (e.g. `-1009`) and use up the back-channel retries. The channel fails at about 15–45 s, unless L3 comes back first; then it recovers at the next retry (0–30 s later). | Error codes, abort or recovery time vs. X |
| T10 | L3 down with pending writes | The forward retries are used up quickly; the channel fails at about 5–15 s. | Abort time |
| T11 | L3 flapping (down/up every few seconds) | Each failure uses a retry; observe whether the channel fails from flapping alone. | Retries per flap, abort time |

### 6.3 Interface changes

| ID | Scenario | Expected client behavior | Measure |
| --- | --- | --- | --- |
| T12 | Wi-Fi → cellular (cellular works) | In-flight requests on Wi-Fi fail with `-1005`. The retry at 0 s goes out over cellular. Recovery takes about 0.5–3 s, with the same session. | Recovery gap, `isCellular` on the retry |
| T13 | Wi-Fi → cellular, cellular broken | Behaves like a blackhole (T2–T5) | As T2–T5 |
| T14 | Cellular → Wi-Fi | No failure. Requests may keep using the cellular connection. | Interface per request over time (M3) |

### 6.4 Suspension

| ID | Scenario | Expected client behavior | Measure |
| --- | --- | --- | --- |
| T15 | App suspended for X, then resumed | On resume, the in-flight request fails (typically `-1005`) and is retried at once. X < 60 s: the same session resumes. X of 60–120 s: it may or may not. X > 120 s: 404/400, and the channel fails. | Outcome vs. X, error codes |

### 6.5 Fail-fast (optional)

| ID | Scenario | Expected client behavior | Measure |
| --- | --- | --- | --- |
| T16 | `WCInternalChannelParams.failFast = YES`, pending writes, blackhole | The forward POST times out at 10–20 s and the channel fails immediately (no forward retry). The back channel still retries as in T2–T5. *(Pre-[#167](https://github.com/google/net_http/pull/167) baseline; see §11 for the updated mobile `fail_fast` cases.)* | Abort time |

## 7. Measurements

| ID | Measurement | Expected |
| --- | --- | --- |
| M1 | Server keep-alive from the handshake (first array, index 5), the observed noop spacing on the back channel, and the GET rotation interval | 30000 ms, 30 s, 45–60 s |
| M2 | `NWPathMonitor` updates during Wi-Fi → cellular: does a transient "unsatisfied" path appear before cellular is "satisfied"? | To be measured |
| M3 | Interface and connection reuse per request after cellular → Wi-Fi (`isCellular`, `isReusedConnection`, local address). When do requests move to Wi-Fi? | To be measured |
| M4 | Protocol per request (`networkProtocolName`): h2, or h3 if URLSession learns Alt-Svc. If h3, any connection migration on interface changes. | h2 by default; h3 in the §9 variant |
| M5 | Time to abort in a blackhole with no new sends, vs. one send every 5 s | Periodic sends reset the forward retry count, so the back channel bounds the abort (about 165–225 s) |
| M6 | Over h3 (§9): the QUIC `max_idle_timeout` iOS advertises, and the PING cadence on an idle connection (packet capture) | To be measured |

## 8. Reporting

- **Location:** put results under `webchannel/benchmark/networking-failures/<date>/`,
  with a `report.md` and the raw logs or CSV files.
- **Each test:** report the ID, the run number, the observed times vs. the expected
  range, pass or fail, and notes.
- **Each measurement:** report the observed values.
- **Deviations:** explain any deviation from the expected behavior with the data that
  shows it, such as request timelines, error codes and metrics.
- **Environment:** record the iOS version, device, network, and the `main` commit used.

## 9. HTTP/3 variant

The cases above must also be run over HTTP/3 (QUIC). Its dead-connection detection,
retry timing, connection migration on Wi-Fi ↔ cellular, and idle timeout can differ
from HTTP/2.

- **Endpoint:** `https://webchannel.googleapis.com/staging/channel/generator`
  (or `.../staging/channel/lens`). Enter it in the demo app's endpoint field.
  - It reaches the same staging server as the default
    `webchannel.sandbox.google.com` endpoint, and it serves HTTP/3
    (`Alt-Svc: h3=":443"`).
  - Don't use `webchannel.sandbox.google.com` for these runs: the server doesn't
    answer QUIC handshakes for that host name, so every client (Safari, Chrome,
    native apps) falls back to HTTP/2. This is a server-side limit, not an iOS
    behavior.
- **Enabling h3:**
  - Use h3 if the endpoint advertises it (`Alt-Svc` or an HTTPS DNS record).
  - Otherwise set `URLRequest.assumesHTTP3Capable` (iOS 14.5+) on the WebChannel
    requests through an opt-in demo hook.
  - A run counts only if the WebChannel requests report `networkProtocolName == "h3"`.
- **Cases:**
  - T2–T5, T7, T9–T15, and M6. M6 is required here (not conditional).
- **What to compare with HTTP/2:**
  - detection and abort times;
  - how long a retry on a dead connection takes to fail;
  - whether a Wi-Fi ↔ cellular change migrates the existing connection, and the
    resulting recovery gap;
  - the outcome after suspension.
- **Reporting:** report HTTP/3 results separately, next to the matching HTTP/2 results.

## 10. Round 2: additional coverage

Round 1 (§6–§9) is complete; see the
[round 1 close-out summary](../benchmark/networking-failures/summary-2026-11-21.md).
Round 2 (N1–N12, including N11 and N12 added on #151) is also complete; see
the [round 2 close-out summary](../benchmark/networking-failures/summary-2026-12-16.md).
Round 2 widens coverage where round 1 had gaps:
- a cellular-only path;
- a fixed AP with router-side loss;
- per-attempt retry timing;
- suspension timing;
- more flapping runs;
- device power modes;
- partial loss;
- long-lived channels;
- a second device.

The client is still unchanged: use the code on `main`.

### 10.1 Common requirements

- **Fixed AP:**
  - Use one AP for all Wi-Fi trials. Forget the other networks on the phone so it
    can't roam.
  - Record per trial: the AP's BSSID, band and channel (e.g. from the router UI, or a
    Wi-Fi scan before and after the trial).
  - Record a LAN ping baseline (e.g. 120 ICMP echoes) to the AP at the start of each
    session.
- **Both protocols:**
  - Run each case on HTTP/2 (`webchannel.sandbox.google.com`) and on HTTP/3
    (`webchannel.googleapis.com`, §9).
  - Report HTTP/3 results as "HTTP/3-started", with the protocol of each request.
- **Repetitions:** at least 3 per case and protocol (10 for N5).
- **Instrumentation, in addition to §4:**
  - per back-channel attempt: start, end, status, `NSError` (if any),
    `networkProtocolName`, `isReusedConnection`, and the local port;
  - an `NWPathMonitor` trace (status, interfaces, `isExpensive`, `isConstrained`);
  - app lifecycle notifications (`willResignActive`, `didEnterBackground`,
    `willEnterForeground`, `didBecomeActive`), with timestamps.
- **Interface state:** use `NWPathMonitor`, not `URLSessionTaskMetrics.isCellular`.
  `isCellular` reads false on HTTP/3 even when the connection has migrated to cellular.
- **Server change (verified by N6):** the staging front end previously ended the
  first back-channel GET of each session at about 60.7 s (round 1 item P1). A
  fix was deployed during round 2 and verified by N6 (6/6 clean on HTTP/2 and
  HTTP/3); P1 is closed.

### 10.2 Cases

| ID | Case | Method | Expected (current client) | Record |
| --- | --- | --- | --- | --- |
| N1 | **Cellular-only path:** T9 (10 s and 60 s outages); originally also T2/T3/T5 blackholes | Wi-Fi off, cellular on. Turn cellular data off and on for T9. *(Note: the cellular-only T2/T3/T5 blackholes were dropped because Network Link Conditioner did not block existing streams.)* | As on Wi-Fi: T9 recovers at the next retry for 10 s and fails with error 1 for 60 s | Radio technology (LTE/5G), signal level, carrier; path changes; give-up and recovery times |
| N2 | **Router-side blackhole on the fixed AP:** T5 (250 s) ×3, T3 (90 s) ×3, and 60 s ×3 *(added in #151)* | Drop all of the phone's traffic in both directions on the router or AP (e.g. a firewall rule for its MAC or IP). Compare 90/250 s with Network Link Conditioner on the same AP. *(NLC did not blackhole existing streams, so use router-side filtering for all blackhole cases.)* | 60 s and 90 s recover (90 s may get 400); 250 s gives up at about 138–201 s, or earlier (about 90–120 s) if `NWPathMonitor` reports unsatisfied | Whether and when the path goes unsatisfied, recovery/give-up times, router-side loss vs. Network Link Conditioner |
| N3 | **Time for each retry to fail in a blackhole** | 120 s idle-stream blackhole, ×5 per protocol | Retry 1 reuses the existing connection and fails after about 18–21 s (HTTP/2). Later retries open new connections and wait the full 45 s. HTTP/3: to be measured. | Per attempt: start, end, status/error, reused connection, local port, protocol |
| N4 | **Suspension timing** | OS-verified suspension (as in round 1 T15) for 30, 60, 90 and 110 s | The session resumes when the last GET started less than about 113–128 s before resume. Otherwise 400. On resume, an overdue GET timeout may fire at once. | `willEnterForeground` time vs. timeout fire time vs. the first back-channel data; the age of the last GET at resume; outcome |
| N5 | **Flapping, ×10 per protocol** | 3 cuts of about 5 s each, 10 s apart (airplane mode, or Wi-Fi off with cellular disabled) | Each cut uses up retries; some channels fail (round 1: 1–2 of 3 survived) | Survival rate, failure time, retries per cut |
| N6 | **First-GET rotation after the server fix** *(verified; P1 closed)* | When notified on the PR: an idle channel for 180 s, ×3 per protocol, with a qlog for HTTP/3 (as in M6) | Every back-channel GET, including the first, ends cleanly at about 60 s. No reset; no `-1017` on HTTP/3. | End time, how each GET ended (FIN or reset), SDK log |
| N7 | **Low Power Mode and Low Data Mode** | T2 (50 s) and T9 (10 s) with each mode on, ×3 per protocol | No change to WebChannel timers. iOS keep-alive or path behavior may differ. | Path flags (`isConstrained`), the HTTP/3 PING cadence (qlog), outcomes vs. round 1 |
| N8 | **Partial loss and delay (not failures)** | 10% loss; 30% loss; 1000 ms delay (originally Network Link Conditioner; run via a temporary Linux bridge with `tc netem` per direction because NLC did not reliably affect existing streams). Idle stream and server streaming (T6 pattern), 5 min each. | No channel errors and no spurious timeouts (noops arrive every 30 s, within the 45 s timeout) | Any timeouts or retries, message gaps or duplicates, latency |
| N9 | **Long-lived idle channel** | Idle stream for 30 min, ×2 per protocol | A GET rotation about every 60 s and no errors (only P1 until N6 passes) | Rotation times, errors, protocol changes |
| N10 | **Second device or iOS version** (if available) | Repeat T2, T5, T9 (10 s), T12 and N4 (60 s) | Same as round 1 | Device model and iOS version; differences from round 1 |
| N11 | **Router-side T7 (pending POST) and T8 (handshake)** *(added in #151)* | Fixed AP, router-side filter, ×3 per protocol. Repeat T7 (send a forward POST after filter activation) and T8 (start a fresh handshake after filter activation) to replace the round 1 NLC runs (T8 was HTTP/2 only in round 1). | T7: forward POST fails on timeout/error with up to 2 retries; channel fails at about 35–75 s. T8: 1 handshake attempt, fails at 45 s with no retry. | Per-attempt POST and GET records (start, end, status/error, reused connection, endpoint tuple, protocol), SDK error time, whether a failing POST and the open GET fail together |
| N12 | **HTTP/3 blackhole qlog on the second device** *(added in #151, optional)* | 1–2 runs of T2 (50 s router-side filter) over HTTP/3 on the second device (iPhone 17 / iOS 26.6.1) with qlog enabled | Running GET runs to the 45 s watchdog (investigate the `-1001` seen at ~15–22 s into the fault in N10) | Main-connection QUIC transport parameters, PING/PTO timing, close frame, any secondary qlog traces, `NWPathMonitor` events, underlying error details |

### 10.3 Reporting

- **Location:** put results under `webchannel/benchmark/networking-failures/<date>/`,
  with a `report.md`.
- **Tables:** one per N case, with HTTP/2 and HTTP/3 columns, compared with the
  matching round 1 results.
- **Per trial:** include the AP identity (or the radio details for cellular).
- **Deviations:** flag any deviation from the expected column, with the data that
  shows it.

### 10.4 Optional follow-up diagnostics (N13–N14)

These two **optional** cases follow up on the two remaining open questions from
the [2026-12-11 log investigation](../benchmark/networking-failures/2026-12-11/log-investigation.md)
([#162](https://github.com/google/net_http/pull/162)) and the round 2 close-out
([#163](https://github.com/google/net_http/pull/163)). Neither blocks the round 2
baseline or upcoming client changes; they can run either now (on unchanged
`main`) or later as part of the regression phase, once the logging additions
below are in place. They also validate the extra instrumentation needed for
regression comparisons.

- **Dropped from #151:** the three probe-free N12 reruns are no longer needed.
  The Wi-Fi probe opens an independent TLS `NWConnection`, 4 of 6 N10 HTTP/3
  failures preceded its estimated start, and in all 6 of 6 N10 HTTP/3
  router-filter trials an in-place `NWPathMonitor` `satisfied` callback fired
  2.009–2.014 s before `-1001`.
- **Existing local N12 logs (no new run):** if still on hand, checking whether
  N12 run 1 logged a `satisfied` callback ~2 s before `-1001` (around +12.9 s)
  and run 2 did not before +34.4 s is still useful. Because the current demo app
  only logs six `NWPath` fields, identifying *which* attribute changed needs
  N13.
- **Open item 3 (unsatisfied path in 6/64 router trials):** no new diagnostic
  run is requested; capture per-trial BSSID/AP association logs where available
  during future runs.

#### Prerequisite demo-app logging

Before running N13 or N14, extend the opt-in logging in
[`TestAppSupport.swift`](../objc/demo/WebChanneliOSDemo/WebChanneliOSDemo/TestAppSupport.swift)
(the WebChannel SDK itself remains unchanged):

- **`NWPathMonitor` (`NetworkFailureControl`, `"path"` event):** currently logs
  `status`, `wifi`, `cellular`, `wired`, `expensive`, and `constrained`. Also
  record `unsatisfiedReason`, `supportsIPv4`, `supportsIPv6`, `supportsDNS`,
  `availableInterfaces` (interface types/count), and `gateways` (address
  families/count and per-trial equality labels; keep any raw addresses or
  `debugDescription` in local logs only).
- **Task metrics (`recordTaskMetrics`, `"task_metrics"` event):** currently logs
  `tcpConnectMs` and `tlsMs` only when both start and end dates are non-`nil`.
  Also emit the individual `domainLookupStartDate`, `domainLookupEndDate`,
  `connectStartDate`, `connectEndDate`, `secureConnectionStartDate`, and
  `secureConnectionEndDate` timestamps (whenever non-`nil`), so an attempt that
  fails mid-DNS or mid-connect still shows which phase it reached.
- **Transport errors (`fetcherDidFinish`, `"transport_error"` event):**
  currently logs only `domain` and `code`. Also record `NSUnderlyingErrorKey`
  (walking nested underlying errors if present, capturing domain and code),
  `_kCFStreamErrorDomainKey`, and `_kCFStreamErrorCodeKey`.

#### Cases

| ID | Case | Method | Question to answer | Record |
| --- | --- | --- | --- | --- |
| N13 | **In-place `NWPath` update before HTTP/3 `-1001`** *(optional, follows N12 / #162)* | Fixed Buffalo 5 GHz AP, iPhone 17 / iOS 26.6.1, unchanged `main`, with the prerequisite `NWPath` and error logging above. Run 3 trials of T2 (50 s router-side filter) over HTTP/3 (`webchannel.googleapis.com`). Keep normal in-fault Wi-Fi probes. Qlog is optional. *(Optional comparison if convenient: 2–3 matching runs on iPhone SE / iOS 27.2.1; device and OS remain confounded unless matched.)* | Which `NWPath` attribute changes in the `satisfied → satisfied` update ~2 s before the running HTTP/3 GET fails with `-1001`, and what underlying `NSError`/CFStream error is reported? | Every `"path"` event with all added fields, offset from each `satisfied` update to the running GET's `-1001` (or `-7` watchdog), which field(s) changed, underlying error fields on `-1001` (and any failed retry), and per-attempt records as in §10.1 |
| N14 | **New-connection failure phase in a blackhole — T8 on HTTP/2** *(optional, follows N11 / #162)* | Fixed Buffalo 5 GHz AP, router-side filter, unchanged `main`, with the prerequisite task-metric and error logging above. Run 5 trials of T8 (fresh handshake started after verified filter activation) on HTTP/2 (`webchannel.sandbox.google.com`). *(Optional: add 3 trials on HTTP/3-started `webchannel.googleapis.com` for direct contrast with the same logging.)* | What distinguishes new HTTP/2 connections that fail at ~8–12 s (`-1001`/`-1004`) from those that run to the 45 s watchdog — DNS lookup, TCP connect, or TLS? | Per-attempt handshake start/end and SDK error time; individual `domainLookup`, `connect`, and `secureConnection` start/end dates (noting which are `nil`); sanitized `remoteAddress` (per-trial label and address family); whether the preflight resolved DNS (`domainLookup` on preflight vs. blocked handshake); underlying error fields; `NWPathMonitor` trace |

Follow §10.3 and [lessons learned](../benchmark/networking-failures/lessons-learned.md)
for publication: relative times and sanitized per-trial labels only, keeping raw
logs, addresses, and qlogs local.

## 11. Mobile `fail_fast` verification (F1–F6)

[#167](https://github.com/google/net_http/pull/167) adds
`WCOptions.clientNetworking` (`WCClientNetworkingLegacyWeb` and
`WCClientNetworkingMobile`, defaulting to `WCClientNetworkingMobile`) and
extends `WCInternalChannelParams.failFast` when `clientNetworking` is
`WCClientNetworkingMobile`. Build the demo app from #167 (or `main` once #167
lands).

### 11.1 Unit tests (Xcode / Simulator)

Because `Build iOS Demo App` CI builds the demo app without running
`WebChannel`'s CocoaPods `test_spec`, run the pod unit tests once in Xcode
against #167 (in particular `WCWebChannelClientWireTest` and
`WCChannelRequestTest`, including the 3 `NSInvocation`-based OCMock stubs).

Deterministic protocol races and edge cases are covered directly by
`WCWebChannelClientWireTest` and do not need to be reproduced against staging:

- dead (`[1,5,10]`) and missing (`[0,0,0]`) back-channel heuristics skipped;
- `WCRequestErrorCodeAbort` after HTTP 200 (and delayed abort ignored after
  self-close);
- mid-chunk transport error after HTTP 200 (`BadData`);
- POST acked-then-transport-error (clears `nonAckedMaps` before the flush
  callback) vs. transport error before ack (keeps `nonAckedMaps`);
- failed POST not folded into an already-scheduled forward request;
- early POST sent while `OPENING` rejected with `400 Unknown SID` under
  `nonBlockingSend` (requeued once and re-sent; second `Unknown SID` fatal;
  non-early POST `Unknown SID` fatal; early POST network error fatal).

### 11.2 Prerequisite opt-in demo-app harness hooks

`WebChannelService.swift` already sets `WCInternalChannelParams.shouldFailFast = true`
when `NETTEST_FAILFAST=1`. Before running F1–F6, add three small opt-in hooks
(gated behind `NETTEST_AUTORUN=1`, leaving normal launches unchanged):

- **`clientNetworking` selector (`WebChannelService.swift`):** read
  `NETTEST_CLIENT_NETWORKING` (`mobile` default, `legacy_web` sets
  `options.clientNetworking = .legacyWeb`), and log both `clientNetworking` and
  `failFast` in the connect options summary / structured log.
- **SDK warnings (`TestAppSupport.swift`, `TestAppLogger.logWarning(_:)`):**
  emit `NetworkFailureLog.emit("sdk_warning", ["text": message])` (currently
  only prints to stdout) so `"HTTP transport error <N> after 200 (<rid>)"` is
  recorded in the JSON trace.
- **Close snapshot (`WebChannelService.swift`, `webChannelClosed(_:)`):** read
  `(client as? (any WCWebChannelClientReadWrite))?.runtimeProperties` and
  include `nonAckedCount` (`runtimeProperties.nonAckedMessages.count`) and
  `lastStatusCode` (`runtimeProperties.lastStatusCode`) on the `"closed"` event.
  (Read `nonAckedMessages` at close, not in `encounteredError`, because the
  closed-channel snapshot is captured during `onClose`.)

### 11.3 Common requirements

Follow §10.1 (physical iPhone, fixed AP, router-side filtering for blackholes
rather than Network Link Conditioner, both HTTP/2 on
`webchannel.sandbox.google.com` and HTTP/3-started on
`webchannel.googleapis.com`). Set `NETTEST_TRANSPORT_LOG=1` (plus
`NETTEST_HTTP3=1` for HTTP/3) and at least 3 repetitions per case and protocol
unless noted.

### 11.4 Cases

| ID | Case | Options & method | Expected (with #167) | Record |
| --- | --- | --- | --- | --- |
| F1 | **Idle stream, router-side blackhole (60 s)** | `mobile` (default), `NETTEST_FAILFAST=1`, idle stream. Wait for the back-channel GET (`RID=rpc`) to receive HTTP 200 and initial data/noop, then activate a 60 s router-side blackhole. | If `URLSession` fails the open GET after HTTP 200 (e.g. `-1001` or `-1005`), the SDK emits `sdk_warning` `"HTTP transport error ... after 200 (rpc)"` and immediately fails with `WCWebChannelClientErrorRequestFailed` (code 1), `lastStatusCode == 200`, `nonAckedCount == 0`, and **0 back-channel retries** (1 total `RID=rpc` GET; no silent `a1` replacement). If `URLSession` stays silent, the 45 s watchdog fires once and fails immediately with code 1 and 1 total `RID=rpc` GET. | Fault start, GET failure/timeout time, `transport_error`, `sdk_warning`, total `RID=rpc` GET count, `error` code/time, `closed` (`lastStatusCode`, `nonAckedCount`), protocol, `NWPathMonitor` |
| F2 | **Idle stream, L3 down (15 s)** | `mobile`, `NETTEST_FAILFAST=1`, idle stream. After the back-channel GET receives HTTP 200, drop L3 (airplane mode, or Wi-Fi off with cellular disabled) for 15 s, then restore (compare against T9). | Open GET fails promptly on L3 loss (e.g. `-1005` / `-1009`); channel aborts immediately with code 1 (`RequestFailed`) and **1 total `RID=rpc` GET** (0 retries; does not wait through retry backoff or recover when L3 returns). | L3-down time, `transport_error`, `sdk_warning` (if status was 200), total `RID=rpc` GET count, `error` time/code, `closed` fields, protocol |
| F3 | **Pending POST, router-side blackhole (60 s)** | `mobile`, `NETTEST_FAILFAST=1`. Activate the router-side filter, then trigger 1 echo send (`nettest.send`; compare against T16 / N11 T7). | Forward POST fails on its first transport error or 10–20 s watchdog with **0 forward retries** (1 total non-handshake POST). Channel aborts immediately with code 1 (`RequestFailed`) and `nonAckedCount == 1` at close. If the back-channel GET fails first, total `RID=rpc` GETs is still 1 and `nonAckedCount == 1`. | Send time, POST and GET timelines, `error` time/code, `closed` (`nonAckedCount`, `lastStatusCode`), protocol |
| F4 | **Clean idle rotation + clean close (180 s, no fault)** | `mobile`, `NETTEST_FAILFAST=1`, idle stream for 180 s with no fault injection (compare against N6), then send `nettest.close`. | Each ~60 s server-side GET rotation finishes with no transport error (`WCRequestErrorCodeNoError`) and opens a replacement GET cleanly: 0 `sdk_warning` entries, 0 `error` events, and 3 clean rotations in 180 s. Closing via `nettest.close` produces no spurious `error` event from the self-abort (even with `stopFetchingTriggersCompletionHandler = YES`). | Per-GET start/end times and status, any `transport_error` or `sdk_warning`, total GET count, clean-close `error`/`closed` events, protocol |
| F5 | **Controls: `legacy_web` and `failFast = NO`** *(×2–3 per protocol)* | **F5a:** `NETTEST_CLIENT_NETWORKING=legacy_web`, `NETTEST_FAILFAST=1`; run F2 (L3 down 15 s) or F1 (60 s blackhole) on an idle stream. **F5b:** `mobile` (default), `failFast` unset (`NO`); run F2 (L3 down 5–10 s, then up) or F1 (60 s blackhole). | **F5a:** back channel still retries (≥ 2 `RID=rpc` GETs) and emits no error-after-200 warning (optional spot-check: a pending POST still has 0 forward retries). **F5b:** unchanged baseline behavior — back channel retries and recovers on the same session when the outage ends (no new handshake). | `RID=rpc` GET count, `sdk_warning` absence, recovery vs. error outcome, protocol |
| F6 | **Wi-Fi → cellular handoff** *(optional)* | `mobile`, `NETTEST_FAILFAST=1`, idle stream (compare against T12 / N10). Turn Wi-Fi off with working cellular enabled. | If iOS migrates seamlessly without failing the `URLSession` task, the channel stays open with 0 errors. If `URLSession` fails the in-flight GET (e.g. `-1005` after 200), mobile `fail_fast` aborts immediately with code 1 and 0 retries instead of opening a replacement GET over cellular. | `NWPathMonitor` transition, whether the GET stayed open or failed with `transport_error`, `sdk_warning`, `RID=rpc` GET count, `error` / `closed`, protocol |

### 11.5 Reporting

Follow §10.3 and [lessons learned](../benchmark/networking-failures/lessons-learned.md):
publish relative times and sanitized per-trial labels under
`webchannel/benchmark/networking-failures/<date>/report.md`, and keep raw logs,
addresses, and qlogs local.
