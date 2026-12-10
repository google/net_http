# N2: 60-second router-filter follow-up

Following the maintainer's request in PR #151, the same router-side filter
method was used for three h2 and three h3-started idle-channel observations
on the fixed Buffalo AP. The operator confirmed the phone's Wi-Fi address,
and a new short smoke test checked the changed IPv4/MAC mapping, scheduled
release, independent Wi-Fi reachability and cleanup before the batch.
Cellular and Network Link Conditioner were off. Per-trial connected BSSID
was not independently recorded.

Each observation had at least three independent in-fault Wi-Fi probe timeouts,
no back-channel body callback during the active interval, and a successful
post-disable probe. The filter was verified inactive after every trial.
All six recorded a back-channel callback after the disable request, and none
recorded an SDK error. This supports effective outage but does not prove that
every packet of the existing stream was dropped.

For h2, the first callback's host receipt was 1.506–7.641 seconds after the
disable request, and 1.085–7.212 seconds after inactive configuration was
verified. For each h3-started run, the first callback arrived 0.176–0.281
seconds after the request but 0.141–0.249 seconds before verification. It
therefore fell within the removal window; neither the exact filter-removal
instant nor its post-removal latency is established. All three h3-started
observations recorded later h2 transactions. Unknown metrics remain unknown.

Host receipt times bracket control commands and callbacks; they are not wire
arrival times. See [per-attempt analysis](n2-short-analysis.json) for probe
outcomes, sampled path changes, protocol counts and request attempts. Raw
device and router logs remain local. Six trials are complete; the separate N7 and N8 follow-ups are reported in
this directory. N10 and N6 remain pending.
