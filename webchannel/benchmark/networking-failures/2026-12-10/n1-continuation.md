# N1 cellular-only continuation (December 2026)

This continues the [round 2 partial report](../2026-12-07/report.md) on the
same iPhone SE, iOS 27.2.1, with Wi-Fi off and mobile data on at baseline.
The operator reported docomo 5G, 5G Auto and standard data mode. Exact radio
technology during each individual trial was not independently recorded.

## Cellular-only NLC profile, 250 seconds

The operator manually enabled the Mobile 100% Loss profile and returned to the
app. Three runs per protocol observed approximately 250 seconds after the
operator acknowledgement. All 24 new cellular-bound probes timed out while
the profile was reported enabled, but the existing back-channel delivered
8, 8 and 8 noop callbacks in the h2 runs and 8, 10 and 9 in the h3-started
runs. None recorded an SDK error, and the post-disable cellular probe received
an HTTP response in all six runs. The callbacks rule out treating these as
verified continuous blackholes of the existing stream; callback receipt is
not an exact wire timestamp, and the setting transition was not timed exactly.

## Cellular data OFF/ON (T9)

With Wi-Fi off and NLC disabled, the operator used the Settings mobile-data
switch and returned to the app after each operation. For each protocol three
runs requested an offline hold of 10 seconds and three requested 60 seconds,
with the hold starting at the app's observed unsatisfied path. The 10-second
condition yielded observed offline intervals of 13.95–14.45 seconds; all six
channels returned an echo after restoration and had no SDK error. The
60-second condition yielded observed intervals of 64.61–65.83 seconds; all
six channels recorded SDK error 1 before restoration, approximately 23.0–
39.0 seconds after the observed offline path. The test did not manually
reconnect a failed channel.

One initial trial was interrupted by the cellular-data-off alert and excluded;
one h3 baseline fell back before the fault and was retried. The runner was
adjusted to record and allow brief inactivity while an alert was dismissed;
two 60-second runs recorded such intervals of approximately 2.0 and 3.3
seconds. These runs are not evidence of uninterrupted foreground execution.
Paths are sampled app observations, and operation/callback timestamps do not
establish exact physical transition or packet times. Unknown transaction
protocols remain unknown. [Per-trial summaries](n1-continuation.json) retain
these distinctions.
