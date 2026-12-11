# Lessons from iOS networking-failure experiments

These are empirical observations and practical guidance from the 2026
physical-iPhone WebChannel experiments, not guarantees about all iOS versions,
networks, or future client implementations. The SDK was unchanged. Follow the
linked reports for trial counts, exclusions, protocol evidence and timing.

## What the experiments taught us

### A network outage is not a single failure mode

Turning an interface off, silently dropping traffic, handing a connection to
another interface, and suspending an app exercise different mechanisms. A
path may remain satisfied while traffic is unreachable; in the router-filter
experiments most trials did not observe an unsatisfied `NWPathMonitor` event.
Do not use path state as proof that packets are flowing, or probe timeouts as
proof that the OS considers a path down. Test each failure mode separately.
See [router-filter results](2026-12-07/report.md#n2-router-side-blackhole)
and [interface outages](2026-12-10/n1-continuation.md).

Short outages and handoffs often recovered without an SDK error; longer
outages could exhaust retries or outlive the server session. Recovery depends
on retry timing, path observations and session age, not just the requested
duration of the fault. During suspension, record the age of the last GET at
foreground as well as the time suspended: these are different quantities.
In the tested SE runs, 30 s and 60 s suspension holds resumed, while 90 s and
110 s holds produced SDK error 4; the sampled last-GET ages bracket a range,
not an exact universal expiry threshold. See [round 2](2026-12-07/report.md)
and the [iPhone 17 suspension observations](2026-12-11/report.md#os-suspension-n4).

### Protocol and transport evidence must be per transaction

An h3 baseline does not imply that all later requests use h3: some
h3-started trials recorded h2 after a fault. Record negotiated protocol in
task metrics where available and leave missing values unknown. In automated
runs, the demo's editable URL field may show a different default from the
endpoint supplied to the runner; audit the actual endpoint and baseline
transaction rather than the displayed field. A handshake blocked before
negotiation cannot itself establish h2 or h3; a separate preflight only
establishes the configured starting condition. See the [endpoint audit](2026-12-11/report.md#endpoint-audit-and-remaining-coverage)
and [N11](2026-12-11/n6-n11-n12.md#n11-router-side-t7-and-t8).

During Wi-Fi/cellular handoff, task-metric `isCellular` did not reliably
describe the interface of a migrated h3 connection. Combine path monitoring
with packet-interface evidence when the actual interface matters. The
observed handoffs retained the session without an SDK error, but captures
with drops or incomplete coverage cannot prove packet absence. See the
[fixed-AP handoffs](2026-11-24/buffalo-fixed/report.md) and
[iPhone 17 cellular observations](2026-12-11/t12.md).

Different transport failures can change retry and give-up timing. The iPhone
17 h3 router-filter trials sometimes logged `-1001` on a running GET before
the watchdog, while another qlog trial reached the watchdog. The tested
iPhone 17 and SE used different iOS versions, so device and OS effects are
confounded. Correlated GET/POST errors and matching endpoint tuples do not
alone prove that the underlying connection was torn down. See [N10](2026-12-11/report.md)
and [N11/N12](2026-12-11/n6-n11-n12.md).

### Test the fault, not just its configuration

In these tests, Network Link Conditioner 100% Loss and Xcode condition-inducer
acknowledgements did not establish a continuous blackhole of an existing
WebChannel stream: new interface-bound probes timed out while the existing
stream continued delivering noops. One callback might be buffered; repeated
callbacks throughout the condition are stronger contrary evidence. Do not
equate a selected profile, an API acknowledgement, or failed new connections
with verified loss on an existing stream. The mechanism remains unproven.
See [NLC and inducer diagnostics](2026-12-07/report.md#n3-diagnostic-attempts-fault-application-needs-independent-verification).

The scoped router filter gave stronger evidence: verify a working baseline,
independent in-fault probes, filter state and removal, the existing stream's
callbacks, and a post-restore probe. Even that evidence does not prove every
packet of an existing flow was dropped. Use a separate management path and a
verified timed rollback, and restore temporary router and bridge changes.
For partial impairment, specify whether loss and delay apply per direction;
the Linux bridge itself changes the network path. See [N11](2026-12-11/n6-n11-n12.md#n11-router-side-t7-and-t8)
and [N8](2026-12-10/n8.md).

### Server behavior and observation windows matter

An initial first-GET reset around 60 s was reproduced on both protocols and
traced to the staging server. After the server fix, all six N6 runs received
three noops and opened the next GET without an SDK error; the h3 qlogs showed
FIN on the inferred first-GET stream. The h2 app logs did not independently
establish END_STREAM. Intentional qlog-session shutdown produced a later
cleanup error outside the observation window: do not attribute it to the
first GET. See [N6](2026-12-11/n6-n11-n12.md#n6-first-back-channel-get).

Under 10% or 30% loss per direction or 1000 ms added delay per direction,
the N8 observations recorded no SDK errors or `TIMEOUT:` logs. Each
protocol/traffic/condition combination was observed only once. Callback
counts and gaps covered the full app run, and messages lacked unique IDs;
these data do not establish per-message latency or absence of loss and
duplicates. See [N8 limitations](2026-12-10/n8.md).

## Make future comparisons reproducible

- Record the actual device, OS, endpoint, negotiated protocol, AP association
  and topology, radio and cellular conditions, power/data modes, app state,
  and measurement method. Fix the AP when comparing runs. Earlier tests had
  an unexpected AP association, and some traversed a Linux box; per-trial
  BSSID was not independently captured. See the [topology correction](network-topology-note.md).
- Treat user-operated switches and OS callbacks as observed intervals, not
  exact physical transition times. Separate host receipt times, device times
  and qlog-relative times unless clocks have been aligned. Track interruptions,
  dialogs, failed preflights and retries without silently counting them as
  completed trials.
- Use application-level unique message IDs and precise fault-window markers
  when testing loss, duplication or latency. Record per-attempt errors and
  transaction metrics; qlog stream associations inferred from request order
  and endpoint-tuple equality have limits.
- Preserve raw captures and logs locally. Before publication, remove device,
  network and session identifiers, payloads, local paths and absolute times;
  use relative timing and per-trial labels where they preserve the needed
  evidence. Report capture loss and uncertainty instead of making claims from
  absence alone.

The [round 1 close-out](summary-2026-11-21.md), [round 2 reports](2026-12-07/report.md)
and [final baseline follow-up](2026-12-11/n6-n11-n12.md) retain the detailed
results and qualifications behind this guide.
