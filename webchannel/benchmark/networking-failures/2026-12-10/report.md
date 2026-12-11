# Round 2: iOS networking follow-up (December 2026)

This continues the [December 7–8 report](../2026-12-07/report.md) and the
follow-up requested in [#151](https://github.com/google/net_http/pull/151).
The same iPhone SE and iOS version were used. Each cell below combines h2 and
h3-started runs; protocol evidence and exclusions are in the linked reports.

| Case | Observation | Evidence |
| --- | --- | --- |
| N1: cellular OFF/ON | At a requested 10 s hold, all 6 resumed echo with no SDK error; at 60 s, all 6 recorded SDK error 1 before restoration. | [N1 details](n1-continuation.md) |
| N2: 60 s router filter | All 6 had in-fault probe timeouts, verified filter removal and a post-disable callback, with no SDK error. h3 callback timing fell within the removal-verification window. | [N2 details](n2-short.md) |
| N7: Low Power Mode | Router filter and Wi-Fi OFF/ON each ran 3 times per protocol. All 12 had no SDK error; all 6 Wi-Fi OFF/ON runs resumed echo. | [Low Power Mode](n7-low-power.md) |
| N7: Low Data Mode | The same 12 observations completed without SDK error; all 6 Wi-Fi OFF/ON runs resumed echo. | [Low Data Mode](n7-low-data.md) |
| N8: partial loss and delay | Each of 3 conditions ran once per protocol and traffic pattern, for 12 five-minute observations. No SDK error or `TIMEOUT:` log was recorded. | [N8 details and limits](n8.md) |

In N8, 10% and 30% were independent loss settings in each direction; the
1000 ms delay was also applied in **each direction**. A temporary Linux
bridge was added to the AP path, so this condition was not identical to the
directly connected AP used in other follow-ups. The test does not establish
the absence of missing or duplicated application messages, or per-message
end-to-end latency. N7 Low Power Mode was operator-confirmed but not observed
continuously during the router batch. Across the Wi-Fi measurements the AP
was operator-reported; the connected BSSID was not independently captured
per trial. Host event times and independent probes do not prove exact
packet-level transitions.

The N1 continuation also records six earlier 250 s cellular NLC-on
observations. Existing back-channels continued receiving data despite new
probe timeouts, so those are not treated as verified blackholes. Further NLC
blackhole tests were skipped in accordance with the maintainer's direction.

At the time of these observations N6 awaited the server-fix go-ahead and N10
required a second device or iOS version. The later [N10 report](../2026-12-11/report.md)
and [N6 follow-up](../2026-12-11/n6-n11-n12.md) cover those cases. N1, the
requested N2 addition, N7 and N8 have the observations above. Each N8
combination has one run.

## Privacy and timing

Raw device logs, captures, qlogs and payloads are not included. The analysis
files retain relative timing and per-attempt outcomes; exact wall-clock and
device-uptime values were removed, and local port numbers were replaced with
per-trial labels. The labels indicate equality only within a trial. The
streaming callback counts and maximum gaps cover the whole app run, including
baseline, because exact N8 impairment-window boundaries were not saved.
