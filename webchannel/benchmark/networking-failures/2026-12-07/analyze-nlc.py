#!/usr/bin/env python3
"""Summarize an operator-controlled NLC run without exposing session identifiers."""
import argparse
import json
from collections import Counter
from pathlib import Path


def analyze(folder):
    result = json.loads((folder / 'result.json').read_text())
    journal = [json.loads(line) for line in (folder / 'operator-events.jsonl').read_text().splitlines()]
    events = [json.loads(line) for line in (folder / 'device-events.jsonl').read_text().splitlines()]
    start = next(e['hostMonotonic'] for e in journal if e['event'] == 'observation_start')
    end = next(e['hostMonotonic'] for e in journal if e['event'] == 'observation_end')
    during = [e for e in events if start < e.get('hostReceivedMonotonic', 0) < end]
    callbacks = [round(e['hostReceivedMonotonic'] - start, 3) for e in during
                 if e.get('kind') == 'http_log' and '[HTTP Resp Body] (rpc):' in e.get('text', '')
                 and e['hostReceivedMonotonic'] > start + 5]
    errors = [{'code': e.get('code'), 'secondsFromObservationStart': round(e['hostReceivedMonotonic'] - start, 3)}
              for e in during if e.get('kind') == 'error']
    paths = [{'status': e.get('status'), 'secondsFromObservationStart': round(e['hostReceivedMonotonic'] - start, 3)}
             for e in during if e.get('kind') == 'path' and e.get('status') != 'satisfied']
    protocols = Counter(t.get('protocol') or 'unknown' for e in events if e.get('kind') == 'task_metrics'
                        for t in e.get('transactions', []))
    return {'trial': folder.name, 'outcome': result.get('outcome'),
            'requestedProtocol': result.get('protocolRequested'), 'requestedHoldSeconds': result.get('requestedHoldSeconds'),
            'observationSeconds': result.get('observationSeconds'), 'wifiProbeOutcomes': result.get('wifiProbeOutcomes'),
            'callbackSeconds': callbacks, 'sdkErrors': errors, 'nonSatisfiedPathEvents': paths,
            'protocolCounts': dict(protocols),
            'postRestoreProbeOutcomes': [e.get('outcome') for e in journal if e.get('event') == 'post_restore_probe'],
            'limits': ['Observation begins after the operator acknowledgement, not at the exact NLC transition.',
                       'Callbacks can be buffered and are not wire-level packet timestamps.',
                       'A new-connection probe does not establish loss on an existing connection.']}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    args = parser.parse_args()
    print(json.dumps(analyze(args.folder), indent=2))
