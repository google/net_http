const {test} = require('node:test');
const assert = require('node:assert/strict');
const {WebChannelBase, ChannelError} = require('../lib/webchannelbase.js');
const {createWebChannelTransport, WebChannel, Stat} = require('../lib/index.js');

// An independent backend: no BrowserSupport inheritance or browser HTTP/URI APIs.
const parse = JSON.parse.bind(JSON), stringify = JSON.stringify.bind(JSON);
const encode = encodeURIComponent;
const frame = value => { const text = stringify(value); return text.length + '\n' + text; };
class TestUri {
  constructor(text) { this.text = text; this.params = new Map(); this.prefix = ''; }
  clone() {
    const copy = new TestUri(this.text);
    copy.params = new Map(this.params); copy.prefix = this.prefix;
    return copy;
  }
  setParameter(name, value) { this.params.set(name, value); }
  setHostPrefix(prefix) { this.prefix = prefix; }
  toString() { return this.text + '?' + [...this.params].map(([k, v]) => k + '=' + encode(v)).join('&'); }
}
class TestHttpRequest {
  constructor(observer) { this.observer = observer; this.aborted = false; }
  send(uri, body, headers) { Object.assign(this, {uri, body, headers}); this.onSend?.(); }
  abort() { this.aborted = true; }
  response(status = 200, headers = {}) { this.observer.onResponse(status, headers); }
  data(text) { this.observer.onData(text); }
  complete(text = '') { this.observer.onComplete(text); }
  reply(value, headers = {}) { this.response(200, headers); this.data(frame(value)); this.complete(); }
}
class TestSupport {
  time = 1000; requests = []; tasks = new Set(); stats = []; reachability = [];
  timings = []; terminations = []; probes = []; uris = []; encodes = 0; parses = 0; serializations = 0;
  newUri(text) { const uri = new TestUri(text); this.uris.push(uri); return uri; }
  newHttpRequest(options, observer) {
    const request = new TestHttpRequest(observer);
    request.options = options;
    this.requests.push(request);
    return request;
  }
  now() { return this.time; }
  random() { return 0.25; }
  parseJson(text) { this.parses++; return parse(text); }
  stringifyJson(value) { this.serializations++; return stringify(value); }
  encodeUriComponent(text) { this.encodes++; return encode(text); }
  schedule(callback, delay) {
    const task = {callback, due: delay === undefined ? null : this.time + delay,
      cancel: () => this.tasks.delete(task)};
    this.tasks.add(task);
    return task;
  }
  flush() {
    for (let count = 0; count < 100; count++) {
      const next = [...this.tasks].find(task => task.due === null || task.due <= this.time);
      if (!next) return;
      this.tasks.delete(next); next.callback();
    }
    throw new Error('Injected scheduler did not settle');
  }
  tick(ms) { this.time += ms; this.flush(); }
  isMultiplexed() { return true; }
  sendTerminate(uri) { this.terminations.push(uri); }
  testNetwork(url) { this.probes.push(url); }
  notifyStatEvent(value) { this.stats.push(value); }
  notifyTimingEvent(...values) { this.timings.push(values); }
  notifyServerReachabilityEvent(value) { this.reachability.push(value); }
}
function withoutHostServices(callback) {
  const saved = [];
  const fail = () => { throw new Error('Host service bypassed Support'); };
  try {
    for (const [object, names] of [
      [globalThis, ['URL', 'URLSearchParams', 'XMLHttpRequest', 'fetch', 'AbortController',
        'TextDecoder', 'Image', 'location', 'navigator', 'performance',
        'setTimeout', 'clearTimeout', 'queueMicrotask', 'encodeURIComponent']],
      [Date, ['now']], [Math, ['random']], [JSON, ['parse', 'stringify']],
    ]) {
      for (const name of names) {
        saved.push([object, name, Object.getOwnPropertyDescriptor(object, name)]);
        Object.defineProperty(object, name, {get: fail, configurable: true});
      }
    }
    callback();
  } finally {
    for (const [object, name, descriptor] of saved.reverse()) {
      if (descriptor) Object.defineProperty(object, name, descriptor);
      else delete object[name];
    }
  }
}
function fixture(support, options = {}) {
  const events = [];
  const core = new WebChannelBase('injected://channel', options, {
    channelOpened() { events.push('open'); },
    channelHandleArray(_core, data) { events.push(data); },
    channelError(_core, error) { events.push(error); },
    channelClosed() { events.push('close'); },
  }, support);
  return {core, events};
}
function handshake(support, prefix = '') {
  support.requests[0].reply([[0, ['c', 'SID', prefix, 8]]], {'x-http-session-id': 'sticky'});
  support.flush();
}

test('injected Support runs core encoding, routing, framing, telemetry and cleanup without host globals', () => {
  withoutHostServices(() => {
    const support = new TestSupport();
    const {core, events} = fixture(support, {concurrentRequestLimit: 3,
      supportsCrossDomainXhr: true, httpSessionIdParam: 'session',
      encodeInitMessageHeaders: true, messageHeaders: {X: 'value'}});
    core.sendMap({payload: {snow: '雪😀'}});
    core.open(); support.flush();
    const initial = support.requests[0];
    assert.equal(core.getConcurrentRequestLimit(), 3);
    assert.match(initial.body, /^headers=X%3Avalue%0D%0A&count=1&ofs=0&req0_payload=/);
    assert.equal(initial.uri.params.get('t'), '1');
    assert.ok(initial.uri.params.has('zx'));
    // Cache-buster/attempt fields are applied to a clone, not the core URI.
    assert.equal(support.uris.at(-1).params.has('zx'), false);
    support.time += 7; handshake(support, 'secondary');
    const back = support.requests[1];
    assert.equal(back.uri.prefix, 'secondary');
    assert.equal(back.uri.params.get('session'), 'sticky');
    back.response();
    const incoming = frame([[1, ['雪😀']]]);
    back.data(incoming.slice(0, 4)); back.data(incoming.slice(4));
    assert.deepEqual(events, ['open', ['雪😀']]);
    core.sendMap({next: 'message'}); support.flush();
    support.requests[2].reply([1, 1, 0]);
    assert.deepEqual(core.getNonAckedMaps(), []);
    assert.ok(support.encodes > 0 && support.serializations > 0 && support.parses > 0);
    assert.ok(support.timings.length > 0 && support.reachability.length > 0);
    assert.equal(support.stats[0], Stat.CONNECT_ATTEMPT);
    core.close();
    assert.equal(support.tasks.size, 0);
    assert.ok(support.requests.every(request => request.aborted));
    assert.equal(support.terminations[0].params.get('TYPE'), 'terminate');
    assert.equal(events.at(-1), 'close');
  });
});

test('injected clock drives watchdog retries and diagnostics and ignores callbacks after close', () => {
  withoutHostServices(() => {
    const support = new TestSupport();
    const {core, events} = fixture(support, {networkTestUrl: 'injected://probe'});
    core.open(); support.flush(); handshake(support);
    const firstBack = support.requests[1];
    support.tick(45_000); // first backchannel watchdog, immediate retry
    assert.equal(firstBack.aborted, true);
    assert.equal(support.requests[2].uri.params.get('t'), '2');
    support.tick(45_000); // next watchdog, delayed retry
    assert.equal(support.requests.length, 3);
    core.close(); support.tick(1_000_000);
    firstBack.response(); firstBack.data(frame([[9, ['late']]])); firstBack.complete();
    assert.deepEqual(events, ['open', 'close']);
    assert.equal(support.requests.length, 3);
    assert.equal(support.tasks.size, 0);
    assert.ok(support.stats.includes(Stat.REQUEST_TIMEOUT));

    const failed = fixture(support, {networkTestUrl: 'injected://probe'});
    failed.core.open(); support.flush();
    const opening = support.requests.at(-1);
    opening.response(503, {'x-detail': 'unavailable'}); opening.complete('unavailable');
    assert.deepEqual(failed.events, [ChannelError.REQUEST_FAILED, 'close']);
    assert.deepEqual(failed.core.getLastResponseHeaders(), {'x-detail': 'unavailable'});
    assert.deepEqual(support.probes, ['injected://probe']);
    assert.equal(support.tasks.size, 0);
  });
});

test('public factory supplies separate Support contexts and raw JSON uses their codec', () => {
  withoutHostServices(() => {
    const contexts = [], suppliedOptions = [];
    const transport = createWebChannelTransport(options => {
      suppliedOptions.push(options);
      const support = new TestSupport(); contexts.push(support); return support;
    });
    const options = {sendRawJson: true};
    const first = transport.createWebChannel('injected://first', options);
    const second = transport.createWebChannel('injected://second');
    assert.equal(suppliedOptions[0], options);
    assert.notEqual(contexts[0], contexts[1]);
    first.send({value: '雪'});
    assert.deepEqual(first.getRuntimeProperties().getNonAckedMessages(), [{value: '雪'}]);
    const messages = [];
    first.listen(WebChannel.EventType.MESSAGE, event => messages.push(event.data));
    first.open(); contexts[0].flush(); handshake(contexts[0]);
    assert.match(contexts[0].requests[0].body, /req0___data__=%7B/);
    contexts[0].requests[1].response();
    contexts[0].requests[1].data(frame([[1, {__sm__: {key: {value: 1}}}]]));
    assert.deepEqual(messages, [{value: 1}]);
    assert.equal(contexts[1].requests.length, 0);
    first.dispose(); second.dispose();
    assert.equal(contexts[0].tasks.size, 0);
    assert.equal(contexts[1].tasks.size, 0);
  });
});

test('a synchronous injected HTTP response releases its handle before send returns', () => {
  const support = new TestSupport();
  const newRequest = support.newHttpRequest.bind(support);
  support.newHttpRequest = (options, observer) => {
    const request = newRequest(options, observer);
    request.onSend = () => request.reply([[0, ['c', 'SID', '', 8]]]);
    return request;
  };
  const {core, events} = fixture(support);
  // Run only the opening task, then close before the queued backchannel starts.
  core.open(); core.sendMap({value: 1});
  const task = [...support.tasks].find(task => task.due === null);
  support.tasks.delete(task); task.callback();
  assert.equal(support.requests[0].aborted, true);
  assert.equal(events[0], 'open');
  core.close();
  assert.equal(support.tasks.size, 0);
});
