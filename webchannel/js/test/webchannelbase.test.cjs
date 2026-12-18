const {test} = require('node:test');
const assert = require('node:assert/strict');
const {WebChannelBase} = require('../lib/webchannelbase.js');
const {BrowserSupport} = require('../lib/index.js');
const {FakeXhr, flush, chunk} = require('./harness.cjs');

function fixture(handler) {
  const requests = [];
  const xmlHttpFactory = {createInstance() { const request = new FakeXhr(); requests.push(request); return request; }};
  const core = new WebChannelBase('https://example.test/channel', {xmlHttpFactory}, handler, new BrowserSupport());
  return {core, requests};
}

test('protocol core handles maps, raw metadata and acknowledgements without a public wrapper', async t => {
  const messages = [], callbacks = [];
  const {core, requests} = fixture({
    channelOpened(channel) { assert.equal(channel, core); callbacks.push('open'); },
    channelHandleArray(channel, data) { assert.equal(channel, core); messages.push(data); },
    channelError(_channel, error) { callbacks.push(error); },
    channelClosed() { callbacks.push('close'); },
  });
  t.after(() => core.close());
  const initial = {field: 'initial map'};
  core.sendMap(initial);
  assert.equal(core.getNonAckedMaps()[0].map, initial);
  core.open(); await flush();
  assert.equal(new URLSearchParams(requests[0].body).get('req0_field'), 'initial map');
  requests[0].respond(chunk([[0, ['c', 'SID', '', 8]]]), 200, {'X-Client-Wire-Protocol': 'h2'});
  await flush();
  const data = {__headers__: {X: 'kept'}, __status__: 201, __sm__: {payload: {value: 1}}};
  requests[1].headers(); requests[1].chunk(chunk([[1, data]]));
  assert.deepEqual(messages, [data]); // metadata interpretation belongs to the wrapper
  assert.deepEqual(callbacks, ['open']);
  assert.equal(core.getConcurrentRequestLimit(), 10);
  const next = {field: 'next map'};
  core.sendMap(next); await flush();
  assert.equal(core.getNonAckedMaps()[0].map, next);
  assert.equal(core.getNonAckedMessageGap(), 1);
  let committed = 0;
  core.setForwardChannelFlushCallback(() => committed++);
  requests[2].respond(chunk([1, 1, 0])); await flush();
  assert.equal(committed, 1);
  assert.deepEqual(core.getNonAckedMaps(), []);
  core.close();
  assert.deepEqual(callbacks, ['open', 'close']);
  assert.ok(requests.slice(0, 3).every(request => request.aborted));
});

test('core isolates Handler exceptions and stops input when a callback closes it', async t => {
  const messages = [], errors = [];
  let opened = 0, closed = 0;
  const {core, requests} = fixture({
    channelOpened() { opened++; throw new Error('application open callback'); },
    channelHandleArray(channel, data) { messages.push(data); channel.close(); },
    channelError(_channel, error) { errors.push(error); },
    channelClosed() { closed++; throw new Error('application close callback'); },
  });
  t.after(() => core.close());
  core.open(); await flush();
  requests[0].respond(chunk([[0, ['c', 'SID', '', 8]]])); await flush();
  assert.equal(opened, 1);
  assert.equal(requests.length, 2); // the OPEN callback exception did not stop the backchannel
  requests[1].respond(chunk([[1, ['one']], [2, ['late']]])); await flush();
  assert.deepEqual(messages, [['one']]);
  assert.equal(closed, 1);
  assert.equal(core.isClosed(), true);
  assert.deepEqual(errors, []);
});
