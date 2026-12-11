const {test} = require('node:test');
const assert = require('node:assert/strict');
const {harness, flush, chunk} = require('./harness.cjs');

// These compare the experimental port directly with the archived original JS,
// covering differences that the previous compact port's positive paths missed.
test('a zero concurrency option uses the JS default instead of rejecting construction', () => {
  for (const legacy of [true, false]) {
    const h = harness(legacy);
    assert.doesNotThrow(() => h.channel({concurrentRequestLimit: 0}));
  }
});
test('a negotiated version other than eight follows the original handshake', async () => {
  for (const legacy of [true, false]) {
    const h = harness(legacy); const c = h.channel();
    c.channel.open(); await flush(); h.handshake(undefined, {}, ['c', 'SID', '', 7]); await flush();
    assert.deepEqual(c.events, [{type: 'OPEN'}]);
    assert.equal(new URL(h.requests[1].url).searchParams.get('VER'), '7');
    c.channel.close();
  }
});
test('JS Number chunk prefixes remain accepted rather than requiring decimal digits', async () => {
  for (const legacy of [true, false]) {
    const h = harness(legacy); const c = h.channel();
    c.channel.open(); await flush(); h.handshake(); await flush();
    h.requests[1].headers();
    const body = JSON.stringify([[1, ['number-prefix']]]);
    h.requests[1].chunk(body.length + 'e0\n' + body);
    assert.deepEqual(c.events, [{type: 'OPEN'}, {type: 'MESSAGE', data: ['number-prefix']}]);
    c.channel.close();
  }
});
test('malformed JSON is isolated like JS safeOnRequestData, without a new channel error', async () => {
  for (const legacy of [true, false]) {
    const h = harness(legacy); const c = h.channel();
    c.channel.open(); await flush(); h.handshake(); await flush();
    h.requests[1].headers();
    h.requests[1].chunk(chunk('not-json'));
    h.requests[1].chunk(chunk([[1, ['valid-after-malformed']]]));
    assert.deepEqual(c.events, [{type: 'OPEN'}, {type: 'MESSAGE', data: ['valid-after-malformed']}]);
    c.channel.close();
  }
});
test('mutable headers and params remain live after open, including init header mixing', async () => {
  for (const legacy of [true, false]) {
    const headers = {Base: 'first'}, init = {Init: 'only-handshake'}, params = {mutable: 'before'};
    const h = harness(legacy); const c = h.channel({messageHeaders: headers, initMessageHeaders: init, messageUrlParams: params});
    c.channel.open(); await flush(); h.handshake(); await flush();
    headers.Base = 'second'; params.mutable = 'after';
    c.channel.send('next'); await flush();
    const post = h.requests[2];
    assert.equal(post.requestHeaders.base, 'second');
    assert.equal(post.requestHeaders.init, undefined);
    assert.equal(new URL(post.url).searchParams.get('mutable'), 'after');
    c.channel.close();
  }
});
test('secondary-domain routing and credentials follow the browser JS path', async () => {
  for (const legacy of [true, false]) {
    const h = harness(legacy); const c = h.channel({supportsCrossDomainXhr: true});
    c.channel.open(); await flush(); h.handshake(undefined, {}, ['c', 'SID', 'secondary', 8]); await flush();
    assert.equal(new URL(h.requests[1].url).hostname, 'secondary.example.test');
    assert.equal(h.requests[1].withCredentials, true);
    c.channel.close();
  }
});
test('close/dispose from callbacks cancels queued and subsequent input', async () => {
  const h = harness(); const c = h.channel();
  c.channel.listen(h.lib.WebChannel.EventType.OPEN, () => c.channel.close());
  c.channel.open(); await flush();
  h.requests[0].respond(chunk([[0, ['c', 'SID', '', 8]], [1, ['late']]]));
  await flush();
  assert.deepEqual(c.events.map(event => event.type), ['OPEN', 'CLOSE']);
  assert.equal(h.requests.filter(request => new URL(request.url).searchParams.get('RID') === 'rpc').length, 0);
  assert.equal(h.clock.timers.size, 0);
});
for (const path of ['channel', '/channel?x=a%20b#part']) {
  test('relative URI uses JS root-path semantics: ' + path, async () => {
    const urls = [];
    for (const legacy of [true, false]) {
      const h = harness(legacy);
      const channel = h.lib.createWebChannelTransport().createWebChannel(path, {xmlHttpFactory: h.factory});
      channel.open(); await flush();
      const uri = new URL(h.requests[0].url);
      uri.searchParams.delete('zx'); uri.searchParams.sort();
      urls.push(uri.toString());
      channel.close();
    }
    assert.equal(urls[0], urls[1]);
  });
}
test('forward acknowledgement keeps JS numeric coercion for missing backchannel', async () => {
  for (const legacy of [true, false]) {
    const h = harness(legacy), stats = [];
    h.lib.getStatEventTarget().listen(h.lib.Event.STAT_EVENT, event => stats.push(event.stat));
    const c = h.channel(); c.channel.open(); await flush(); h.handshake(); await flush();
    h.clock.tick(4000); c.channel.send('later'); await flush();
    h.requests[2].respond(chunk(['0', 0, 0])); h.clock.tick(0); await flush();
    assert.ok(stats.includes(h.lib.Stat.BACKCHANNEL_MISSING));
    assert.deepEqual(c.events.map(event => event.type), ['OPEN']);
    c.channel.close();
  }
});
