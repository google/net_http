#!/usr/bin/env python3
"""Summarize router-side N3 observations without exposing session tokens."""
import argparse
import json
import re
from collections import Counter
from pathlib import Path


def analyze(folder):
    result=json.loads((folder/'result.json').read_text())
    events=[json.loads(x) for x in (folder/'device-events.jsonl').read_text().splitlines()]
    router=[json.loads(x) for x in (folder/'router-events.jsonl').read_text().splitlines()]
    start=next(x['hostMonotonic'] for x in router if x['event']=='active_verified')
    release=next(x['hostMonotonic'] for x in router if x['event']=='disable_request')
    cleared=next(x['hostMonotonic'] for x in router if x['event']=='inactive_verified')
    requests={}
    for event in events:
        if event.get('kind')!='http_log':continue
        match=re.search(r'\[HTTP Req\] \(rpc\) \[attempt (\d+)\] GET (\S+)',event.get('text',''))
        if match:
            requests.setdefault(match.group(2),{'attempt':int(match.group(1)),
                'startDeviceUptimeSeconds':event['deviceUptimeSeconds'],
                'startSecondsFromActiveHostReceipt':event['hostReceivedMonotonic']-start,
                'states':[],'errors':[],'timeouts':[],'transactions':[]})
    for event in events:
        kind=event.get('kind');url=event.get('url');request=requests.get(url)
        if request and kind=='http_state':
            request['states'].append({'readyState':event.get('readyState'),'status':event.get('status'),
                                      'secondsAfterStart':event['deviceUptimeSeconds']-request['startDeviceUptimeSeconds']})
        elif request and kind=='transport_error':
            request['errors'].append({'domain':event.get('domain'),'code':event.get('code'),
                                      'secondsAfterStart':event['deviceUptimeSeconds']-request['startDeviceUptimeSeconds']})
        elif kind=='sdk_info' and 'TIMEOUT:' in event.get('text',''):
            for request_url, request in requests.items():
                if request_url in event.get('text',''):
                    request['timeouts'].append({'secondsAfterStart':event['deviceUptimeSeconds']-request['startDeviceUptimeSeconds']})
        elif kind=='task_metrics':
            for transaction in event.get('transactions',[]):
                request=requests.get(transaction.get('url'))
                if request is not None:
                    item={k:transaction[k] for k in ('protocol','reusedConnection','localPort','fetchStart',
                            'requestStart','responseStart','responseEnd') if k in transaction}
                    if item not in request['transactions']:request['transactions'].append(item)
    wifi_probes=[{'outcome':event.get('outcome'),'secondsFromActiveHostReceipt':event['hostReceivedMonotonic']-start}
                 for event in events if event.get('kind')=='interface_probe_result' and event.get('requiredInterface')=='wifi']
    bodies=[{'secondsFromActiveHostReceipt':event['hostReceivedMonotonic']-start}
            for event in events if event.get('kind')=='http_log' and '[HTTP Resp Body] (rpc):' in event.get('text','')
            and start+5<event.get('hostReceivedMonotonic',0)<release]
    errors=[{'code':event.get('code'),'secondsFromDisableRequestHostReceipt':event['hostReceivedMonotonic']-release,
             'secondsFromInactiveVerifiedHostReceipt':event['hostReceivedMonotonic']-cleared}
            for event in events if event.get('kind')=='error']
    paths=[{'status':event.get('status'),'wifi':event.get('wifi'),'cellular':event.get('cellular'),
            'secondsFromActiveHostReceipt':event['hostReceivedMonotonic']-start}
           for event in events if event.get('kind')=='path']
    beats=[event for event in events if event.get('kind')=='heartbeat'and start<event.get('hostReceivedMonotonic',0)<release]
    protocols=Counter(t.get('protocol') or 'unknown' for event in events if event.get('kind')=='task_metrics'
                      for t in event.get('transactions',[]))
    return {'trial':folder.name,'outcome':result.get('outcome'),'requestedProtocol':result.get('protocolRequested'),
            'activeToDisableRequestSeconds':release-start,'activeToInactiveVerifiedSeconds':cleared-start,
            'wifiProbes':wifi_probes,'backchannelCallbacksDuringFault':bodies,'sdkErrors':errors,
            'pathEvents':paths,'foregroundHeartbeatsDuringFault':sum(x.get('applicationState')==0 for x in beats),
            'nonForegroundHeartbeatsDuringFault':sum(x.get('applicationState')!=0 for x in beats),
            'protocolCounts':dict(protocols),'requests':list(requests.values()),
            'limits':['Host receipt times bracket control and do not identify exact packet-drop onset or release.',
                      'A callback during removal may fall between disable request and verified inactive state.',
                      'Missing metrics or NSError values are not inferred. A new-connection probe does not alone prove loss on an existing connection.',
                      'AP association and band were operator-reported; per-trial BSSID was not independently recorded.']}


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('directory',type=Path);p.add_argument('--output',type=Path,required=True);args=p.parse_args()
    rows=[analyze(args.directory/f'{protocol}-r{n}') for protocol in ('h2','h3') for n in range(1,6)]
    args.output.write_text(json.dumps({'trials':rows},indent=2)+'\n')
    for r in rows:print(r['trial'],r['outcome'],r['protocolCounts'],'SDK errors',r['sdkErrors'])

if __name__=='__main__':main()
