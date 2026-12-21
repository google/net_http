# iOS networking-failure experiments

**Start here:** the [2026-12-16 round 2 results and close-out](summary-2026-12-16.md)
(N1–N12 complete; round 1 item P1 closed; #162 log investigation recorded;
optional [N13–N14 diagnostics](2026-12-18/n13-n14.md) added in #165;
spec in [§10](../../specs/ios-networking-tests.md#10-round-2-additional-coverage)).
Earlier summaries: [2026-11-21 round 1 close-out](summary-2026-11-21.md) and
[2026-11-15 summary](summary-2026-11-15.md).

[Lessons learned](lessons-learned.md): cross-cutting observations, evidence
limits and guidance for designing future networking-failure experiments.

Round 2 dated reports:

- [2026-12-18 N13 and N14 diagnostics](2026-12-18/n13-n14.md): optional
  follow-up on iPhone 17 covering N13 (running HTTP/3 GET with expanded `NWPath`
  and underlying-error logging) and N14 (fresh HTTP/2-configured handshake with
  task-metric phase timestamps; #164, #165).
- [2026-12-11 log investigation](2026-12-11/log-investigation.md): follow-up on
  recovered N12 qlogs, new-connection failure timings, and AP authentication
  records (#162).
- [2026-12-11 N6, N11 and N12](2026-12-11/n6-n11-n12.md): first-GET fix
  verification (P1 closed), router-side T7/T8, and iPhone 17 HTTP/3 qlogs.
- [2026-12-11 N10 (iPhone 17)](2026-12-11/report.md) and
  [T12 cellular handoff](2026-12-11/t12.md): second device/OS (iOS 26.6.1).
- [2026-12-10 follow-up](2026-12-10/report.md): N1 cellular off/on, N2 60 s
  router filter, N7 Low Power / Low Data Mode, and N8 partial loss/delay.
- [2026-12-07 report](2026-12-07/report.md): N1 partial, N2 90/250 s router and
  NLC comparison, N3, N4, N5, and N9.

[Buffalo-fixed priority repeats](2026-11-24/buffalo-fixed/report.md): six M6
observations and six streaming h2/h3 handoffs after forgetting NEC and selecting
Buffalo 5 GHz. No sustained approximately 1 s PINGs were reproduced; every
handoff retained its SID without an SDK error, with cellular interface evidence.

[2026-11-24 PR #138 follow-ups](2026-11-24/report.md): P1 analyzes the first
GET's peer reset and immediate continuation; P2 adds one cellular-disabled M6
observation; P3 records a Settings-switch T12 handoff with actual cellular
packets despite non-cellular task metrics. Limits and cleanup are documented.
The supplementary [AP latency comparison](2026-11-24/ap-latency/report.md)
records three LAN ICMP trials per AP in the current placement, with the original
AP-selection limitation retained.

[2026-11-18 M6 qlog follow-up](2026-11-18/h3-m6-qlog/report.md): three 180 s
physical-iPhone h3 observations now include decoded PING frames and QUIC timeout
values. PING timing varies within runs; transport errors and the qlog capture
method are documented.

[2026-11-17 h3 follow-up](2026-11-17/report.md): legacy-host retries used h2,
then PR #133 identified the Google APIs endpoint. Actual WebChannel h3 is now
confirmed there. Fifty-one h3-started observations and final restoration checks
are recorded; 18 include h2 afterward. M6 PING cadence was still unmeasured at that stage; see the November 18 follow-up above.
Control Center operation, packet-interface evidence and task metrics are
reported separately; no blanket specification pass is claimed.

The [2026-11-16 follow-up](2026-11-16/report.md) adds 12 measurements: three T5
runs with the AP directly connected to the switching hub, and three OS-observed
suspension holds each at 45/60/75 s. All nine suspension trials resumed their
original sessions. HTTP/3 setup is recorded separately: the same iPhone uses h3
for a control host while the old sandbox endpoint used h2. That historical
endpoint blocker was resolved by PR #133; see the November 17 follow-up above.

**Network topology clarification:** T1–T8 traversed a Linux box. The operator
subsequently connected the AP directly to the switching hub, bypassing that box.
See the [operator-reported wiring change](network-topology-note.md) before comparing phases.
The [November 24 AP-selection correction](network-topology-note.md#ap-selection-correction-operator-report-2026-11-24)
records an unexpected NEC AP association. Linux bypass was reconfirmed, but
per-trial AP identity and identical radio conditions were not established.

The [2026-11-14 T13 report](2026-11-14/t13-summary.md) adds nine idle handoffs
to cellular with operator-configured cellular-only 100% packet loss. All three
50 s and all three 90 s requested holds resumed their original sessions; all
three 150 s requested holds ended after Wi-Fi restoration with HTTP 400 /
UnknownSessionID. Separate interface-bound preflight verified fault selectivity.

The [2026-11-14 suspension report](2026-11-14/suspension-summary.md) adds nine
T15 observations: 30 / 90 / 150 s OS-reported suspension holds, each repeated
three times. Short holds resumed the original session; medium/long holds ended
with HTTP 400 / UnknownSessionID after resume. The app is launched normally,
while a separate Apple UI-test target observes OS state and controls Home/resume.

The [2026-11-13 report](2026-11-13/report.md) adds 21 measurements in seven
three-repetition groups: T9 short/long network outages, T10 pending writes,
T11 flapping, idle and streaming Wi-Fi/cellular handoffs, and M1 idle baselines.
It links the per-trial logs, measured runner snapshots, timing deviations,
operator reports, and remaining work. One earlier handoff is reference-only;
one interrupted T9 attempt is excluded.

The [2026-11-12 automated summary](2026-11-12/automatic-native/summary.md)
records 36 physical-iPhone trials against the hosted staging generator, following
[PR #128](https://github.com/google/net_http/pull/128). It includes deviations
from the expected behavior, raw evidence, cleanup verification, and limitations.

That earlier suite covers T1–T8, three streaming-loss durations, periodic sends
(M5), and optional fail-fast (T16), each repeated three times. The later
human-operated runner covers real network outages and interface changes.
The later T13 handoff and T15 OS-observed suspension measurements are linked
above. Exact physical outage timing and underlying NSError details remain
limited; an observed control sequence is not an automatic test-case pass.
Earlier manual attempts remain separate in the [dated report](2026-11-12/report.md).

The [experimental tools](tools/README.md) use Foundation, Xcode's bundled private
DTX frameworks, Python's standard library, and `devicectl`. They need no new
third-party control library. An opt-in demo mode connects automatically and
records request, task-metric, path, lifecycle and main-loop events. The WebChannel
SDK implementation is unchanged.

The human-operated runner uses USB logging, advance instructions, a local
countdown, distinct sounds and optional Japanese speech. The operator switches
the phone settings; the runner observes device-clock path/lifecycle events,
checks matched echo responses, records results and cleans up the demo. An
additional idle mode needs no interface operations or app sends.

The controller verifies activation and deactivation, runs its hold timer locally,
and attempts cleanup on interruption. It is specific to the tested Xcode version;
host API acknowledgements are not measurements of exact packet-loss onset.
Published evidence masks device identifiers and normalizes console line endings;
see the [publication note](2026-11-12/automatic-native/publication-note.md).
