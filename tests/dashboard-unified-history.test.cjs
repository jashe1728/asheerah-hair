'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dashboard = require('../backend/business-dashboard.cjs');
const service = require('../backend/dashboard-customer-service.cjs');
const tracking = require('../backend/dashboard-tracking.cjs');
const { fixture, ID } = require('./helpers/dashboard-synthetic.cjs');

function bucket() {
  const data = new Map();
  let seq = 0, puts = 0;
  return {
    data,
    get puts() { return puts; },
    resetPuts() { puts = 0; },
    async get(k) {
      const o = data.get(k);
      return o ? { etag: o.etag, text: async () => o.text } : null;
    },
    async put(k, text, options = {}) {
      const prev = data.get(k);
      if (options.onlyIf?.etagMatches && prev?.etag !== options.onlyIf.etagMatches) return null;
      if (options.onlyIf?.etagDoesNotMatch === '*' && prev) return null;
      puts++;
      const etag = 'e' + (++seq);
      data.set(k, { text, etag });
      return { etag };
    },
    async list({ prefix, cursor, limit = 100 }) {
      const keys = [...data.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = Number(cursor || 0);
      return { objects: keys.slice(start, start + limit).map(key => ({ key })), truncated: start + limit < keys.length, cursor: String(start + limit) };
    },
    async delete(k) { data.delete(k); },
  };
}

async function setupEnv(order, op = null, extraEnv = {}) {
  const b = bucket();
  const token = crypto.randomBytes(32).toString('hex');
  const env = {
    REVIEW_MEDIA: b,
    DASHBOARD_CUSTOMER_EMAIL_UI_ENABLED: '1',
    DASHBOARD_CUSTOMER_EMAIL_SECRET: 'synthetic-history-secret-32-characters',
    MANAGEMENT_ALLOWED_EMAILS: 'operator@example.invalid',
    ...extraEnv,
  };
  await b.put('business-orders/' + order.id + '.json', JSON.stringify(order));
  if (op) await b.put('business-operations/' + order.id + '.json', JSON.stringify(op));
  await b.put('management-auth/sessions/' + tracking.hash(token) + '.json', JSON.stringify({
    email: 'operator@example.invalid',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    expiresAt: Date.now() + 3600000,
  }));
  b.resetPuts();
  const call = (action = '', body = null) => dashboard.handle(new Request(
    'https://asheerahhair.com/management-api/orders/' + order.id + '/customer-email' + (action ? '/' + action : ''),
    {
      method: body ? 'POST' : 'GET',
      headers: {
        Cookie: '__Host-ah_management=' + token,
        Origin: 'https://asheerahhair.com',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }
  ), env);
  return { b, env, call };
}

test('archived automatic acceptance survives after 30-day spool deletion while broad safeOrder stays private', async () => {
  const order = {
    ...fixture().order,
    fulfillmentMethod: 'pickup',
    emailAttemptAt: '2026-11-29T19:40:50.000Z',
    emailSentAt: '2026-11-29T19:40:55.124Z',
    emailProviderId: 're_synthetic_auto_01',
    sessionId: 'private-stripe-session',
    requestDigest: 'private-digest',
  };
  const op = { version: 0, stage: 'supplier_accepted', notes: '', tracking: '', events: [] };
  const s = await setupEnv(order, op);

  // Broad safeOrder must NOT leak provider ID or raw session fields
  const safe = dashboard.safeOrder(order, op, s.env);
  assert.equal(safe.emailProviderId, undefined);
  assert.equal(safe.sessionId, undefined);
  assert.equal(safe.dashboardDelayEligible, true);
  assert.equal(safe.dashboardTrackingEligible, false);

  // Single-order authenticated GET exposes read-only history with ZERO R2 writes, even while senderEnabled is false
  const res = await s.call();
  assert.equal(res.status, 200);
  assert.equal(s.b.puts, 0);
  const data = await res.json();
  assert.equal(data.senderEnabled, false);
  assert.equal(data.trackingEligible, false);
  assert.equal(data.messages.length, 0, 'legacy/automatic records must NOT be merged into mutable messages');
  assert.equal(data.history.length, 1);
  assert.equal(data.history[0].source, 'automatic_order');
  assert.equal(data.history[0].kind, 'order_notification');
  assert.equal(data.history[0].status, 'accepted');
  assert.equal(data.history[0].providerId, 're_synthetic_auto_01');
  assert.equal(data.history[0].acceptedAt, Date.parse('2026-11-29T19:40:55.124Z'));
  assert.equal(data.history[0].mutableEventId, null);
  assert.equal(data.history[0].bodyRetained, false);
  assert.equal(data.order.emailProviderId, undefined);
});

test('legacy manual paidEmail projects whitelisted metadata only, dedupes dashboard_owned, and cannot be resolved by dashboard resolve', async () => {
  const order = {
    ...fixture().order,
    method: 'manual_dashboard',
    status: 'awaiting_payment',
    version: 1,
    manualRequestHash: 'a'.repeat(64),
  };
  const op = {
    version: 2,
    stage: 'supplier_sent',
    notes: '',
    tracking: '',
    events: [],
    paymentConfirmation: { amountCents: order.totalCents, orderDigest: tracking.hash(JSON.stringify(order)) },
    paidEmail: {
      status: 'accepted',
      eventId: 'legacy-evt-01',
      createdAt: '2026-12-01T10:00:00.000Z',
      firstAttemptAt: '2026-12-01T10:01:00.000Z',
      acceptedAt: '2026-12-01T10:01:02.000Z',
      providerId: 're_synthetic_manual_01',
      payload: '{"secret":"must-never-leak"}',
      approvalKeyHash: 'b'.repeat(64),
      envelope: { schemaVersion: 1, keyVersion: 1, tag: 'c'.repeat(64) },
      confirmedSnapshot: order,
    },
  };
  const s = await setupEnv(order, op);
  const res = await s.call();
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.messages.length, 0);
  assert.equal(data.history.length, 1);
  const item = data.history[0];
  assert.equal(item.source, 'legacy_manual_paid');
  assert.equal(item.kind, 'manual_paid_confirmation');
  assert.equal(item.status, 'accepted');
  assert.equal(item.providerId, 're_synthetic_manual_01');
  assert.equal(item.mutableEventId, null);
  const serialized = JSON.stringify(data.history);
  assert.ok(!serialized.includes('must-never-leak'));
  assert.ok(!serialized.includes('confirmedSnapshot'));
  assert.ok(!serialized.includes('approvalKeyHash'));
  assert.ok(!serialized.includes('envelope'));

  // Dashboard resolve MUST NOT target a legacy paidEmail eventId
  const badResolve = await s.call('resolve', {
    version: 2,
    eventId: 'legacy-evt-01',
    outcome: 'confirmed_not_sent',
    evidence: 'Attempt to target legacy record must fail',
    acknowledged: true,
  });
  assert.equal(badResolve.status, 409);

  // dashboard_owned inert ownership slot must NOT produce a duplicate history entry
  const ownedOp = {
    ...op,
    paidEmail: { status: 'dashboard_owned', owner: 'dashboard-v1' },
    customerComms: { schema: 1, receiptOwner: 'dashboard-v1', tracking: null, messages: [], audit: [] },
  };
  const s2 = await setupEnv(order, ownedOp);
  const d2 = await (await s2.call()).json();
  assert.equal(d2.history.length, 0);
});

test('partial, malformed, and absent metadata never invent send status or treat order.createdAt as send time', async () => {
  // 1. Sent timestamp without providerId -> recorded_without_id (not full accepted)
  const partial1 = tracking.buildOrderHistory(
    { ...fixture().order, emailSentAt: '2026-12-01T12:00:00.000Z' },
    { stage: 'new' },
    []
  );
  assert.equal(partial1.length, 1);
  assert.equal(partial1[0].status, 'recorded_without_id');
  assert.equal(partial1[0].providerId, null);

  // 2. Attempt only -> attempted_unconfirmed
  const attemptOnly = tracking.buildOrderHistory(
    { ...fixture().order, emailAttemptAt: '2026-12-01T12:00:00.000Z' },
    { stage: 'new' },
    []
  );
  assert.equal(attemptOnly.length, 1);
  assert.equal(attemptOnly[0].status, 'attempted_unconfirmed');

  // 3. Malformed fields -> unknown with at: null (NEVER falls back to order.createdAt!)
  const malformed = tracking.buildOrderHistory(
    { ...fixture().order, emailSentAt: 'not-a-date', emailProviderId: 'bad id with spaces' },
    { stage: 'new' },
    []
  );
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0].status, 'unknown');
  assert.equal(malformed[0].at, null);

  // 4. Legacy manual accepted lacking valid providerId -> recorded_without_id
  const manualNoId = tracking.buildOrderHistory(
    { ...fixture().order, method: 'manual_dashboard', status: 'awaiting_payment' },
    { stage: 'new', paidEmail: { status: 'accepted', acceptedAt: '2026-12-02T09:00:00.000Z' } },
    []
  );
  assert.equal(manualNoId.length, 1);
  assert.equal(manualNoId[0].status, 'recorded_without_id');

  // 5. Absent metadata -> empty array (no fabricated entry)
  const empty = tracking.buildOrderHistory(fixture().order, { stage: 'new' }, []);
  assert.deepEqual(empty, []);
});

test('unpaid and incomplete orders expose read-only history with zero writes and block all send actions; server gates tracking eligibility', async () => {
  // Unpaid Orange Money order with initial automatic request email and NO operations file yet
  const omOrder = {
    ...fixture().order,
    method: 'orange_money',
    status: 'awaiting_payment',
    emailSentAt: '2026-12-05T14:00:00.000Z',
    emailProviderId: 're_synthetic_om_req',
  };
  const s = await setupEnv(omOrder, null);
  const res = await s.call();
  assert.equal(res.status, 200);
  assert.equal(s.b.puts, 0);
  const data = await res.json();
  assert.equal(data.delayEligible, false);
  assert.equal(data.trackingEligible, false);
  assert.equal(data.history.length, 1);
  assert.equal(data.history[0].kind, 'order_notification');
  assert.equal(data.history[0].status, 'accepted');
  assert.equal((await s.call('preview', { version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' } })).status, 409);
  assert.equal((await s.call('record', { version: 0, carrier: 'DHL', code: 'TEST' })).status, 409);

  // Incomplete checkout with zero emails -> 200 empty history, zero writes
  const incOrder = { ...fixture().order, status: 'pending_checkout' };
  const sInc = await setupEnv(incOrder, null);
  const incRes = await sInc.call();
  assert.equal(incRes.status, 200);
  assert.equal(sInc.b.puts, 0);
  assert.deepEqual((await incRes.json()).history, []);

  // Paid delivery at courier_accepted -> dashboardTrackingEligible true; pickup -> false
  const delivSafe = dashboard.safeOrder(fixture().order, { version: 0, stage: 'courier_accepted', events: [] }, s.env);
  assert.equal(delivSafe.dashboardTrackingEligible, true);
  assert.equal(delivSafe.dashboardTrackingCorrection, false);
  const delivCorrection = dashboard.safeOrder(
    fixture().order,
    { version: 1, stage: 'courier_accepted', events: [], customerComms: { schema: 1, messages: [{ kind: 'tracking', status: 'accepted' }], audit: [] } },
    s.env
  );
  assert.equal(delivCorrection.dashboardTrackingCorrection, true);
  const pickupSafe = dashboard.safeOrder(
    { ...fixture().order, fulfillmentMethod: 'pickup' },
    { version: 0, stage: 'courier_accepted', events: [] },
    s.env
  );
  assert.equal(pickupSafe.dashboardTrackingEligible, false);
});
