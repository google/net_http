#!/usr/bin/env python3
"""Summarize device-local back-channel events without publishing session tokens."""
import argparse
import json
import re
from collections import Counter
from pathlib import Path


def analyze(folder):
    events = [json.loads(line) for line in (folder / 'device-events.jsonl').read_text().splitlines()]
    result = json.loads((folder / 'result.json').read_text())
    requests = {}
    for event in events:
        if event.get('kind') != 'http_log':
            continue
        match = re.search(r'\[HTTP Req\] \(rpc\) \[attempt (\d+)\] GET (\S+)', event.get('text', ''))
        if match:
            requests.setdefault(match.group(2), {'attempt': int(match.group(1)),
                'startUptimeSeconds': event['deviceUptimeSeconds'], 'states': [], 'errors': [], 'transactions': []})
    for event in events:
        kind, url = event.get('kind'), event.get('url')
        request = requests.get(url)
        if request and kind == 'http_state':
            request['states'].append({k:event.get(k) for k in ('readyState','status','deviceUptimeSeconds')})
        elif request and kind == 'transport_error':
            request['errors'].append({k:event.get(k) for k in ('domain','code','deviceUptimeSeconds')})
        elif kind == 'task_metrics':
            for transaction in event.get('transactions', []):
                request = requests.get(transaction.get('url'))
                if request is None:
                    continue
                item = {k:transaction[k] for k in ('protocol','reusedConnection','localPort','fetchStart',
                    'requestStart','responseStart','responseEnd') if k in transaction}
                if item not in request['transactions']:
                    request['transactions'].append(item)
    protocols = Counter(t.get('protocol') or 'unknown' for event in events
                        if event.get('kind') == 'task_metrics' for t in event.get('transactions', []))
    return {'outcome': result.get('outcome'), 'runnerError': result.get('error'),
            'requestedHoldSeconds':result.get('requestedHoldSeconds'),
            'observedIdleSeconds':result.get('observedIdleSeconds'), 'protocols':dict(protocols),
            'sdkErrors':[{'code':e.get('code'),'deviceUptimeSeconds':e.get('deviceUptimeSeconds')}
                         for e in events if e.get('kind') == 'error'],
            'lifecycle':[{'notification':e.get('notification'),'deviceUptimeSeconds':e.get('deviceUptimeSeconds')}
                         for e in events if e.get('kind') == 'lifecycle'],
            'requests':list(requests.values()),
            'limits':['Open requests may be truncated by intentional trial termination.',
                      'Task metrics can be missing or unknown; absence is not evidence of a protocol.',
                      'SDK callbacks are not decoded QUIC frame evidence.']}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('folder', type=Path)
    p.add_argument('--output', type=Path, required=True)
    args=p.parse_args()
    data=analyze(args.folder)
    args.output.write_text(json.dumps(data,indent=2)+'\n')
    print('outcome:',data['outcome'],'requests:',len(data['requests']),'protocols:',data['protocols'])


if __name__ == '__main__':
    main()
