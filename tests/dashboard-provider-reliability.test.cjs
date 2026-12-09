'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../backend/dashboard-customer-service.cjs');
const { workflow, hash } = require('../backend/dashboard-tracking.cjs');
const { fixture, memoryStore, ID } = require('./helpers/dashboard-synthetic.cjs');

test('providerFor uses manual no-follow redirects and classifies 3xx and opaqueredirect as ambiguous with safe reason', async () => {
  const seen = [];
  for (const status of [301, 302, 303, 307, 308]) {
    const provider = service.providerFor(
      { RESEND_API_KEY: 'synthetic-key' },
      async (url, init) => {
        seen.push(init.redirect);
        assert.equal(url, 'https://api.resend.com/emails');
        assert.equal(init.redirect, 'manual');
        return new Response(null, { status, headers: { Location: 'https://attacker.invalid/leak' } });
      }
    );
    const r = await provider({ payload: '{}', idempotencyKey: 'k' });
    assert.deepEqual(r, { status: 'ambiguous', httpStatus: status, reason: 'unexpected_redirect' });
  }
  assert.ok(seen.every(v => v === 'manual'));

  const opaque = service.providerFor(
    { RESEND_API_KEY: 'synthetic-key' },
    async () => ({ ok: false, status: 0, type: 'opaqueredirect', headers: new Headers() })
  );
  assert.deepEqual(await opaque({ payload: '{}', idempotencyKey: 'k' }), {
    status: 'ambiguous',
    reason: 'unexpected_redirect',
  });
});

test('providerFor returns fixed safe reasons for transport, timeout, missing/oversized body, invalid JSON/ID, 4xx, 429, 5xx', async () => {
  const cases = [
    ['transport', async () => { throw new TypeError('secret-token customer@example.invalid https://api.resend.com'); }, { status: 'ambiguous', reason: 'transport_error' }],
    ['body_missing', async () => ({ ok: true, status: 200, type: 'default', body: null }), { status: 'ambiguous', reason: 'body_missing' }],
    ['body_too_large', async () => new Response('x'.repeat(4097), { status: 200 }), { status: 'ambiguous', reason: 'body_too_large' }],
    ['invalid_json', async () => new Response('{broken', { status: 200 }), { status: 'ambiguous', reason: 'invalid_json' }],
    ['invalid_provider_id', async () => new Response(JSON.stringify({ id: 'bad id with spaces' }), { status: 200 }), { status: 'ambiguous', reason: 'invalid_provider_id' }],
    ['provider_rejected', async () => new Response('{"message":"raw secret error"}', { status: 422 }), { status: 'rejected', httpStatus: 422, reason: 'provider_rejected' }],
    ['provider_http_error', async () => new Response('down', { status: 503 }), { status: 'ambiguous', httpStatus: 503, reason: 'provider_http_error' }],
    ['provider_408', async () => new Response('', { status: 408 }), { status: 'ambiguous', httpStatus: 408, reason: 'provider_http_error' }],
  ];
  for (const [label, transport, expected] of cases) {
    const r = await service.providerFor({ RESEND_API_KEY: 'synthetic-key' }, transport)({ payload: '{}', idempotencyKey: 'k' });
    assert.deepEqual(r, expected, label);
  }
  const stalled = new Response(new ReadableStream({ start() {} }));
  const timedOut = await service.providerFor({ RESEND_API_KEY: 'synthetic-key' }, async () => stalled, 15)({ payload: '{}', idempotencyKey: 'k' });
  assert.deepEqual(timedOut, { status: 'ambiguous', reason: 'timeout' });

  const rl = await service.providerFor(
    { RESEND_API_KEY: 'synthetic-key' },
    async () => new Response('{}', { status: 429, headers: { 'retry-after': '90' } })
  )({ payload: '{}', idempotencyKey: 'k' });
  assert.deepEqual(rl, { status: 'retryable', httpStatus: 429, reason: 'provider_rate_limited', retryAfterMs: 90000 });
});

test('workflow persists only allowlisted safe provider reviewReason, clears stale reason on accepted, and emits redacted diagnostics without PII/secrets', async () => {
  const logs = [];
  const origErr = console.error;
  console.error = line => logs.push(String(line));
  try {
    const provider = service.providerFor(
      { RESEND_API_KEY: 're_live_SYNTHETIC_SECRET_KEY' },
      async () => { throw new Error('Bearer re_live_SYNTHETIC_SECRET_KEY client@example.invalid payload-secret'); },
      20000,
      { orderId: ID }
    );
    const store = memoryStore(fixture());
    const flow = workflow({ store, secret: 'synthetic-test-secret-with-32-characters', provider });
    const p = await flow.preview(ID, { version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: 'Secret customer note' } }, 'operator@example.invalid');
    await flow.approve(ID, { eventId: p.eventId, version: p.version, digest: p.digest, key: 'a'.repeat(48), acknowledged: true }, 'operator@example.invalid');
    const delivered = await flow.deliver(ID);
    assert.equal(delivered.status, 'ambiguous');
    assert.equal(delivered.reviewReason, 'transport_error');
    const msg = (await flow.get(ID)).messages[0];
    assert.equal(msg.reviewReason, 'transport_error');
    assert.equal(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.event, 'dashboard_customer_email_error');
    assert.equal(parsed.phase, 'provider');
    assert.equal(parsed.code, 'transport_error');
    assert.equal(parsed.orderTag, hash(ID).slice(0, 16));
    for (const forbidden of [ID, 're_live_SYNTHETIC_SECRET_KEY', 'client@example.invalid', 'payload-secret', 'Secret customer note']) {
      assert.ok(!logs[0].includes(forbidden), 'diagnostic leaked ' + forbidden);
    }

    // Untrusted arbitrary reason from custom provider must not be persisted verbatim
    const s2 = memoryStore(fixture());
    const f2 = workflow({
      store: s2,
      secret: 'synthetic-test-secret-with-32-characters',
      provider: async () => ({ status: 'ambiguous', reason: 'raw sensitive text client@example.invalid' }),
    });
    const p2 = await f2.preview(ID, { version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' } }, 'op');
    await f2.approve(ID, { eventId: p2.eventId, version: p2.version, digest: p2.digest, key: 'b'.repeat(48), acknowledged: true }, 'op');
    await f2.deliver(ID);
    assert.equal((await f2.get(ID)).messages[0].reviewReason, 'transport_error');

    // Retryable -> accepted clears stale provider_429 reviewReason
    let attempt = 0;
    let tick = 1000000000;
    const s3 = memoryStore(fixture());
    const f3 = workflow({
      store: s3,
      now: () => tick,
      secret: 'synthetic-test-secret-with-32-characters',
      provider: async () => (++attempt === 1
        ? { status: 'retryable', httpStatus: 429, reason: 'provider_rate_limited', retryAfterMs: 60000 }
        : { status: 'accepted', id: 'synthetic-ok-1' }),
    });
    const p3 = await f3.preview(ID, { version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' } }, 'op');
    await f3.approve(ID, { eventId: p3.eventId, version: p3.version, digest: p3.digest, key: 'c'.repeat(48), acknowledged: true }, 'op');
    await f3.deliver(ID);
    assert.equal((await f3.get(ID)).messages[0].reviewReason, 'provider_429');
    tick += 60000;
    const done = await f3.deliver(ID);
    assert.equal(done.status, 'accepted');
    assert.equal((await f3.get(ID)).messages[0].reviewReason, undefined);
  } finally {
    console.error = origErr;
  }
});
