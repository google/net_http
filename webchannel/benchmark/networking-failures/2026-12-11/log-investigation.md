# Round 2 follow-up on transport errors and Wi-Fi path changes

This report follows up on the three open questions in
[#151](https://github.com/google/net_http/pull/151#issuecomment-7660054079)
using the recovered N12 qlogs, existing attempt records, and an AP authentication
log export.

## N12 running h3 GET

In the run that logged `-1001`, the main trace ends at **25.564 s** with a
client-side `PACKET_SENT` record containing a 1-RTT QUIC `CONNECTION_CLOSE`
frame. The frame has transport error code 0 and no reason string. Immediately
before that, recovery metrics reduce packets and bytes in flight to zero.
The trace has no separate `connection_closed` event. The last PING at
24.560 s shares its packet only with PADDING. The comparison run also ends
with a client-side close frame with transport code 0 and no reason string,
at 50.173 s. The close record does not identify the cause of the URLSession
error or establish that the peer received the frame.

The other 16 traces in the first run start at these offsets from the main
trace's first event, in seconds:

```text
25.576  25.680  25.939  26.197  26.455  26.710  26.964  27.221
27.477  27.730  27.988  28.245  28.501  28.755  29.010  29.264
```

The earliest starts about 12 ms after the main trace's last event. Each
contains ten outgoing QUIC Initial packet records, with CRYPTO and PADDING
frames, and no incoming packet records. The qlogs omit the destination
hostname, so these traces cannot establish whether the attempts went to the
WebChannel host or account for activity outside the captured traces.

The Wi-Fi probe uses the configured WebChannel host, but opens an independent
TLS `NWConnection` and sends an HTTP/1.1 HEAD once ready. It does not use the
WebChannel URLSession or share its QUIC connection. The N10 first probe
timeouts were reported 28.719–28.937 s after filter activation was verified.
Subtracting the configured 8 s timeout estimates the start at 20.719–20.937 s.
Four of six running GET failures preceded the corresponding estimated probe
start. This estimate assumes the timeout fired as scheduled and does not
account for host log delivery delays. The summaries do not retain the actual
probe start for N12. The transport error record contains the error domain and
code, without the underlying NSError or CFStream fields.

## New connections during a router filter

For attempts starting and failing within the verified filter interval,
the [N2/N3](../2026-12-07/report.md), [N7](../2026-12-10/report.md), and
[N10](report.md) records reproduce the split below. The selection requires
transaction metrics reporting no reused connection and excludes `-1009`.

| Baseline configuration | Earlier transport error | 45 s watchdog |
| --- | --- | --- |
| h2 | 7 × `-1001` at 7.94–8.97 s and 2 × `-1004` at 10.35–11.75 s | 8 |
| h3 | 1 × `-1001` at 24.25 s | 16 |

None of these 34 attempts has a recorded request or response start. The
available fields do not identify whether DNS or connection establishment was
in progress. The h2-configured T8 outlier failed at 8.35 s from filter
verification, or about 7.95 s from the POST start. Its transaction protocol
was unknown. See the [N11 attempt data](n11-analysis.json).

## Wi-Fi path transitions and AP authentication

The AP export contains successful authentication records for both test
devices. In five of the six trials with an unsatisfied path during the filter,
an authentication for the test device appeared near the estimated path change.
The sixth trial, N2 h2 with the 250 s filter, had an authentication shortly
before filter activation and none during the filter. The comparison assumes
the AP used local time. The AP clock offset was not measured, and some trial
times could only be bounded using the local trial directory creation time.

In the two trials where the path recovered during the filter, no authentication
was logged in the estimated interval between the unsatisfied and satisfied
events. Relative to host receipt of filter-active verification, these events
were at 87.27 s and 116.79 s for N2 h2, and at 40.19 s and 49.42 s for
N10 h3-started, both with 250 s filters. The AP export has no association or
disconnection events. The timing identifies candidate events for comparison
but cannot distinguish Wi-Fi reassociation from a change in iOS path state
while the station remained associated.

Only relative times and aggregate observations are included here. Raw qlogs
and AP logs remain local.
