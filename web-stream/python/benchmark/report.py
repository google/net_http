"""Create a standalone HTML experiment report from per-client JSON results."""

import argparse
from collections import defaultdict
import html
import json
from pathlib import Path
import statistics

from runner import cpu_between


def summarize(results, expected_clients):
    groups = defaultdict(list)
    for result in results:
        if result["schema"] != 1:
            raise ValueError("unsupported result schema")
        groups[result["run_id"]].append(result)
    rows = []
    for run_id, clients in sorted(groups.items()):
        if len(clients) != expected_clients or len({c["client_id"] for c in clients}) != len(clients):
            raise ValueError(f"{run_id}: expected {expected_clients} distinct clients")
        first = clients[0]
        for client in clients:
            for key in ("server", "runner_sha256", "adapter", "adapter_sha256",
                        "payload_bytes", "duration_seconds", "streams", "repetition",
                        "target_qps", "warmup_seconds", "timeout_seconds"):
                if client[key] != first[key]:
                    raise ValueError(f"{run_id}: inconsistent {key}")
        if any(c.get("pacing", "spin") != first.get("pacing", "spin") for c in clients):
            raise ValueError(f"{run_id}: inconsistent pacing")
        starts = [c["start_epoch"] for c in clients]
        if max(starts) - min(starts) > .1:
            raise ValueError(f"{run_id}: clients did not share a measurement window")
        before = min((c["server_cpu_before"] for c in clients), key=lambda x: x["monotonic"])
        after = max((c["server_cpu_after"] for c in clients), key=lambda x: x["monotonic"])
        # Check every pair too, so a restart in a middle client's result cannot hide.
        for client in clients:
            cpu_between(before, client["server_cpu_after"])
            cpu_between(client["server_cpu_before"], after)
        cpu = cpu_between(before, after)
        counts = {key: sum(c["counts"][key] for c in clients) for key in first["counts"]}
        missed = counts["missed_schedule"] + counts["missed_concurrency"]
        qps = sum(c["actual_qps"] for c in clients)
        target = sum(c["target_qps"] for c in clients)
        valid = (counts["errors"] == 0 and counts["completed"] == counts["sent"]
                 and missed / counts["offered"] <= .01 and abs(qps / target - 1) <= .05)
        def worst(metric, percentile):
            values = [c[metric][percentile] for c in clients if c[metric][percentile] is not None]
            return max(values) if values else None
        rows.append(dict(run_id=run_id, repetition=first["repetition"],
                         transport=first["adapter"]["transport"], pacing=first.get("pacing", "spin"),
                         payload_bytes=first["payload_bytes"], clients=len(clients),
                         duration_seconds=first["duration_seconds"],
                         warmup_seconds=first["warmup_seconds"],
                         server=first["server"], runner_sha256=first["runner_sha256"],
                         streams_per_client=first["streams"], target_qps=target, actual_qps=qps,
                         server_cpu=cpu, counts=counts, valid_load=valid,
                         worst_client_p50_ms=worst("rtt_ms", "p50"),
                         worst_client_p99_ms=worst("rtt_ms", "p99"),
                         worst_scheduled_p99_ms=worst("scheduled_response_ms", "p99"),
                         max_client_cpu_cores=max(c["client_cpu_seconds"] / c["client_elapsed_seconds"]
                                                  for c in clients),
                         cpu20_observation=(valid and cpu["scope"] == "container"
                                            and cpu["throttled_seconds"] == 0
                                            and 18 <= cpu["utilization_percent"] <= 22)))
    return sorted(rows, key=lambda row: (row["transport"], row["target_qps"],
                                        row["repetition"], row["run_id"]))


def render(rows, results, context=None):
    columns = [("run_id", "Run"), ("transport", "Transport"), ("pacing", "Pacing"), ("clients", "Clients"),
               ("duration_seconds", "Window seconds"),
               ("target_qps", "Offered QPS"), ("actual_qps", "Completed QPS"),
               ("cpu", "Server CPU %"), ("scope", "CPU scope"),
               ("throttled", "CPU throttled seconds"),
               ("missed", "Missed sends"), ("errors", "Errors"),
               ("worst_client_p50_ms", "Worst client p50 ms"),
               ("worst_client_p99_ms", "Worst client p99 ms"),
               ("worst_scheduled_p99_ms", "Worst scheduled p99 ms"),
               ("max_client_cpu_cores", "Max client CPU cores"),
               ("valid_load", "Load valid"), ("cpu20_observation", "CPU 18–22%")]
    body = []
    for row in rows:
        view = dict(row, cpu=row["server_cpu"]["utilization_percent"],
                    scope=row["server_cpu"]["scope"],
                    throttled=row["server_cpu"]["throttled_seconds"],
                    missed=row["counts"]["missed_schedule"] + row["counts"]["missed_concurrency"],
                    errors=row["counts"]["errors"])
        cells = []
        for key, _ in columns:
            value = view[key]
            label = f"{value:.3f}" if isinstance(value, float) else str(value)
            cells.append(f"<td>{html.escape(label)}</td>")
        body.append("<tr>" + "".join(cells) + "</tr>")
    candidates = defaultdict(list)
    for row in rows:
        if row["cpu20_observation"]:
            candidates[(row["transport"], row["payload_bytes"], row["clients"],
                        row["streams_per_client"], row["target_qps"],
                        row["server_cpu"]["allocated_cpus"], row["duration_seconds"],
                        row["warmup_seconds"], row["runner_sha256"],
                        json.dumps(row["server"], sort_keys=True), row["pacing"])].append(row)
    observations = []
    for condition, values in sorted(candidates.items()):
        transport, payload, clients, streams, offered, cpus, duration, warmup, runner_hash, _, pacing = condition
        qps = statistics.median(value["actual_qps"] for value in values)
        cpu = [value["server_cpu"]["utilization_percent"] for value in values]
        label = (f"{transport} ({pacing}): median {qps:,.1f} QPS; server CPU {min(cpu):.2f}–{max(cpu):.2f}% "
                 f"({len(values)} observations). {payload} bytes, {cpus:g} server vCPU, "
                 f"{clients} client(s) × {streams} streams, {offered:g} offered QPS, "
                 f"{warmup:g}s warmup + {duration:g}s measurement; runner {runner_hash[:10]}.")
        observations.append("<li>" + html.escape(label) + "</li>")
    environment = ""
    if context is not None:
        environment = ("<details><summary>Experiment environment and image provenance</summary><pre>"
                       + html.escape(json.dumps(context, indent=2)) + "</pre></details>")
    return ("<!doctype html><html lang='en'><meta charset='utf-8'>"
            "<title>Streaming benchmark experiment</title><style>"
            "body{font:16px system-ui;margin:2rem;color:#17212b}"
            "table{border-collapse:collapse;font-size:13px}td,th{padding:8px;border:1px solid #ccd}"
            "th{background:#eef3f7}pre{white-space:pre-wrap}main{overflow:auto}</style>"
            "<h1>Streaming benchmark experiment</h1>"
            + environment +
            "<p>Plaintext, fixed-interval open-loop arrivals, persistent streams, one outstanding "
            "echo per stream. Payload size is application bytes in each direction. "
            "CPU includes native threads.</p>"
            "<p>CPU is measured over the union of server telemetry boundaries around the common "
            "client window. Multiple clients' server CPU is counted once. Client CPU includes "
            "pacing and drain. Latency percentiles are the worst per-client percentiles, not pooled "
            "percentiles. Scheduled response includes pacing delay; RTT starts at actual send. "
            "Latency includes drained requests; QPS counts only completions inside the window.</p>"
            "<p>Load valid: no failed/uncompleted sends, at most 1% missed arrivals, and achieved "
            "QPS within 5% of offered QPS. These thresholds are explicit diagnostics. "
            "Process CPU runs are local smoke tests and never qualify as container CPU20 results.</p>"
            "<main><table><thead><tr>" + "".join(f"<th>{label}</th>" for _, label in columns)
            + "</tr></thead><tbody>" + "".join(body) + "</tbody></table></main>"
            "<h2>Observed operating points near 20% container CPU</h2>"
            "<p>Grouped by transport, payload, client count, streams/client, offered QPS, server CPUs, timings, and source provenance. "
            "Only unthrottled container measurements qualify. No interpolation or extrapolation; repeat each candidate at least three times.</p>"
            + ("<ul>" + "".join(observations) + "</ul>" if observations else "<p>No qualifying observations.</p>")
            + "<details><summary>Full input results and provenance</summary><pre>"
            + html.escape(json.dumps(results, indent=2)) + "</pre></details></html>")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", nargs="+", type=Path)
    parser.add_argument("--expected-clients", type=int, default=1)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--context-json", type=Path, help="Embed experiment/hardware/image provenance")
    args = parser.parse_args()
    if args.expected_clients < 1:
        parser.error("expected client count must be positive")
    results = [json.loads(path.read_text()) for path in args.inputs]
    rows = summarize(results, args.expected_clients)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as output:
        context = json.loads(args.context_json.read_text()) if args.context_json else None
        output.write(render(rows, results, context))
    print(args.output)


if __name__ == "__main__":
    main()
