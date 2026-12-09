'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../backend/dashboard-customer-service.cjs');
const security = require('../backend/public-security.cjs');
const { hash } = require('../backend/dashboard-tracking.cjs');
const { buildManifest } = require('../backend/dashboard-customer-inventory.cjs');
const { fixture, ID } = require('./helpers/dashboard-synthetic.cjs');

function bucket() {
  const data = new Map();
  let seq = 0;
  return {
    data,
    async get(k) {
      const o = data.get(k);
      return o ? { etag: o.etag, text: async () => o.text } : null;
    },
    async put(k, text, options = {}) {
      const prev = data.get(k);
      if (options.onlyIf?.etagMatches && prev?.etag !== options.onlyIf.etagMatches) return null;
      if (options.onlyIf?.etagDoesNotMatch === '*' && prev) return null;
      const etag = 'e' + (++seq);
      data.set(k, { text, etag });
      return { etag };
    },
    async list({ prefix, cursor, limit = 100 }) {
      const keys = [...data.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = Number(cursor || 0);
      return {
        objects: keys.slice(start, start + limit).map(key => ({ key })),
        truncated: start + limit < keys.length,
        cursor: String(start + limit),
      };
    },
    async delete(k) { data.delete(k); },
  };
}

async function setup({ activate = true, notBeforeOffsetMs = -60000, stage = 'supplier_accepted', fulfillmentMethod = 'delivery' } = {}) {
  const b = bucket();
  const base = fixture();
  base.order.fulfillmentMethod = fulfillmentMethod;
  base.operations.stage = stage;
  const env = {
    REVIEW_MEDIA: b,
    DASHBOARD_CUSTOMER_EMAIL_UI_ENABLED: '1',
    DASHBOARD_CUSTOMER_EMAIL_SECRET: 'synthetic-private-key-with-32-characters',
    MANAGEMENT_ALLOWED_EMAILS: 'operator@example.invalid',
  };
  await b.put('business-orders/' + ID + '.json', JSON.stringify(base.order));
  await b.put('business-operations/' + ID + '.json', JSON.stringify({ ...base.operations, version: 0 }));
  if (activate) {
    env.DASHBOARD_CUSTOMER_EMAIL_SEND_ENABLED = '1';
    env.RESEND_API_KEY = 'synthetic-resend-key-never-live';
    const page = await service.inventory(env);
    const manifest = buildManifest([page]);
    env.DASHBOARD_CUSTOMER_EMAIL_INVENTORY_HASH = manifest.inventoryHash;
    const now = Date.now();
    await b.put('private/dashboard-customer-email-activation.json', JSON.stringify({
      inventoryHash: manifest.inventoryHash,
      inventoryKind: manifest.kind,
      inventorySchemaVersion: manifest.schemaVersion,
      inventoryPageCount: manifest.pageCount,
      inventoryEntryCount: manifest.entryCount,
      approvedBy: 'operator@example.invalid',
      authorizedAt: new Date(now - 120000).toISOString(),
      notBefore: new Date(now + notBeforeOffsetMs).toISOString(),
    }));
  }
  return { b, env };
}

function post(env, action, body, options) {
  const req = new Request('https://asheerahhair.com/management-api/orders/' + ID + '/customer-email/' + action, {
    method: 'POST',
    headers: { Origin: 'https://asheerahhair.com', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return service.handle(req, env, 'operator@example.invalid', ID, action, options);
}

test('server-side senderGate blocks handle(approve) when sender is disabled', async () => {
  const s = await setup({ activate: false });
  const prevRes = await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: '' } });
  assert.equal(prevRes.status, 200);
  const p = await prevRes.json();
  let calls = 0;
  const appRes = await post(
    s.env,
    'approve',
    { eventId: p.eventId, version: p.version, digest: p.digest, key: 'a'.repeat(48), acknowledged: true },
    { fetch: async () => { calls++; return new Response('{"id":"never"}'); } }
  );
  assert.equal(appRes.status, 409);
  assert.equal(calls, 0);
  assert.equal((await service.service(s.env).get(ID)).messages[0].status, 'draft');
});

test('immediate exact-event dispatch accepts with providerId, preserves sealed bytes, and same-key replay never sends a newer queued event', async () => {
  const s = await setup();
  const p1 = await (await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: 'Primeiro aviso' } })).json();
  const sent = [];
  const transport = async (url, init) => {
    sent.push({ url, digest: hash(init.body), key: init.headers['Idempotency-Key'], redirect: init.redirect });
    return new Response(JSON.stringify({ id: 'synthetic-accepted-' + sent.length }), { status: 200 });
  };
  const r1 = await post(
    s.env,
    'approve',
    { eventId: p1.eventId, version: p1.version, digest: p1.digest, key: 'a'.repeat(48), acknowledged: true },
    { fetch: transport }
  );
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.status, 'accepted');
  assert.equal(d1.eventId, p1.eventId);
  assert.equal(d1.providerId, 'synthetic-accepted-1');
  assert.ok(Number.isFinite(d1.acceptedAt));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].digest, p1.digest);
  assert.equal(sent[0].key, 'dashboard-customer/' + p1.eventId);
  assert.equal(sent[0].redirect, 'manual');

  // Create & manually queue a second delay event (without sending it yet)
  const flow = service.service(s.env);
  const p2 = await flow.preview(ID, { version: (await flow.get(ID)).version, kind: 'delay', delay: { etaPreset: '1_2_weeks', note: 'Segundo aviso' } }, 'operator@example.invalid');
  await flow.approve(ID, { eventId: p2.eventId, version: p2.version, digest: p2.digest, key: 'b'.repeat(48), acknowledged: true }, 'operator@example.invalid');

  // Mismatched eventId in deliver() must NOT send p2
  const flowWithProvider = service.service(s.env, { provider: service.providerFor(s.env, transport) });
  assert.equal((await flowWithProvider.deliver(ID, { eventId: p1.eventId })).status, 'idle');
  assert.equal(sent.length, 1);

  // Same-key replay of OLD accepted approval p1 must return p1 accepted and NEVER dispatch queued p2!
  const replay = await post(
    s.env,
    'approve',
    { eventId: p1.eventId, version: p1.version, digest: p1.digest, key: 'a'.repeat(48), acknowledged: true },
    { fetch: transport }
  );
  assert.equal(replay.status, 200);
  const replayData = await replay.json();
  assert.equal(replayData.status, 'accepted');
  assert.equal(replayData.eventId, p1.eventId);
  assert.equal(replayData.providerId, 'synthetic-accepted-1');
  assert.equal(sent.length, 1);
  assert.equal((await flow.get(ID)).messages.find(m => m.eventId === p2.eventId).status, 'queued');
});

test('dispatch rate-limit preserves durable queued state without false send, and same-key replay or cron fallback delivers once', async () => {
  const s = await setup();
  const p = await (await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: '3_5_business_days', note: '' } })).json();
  const origTake = security.take;
  let calls = 0;
  const transport = async () => { calls++; return new Response(JSON.stringify({ id: 'synthetic-after-limit' }), { status: 200 }); };
  security.take = async (env, scope, ...rest) => {
    if (scope === 'dashboard-customer:dispatch:day') throw Object.assign(Error('Rate limit'), { status: 429 });
    return origTake(env, scope, ...rest);
  };
  let appRes;
  try {
    appRes = await post(
      s.env,
      'approve',
      { eventId: p.eventId, version: p.version, digest: p.digest, key: 'c'.repeat(48), acknowledged: true },
      { fetch: transport }
    );
  } finally {
    security.take = origTake;
  }
  assert.equal(appRes.status, 200);
  const data = await appRes.json();
  assert.equal(data.status, 'queued');
  assert.equal(data.dispatch, 'rate_limited');
  assert.equal(calls, 0);
  assert.equal((await service.service(s.env).get(ID)).messages[0].status, 'queued');

  // Same-key replay while still queued safely claims & dispatches the SAME event once via CAS
  const retry = await post(
    s.env,
    'approve',
    { eventId: p.eventId, version: p.version, digest: p.digest, key: 'c'.repeat(48), acknowledged: true },
    { fetch: transport }
  );
  assert.equal(retry.status, 200);
  const retryData = await retry.json();
  assert.equal(retryData.status, 'accepted');
  assert.equal(retryData.providerId, 'synthetic-after-limit');
  assert.equal(calls, 1);
});

test('activation cutoff holds immediate dispatch in durable queued state without sending', async () => {
  const s = await setup();
  // Set clock before activation notBefore (still valid activation at real Date.now() for senderGate)
  const marker = JSON.parse(s.b.data.get('private/dashboard-customer-email-activation.json').text);
  const cutoff = Date.parse(marker.notBefore);
  const earlierNow = () => cutoff - 5000;
  const p = await (await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' } }, { now: earlierNow })).json();
  let calls = 0;
  const r = await post(
    s.env,
    'approve',
    { eventId: p.eventId, version: p.version, digest: p.digest, key: 'd'.repeat(48), acknowledged: true },
    { now: earlierNow, fetch: async () => { calls++; return new Response('{"id":"never"}'); } }
  );
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.status, 'queued');
  assert.equal(data.dispatch, 'queued_cutoff');
  assert.equal(calls, 0);
});

test('concurrent immediate approval and scheduled cron send at most once with no-loss response', async () => {
  const s = await setup();
  const p = await (await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: 'Race' } })).json();
  let calls = 0;
  const transport = async () => {
    calls++;
    await new Promise(r => setTimeout(r, 20));
    return new Response(JSON.stringify({ id: 'synthetic-race-winner' }), { status: 200 });
  };
  const [appRes, cronRes] = await Promise.all([
    post(s.env, 'approve', { eventId: p.eventId, version: p.version, digest: p.digest, key: 'e'.repeat(48), acknowledged: true }, { fetch: transport }),
    service.scheduled(s.env, { fetch: transport }),
  ]);
  assert.equal(appRes.status, 200);
  const appData = await appRes.json();
  assert.ok(['accepted', 'sending'].includes(appData.status));
  assert.equal(cronRes.status, 'ok');
  assert.equal(calls, 1);
  assert.equal((await service.service(s.env).get(ID)).messages[0].status, 'accepted');
});

test('transport failure during immediate dispatch persists ambiguous + safe reviewReason, leaks no PII, and never auto-retries on cron or replay', async () => {
  const s = await setup({ fulfillmentMethod: 'pickup', stage: 'supplier_sent' });
  const p = await (await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: 'Pickup private note' } })).json();
  let calls = 0;
  const logs = [];
  const origErr = console.error;
  console.error = line => logs.push(String(line));
  try {
    const failing = async () => {
      calls++;
      throw new TypeError('secret-token synthetic-resend-key-never-live customer@example.invalid');
    };
    const r = await post(
      s.env,
      'approve',
      { eventId: p.eventId, version: p.version, digest: p.digest, key: 'f'.repeat(48), acknowledged: true },
      { fetch: failing }
    );
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.status, 'ambiguous');
    assert.equal(data.reviewReason, 'transport_error');
    assert.equal(calls, 1);

    // Same-key replay and cron must NEVER auto-retry ambiguous
    const replay = await post(
      s.env,
      'approve',
      { eventId: p.eventId, version: p.version, digest: p.digest, key: 'f'.repeat(48), acknowledged: true },
      { fetch: failing }
    );
    assert.equal((await replay.json()).status, 'ambiguous');
    await service.scheduled(s.env, { fetch: failing });
    assert.equal(calls, 1);

    assert.ok(logs.length >= 1);
    for (const line of logs) {
      assert.ok(!line.includes('synthetic-resend-key-never-live'));
      assert.ok(!line.includes('customer@example.invalid'));
      assert.ok(!line.includes('Pickup private note'));
      assert.ok(!line.includes(ID));
    }
  } finally {
    console.error = origErr;
  }
});

test('stale queued delay estimate (>=24h) transitions to needs_review on replay/cron without sending; 429 falls back cleanly to cron', async () => {
  const s = await setup();
  let clock = Date.now();
  const p = await (await post(s.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: '' } }, { now: () => clock })).json();
  // Queue without dispatch via rate-limit, then advance 24h and verify replay/cron stops with delay_estimate_expired
  const origTake = security.take;
  security.take = async (env, scope, ...rest) => {
    if (scope === 'dashboard-customer:dispatch:day') throw Object.assign(Error('Rate limit'), { status: 429 });
    return origTake(env, scope, ...rest);
  };
  try {
    await post(s.env, 'approve', { eventId: p.eventId, version: p.version, digest: p.digest, key: '1'.repeat(48), acknowledged: true }, { now: () => clock });
  } finally {
    security.take = origTake;
  }
  clock += 24 * 3600000;
  let calls = 0;
  const r = await post(
    s.env,
    'approve',
    { eventId: p.eventId, version: p.version, digest: p.digest, key: '1'.repeat(48), acknowledged: true },
    { now: () => clock, fetch: async () => { calls++; return new Response('{"id":"never"}'); } }
  );
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.status, 'needs_review');
  assert.equal(data.reviewReason, 'delay_estimate_expired');
  assert.equal(calls, 0);

  // Separate order: 429 on immediate dispatch -> retryable -> cron succeeds after retry-after
  const s2 = await setup();
  let t2 = Date.now();
  const p2 = await (await post(s2.env, 'preview', { version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' } }, { now: () => t2 })).json();
  let n = 0;
  const transport2 = async () => (++n === 1
    ? new Response('{}', { status: 429, headers: { 'retry-after': '60' } })
    : new Response(JSON.stringify({ id: 'synthetic-retry-ok' }), { status: 200 }));
  const r2 = await post(s2.env, 'approve', { eventId: p2.eventId, version: p2.version, digest: p2.digest, key: '2'.repeat(48), acknowledged: true }, { now: () => t2, fetch: transport2 });
  const d2 = await r2.json();
  assert.equal(d2.status, 'retryable');
  assert.ok(d2.nextAttemptAt >= t2 + 60000);
  t2 += 60001;
  await service.scheduled(s2.env, { now: () => t2, fetch: transport2 });
  const finalMsg = (await service.service(s2.env).get(ID)).messages[0];
  assert.equal(finalMsg.status, 'accepted');
  assert.equal(finalMsg.providerId, 'synthetic-retry-ok');
  assert.equal(n, 2);
});
