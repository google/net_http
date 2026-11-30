"""Render or execute an isolated GKE experiment; never provisions a cluster."""

import argparse
import json
import math
from pathlib import Path
import subprocess
import time
import uuid

from report import render, summarize


def resources(namespace, image, clients, rate, streams, duration, warmup, start_at,
              run_id, repetition, client_image=None, pacing=None):
    toleration = lambda role: [dict(key="benchmark-role", operator="Equal", value=role,
                                  effect="NoSchedule")]
    server = dict(apiVersion="apps/v1", kind="Deployment", metadata=dict(name="server"),
                  spec=dict(replicas=1, selector=dict(matchLabels=dict(app="server")),
                            template=dict(metadata=dict(labels=dict(app="server")), spec=dict(
                                nodeSelector={"benchmark-role": "server"},
                                tolerations=toleration("server"),
                                containers=[dict(name="server", image=image,
                                    args=["server", "--server-cpus", "1", "--cpu-scope", "container"],
                                    ports=[dict(containerPort=8080), dict(containerPort=8081)],
                                    readinessProbe=dict(tcpSocket=dict(port=8081), periodSeconds=2),
                                    resources=dict(requests=dict(cpu="1", memory="1Gi"),
                                                   limits=dict(cpu="1", memory="1Gi"))) ]))))
    service = dict(apiVersion="v1", kind="Service", metadata=dict(name="server"),
                   spec=dict(selector=dict(app="server"), ports=[
                       dict(name="data", port=8080), dict(name="control", port=8081)]))
    job = dict(apiVersion="batch/v1", kind="Job", metadata=dict(name=run_id), spec=dict(
        completions=clients, parallelism=clients, completionMode="Indexed", backoffLimit=0,
        activeDeadlineSeconds=math.ceil(max(0, start_at - time.time()) + duration + 120),
        template=dict(metadata=dict(labels={"benchmark-role": "client", "run-id": run_id}),
                      spec=dict(restartPolicy="Never", nodeSelector={"benchmark-role": "client"},
                                tolerations=toleration("client"),
                                affinity=dict(podAntiAffinity=dict(requiredDuringSchedulingIgnoredDuringExecution=[dict(
                                    labelSelector=dict(matchLabels={"benchmark-role": "client"}),
                                    topologyKey="kubernetes.io/hostname")])),
                                containers=[dict(name="client", image=image,
                                    env=[dict(name="CLIENT_INDEX", valueFrom=dict(fieldRef=dict(
                                        fieldPath="metadata.annotations['batch.kubernetes.io/job-completion-index']")))],
                                    args=["client", "--target", "server:8080", "--control", "server:8081",
                                          "--rate", str(rate / clients), "--streams", str(streams),
                                          "--duration", str(duration), "--warmup", str(warmup),
                                          "--start-at", str(start_at), "--run-id", run_id,
                                          "--client-id", "$(CLIENT_INDEX)", "--repetition", str(repetition)],
                                    resources=dict(requests=dict(cpu="1", memory="512Mi"),
                                                   limits=dict(memory="1Gi"))) ]))))
    client = job["spec"]["template"]["spec"]["containers"][0]
    client["image"] = client_image or image
    if pacing is not None:
        client["args"] += ["--pacing", pacing]
    objects = [dict(apiVersion="v1", kind="Namespace", metadata=dict(name=namespace)), server, service, job]
    for obj in objects[1:]:
        obj["metadata"]["namespace"] = namespace
    return objects


def node_fingerprint(nodes):
    return sorted((node["metadata"]["name"], node["metadata"]["uid"],
                   node["status"]["nodeInfo"]["bootID"],
                   node["status"]["nodeInfo"]["kubeletVersion"],
                   node["status"]["nodeInfo"]["osImage"])
                  for node in nodes["items"])


def wait_for_cluster_dns(kubectl):
    """Node Ready alone does not imply DNS/dataplane rollout has finished."""
    deadline = time.monotonic() + 300
    while True:
        dns = json.loads(kubectl("get", "deployment", "kube-dns", "-n", "kube-system", "-o", "json"))
        ready = dns.get("status", {}).get("availableReplicas", 0) >= dns["spec"].get("replicas", 1)
        for name in ("anetd", "node-local-dns"):
            daemon = json.loads(kubectl("get", "daemonset", name, "-n", "kube-system", "-o", "json"))
            status = daemon.get("status", {})
            desired = status.get("desiredNumberScheduled", 0)
            ready &= desired > 0 and status.get("numberReady", 0) == desired
        if ready:
            return
        if time.monotonic() > deadline:
            raise TimeoutError("cluster DNS/dataplane is not ready")
        time.sleep(3)


def run(args):
    args.output.mkdir(parents=True, exist_ok=False)
    namespace = "stream-bench-" + uuid.uuid4().hex[:10]
    def kubectl(*command, input=None):
        result = subprocess.run(["kubectl", "--context", args.context, "--namespace", namespace,
                                 *command], input=input, text=True, capture_output=True, check=True,
                                timeout=45)
        return result.stdout
    def save(name, value):
        (args.output / name).write_text(json.dumps(value, indent=2))
    save("experiment.json", dict(namespace=namespace, context=args.context, image=args.image,
                                 client_image=args.client_image, pacing=args.pacing,
                                 executed=args.execute, clients=args.clients, rates=args.rates))
    all_results = []
    before_nodes = None
    failed = False
    if args.execute:
        wait_for_cluster_dns(kubectl)
    for rate in args.rates:
        for repetition in range(1, args.repeats + 1):
            run_id = "point-" + uuid.uuid4().hex[:12]
            manifest = resources(namespace, args.image, args.clients, rate, args.streams,
                                 args.duration, args.warmup, time.time() + args.start_delay,
                                 run_id, repetition, args.client_image, args.pacing)
            save(f"{run_id}-manifest.json", dict(apiVersion="v1", kind="List", items=manifest))
            if not args.execute:
                continue
            if before_nodes is None:
                kubectl("create", "-f", "-", input=json.dumps(dict(apiVersion="v1", kind="List", items=manifest[:3])))
                # Waiting on rollout separately ensures the first measurement
                # start is selected AFTER server startup and image pull.
                deadline = time.monotonic() + 300
                while True:
                    deployment = json.loads(kubectl("get", "deployment", "server", "-o", "json"))
                    if deployment.get("status", {}).get("readyReplicas") == 1:
                        break
                    if time.monotonic() > deadline:
                        raise TimeoutError("server startup timed out")
                    time.sleep(2)
                before_nodes = json.loads(kubectl("get", "nodes", "-o", "json"))
                save("nodes-before.json", before_nodes)
            # Each point uses a fresh Job; completed Jobs are removed after
            # their logs and pod descriptions have been saved.
            manifest[-1] = resources(namespace, args.image, args.clients, rate, args.streams,
                                     args.duration, args.warmup, time.time() + args.start_delay,
                                     run_id, repetition, args.client_image, args.pacing)[-1]
            save(f"{run_id}-manifest.json", dict(apiVersion="v1", kind="List", items=manifest))
            kubectl("create", "-f", "-", input=json.dumps(manifest[-1]))
            deadline = time.monotonic() + args.start_delay + args.duration + 150
            while True:
                job = json.loads(kubectl("get", "job", run_id, "-o", "json"))
                conditions = job.get("status", {}).get("conditions", [])
                if any(c["type"] in ("Complete", "Failed") and c["status"] == "True" for c in conditions):
                    break
                if time.monotonic() > deadline:
                    raise TimeoutError(f"{run_id} timed out; namespace {namespace} retained")
                time.sleep(3)
            failed |= any(c["type"] == "Failed" and c["status"] == "True" for c in conditions)
            save(f"{run_id}-job.json", job)
            pods = json.loads(kubectl("get", "pods", "-l", f"job-name={run_id}", "-o", "json"))
            save(f"{run_id}-pods.json", pods)
            for pod in pods["items"]:
                log = kubectl("logs", pod["metadata"]["name"], "--container", "client")
                (args.output / f"{pod['metadata']['name']}.log").write_text(log)
                found = []
                for line in log.splitlines():
                    try:
                        result = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(result, dict) and result.get("schema") == 1:
                        found.append(result)
                if len(found) != 1:
                    failed = True
                    continue
                result = found[0]
                save(f"{run_id}-client-{result['client_id']}.json", result)
                all_results.append(result)
            server_pods = json.loads(kubectl("get", "pods", "-l", "app=server", "-o", "json"))
            save(f"{run_id}-server-pods.json", server_pods)
            for pod in server_pods["items"]:
                log = kubectl("logs", pod["metadata"]["name"], "--container", "server")
                (args.output / f"{run_id}-server.log").write_text(log)
            if any(status.get("restartCount", 0) for pod in server_pods["items"]
                   for status in pod.get("status", {}).get("containerStatuses", [])):
                failed = True
            if failed:
                raise RuntimeError(f"{run_id}: missing results or restarted server; inspect {args.output}; namespace {namespace}")
            kubectl("delete", "job", run_id, "--wait=true")
            print(f"{run_id}: target {rate:g} total QPS, repetition {repetition}", flush=True)
    if args.execute:
        after_nodes = json.loads(kubectl("get", "nodes", "-o", "json"))
        save("nodes-after.json", after_nodes)
        failed |= node_fingerprint(before_nodes) != node_fingerprint(after_nodes)
        if failed:
            raise RuntimeError(f"incomplete results/restarts/node changes; raw artifacts retained in {args.output}; namespace {namespace}")
        rows = summarize(all_results, args.clients)
        nodes = []
        for node in before_nodes["items"]:
            labels = node["metadata"]["labels"]
            nodes.append(dict(name=node["metadata"]["name"], role=labels.get("benchmark-role"),
                              zone=labels.get("topology.kubernetes.io/zone"),
                              machine_type=labels.get("node.kubernetes.io/instance-type"),
                              runtime=node["status"]["nodeInfo"]))
        provenance = dict(context=args.context, image=args.image, namespace=namespace,
                          client_image=args.client_image, pacing=args.pacing,
                          clients=args.clients, streams_per_client=args.streams, nodes=nodes)
        (args.output / "report.html").write_text(render(rows, all_results, provenance))
    save("experiment.json", dict(namespace=namespace, context=args.context, image=args.image,
                                 client_image=args.client_image, pacing=args.pacing,
                                 executed=args.execute, clients=args.clients, rates=args.rates,
                                 note="Delete this experiment namespace after collecting artifacts."))
    print(args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context", required=True)
    parser.add_argument("--image", required=True, help="Immutable benchmark image: repository@sha256:digest")
    parser.add_argument("--client-image", help="Optional separate immutable client image")
    parser.add_argument("--pacing", choices=("spin", "timerfd"), default="timerfd",
                        help="Requires a client image supporting this option")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--clients", type=int, default=1)
    parser.add_argument("--rates", type=float, nargs="+", required=True, help="TOTAL QPS across clients")
    parser.add_argument("--streams", type=int, default=16)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--duration", type=float, default=60)
    parser.add_argument("--warmup", type=float, default=10)
    parser.add_argument("--start-delay", type=float, default=120)
    parser.add_argument("--execute", action="store_true", help="Create workloads in the explicit context")
    args = parser.parse_args()
    if "@sha256:" not in args.image or (args.client_image and "@sha256:" not in args.client_image):
        parser.error("use an image digest, not a mutable tag")
    numbers = [args.clients, args.streams, args.repeats, args.duration, args.warmup, *args.rates]
    if any(not math.isfinite(value) or value <= 0 for value in numbers):
        parser.error("counts, rates, and durations must be finite and positive")
    if args.start_delay < args.warmup + 30:
        parser.error("start-delay must allow warmup and at least 30 seconds of startup")
    run(args)


if __name__ == "__main__":
    main()
