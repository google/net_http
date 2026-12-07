# Proposed router-side N3 method (not yet run)

Goal: block the test iPhone's existing and new IPv4/IPv6 traffic at the
RTX830 LAN interface for 120 s, without changing the AP association or other
clients' traffic. The operator must first confirm the iPhone's actual Wi-Fi
MAC and IPv4 address; the AP's 5 GHz MAC/BSSID is not the phone MAC. Before
the smoke test and each batch run, the controller checks the IP/MAC mapping
against the wired Mac's ARP table and rejects the router, AP and Mac addresses.

The current read-only check found no explicit Ethernet filter settings and no
schedules. Before every observation, read the config again and stop if existing
Ethernet settings or schedule IDs 501/502 would be replaced. These safeguards
must not be relaxed to force a test through.

The planned temporary CLI changes, using a confirmed phone MAC in `<PHONE_MAC>`,
are:

```text
rollback timer 210
ethernet filter 501 reject-nolog <PHONE_MAC> *
ethernet filter 502 reject-nolog * <PHONE_MAC>
ethernet filter 503 pass-nolog * *
schedule at 501 +180 * no ethernet lan1 filter in
schedule at 502 +180 * no ethernet lan1 filter out
ethernet lan1 filter in 501 503
ethernet lan1 filter out 502 503
```

The two schedule entries are installed and read back before either filter is
applied. The controller holds for 120 s from successful filter readback, then
removes both interface filters, the two schedules and three test rules, and
checks the result before stopping the rollback timer with `confirm`. The
scheduled removals and rollback timer are additional safeguards; the scheduled
commands have not yet been tested on this router. A disconnect or power loss
can still require manual inspection. The controller must never call `save`,
and the operator must not make configuration changes in the web GUI during a
test: the GUI auto-saves and can cancel a rollback timer. All changes are
restricted to a single verified iPhone MAC; the catch-all rule passes traffic
for other clients. The initial live smoke test uses a shorter scheduled release (+25 s) and a
100 s rollback guard. It checks that the router removes both interface filters
on schedule, the phone Wi-Fi probe fails then recovers, and the wired Mac can
still reach the router. It does not count as a trial.

A Wi-Fi-bound HTTPS probe must succeed before and after each hold, fail during
it, and the existing WebChannel must not keep receiving repeated noop callbacks.
These checks support, but do not mathematically prove, full packet loss.
Actual filter and probe timestamps, NWPathMonitor state, lifecycle and
per-request observations are retained. Stop on any mismatch and verify cleanup.

CLI access is Telnet over the home LAN: its password and commands are not
encrypted in transit. Password entry is local and hidden; credentials are not
written to logs or files. The prepared prototype and controller are:

- `/private/tmp/net-http-round2-20261207/router-fault-prototype.py`
- `/private/tmp/net-http-round2-20261207/router-n3-smoke.py`
- `/private/tmp/net-http-round2-20261207/router-n3-batch.py`
- `/private/tmp/net-http-round2-20261207/test-router-fault-prototype.py`
- `/private/tmp/net-http-round2-20261207/test-router-target.py`

Nine simulated unit cases cover clean application/removal, a partial-apply
failure, existing settings and invalid input. They do not validate actual
router behavior, scheduled rollback, phone MAC identity or the controller's
end-to-end orchestration. No router settings have been changed by this plan.
