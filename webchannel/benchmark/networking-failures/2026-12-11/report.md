# N10: iPhone 17 Wi-Fi follow-up (December 10–11, 2026)

This follows the [iPhone SE report](../2026-12-10/report.md) and the second
device request in [#151](https://github.com/google/net_http/pull/151). The new
device was an iPhone 17 on iOS 26.6.1; the previous iPhone SE ran iOS 27.2.1.
Thus the observations compare a different device **and** OS version and do
not isolate the effect of either. The iPhone 17 had no cellular service.

The operator reported connection to the same Buffalo 5 GHz test AP, with
Network Link Conditioner, Low Power Mode and Wi-Fi Low Data Mode off. The
device was connected by USB. The connected BSSID was not independently
captured per trial. An initial 10-packet Mac-to-phone LAN ping received all
10 replies; this short sample is not a characterization of Wi-Fi quality.

| Case | Repetitions | Observation |
| --- | --- | --- |
| T2, requested 50 s router-side filter | 3 per protocol | 6/6 had no SDK error; four independent in-fault Wi-Fi probes timed out in every run and post-restore probes succeeded. |
| T5, requested 250 s router-side filter | 3 per protocol | 6/6 recorded SDK error 1 during the filter; post-restore Wi-Fi probes succeeded. |
| T9, requested 10 s Wi-Fi OFF/ON | 3 per protocol | 6/6 resumed echo without SDK error. |
| N4, requested 60 s OS-verified suspension | 3 per protocol | 6/6 resumed echo without SDK error, with the same observed process after resumption. |

## Router-side filter: T2 and T5

A target-specific short smoke test first checked the phone address mapping,
control-path availability, an independent Wi-Fi probe timeout during the
filter, scheduled release and cleanup. All 12 trials later verified inactive
filter configuration and an HTTP response on a post-restore Wi-Fi probe; no
back-channel body callback was observed during the verified filter interval.
These observations support an outage, but do not prove that every existing
stream packet was dropped. Router and callback timestamps are host receipt
times rather than exact packet-drop or release times.

For T2, host-observed active-to-disable-request intervals were 55.5–55.9 s,
longer than the requested 50 s. First back-channel body callbacks were
observed 3.64–17.58 s after verified inactive configuration in h2 and
0.075–1.28 s in h3-started trials. All three h3-started trials recorded later
h2 transactions; unknown transaction protocols remain unknown.

For T5, active-to-disable-request intervals were about 250 s. SDK error 1 was
observed 88.49–170.32 s after active verification in h2 and 154.50–230.12 s
in h3-started trials. Unsatisfied path callbacks appeared during two of these
six trials; these sampled observations do not establish the exact path-change
time or its cause. One h3 attempt failed its baseline protocol check before
the filter was applied and was excluded; its replacement is included above.

The SE's earlier [router-side 250 s observations](../2026-12-07/report.md)
also recorded SDK error 1 in all six trials. The sample is small and the
device and OS both changed, so the timing ranges are descriptive, not a
causal comparison.

## Wi-Fi OFF/ON: T9

The operator used the Settings Wi-Fi switch, returning to the app after each
change. The requested hold began when the app observed an offline path. The
observed offline periods were 14.23–15.44 s, including manual switching and
reconnection. Time from observed restoration to echo was 0.55–23.42 s. All
six resumed echo without SDK error. Two of the three h3-started trials
recorded later h2 transactions.

## OS suspension: N4

An external UI observer sampled the app in `runningBackgroundSuspended` for
60.08–61.00 s. The longest sample gap in each trial was about 1.03–1.05 s;
these samples bracket OS state rather than pinpointing kernel transitions.
All six trials observed the same process after foregrounding and resumed
echo without SDK error. At foreground, the last observed back-channel GET
was about 96.56–118.04 s old. The earlier SE trials also resumed echo in all
six 60 s suspension cases; their OS and device differ.

## Endpoint audit and remaining coverage

The demo's editable URL field still displays its old sandbox default during
automated runs. The runner separately passes `NETTEST_ENDPOINT`; the logged
experiment endpoint and task metrics show that h3 trials used
`webchannel.googleapis.com` and negotiated h3 on the baseline WebChannel
POST before any induced outage. The field itself is not evidence of the
connection target. Later h2 fallbacks are reported above rather than counted
as h3.

T12 (Wi-Fi to working cellular) was not run in the observations above because
cellular service was not yet available. The subsequent [T12 follow-up](t12.md)
was performed after cellular service became available. N6 was subsequently
run after the maintainer's confirmation; see the [N6 follow-up](n6-n11-n12.md).
See [sanitized per-trial and
per-attempt analysis](n10-wifi-analysis.json).
Raw device logs, qlogs and captures remain local; absolute times, device
uptime and local port numbers are omitted. Port labels indicate equality
only within a trial.
