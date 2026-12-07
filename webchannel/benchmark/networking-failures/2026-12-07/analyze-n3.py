#!/usr/bin/env python3
import json,re
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
import argparse
def parse(folder, row, label):
 events=[json.loads(x) for x in (folder/'events.jsonl').read_text().splitlines()]
 cond=[json.loads(x) for x in (folder/'condition-events.jsonl').read_text().splitlines()]
 fault=next(x['hostReceivedMonotonic'] for x in cond if x['event']=='enable_ack')
 release=next(x['hostReceivedMonotonic'] for x in cond if x['event']=='disable_request')
 attempts={}
 for e in events:
  if e.get('kind')=='http_log':
   m=re.search(r'\[HTTP Req\] \(rpc\) \[attempt (\d+)\] GET (\S+)',e.get('text',''))
   if m:
    url=m.group(2);attempts.setdefault(url,{'attempt':int(m.group(1)),'startDeviceUptimeSeconds':e['deviceUptimeSeconds'],'secondsAfterFaultHostReceipt':e['hostReceivedMonotonic']-fault,'statuses':[],'errors':[],'transactions':[]})
 for e in events:
  kind=e.get('kind');url=e.get('url')
  if url in attempts and kind=='transport_error':
   attempts[url]['errors'].append({'domain':e.get('domain'),'code':e.get('code'),'secondsAfterStart':e['deviceUptimeSeconds']-attempts[url]['startDeviceUptimeSeconds']})
  if url in attempts and kind=='http_state':
   attempts[url]['statuses'].append({'readyState':e.get('readyState'),'status':e.get('status'),'secondsAfterStart':e['deviceUptimeSeconds']-attempts[url]['startDeviceUptimeSeconds']})
  if kind=='task_metrics':
   for t in e.get('transactions',[]):
    url=t.get('url');a=attempts.get(url)
    if a:
     values={k:t.get(k) for k in ('protocol','reusedConnection','localPort','fetchStart','requestStart','responseStart','responseEnd') if t.get(k) is not None}
     if values not in a['transactions']:a['transactions'].append(values)
 bodies=[{'secondsAfterFaultHostReceipt':e['hostReceivedMonotonic']-fault,'text':e.get('text','')} for e in events if e.get('kind')=='http_log' and '[HTTP Resp Body] (rpc):' in e.get('text','') and fault+5 < e['hostReceivedMonotonic'] < release-1]
 paths=[{'secondsAfterFaultHostReceipt':e['hostReceivedMonotonic']-fault,'status':e.get('status'),'wifi':e.get('wifi'),'cellular':e.get('cellular')} for e in events if e.get('kind')=='path']
 errors=[{'code':e.get('code'),'secondsAfterFaultHostReceipt':e['hostReceivedMonotonic']-fault,'secondsAfterReleaseHostReceipt':e['hostReceivedMonotonic']-release}for e in events if e.get('kind')=='error']
 return {'trial':label,'outcome':row['observation'],'holdSeconds':row['holdSeconds'],'faultReleaseSecondsHostReceipt':release-fault,'errors':errors,'paths':paths,'attempts':list(attempts.values()),'protocols':sorted({t.get('protocol') or 'unknown' for e in events if e.get('kind')=='task_metrics' for t in e.get('transactions',[])}),'bodiesDuringFault':bodies,'blackholeQualification':('contradicted-by-repeated-in-fault-responses' if len(bodies)>=2 else 'uncertain-single-in-fault-response' if bodies else 'unverified-no-independent-data-plane-probe'),'eventCount':len(events),'limits':['Host-receipt offsets are not device-measured fault onset.','Task metrics may be absent for failed attempts or contain unknown protocol; no values are inferred.','SDK timeout or cancellation may end a request without a terminal http_state.']}
def main():
 p=argparse.ArgumentParser(description="Summarize stored N3 observations and fault-validation limits.")
 p.add_argument("directory", type=Path)
 p.add_argument("--output", type=Path, required=True)
 args=p.parse_args()
 rows=[]
 for protocol in ("h2", "h3"):
  for number in range(1,6):
   label=f"{protocol}-{number}";folder=args.directory/label
   row=json.loads((folder/"result.json").read_text())
   rows.append(parse(folder,row,label))
 args.output.write_text(json.dumps({"trials":rows},indent=2)+"\n")
 for row in rows:print(row["trial"],row["blackholeQualification"],row["outcome"])

if __name__ == "__main__":main()
