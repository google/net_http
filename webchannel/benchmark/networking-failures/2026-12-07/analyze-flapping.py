#!/usr/bin/env python3
"""Summarize sampled path intervals and back-channel attempts for one N5 run."""
import argparse
import json
import re
from pathlib import Path


def analyze(folder):
    result = json.loads((folder / 'result.json').read_text())
    device = [json.loads(line) for line in (folder / 'device-events.jsonl').read_text().splitlines()]
    runner = [json.loads(line) for line in (folder / 'runner-events.jsonl').read_text().splitlines()]
    milestones = {e['name']: e['record']['hostReceivedMonotonic'] for e in runner
                  if e.get('event') == 'milestone' and 'hostReceivedMonotonic' in e.get('record', {})}
    starts = []
    for event in device:
        match = re.search(r'\[HTTP Req\] \(rpc\) \[attempt (\d+)\] GET ', event.get('text', ''))
        if event.get('kind') == 'http_log' and match:
            starts.append((event['hostReceivedMonotonic'], int(match.group(1))))
    cuts = []
    for index in range(1, 4):
        start = milestones[f'offlinePath{index}']
        end = milestones[f'offlinePath{index + 1}'] if index < 3 else milestones['restoredEcho']
        cuts.append({'cycle': index,
                     'observedOfflinePathSeconds': result['cycles'][index - 1]['observedOfflinePathSeconds'],
                     'backchannelAttemptsUntilNextCutOrFinalEcho': [attempt for ts, attempt in starts if start <= ts < end]})
    return {'trial': folder.name, 'outcome': result.get('outcome'),
            'expectedProtocol': result.get('baselineExpectedProtocol'),
            'channelObservation': result.get('channelObservation'),
            'errorCodes': result.get('errorCodes'), 'protocolCounts': result.get('observedProtocolCounts'),
            'wifiHoldSeconds': result.get('wifiHoldSeconds'), 'cuts': cuts,
            'limits': ['Attempt starts are grouped by observed path intervals, not proven to be caused by a cut.',
                       'Host receipt and path observations are not exact wire-level transition timestamps.']}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    args = parser.parse_args()
    print(json.dumps(analyze(args.folder), indent=2))
