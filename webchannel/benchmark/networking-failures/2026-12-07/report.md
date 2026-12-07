# Round 2: partial results (December 7–8, 2026)

The ten initial N3 condition-inducer observations are **diagnostic only**;
ten subsequent router-filter observations are reported separately below.
An early N9 h2 attempt was interrupted after the operator briefly opened Control Center; the app became inactive and that attempt is excluded. Both h2 and both h3 observations completed; AP identity is operator-reported and BSSID remains unconfirmed. N6 awaits the maintainer's
explicit notification that the server fix is deployed and verified.


## Session and baseline
The operator selected the Buffalo WSR-3200AX4S-BK on 5 GHz, channel 36,
80 MHz; 2.4 GHz is disabled, other Wi-Fi networks do not auto-join, cellular
and the phone's Network Link Conditioner were off. The reported 5 GHz wireless MAC address
was unchanged after N3, but its mapping to the connected SSID's BSSID remains
unconfirmed. Channel was reported unchanged after N3. Those checks are before
and after the batch, not independently recorded for each trial.

From a wired Mac (en6) to the operator-reported AP LAN IP, 120/120 ICMP
requests returned; min/mean/max 0.807/1.275/6.749 ms. This is a wired LAN/AP
baseline, not a measurement of the iPhone's radio latency or loss. See
[baseline](session-baseline.json) and [log](ap-lan-baseline.log).

The instrumented demo was rebuilt from the same client sources as main and
re-signed; Xcode 27.2 required the build-time deployment target 17.0. An initial
launch was rejected before any fault and is [excluded](n3-h2-r1-exclusion.json).
A later pre-fault start with an inactive app was also interrupted; the operator
closed the cellular-off dialog before rerunning. Neither is a completed trial.

## N1 cellular-only preflight
The operator disabled Wi-Fi, enabled cellular, and reported docomo with a 5G
display (5G Auto, standard data mode). The baseline app
path was cellular without Wi-Fi and the cellular-bound probe succeeded. During
75.1 seconds after the operator enabled the cellular-only Mobile 100% Loss
profile, four new cellular-bound probes timed out, while the existing h2
back-channel delivered noop callbacks at about 20.89 and 51.44 seconds.
The post-disable cellular probe succeeded. This is not proof of a continuously
blackholed existing connection.

Subsequently, 50- and 90-second NLC-on conditions were each run three times
on h2 and three times on h3. All 48 independent cellular probes timed out,
but every 50-second observation delivered two back-channel noops and every
90-second observation delivered three. None recorded an SDK error; each
post-disable cellular probe succeeded. Recorded transactions matched the
starting protocol. These are NLC-on observations, not verified continuous
blackholes. See [cellular analysis](n1-cellular-analysis.json). The 250-second
condition and cellular off/on (T9) cases have not been run.

## N2 router-side blackhole
The same scoped router filter and independent Wi-Fi probes were used for
three h2 and three h3-started observations at each of 90 and 250 seconds.
Every trial had four in-fault Wi-Fi probe timeouts, a successful pre-fault
probe and a successful post-restoration probe; no back-channel body callback
was observed during the filter interval. Filter removal was verified after
each trial. These observations support loss of reachability but do not prove
that every packet of the existing connection was dropped.

All six 90-second observations had a back-channel body callback after filter
removal and no SDK error. All six 250-second observations produced SDK error 1
while the filter was active, approximately 95.0–187.6 seconds after the
verified activation for h2 and 195.1–206.0 seconds for h3-started. A sampled
`NWPathMonitor` unsatisfied event appeared in one h2 250-second observation
at approximately 87.3 seconds; the other eleven trials did not record one.
Times are host receipt offsets and do not establish the exact instant of the
network transition. All three h3-started 90-second observations recorded later
h2 transactions; unknown protocol metrics remain unknown. See
[per-trial router analysis](n2-router-analysis.json).

For the NLC comparison, the operator manually enabled the 100% Loss preset on
the iPhone and acknowledged the setting after returning to the app. Three
observations per protocol at each of 90 and 250 seconds were completed. All
48 independent Wi-Fi probes timed out and post-disable probes succeeded. In
nine of the twelve observations, repeated back-channel noop callbacks were
delivered approximately 30 seconds apart while the profile was enabled; the
other three had one callback each, for which buffering cannot be ruled out.
Consequently these NLC-on observations cannot be treated as equivalent to a
continuously verified blackhole of the existing stream. The 90-second runs had
no SDK errors. Of the 250-second runs, one h2 and two h3-started runs recorded
SDK error 1; `NWPathMonitor` recorded unsatisfied during the two h3-started
error runs, and not in the other ten observations. One h3-started 90-second
run and one h3-started 250-second run recorded later h2 transactions. See
[per-trial NLC analysis](n2-nlc-analysis.json). These timings begin at the
operator acknowledgement, not at the precise setting transition.

Before those trials, in an operator-controlled
smoke test using the 100% Loss preset, four independent new Wi-Fi probes timed
out during 75.1 seconds of observation, but the existing back-channel
delivered noop callbacks at approximately 15.30, 15.44 and 45.24 seconds.
Wi-Fi probing succeeded again after the operator's disable acknowledgement.
The first two callbacks were only 0.14 seconds apart; individual callback
times do not establish their wire arrival times. Nonetheless, the later noop
prevents qualifying this as a continuously blackholed existing channel. The
operator confirmed that the preset stayed selected and enabled throughout the
observation. Earlier automated
condition-inducer diagnostics had likewise shown that acknowledging a loss
profile did not establish that an existing stream was blocked. The fixed-AP
per-trial BSSID limitation described above also applies here.

In the first h2 NLC-on observation of 90.17 seconds after the operator's enabled
acknowledgement, four Wi-Fi probes timed out and one back-channel noop callback
was seen 6.95 seconds after observation began. Its potential buffering makes
the existing-stream result inconclusive. The operator reported that two Enter
presses were needed: the console-capture child inherited terminal input and
could consume it. This affected the timing of acknowledgements in the smoke
and this observation; the script was changed for subsequent trials to give
capture processes EOF on standard input. The exact profile transition time
was not measured in either observation. Recovery was verified by an HTTP
probe after the disable acknowledgement.

## N3 diagnostic attempts: fault application needs independent verification
Ten observations were started with a positive measured baseline POST protocol,
then the Xcode condition-inducer advertised/acknowledged 100% loss and reported
active for approximately 120 s. Per-trial events and attempt summaries are in
[n3](n3/) and [n3-analysis.json](n3-analysis.json). Three show repeated server
noop responses at approximately 27, 57, 87 and 117 s after the helper's enable
acknowledgement. Those observations are incompatible with a continuously
verified 100% blackhole. Four others have a single response about 27 s after
enable, whose possible buffering cannot be excluded. Three lack responses in
the interval, but no independent data-plane probe was used. The device-side
condition status alone does not prove real traffic loss. Thus none of the ten
is counted towards the required five qualified trials per protocol.

The preliminary runner observations were h2 3 resumed / 2 SDK error 4 and
h3-started 1 resumed / 4 error 4; these are retained solely as diagnostics,
not compared as valid N3 outcomes. Several errors followed HTTP 400. Two h3
runs also have later h2 transactions. One h2 path was observed unsatisfied;
other diagnostic runs did not record an unsatisfied path. First-GET -1017
appeared in two h3 runs; the server fix remains unconfirmed. The later router-filter observations are reported separately below.

Host-receipt offsets do not establish packet-loss onset or exact physical
switching time. Missing task metrics or unknown protocol values are preserved
as unknown. Per-attempt observed statuses, errors, task metrics and timestamps
are retained; failed attempts need not have all fields. Raw full device logs
remain local and published evidence masks device/session identifiers.

The Network Link condition was independently read back inactive after the
series. N9 is a no-fault idle measurement and does not depend on the uncertain
fault application. Full N1–N10 coverage is not yet complete.

## Independent Wi-Fi probe follow-up
A new, opt-in interface-bound TLS probe received an HTTP response before loss,
timed out in all four probes during the 120 s induced condition, and received
an HTTP response again after release. Nevertheless the existing WebChannel
back-channel delivered four noop callbacks during that same period, at roughly
18, 48, 78 and 108 s after the enable acknowledgement. These observations
suggest new-connection reachability and an existing connection can behave
differently; they do not establish the underlying cause. The measurement was
excluded despite the automatic runner reporting receive-resumed: probe timeouts
alone are insufficient to establish that the existing stream was blackholed.
The subsequent router-filter observations below used additional data-plane checks.

## N3 router-side filter observations
The [router-side method](router-fault-plan.md) was subsequently exercised in a
short smoke test and ten approximately 120-second observations, five starting
on each protocol. Each observation had four independent Wi-Fi-bound HTTPS
probes time out during the filter interval, successful probes before and after,
and no back-channel response callback during that interval. The filter and
its scheduled cleanup were verified removed after each attempt. These samples
support an effective outage but do not prove that every packet on the existing
connection was dropped. The per-trial connected BSSID was not independently
recorded.

Per-trial timing, probe outcomes and protocol counts are in
[the router analysis](n3-router-analysis.json).

All ten produced an SDK error: h2 had two code 1 and three code 4; h3-started
had one code 1 and four code 4. Later transactions fell back to h2 in four of
the five h3-started observations. The error callback timing relative to the
host's verified filter removal varied: h2 code 1 occurred about 22–26 seconds
before verification and code 4 about 4–5 seconds after; h3 code 1 occurred
about 4 seconds before and code 4 between 0.22 seconds before and 4.24 seconds
after verification. The callback 0.22 seconds before verification occurred
after the removal request, during the removal window. Host receipt times do
not establish the precise instant when packet forwarding resumed.

One h3 attempt was repeated after its first post-restoration probe timed out;
another stopped before applying the fault while an iOS alert was visible.
Those interrupted attempts are excluded and retained locally.

## N4 OS-observed suspension
After the operator enabled UI Automation, 24 observations completed: each of
h2 and h3 was tested three times at each requested suspension hold of 30, 60,
90 and 110 seconds. The initial permission-interrupted attempt was excluded.
XCTest observed the OS's suspended state and the same process after resume;
the state observation is sampled and does not provide exact kernel timestamps.

For both protocols all three observations at 30 and 60 seconds resumed echo
without an SDK error, while all three at 90 and 110 seconds produced SDK error
4. The last back-channel GET at foreground entry was approximately 67.66–68.26,
97.14–97.34, 127.62–127.89 and 147.11–148.22 seconds old, respectively. This
age includes the time before suspension; these observations do not locate an
exact expiry threshold. Lifecycle, SDK timeout and response events are app
callbacks, not wire-level timestamps. The per-run measurements and additional
limitations are in [N4 analysis](n4-analysis.json).

## N5 short repeated Wi-Fi interruptions
The operator used Settings to turn Wi-Fi off and on three times per trial,
with cellular and Network Link Conditioner off. After calibration, ten h2
and ten h3-started observations completed. The controller requested a
0.5-second hold after observing an offline path and a 10-second online wait
after recovery checks. The resulting 60 observed offline intervals were
4.50–7.57 seconds (median 5.49); neither these sampled path intervals nor
the requested online wait establish exact packet-level transition times.

All 20 runs reported an echo after the three cycles, with no SDK error. The
h3-started runs all had an h3 baseline; four also recorded subsequent h2
transactions, and each run included six transactions of unknown protocol.
The h2 observations also included unknown-protocol transactions, so missing
metrics must not be treated as proof of protocol continuity. Per-run outcomes,
intervals, protocol counts, and attempt numbers starting in each sampled
offline-to-next-cut window are in [N5 analysis](n5-analysis.json). These time
windows do not by themselves prove which cut caused an attempt.

An initial calibration run had substantially longer offline intervals
(10.38–14.09 seconds) and is not counted among the 20. One h2 run was excluded
after the operator reported extra Wi-Fi switch movements; the retained repeat
replaced it. One h3 attempt failed its baseline protocol check before any
cut and was repeated. All excluded records are retained locally.

## N9 long-lived idle channel
The first h2 run completed 1800.9999 s with no SDK error; all 33 completed
task transactions reported h2. The back-channel was started 31 times, with
30 consecutive start intervals of 60.006–60.207 s (median 60.058 s). Thirty
requests show completion with status 200; the final request was intentionally
closed at the end of observation. The foreground app and wired transport were
verified, although the connected BSSID was not independently recorded. See
[h2 run 1](n9-h2-1/analysis.json). The first h3 run also completed 1801.000 s without SDK error; 33/33
completed task transactions were h3. Its 31 back-channel starts had 30
intervals of 60.006–60.113 s (median 60.057 s). The first two GETs emitted
NSURLErrorDomain -1017 about 60.1 s after their respective starts; the SDK
continued. One GTMSessionFetcher -7 was recorded 0.434 s after idle end during
intentional cleanup. No QUIC frames were captured in N9, so the end mechanism
of these GETs is not established. See [h3 run 1](n9-h3-1/analysis.json).
The second h3 run also completed 1801.0 s with no SDK errors and 33/33
completed transactions h3. Its 31 GET starts had 30 intervals of
60.006–60.113 s (median 60.052 s). Again, the first two GETs reported -1017
at about 60.1 s; a later -7 occurred 0.49 s after idle end during cleanup.
See [h3 run 2](n9-h3-2/analysis.json). The second h2 run is reported below.

The second h2 run completed 1801.000 s without SDK error; all 33 completed
task transactions were h2. Its 31 GET starts had 30 intervals of
60.005–60.229 s (median 60.058 s). Opt-in transport logging, added after the
first run, recorded NSURLErrorDomain -1005 at about 60.2 s on the first GET;
the SDK continued. A GTMSessionFetcher -7 was recorded 0.516 s after idle end
during intentional cleanup. See [h2 run 2](n9-h2-2/analysis.json).

All four N9 durations completed with no SDK-visible errors and wired transport
confirmed before and after. The first h2 run lacked underlying transport-error
logging, while the second has it; neither absence nor presence of unobserved
errors is inferred for the first. The requested per-trial BSSID was not
independently recorded, so the AP identity limitation remains.

## Remaining work
The session was paused at the operator's request. N1 still needs the
250-second cellular NLC-on observations and cellular off/on cases; the
profile's effects on existing traffic limit any blackhole interpretation.
N6 is waiting for the maintainer to confirm deployment and HTTP/2/3 checks.
N7 (low-power and low-data modes), N8 (partial loss and delay), and N10
(second device or iOS, if available) remain untested. The observations and
their AP-identity, timing, and protocol limitations are described below.
Detailed device, router and packet logs remain local; the checked-in analyses
do not constitute full raw packet captures.
