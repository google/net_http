# N7: Wi-Fi Low Data Mode observations

The operator selected the fixed Buffalo AP, enabled Wi-Fi Low Data Mode, and
disabled Low Power Mode, cellular data and NLC. USB was connected. The guided
Wi-Fi OFF/ON runner required a constrained Wi-Fi path at baseline and after
restoration. Per-trial BSSID was not independently recorded.

Three h2 and three h3-started trials used approximately 50 seconds of
router-side filtering. All six had independent in-fault Wi-Fi probe timeouts,
verified filter removal and a successful post-restore probe, with no SDK
error. No backchannel body callbacks were observed during the verified active
filter interval. Each h3 trial produced a parsed qlog. The h3-started trials
also recorded later h2 transactions. A callback that falls between the
disable request and verified removal cannot establish the exact recovery
latency from physical filter removal.

Three h2 and three h3-started guided trials used a requested 10-second
Wi-Fi-off hold, timed from the observed offline path. All six received an echo
after restoration and recorded no SDK error. Observed offline intervals were
13.98–16.74 seconds and observed restoration-to-echo intervals were 1.29–18.99
seconds; these include effects of manual operation and observation timing.
One h3-started trial recorded later h2 transactions. The h3 runs each produced
two parsed qlog files. A pre-start interruption and an offline/foreground
timeout were excluded; the latter was repeated as h2 trial 3.

The qlogs include sent PING frames. Fault-related packet retransmissions,
connection setup, trace boundaries and differing observation periods prevent
interpreting those frames alone as normal keep-alive cadence. See
[per-trial summaries](n7-low-data-analysis.json). Host receipt times and
independent probes do not identify exact packet-level transition times. Raw
qlogs and detailed device/router logs remain local.
