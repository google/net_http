const {test} = require('node:test');
const assert = require('node:assert/strict');
const {WebChannelBase} = require('../lib/xplat/webchannelbase.js');
const {WebChannelHandler} = require('../lib/xplat/webchannelhandler.js');
const {Support, Uri, UriBuilder, HttpRequest, Debugger, JsonDecoder, UrlEncoder, List, StringMap} = require('../lib/xplat/support.js');

// None of the core's host services come from browser globals in this test.
class TestUri extends Uri {
  constructor(text) { super(); this.text = text; }
  toString() { return this.text; }
}
class TestBuilder extends UriBuilder {
  constructor(text, params = new Map()) { super(); this.text = text; this.params = new Map(params); }
  addQueryParameter(key, value) { this.params.set(key, value); return this; }
  getAuthority() { return 'injected.test'; }
  getUri() { return new TestUri(this.toString()); }
  clone() { return new TestBuilder(this.text, this.params); }
  withHostPrefix() { return this; }
  withPort() { return this; }
  toString() { return this.text + '?injected-uri'; }
}
class TestRequest extends HttpRequest {
  state = 0; status = 0; body = '';
  getResponseHeader() { return null; }
  getAllResponseHeadersForDebugging() { return new Map(); }
  drainResponseText(buffer) { buffer.append(this.body); this.body = ''; }
  getReadyState() { return this.state; }
  getLastErrorCode() { return 0; }
  getStatus() { return this.status; }
  send(uri, verb, body, headers) { Object.assign(this, {uri, verb, sentBody: body, headers}); }
  respond(body) { this.body = body; this.state = 4; this.status = 200; this.notifyReadyStateChange(); }
  abort() { this.aborted = true; }
}
class TestDebugger extends Debugger {
  info() {} warning() {} severe() {}
  dumpException(error) { throw error; }
  assertCondition(value, message) { assert.ok(value, message); }
}
class TestDecoder extends JsonDecoder {
  decodeArray() { return new List([new List([0, new List(['c', 'injected-session', '', 8])])]); }
  unwrap(value) { return value; }
  isJsonObjectAndHasKey() { return false; }
  get() { return undefined; }
  getAnyKey() { return null; }
}
class TestEncoder extends UrlEncoder { encode(value) { return 'injected-' + value; } }
class TestSupport extends Support {
  requests = []; timers = new Set(); runs = []; closed = false;
  newUriBuilder(value) { return new TestBuilder(String(value)); }
  getDebugger() { return new TestDebugger(); }
  newHttpRequest() { const request = new TestRequest(); this.requests.push(request); return request; }
  newNetworkRequest(uri) { return {request: this.newHttpRequest(), uri}; }
  getUrlEncoder() { return new TestEncoder(); }
  getJsonDecoder() { return new TestDecoder(); }
  stringify() { return 'injected-json'; }
  now() { return 123; }
  random() { return 0.25; }
  setTimeout(handler, timeout, recovery) { const timer = {handler, timeout, recovery}; this.timers.add(timer); return timer; }
  clearTimeout(timer) { this.timers.delete(timer); timer.cancelled = true; }
  run(handler) { const timer = {handler}; this.runs.push(timer); return timer; }
  flush() { while (this.runs.length) { const run = this.runs.shift(); if (!run.cancelled) run.handler.onTimeout(); } }
  isMultiplexed() { return false; }
  sendTerminate() { this.closed = true; }
  parseChunkSize(value) { return +value; }
}

test('core runs entirely through an injected Support without browser/clock/JSON globals', () => {
  const support = new TestSupport();
  const channel = new WebChannelBase(support, {}, 22, null);
  let opened = false;
  class Handler extends WebChannelHandler { channelOpened() { opened = true; } }
  channel.setHandler(new Handler());
  const saved = new Map();
  const fail = () => { throw new Error('Core bypassed Support'); };
  for (const [object, key] of [[globalThis, 'URL'], [globalThis, 'XMLHttpRequest'], [globalThis, 'fetch'],
    [globalThis, 'setTimeout'], [globalThis, 'clearTimeout'], [globalThis, 'queueMicrotask'],
    [Date, 'now'], [Math, 'random'], [JSON, 'parse'], [JSON, 'stringify']]) {
    saved.set([object, key], Object.getOwnPropertyDescriptor(object, key));
    Object.defineProperty(object, key, {value: fail, configurable: true, writable: true});
  }
  try {
    channel.sendMap(new StringMap([['field', {arbitrary: 'object'}]]), null);
    channel.connect('injected://channel', null, null, null);
    support.flush();
    assert.match(support.requests[0].sentBody, /req0_field=injected-injected-json/);
    support.requests[0].respond('2\n[]'); // decoder is also supplied by Support
    support.flush();
    assert.equal(opened, true);
    assert.equal(support.requests.length, 2);
    channel.disconnect();
    assert.equal(support.closed, true);
    assert.equal(support.timers.size, 0);
    assert.ok(support.requests.every(request => request.aborted));
  } finally {
    for (const [[object, key], descriptor] of saved) {
      if (descriptor) Object.defineProperty(object, key, descriptor);
      else delete object[key];
    }
  }
});

test('Support throttle preserves leading/trailing calls and cancels pending work', () => {
  const support = new TestSupport();
  let calls = 0;
  const throttle = support.newThrottle({onTimeout: () => calls++}, 10);
  throttle.fire(); throttle.fire(); throttle.fire();
  assert.equal(calls, 1);
  const timer = [...support.timers][0];
  support.timers.delete(timer); timer.handler.onTimeout();
  assert.equal(calls, 2);
  throttle.fire();
  throttle.dispose();
  assert.equal(support.timers.size, 0);
});
test('browser Support implements Java JSON helpers and Base64 extension points', () => {
  const {BrowserSupport} = require('../lib/support/browsersupport.js');
  const support = new BrowserSupport();
  const decoder = support.getJsonDecoder();
  assert.deepEqual([...decoder.getStringMapFromJsonObject({headers: {X: 'yes'}}, 'headers')], [['X', 'yes']]);
  assert.equal(decoder.getIntFromJsonObject({status: 201}, 'status'), 201);
  const bytes = new Uint8Array([0, 255, 1, 128]);
  assert.equal(support.getBase64Encoder().encode(bytes), 'AP8BgA==');
  assert.deepEqual(support.getBase64Decoder().decode('AP8BgA=='), bytes);
});

test('request throttling buffers INTERACTIVE bytes and COMPLETE bypasses the delay', async () => {
  const {BrowserSupport} = require('../lib/support/browsersupport.js');
  const {Clock, FakeXhr, flush, chunk} = require('./harness.cjs');
  const clock = new Clock(), requests = [];
  const factory = {createInstance() { const xhr = new FakeXhr(); requests.push(xhr); return xhr; }};
  class ClockSupport extends BrowserSupport {
    now() { return clock.now; }
    setTimeout(handler, ms) { return clock.setTimeout(() => handler.onTimeout(), ms); }
    clearTimeout(timer) { clock.clearTimeout(timer); }
  }
  const support = new ClockSupport({xmlHttpFactory: factory});
  const channel = new WebChannelBase(support, {}, 22, null), messages = [];
  class Handler extends WebChannelHandler {
    channelHandleArray(_channel, data) { messages.push(support.getJsonDecoder().unwrap(data)); }
  }
  channel.setHandler(new Handler());
  channel.setReadyStateChangeThrottle(10);
  channel.connect('https://example.test/channel', null, null, null); await flush();
  requests[0].respond(chunk([[0, ['c', 'SID', '', 8]]])); await flush();
  const back = requests[1]; back.headers();
  back.chunk(chunk([[1, ['one']]])); back.chunk(chunk([[2, ['two']]]));
  assert.deepEqual(messages, [['one']]);
  clock.tick(10);
  assert.deepEqual(messages, [['one'], ['two']]);
  back.chunk(chunk([[3, ['three']]]));
  back.finish();
  assert.deepEqual(messages, [['one'], ['two'], ['three']]);
  channel.disconnect(); await flush();
  assert.equal(clock.timers.size, 0);
});
