#!/usr/bin/env python3
"""Extract resume timing using only device-uptime observations."""
import argparse
import json
from pathlib import Path


def analyze(folder):
    result=json.loads((folder/'result.json').read_text())
    events=[json.loads(line) for line in (folder/'device-events.jsonl').read_text().splitlines()]
    milestones=result.get('milestones',{})
    start=milestones.get('suspensionStart',{}).get('deviceUptimeSeconds')
    foreground=next((e for e in events if e.get('kind')=='lifecycle'
                     and e.get('notification')=='UIApplicationWillEnterForegroundNotification'
                     and start is not None and e.get('deviceUptimeSeconds',0)>start),None)
    fg=foreground.get('deviceUptimeSeconds') if foreground else None
    get_starts=[e for e in events if e.get('kind')=='http_log' and '[HTTP Req] (rpc)' in e.get('text','')]
    previous=next((e for e in reversed(get_starts) if fg is not None and e['deviceUptimeSeconds']<=fg),None)
    timeouts=[e for e in events if e.get('kind')=='sdk_info' and 'TIMEOUT:' in e.get('text','')
              and 'RID=rpc' in e.get('text','') and start is not None and e['deviceUptimeSeconds']>=start]
    timeout=min(timeouts,key=lambda e:abs(e['deviceUptimeSeconds']-fg)) if fg is not None and timeouts else None
    body=next((e for e in events if e.get('kind')=='http_log' and '[HTTP Resp Body] (rpc):' in e.get('text','')
               and fg is not None and e['deviceUptimeSeconds']>=fg),None)
    delta=lambda e:None if fg is None or e is None else e['deviceUptimeSeconds']-fg
    return {'outcome':result.get('outcome'),'channelObservation':result.get('channelObservation'),
            'requestedSuspendSeconds':result.get('requestedSuspendSeconds'),
            'observedSuspendedSeconds':result.get('observedSuspendedSeconds'),
            'willEnterForegroundUptime':fg,
            'lastBackchannelAgeAtForegroundSeconds':-delta(previous) if previous else None,
            'nearestTimeoutRelativeToForegroundSeconds':delta(timeout),
            'firstBackchannelCallbackRelativeToForegroundSeconds':delta(body),
            'sdkErrorCodes':result.get('errorCodes',[]),'samePIDAfterResume':result.get('samePIDAfterResume'),
            'limits':['Lifecycle and timeout are application callback times; UI state is sampled asynchronously.',
                      'The timeout nearest foreground may not belong to the last GET; correlate raw events.',
                      'A body callback is not a wire-level packet timestamp.']}


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('folder',type=Path)
    parser.add_argument('--output',required=True,type=Path);args=parser.parse_args()
    data=analyze(args.folder);args.output.write_text(json.dumps(data,indent=2)+'\n')
    print('outcome:',data['outcome'],'channel:',data['channelObservation'],'foreground:',data['willEnterForegroundUptime'])

if __name__=='__main__':main()
