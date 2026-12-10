# N7: Low Power Mode observations

The operator enabled Low Power Mode, left Wi-Fi Low Data Mode off, selected
the fixed Buffalo AP, disabled cellular and NLC, and confirmed USB connection.
The operator confirmed that Low Power Mode was on after the router batch but
had not watched its status continuously; therefore the mode's presence cannot
be independently asserted for every instant of those six runs. It was also
confirmed at the start of each guided Wi-Fi OFF/ON run.

Three h2 and three h3-started observations used approximately 50 seconds of
router-side filtering. All six had independent in-fault Wi-Fi probe timeouts,
verified filter removal and a successful post-restore probe, with no SDK
error. The h3 runs each yielded a nonempty qlog that was parsed. The qlog
contains sent PING frames, including bursts with varying spacing; packet
retransmission and fault periods must be considered before interpreting these
as normal keep-alive cadence.

Three h2 and three h3-started guided observations used a requested 10-second
Wi-Fi-off hold from the observed offline path. All six received an echo after
restoration and recorded no SDK error. Observed offline duration includes the
operator's switch and Wi-Fi reconnection time. Each h3-started run produced
and parsed qlog files; distinct traces/connections are not combined to infer
PING intervals. See [per-trial summaries](n7-low-power-analysis.json).

The separate Wi-Fi Low Data Mode condition is covered in
[n7-low-data.md](n7-low-data.md). Per-trial BSSID was not independently
recorded; operator settings, path observations, callback
times and qlog packet events do not establish exact physical transitions.
Raw qlogs and detailed device/router logs remain local.
