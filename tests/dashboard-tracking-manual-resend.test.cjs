'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const dashboard = require('../backend/business-dashboard.cjs');
const service = require('../backend/dashboard-customer-service.cjs');
const trackingMod = require('../backend/dashboard-tracking.cjs');
const { buildManifest } = require('../backend/dashboard-customer-inventory.cjs');
const { fixture, ID } = require('./helpers/dashboard-synthetic.cjs');

const SECRET = 'synthetic-resend-test-secret-32-characters';
const ORIGIN = 'https://asheerahhair.com';

function memoryBucket({ failArchivePut = false, corruptArchiveRead = false } = {}) {
  const data = new Map();
  let v = 0;
  return {
    data,
    opts: { failArchivePut, corruptArchiveRead },
    async get(k) {
      const o = data.get(k);
      if (!o) return null;
      if (this.opts.corruptArchiveRead && k.startsWith('private/dashboard-customer-payload-archive/')) {
        return { etag: o.etag, text: async () => o.text + 'CORRUPT' };
      }
      return { etag: o.etag, text: async () => o.text };
    },
    async put(k, text, opts = {}) {
      if (this.opts.failArchivePut && k.startsWith('private/dashboard-customer-payload-archive/')) {
        throw new Error('Synthetic R2 archive put failure');
      }
      const prev = data.get(k);
      if ((opts.onlyIf?.etagMatches && prev?.etag !== opts.onlyIf.etagMatches) ||
          (opts.onlyIf?.etagDoesNotMatch === '*' && prev)) return null;
      const etag = 'e' + (++v);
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

async function setupEnv({ orderOverrides = {}, opOverrides = {}, activate = true, bucketOpts = {} } = {}) {
  const b = memoryBucket(bucketOpts);
  const order = { ...fixture().order, ...orderOverrides };
  const op = { version: 0, stage: 'courier_accepted', notes: '', tracking: '', events: [], ...opOverrides };
  const env = {
    REVIEW_MEDIA: b,
    DASHBOARD_CUSTOMER_EMAIL_UI_ENABLED: '1',
    DASHBOARD_CUSTOMER_EMAIL_SECRET: SECRET,
    MANAGEMENT_ALLOWED_EMAILS: 'operator@example.invalid',
    WORKER_GAS_SECRET: 'synthetic-gas-secret-with-32-characters-xx',
  };
  await b.put('business-orders/' + order.id + '.json', JSON.stringify(order));
  await b.put('business-operations/' + order.id + '.json', JSON.stringify(op));
  if (activate) {
    env.DASHBOARD_CUSTOMER_EMAIL_SEND_ENABLED = '1';
    env.RESEND_API_KEY = 're_synthetic_never_live';
    const page = await service.inventory(env);
    const inv = buildManifest([page]);
    env.DASHBOARD_CUSTOMER_EMAIL_INVENTORY_HASH = inv.inventoryHash;
    const when = new Date(Date.now() - 60000).toISOString();
    await b.put('private/dashboard-customer-email-activation.json', JSON.stringify({
      inventoryHash: inv.inventoryHash,
      inventoryKind: inv.kind,
      inventorySchemaVersion: inv.schemaVersion,
      inventoryPageCount: inv.pageCount,
      inventoryEntryCount: inv.entryCount,
      approvedBy: 'operator@example.invalid',
      notBefore: when,
      authorizedAt: when,
    }));
  }
  return { b, env, order };
}

async function apiCall(env, orderId, action, body, { transport, now } = {}) {
  const req = new Request(ORIGIN + '/management-api/orders/' + orderId + '/customer-email' + (action ? '/' + action : ''), {
    method: body ? 'POST' : 'GET',
    headers: { Origin: ORIGIN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const res = await service.handle(req, env, 'operator@example.invalid', orderId, action, { fetch: transport, now });
  const data = await res.json();
  return { status: res.status, data };
}

async function createAmbiguousTracking(env, orderId, { code = 'OLD-TRACK-1', carrier = 'DHL' } = {}) {
  const g0 = await apiCall(env, orderId, '');
  const rec = await apiCall(env, orderId, 'record', { version: g0.data.version, carrier, code });
  assert.equal(rec.status, 200);
  const prev = await apiCall(env, orderId, 'preview', { version: rec.data.version, kind: 'tracking' });
  assert.equal(prev.status, 200);
  const app = await apiCall(env, orderId, 'approve', {
    eventId: prev.data.eventId, version: prev.data.version, digest: prev.data.digest,
    key: 'a'.repeat(48), acknowledged: true,
  }, { transport: async () => new Response(null, { status: 302, headers: { Location: 'https://blocked.invalid' } }) });
  assert.equal(app.status, 200);
  assert.equal(app.data.status, 'ambiguous');
  return prev.data;
}

function makeUiHarness({ api, fetchFile } = {}) {
  const nodes = new Map();
  const docEvents = {};
  function makeNode(id, tag = 'DIV') {
    const listeners = {};
    return {
      id, tagName: tag, children: [], value: '', textContent: '', hidden: false, disabled: false,
      checked: false, open: false, attrs: {},
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) {
        this.children = items;
        if (this.tagName === 'SELECT' && items.length) {
          const vals = items.map(o => o.value);
          if (!vals.includes(this.value)) this.value = items[0].value;
        }
      },
      querySelector(sel) {
        if (sel === '[value="accepted"]') return (this._optAcc ??= { disabled: false });
        if (sel === 'button[type="submit"]') return nodes.get(this.id === 'customerTrackingForm' ? 'customerTrackingSubmit' : this.id === 'customerResendForm' ? 'customerResendPreview' : '') || null;
        return null;
      },
      addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
      dispatch(name, ev = {}) { for (const fn of (listeners[name] || [])) fn(ev); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this[k]; delete this.attrs[k]; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      scrollIntoView() {},
      focus() {},
      click() {},
    };
  }
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  for (const m of html.matchAll(/<([a-z]+)[^>]*\bid="(customer[^"]+)"/g)) {
    nodes.set(m[2], makeNode(m[2], m[1].toUpperCase()));
  }
  const ctx = {
    window: {},
    URL: { createObjectURL: () => 'blob:synthetic/0', revokeObjectURL() {} },
    Blob,
    document: {
      getElementById: id => nodes.get(id) || null,
      createElement: tag => makeNode('', tag.toUpperCase()),
      addEventListener: (name, fn) => { docEvents[name] = fn; },
    },
    crypto: crypto.webcrypto,
    Uint8Array, Date, JSON, Array, Error, Set, Number, String, Object,
  };
  vm.runInNewContext(fs.readFileSync('gestao/customer-email.js', 'utf8'), ctx);
  docEvents.DOMContentLoaded();
  return { ui: ctx.window.AHCustomerEmail, nodes, api, fetchFile };
}

function backendUiApi(env, transport, { now } = {}) {
  return async (subpath, body) => {
    const m = subpath.match(/^orders\/([a-f0-9-]+)\/customer-email(?:\/(record|preview|approve|resolve))?$/);
    if (!m) throw new Error('Unexpected API path: ' + subpath);
    const { status, data } = await apiCall(env, m[1], m[2], body, { transport, now });
    if (status < 200 || status >= 300) {
      const err = new Error(data.error || ('HTTP ' + status));
      err.status = status;
      throw err;
    }
    return data;
  };
}

test('S1 archive-before-CAS fits #EB0A8E20 (868KB) and #F465FD6D (1.31MB + legacy) shapes under 1.5MB cap, preserves old status/seals, serves authorized old preview read-back, and leaks no raw R2 keys', async () => {
  // Compound #F465FD6D shape: ~450KB legacy paidEmail + 865KB old ambiguous tracking (~1.31MB total)
  const { b, env, order } = await setupEnv({
    opOverrides: {
      version: 0,
      stage: 'delivered',
      paidEmail: {
        status: 'accepted',
        eventId: 'legacy-paid-01',
        providerId: 'legacy-re-1',
        payload: 'x'.repeat(440000),
      },
    },
  });
  const amb1 = await createAmbiguousTracking(env, order.id, { code: 'SAME-CODE-1', carrier: 'DHL' });
  const opBeforeBytes = Buffer.byteLength(b.data.get('business-operations/' + order.id + '.json').text);
  assert.ok(opBeforeBytes > 1300000 && opBeforeBytes < 1500000, 'compound fixture mimics ~1.31MB live #F465FD6D shape: ' + opBeforeBytes);

  // GET exposes server-derived manualResendEligible + exact blocker IDs, and NO raw archive paths
  const get1 = await apiCall(env, order.id, '');
  assert.equal(get1.status, 200);
  assert.equal(get1.data.manualResendEligible, true);
  assert.deepEqual(get1.data.manualResendBlockers, [amb1.eventId]);
  assert.doesNotMatch(JSON.stringify(get1.data), /dashboard-customer-payload-archive/);

  // Explicit resend-override preview with SAME code succeeds under 1.5MB cap by archiving old payload first
  const prev2 = await apiCall(env, order.id, 'preview', {
    version: get1.data.version,
    kind: 'tracking',
    resendOverride: {
      duplicateRiskAcknowledged: true,
      sourceEventIds: [amb1.eventId],
      carrier: 'DHL',
      code: 'SAME-CODE-1',
    },
  });
  assert.equal(prev2.status, 200, 'override preview must fit under 1.5MB cap: ' + JSON.stringify(prev2.data));
  const opAfterPrev = JSON.parse(b.data.get('business-operations/' + order.id + '.json').text);
  assert.ok(Buffer.byteLength(JSON.stringify(opAfterPrev)) < 1500000);

  // Old ancestor preserved intact (status still ambiguous, seal/digest intact, payloadArchived=true, inline payload evicted)
  const oldMsg = opAfterPrev.customerComms.messages.find(m => m.eventId === amb1.eventId);
  assert.equal(oldMsg.status, 'ambiguous');
  assert.equal(oldMsg.digest, amb1.digest);
  assert.equal(oldMsg.payload, undefined);
  assert.equal(oldMsg.payloadArchived, true);
  assert.ok(oldMsg.seal && oldMsg.approvalSeal);

  // Content-addressed archive exists in private prefix and authorized previewContent still reads + HMAC-verifies old exact PDF
  const archiveKey = `private/dashboard-customer-payload-archive/${order.id}/${amb1.eventId}/${amb1.digest}.json`;
  assert.ok(b.data.has(archiveKey), 'exact content-addressed archive must exist');
  const oldPdfRes = await service.previewResponse(
    new Request(ORIGIN + `/management-api/orders/${order.id}/customer-email/previews/${amb1.eventId}/pdf`),
    env, 'operator@example.invalid', order.id, amb1.eventId, 'pdf'
  );
  assert.equal(oldPdfRes.status, 200);
  assert.equal(oldPdfRes.headers.get('content-type'), 'application/pdf');

  // Approve and deliver -> accepted + providerId atomically supersedes old ancestor while keeping old status='ambiguous'
  const calls = [];
  const app2 = await apiCall(env, order.id, 'approve', {
    eventId: prev2.data.eventId,
    version: prev2.data.version,
    digest: prev2.data.digest,
    key: 'b'.repeat(48),
    acknowledged: true,
    duplicateRiskAcknowledged: true,
    sourceEventIds: [amb1.eventId],
  }, {
    transport: async (url, init) => {
      calls.push({ url, idem: init.headers['Idempotency-Key'], body: init.body });
      return new Response(JSON.stringify({ id: 'synthetic-resend-accepted-1' }), { status: 200 });
    },
  });
  assert.equal(app2.status, 200);
  assert.equal(app2.data.status, 'accepted');
  assert.equal(app2.data.providerId, 'synthetic-resend-accepted-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].idem, 'dashboard-customer/' + prev2.data.eventId);
  assert.notEqual(prev2.data.eventId, amb1.eventId);

  // Replay with exact same approval key returns durable accepted without a second outbound send
  const replay = await apiCall(env, order.id, 'approve', {
    eventId: prev2.data.eventId,
    version: prev2.data.version,
    digest: prev2.data.digest,
    key: 'b'.repeat(48),
    acknowledged: true,
    duplicateRiskAcknowledged: true,
    sourceEventIds: [amb1.eventId],
  }, { transport: async () => { throw new Error('must not resend on replay'); } });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.status, 'accepted');
  assert.equal(calls.length, 1);

  // Old ancestor stays status='ambiguous' with verified supersededBy; normal future correction/delay are now unblocked
  const getAfter = await apiCall(env, order.id, '');
  assert.equal(getAfter.data.manualResendEligible, false);
  const oldDto = getAfter.data.messages.find(m => m.eventId === amb1.eventId);
  assert.equal(oldDto.status, 'ambiguous');
  assert.equal(oldDto.superseded, true);
  assert.equal(oldDto.supersededBy, prev2.data.eventId);
  const newDto = getAfter.data.messages.find(m => m.eventId === prev2.data.eventId);
  assert.deepEqual(newDto.resendOf, [amb1.eventId]);

  // Normal record + correction now works without override
  const recNext = await apiCall(env, order.id, 'record', { version: getAfter.data.version, carrier: 'FedEx', code: 'CORR-NEXT-2' });
  assert.equal(recNext.status, 200);
  const corrPrev = await apiCall(env, order.id, 'preview', { version: recNext.data.version, kind: 'correction' });
  assert.equal(corrPrev.status, 200);
});

test('archive put failure and archive read-back hash mismatch fail closed (503) leaving old inline payload untouched and zero provider calls', async () => {
  // Case A: archive put throws -> 503, old inline payload stays intact
  const envA = await setupEnv();
  const ambA = await createAmbiguousTracking(envA.env, envA.order.id, { code: 'ARCH-FAIL-1' });
  const getA = await apiCall(envA.env, envA.order.id, '');
  envA.b.opts.failArchivePut = true;
  const failPut = await apiCall(envA.env, envA.order.id, 'preview', {
    version: getA.data.version,
    kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [ambA.eventId] },
  });
  assert.equal(failPut.status, 503);
  const opA = JSON.parse(envA.b.data.get('business-operations/' + envA.order.id + '.json').text);
  assert.equal(typeof opA.customerComms.messages[0].payload, 'string', 'old inline payload must remain intact on archive put failure');
  assert.equal(opA.customerComms.messages[0].payloadArchived, undefined);

  // Case B: archive read-back hash mismatch -> 503, old inline payload stays intact
  const envB = await setupEnv();
  const ambB = await createAmbiguousTracking(envB.env, envB.order.id, { code: 'ARCH-CORRUPT-1' });
  const getB = await apiCall(envB.env, envB.order.id, '');
  envB.b.opts.corruptArchiveRead = true;
  const failRead = await apiCall(envB.env, envB.order.id, 'preview', {
    version: getB.data.version,
    kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [ambB.eventId] },
  });
  assert.equal(failRead.status, 503);
  const opB = JSON.parse(envB.b.data.get('business-operations/' + envB.order.id + '.json').text);
  assert.equal(typeof opB.customerComms.messages[0].payload, 'string', 'old inline payload must remain intact on archive verification failure');
  assert.equal(opB.customerComms.messages[0].payloadArchived, undefined);
});

test('strict auth boundaries: generic busy stays enforced, forged/partial override rejected, sending (even expired) / queued / retryable / non-tracking blockers forbid resend, and spoofed supersededBy is ignored', async () => {
  const { b, env, order } = await setupEnv();
  const amb = await createAmbiguousTracking(env, order.id, { code: 'BOUND-1' });
  const g = await apiCall(env, order.id, '');

  // Generic record and generic preview stay strictly blocked (409)
  assert.equal((await apiCall(env, order.id, 'record', { version: g.data.version, carrier: 'FedEx', code: 'BYPASS-1' })).status, 409);
  assert.equal((await apiCall(env, order.id, 'preview', { version: g.data.version, kind: 'tracking' })).status, 409);
  // Delay cannot use resendOverride
  assert.equal((await apiCall(env, order.id, 'preview', {
    version: g.data.version, kind: 'delay', delay: { etaPreset: 'none', note: '' },
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId] },
  })).status, 409);
  // Missing duplicateRiskAcknowledged or wrong/partial sourceEventIds rejected
  assert.equal((await apiCall(env, order.id, 'preview', {
    version: g.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: false, sourceEventIds: [amb.eventId] },
  })).status, 409);
  assert.equal((await apiCall(env, order.id, 'preview', {
    version: g.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [] },
  })).status, 409);

  // Staged carrier/code in preview MUST NOT mutate canonical tracking until approve
  const prev = await apiCall(env, order.id, 'preview', {
    version: g.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId], carrier: 'FedEx', code: 'STAGED-NEW' },
  });
  assert.equal(prev.status, 200);
  const opDuringDraft = JSON.parse(b.data.get('business-operations/' + order.id + '.json').text);
  assert.equal(opDuringDraft.tracking, 'BOUND-1', 'preview must NOT mutate op.tracking before approval');
  assert.equal(opDuringDraft.customerComms.tracking.code, 'BOUND-1', 'preview must NOT mutate customerComms.tracking before approval');

  // Approve omitting duplicateRiskAcknowledged or wrong sourceEventIds rejected (409)
  assert.equal((await apiCall(env, order.id, 'approve', {
    eventId: prev.data.eventId, version: prev.data.version, digest: prev.data.digest,
    key: 'c'.repeat(48), acknowledged: true,
  })).status, 409);
  assert.equal((await apiCall(env, order.id, 'approve', {
    eventId: prev.data.eventId, version: prev.data.version, digest: prev.data.digest,
    key: 'c'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: ['00000000-0000-4000-8000-000000000000'],
  })).status, 409);

  // Spoofed/tampered supersededBy without valid accepted+ID+v2-seal child MUST NOT unlock generic busy
  const spoofKey = 'business-operations/' + order.id + '.json';
  const spoofOp = JSON.parse(b.data.get(spoofKey).text);
  spoofOp.customerComms.messages = spoofOp.customerComms.messages.filter(m => m.status !== 'draft');
  spoofOp.customerComms.messages[0].supersededBy = { eventId: 'forged-missing-child', at: Date.now(), by: 'attacker' };
  await b.put(spoofKey, JSON.stringify(spoofOp));
  const afterSpoof = await apiCall(env, order.id, '');
  assert.equal(afterSpoof.data.messages[0].superseded, false);
  assert.equal(afterSpoof.data.manualResendEligible, true);
  assert.equal((await apiCall(env, order.id, 'record', { version: afterSpoof.data.version, carrier: 'DHL', code: 'SPOOF-TRY' })).status, 409);

  // Expired sending lease (before recover()) STILL forbids manual resend
  const envSend = await setupEnv();
  const sOpKey = 'business-operations/' + envSend.order.id + '.json';
  const sOp = JSON.parse(envSend.b.data.get(sOpKey).text);
  sOp.customerComms = {
    schema: 1, receiptOwner: null, tracking: { carrier: 'DHL', code: 'EXP-LEASE', url: trackingMod.CARRIERS.DHL },
    messages: [{ eventId: '00000000-0000-4000-8000-00000000aa01', kind: 'tracking', status: 'sending', leaseExpiresAt: Date.now() - 60000, digest: 'd'.repeat(64) }],
    audit: [],
  };
  await envSend.b.put(sOpKey, JSON.stringify(sOp));
  const getSend = await apiCall(envSend.env, envSend.order.id, '');
  assert.equal(getSend.data.manualResendEligible, false);

  // Ambiguous delay blocker forbids tracking manual resend
  const envDelay = await setupEnv();
  const dOpKey = 'business-operations/' + envDelay.order.id + '.json';
  const dOp = JSON.parse(envDelay.b.data.get(dOpKey).text);
  dOp.customerComms = {
    schema: 1, receiptOwner: null, tracking: { carrier: 'DHL', code: 'DELAY-BLK', url: trackingMod.CARRIERS.DHL },
    messages: [{ eventId: '00000000-0000-4000-8000-00000000aa02', kind: 'delay', status: 'ambiguous', digest: 'e'.repeat(64) }],
    audit: [],
  };
  await envDelay.b.put(dOpKey, JSON.stringify(dOp));
  const getDelay = await apiCall(envDelay.env, envDelay.order.id, '');
  assert.equal(getDelay.data.manualResendEligible, false);
});

test('chained ambiguous manual resend keeps ancestors active and requires binding ALL current unresolved uncertain IDs; accepted final resend supersedes all of them; pre-claim new blocker invalidates deliver', async () => {
  const { b, env, order } = await setupEnv();
  const amb1 = await createAmbiguousTracking(env, order.id, { code: 'CHAIN-1', carrier: 'DHL' });

  // Resend #1 also becomes ambiguous (302 redirect)
  const g1 = await apiCall(env, order.id, '');
  const p1 = await apiCall(env, order.id, 'preview', {
    version: g1.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb1.eventId], carrier: 'DHL', code: 'CHAIN-1' },
  });
  assert.equal(p1.status, 200);
  const a1 = await apiCall(env, order.id, 'approve', {
    eventId: p1.data.eventId, version: p1.data.version, digest: p1.data.digest,
    key: 'd'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [amb1.eventId],
  }, { transport: async () => new Response(null, { status: 302, headers: { Location: 'https://blocked.invalid' } }) });
  assert.equal(a1.status, 200);
  assert.equal(a1.data.status, 'ambiguous');

  // Now BOTH amb1 and p1 are unresolved uncertain blockers; partial sourceEventIds MUST fail 409
  const g2 = await apiCall(env, order.id, '');
  assert.equal(g2.data.manualResendEligible, true);
  assert.deepEqual(g2.data.manualResendBlockers, [amb1.eventId, p1.data.eventId].sort());
  const partial = await apiCall(env, order.id, 'preview', {
    version: g2.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [p1.data.eventId] },
  });
  assert.equal(partial.status, 409);

  // Resend #2 binds BOTH [amb1, p1] -> accepted -> BOTH ancestors superseded atomically (both keep status='ambiguous')
  const p2 = await apiCall(env, order.id, 'preview', {
    version: g2.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb1.eventId, p1.data.eventId], carrier: 'FedEx', code: 'CHAIN-2' },
  });
  assert.equal(p2.status, 200);
  const a2 = await apiCall(env, order.id, 'approve', {
    eventId: p2.data.eventId, version: p2.data.version, digest: p2.data.digest,
    key: 'e'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [amb1.eventId, p1.data.eventId],
  }, { transport: async () => new Response(JSON.stringify({ id: 'synthetic-chain-final-ok' }), { status: 200 }) });
  assert.equal(a2.status, 200);
  assert.equal(a2.data.status, 'accepted');

  const g3 = await apiCall(env, order.id, '');
  assert.equal(g3.data.manualResendEligible, false);
  assert.equal(g3.data.tracking.code, 'CHAIN-2');
  for (const id of [amb1.eventId, p1.data.eventId]) {
    const anc = g3.data.messages.find(m => m.eventId === id);
    assert.equal(anc.status, 'ambiguous');
    assert.equal(anc.superseded, true);
    assert.equal(anc.supersededBy, p2.data.eventId);
  }

  // Pre-claim deliver revalidation: if a new unacknowledged uncertain message appears after approve, deliver moves to needs_review with 0 provider calls
  const envInv = await setupEnv();
  const ambI = await createAmbiguousTracking(envInv.env, envInv.order.id, { code: 'INV-1' });
  const flow = service.service(envInv.env, { provider: async () => { throw new Error('must not call provider'); } });
  const gi = await flow.get(envInv.order.id);
  const pi = await flow.preview(envInv.order.id, {
    version: gi.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [ambI.eventId] },
  }, 'operator@example.invalid');
  await flow.approve(envInv.order.id, {
    eventId: pi.eventId, version: pi.version, digest: pi.digest,
    key: 'f'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [ambI.eventId],
  }, 'operator@example.invalid');
  // Inject a concurrent unacknowledged ambiguous message before deliver
  const opKey = 'business-operations/' + envInv.order.id + '.json';
  const opMut = JSON.parse(envInv.b.data.get(opKey).text);
  opMut.customerComms.messages.push({ eventId: '00000000-0000-4000-8000-00000000ff99', kind: 'tracking', status: 'ambiguous', digest: '9'.repeat(64) });
  await envInv.b.put(opKey, JSON.stringify(opMut));
  const delRes = await flow.deliver(envInv.order.id, { eventId: pi.eventId });
  assert.equal(delRes.status, 'needs_review');
  assert.equal(delRes.reviewReason, 'resend_override_invalidated');
});

test('UI manual resend flow enforces explicit duplicate warning, two-step risk+approval checkboxes, editable carrier/code, honest superseded history, and hides when sender disabled', async () => {
  const { env, order } = await setupEnv();
  const amb = await createAmbiguousTracking(env, order.id, { code: 'UI-OLD-1', carrier: 'DHL' });
  let providerCalls = 0;
  const api = backendUiApi(env, async () => {
    providerCalls++;
    return new Response(JSON.stringify({ id: 'synthetic-ui-resend-1' }), { status: 200 });
  });
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, mode: 'tracking' });

  // Blocked tracking form stays disabled; 'Reenviar mesmo sem confirmação' is visible
  assert.equal(h.nodes.get('customerBlocker').hidden, false);
  assert.equal(h.nodes.get('customerCarrier').disabled, true);
  assert.equal(h.nodes.get('customerCode').disabled, true);
  assert.equal(h.nodes.get('customerResendOpen').hidden, false);
  assert.equal(h.nodes.get('customerResendSection').hidden, true);

  // Open resend panel -> warning shown, preview button disabled until duplicate-risk checkbox checked
  h.nodes.get('customerResendOpen').onclick();
  assert.equal(h.nodes.get('customerResendSection').hidden, false);
  assert.equal(h.nodes.get('customerResendPreview').disabled, true);
  assert.equal(h.nodes.get('customerResendCarrier').value, 'DHL');
  assert.equal(h.nodes.get('customerResendCode').value, 'UI-OLD-1');

  // Check risk ack -> preview button enabled -> submit opens exact review with duplicate warning + final send label
  h.nodes.get('customerResendRiskAck').checked = true;
  h.nodes.get('customerResendRiskAck').onchange();
  assert.equal(h.nodes.get('customerResendPreview').disabled, false);
  await h.nodes.get('customerResendForm').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('customerReview').hidden, false);
  assert.equal(h.nodes.get('customerReviewRiskBanner').hidden, false);
  assert.match(h.nodes.get('customerApprove').textContent, /Confirmar e reenviar agora/i);
  assert.equal(h.nodes.get('customerApprove').disabled, true);
  assert.equal(providerCalls, 0);

  // Final explicit approval -> sends once, updates notice + honest history showing superseded ancestor
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  assert.equal(h.nodes.get('customerApprove').disabled, false);
  await h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });
  assert.equal(providerCalls, 1);
  assert.match(h.nodes.get('customerNotice').textContent, /Enviado ao serviço de e-mail/);
  assert.match(h.nodes.get('customerNotice').textContent, /synthetic-ui-resend-1/);
  const historyText = h.nodes.get('customerMessages').children
    .map(card => card.children.map(el => el.textContent).join(' | '))
    .join('\n');
  assert.match(historyText, /substituído por reenvio manual/i);
  assert.match(historyText, /Reenvio manual/i);
  assert.doesNotMatch(historyText, /Confirmado como não enviado/i);

  // When sender is disabled, manual resend button MUST be hidden
  const envOff = await setupEnv({ activate: true });
  await createAmbiguousTracking(envOff.env, envOff.order.id, { code: 'OFF-1' });
  envOff.env.DASHBOARD_CUSTOMER_EMAIL_SEND_ENABLED = '0';
  const apiOff = backendUiApi(envOff.env, async () => { throw new Error('must not send'); });
  const hOff = makeUiHarness({ api: apiOff });
  await hOff.ui.open(envOff.order, { api: apiOff, mode: 'tracking' });
  assert.equal(hOff.nodes.get('customerResendOpen').hidden, true);
});

test('prior accepted tracking + uncertain correction allows same-code tracking resend AND changed-code correction resend; resolve(accepted) supersedes ancestors; v2 seal tampering fails closed', async () => {
  const { b, env, order } = await setupEnv();
  // Step 1: initial tracking OLD-1 accepted
  const r0 = await apiCall(env, order.id, 'record', { version: 0, carrier: 'DHL', code: 'OLD-1' });
  const p0 = await apiCall(env, order.id, 'preview', { version: r0.data.version, kind: 'tracking' });
  const a0 = await apiCall(env, order.id, 'approve', {
    eventId: p0.data.eventId, version: p0.data.version, digest: p0.data.digest, key: '1'.repeat(48), acknowledged: true,
  }, { transport: async () => new Response(JSON.stringify({ id: 'prior-acc-1' }), { status: 200 }) });
  assert.equal(a0.data.status, 'accepted');

  // Step 2: correction NEW-2 becomes ambiguous
  const g1 = await apiCall(env, order.id, '');
  const r1 = await apiCall(env, order.id, 'record', { version: g1.data.version, carrier: 'DHL', code: 'NEW-2' });
  const p1 = await apiCall(env, order.id, 'preview', { version: r1.data.version, kind: 'correction' });
  const a1 = await apiCall(env, order.id, 'approve', {
    eventId: p1.data.eventId, version: p1.data.version, digest: p1.data.digest, key: '2'.repeat(48), acknowledged: true,
  }, { transport: async () => new Response(null, { status: 302, headers: { Location: 'https://blocked.invalid' } }) });
  assert.equal(a1.data.status, 'ambiguous');

  // Step 3A: Consented manual resend with SAME code as prior accepted (OLD-1) works with normal tracking template
  const g2 = await apiCall(env, order.id, '');
  const samePrev = await apiCall(env, order.id, 'preview', {
    version: g2.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [p1.data.eventId], carrier: 'DHL', code: 'OLD-1' },
  });
  assert.equal(samePrev.status, 200);
  assert.doesNotMatch(samePrev.data.payload.text, /Pedimos desculpa/);

  // Step 3B: Consented manual resend with CHANGED code vs prior accepted (NEW-3) renders correction template
  const diffPrev = await apiCall(env, order.id, 'preview', {
    version: g2.data.version, kind: 'correction',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [p1.data.eventId], carrier: 'FedEx', code: 'NEW-3' },
  });
  assert.equal(diffPrev.status, 200);
  assert.match(diffPrev.data.payload.text, /Pedimos desculpa/);

  // Approve -> goes ambiguous -> later reconciled as accepted via resolve() -> STILL supersedes p1 via verified helper!
  const a2 = await apiCall(env, order.id, 'approve', {
    eventId: diffPrev.data.eventId, version: diffPrev.data.version, digest: diffPrev.data.digest,
    key: '3'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [p1.data.eventId],
  }, { transport: async () => new Response(null, { status: 302, headers: { Location: 'https://blocked.invalid' } }) });
  assert.equal(a2.data.status, 'ambiguous');

  const g3 = await apiCall(env, order.id, '');
  const resAcc = await apiCall(env, order.id, 'resolve', {
    version: g3.data.version, eventId: diffPrev.data.eventId, outcome: 'accepted',
    providerId: 'reconciled-resend-id-1', acknowledged: true, evidence: 'Verified accepted in synthetic provider log',
  });
  assert.equal(resAcc.status, 200);

  const g4 = await apiCall(env, order.id, '');
  const anc = g4.data.messages.find(m => m.eventId === p1.data.eventId);
  assert.equal(anc.status, 'ambiguous');
  assert.equal(anc.superseded, true);
  assert.equal(anc.supersededBy, diffPrev.data.eventId);

  // Inventory marks superseded ancestor reconciliationRequired=false while preserving status='ambiguous'
  const inv = await service.inventory(env);
  const invAnc = inv.entries.find(e => e.eventId === p1.data.eventId);
  assert.equal(invAnc.status, 'ambiguous');
  assert.equal(invAnc.supersededBy, diffPrev.data.eventId);
  assert.equal(invAnc.reconciliationRequired, false);

  // Tampering with resendOverride.sources after approve breaks v2 approvalSeal -> needs_review (0 provider calls)
  const envTamper = await setupEnv();
  const ambT = await createAmbiguousTracking(envTamper.env, envTamper.order.id, { code: 'TAMP-1' });
  const flowT = service.service(envTamper.env, { provider: async () => { throw new Error('must not call provider'); } });
  const gt = await flowT.get(envTamper.order.id);
  const pt = await flowT.preview(envTamper.order.id, {
    version: gt.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [ambT.eventId] },
  }, 'operator@example.invalid');
  await flowT.approve(envTamper.order.id, {
    eventId: pt.eventId, version: pt.version, digest: pt.digest,
    key: '4'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [ambT.eventId],
  }, 'operator@example.invalid');
  const tKey = 'business-operations/' + envTamper.order.id + '.json';
  const tOp = JSON.parse(envTamper.b.data.get(tKey).text);
  tOp.customerComms.messages.find(m => m.eventId === pt.eventId).resendOverride.duplicateRiskAcknowledged = false;
  await envTamper.b.put(tKey, JSON.stringify(tOp));
  const delT = await flowT.deliver(envTamper.order.id, { eventId: pt.eventId });
  assert.equal(delT.status, 'needs_review');
  assert.equal(delT.reviewReason, 'sealed_payload_invalid');
});

test('sender disabled masks GET manualResendEligible and blocks override preview with 409 BEFORE any archive write; invalid/missing source approvalSeal blocks override with 0 archive/provider writes', async () => {
  // Gap 1: senderGate disabled -> GET returns manualResendEligible=false, blockers=[], and POST override preview returns 409 with 0 archive writes
  const { b, env, order } = await setupEnv({ activate: true });
  const amb = await createAmbiguousTracking(env, order.id, { code: 'GATE-OFF-1' });
  env.DASHBOARD_CUSTOMER_EMAIL_SEND_ENABLED = '0';
  const gOff = await apiCall(env, order.id, '');
  assert.equal(gOff.status, 200);
  assert.equal(gOff.data.senderEnabled, false);
  assert.equal(gOff.data.manualResendEligible, false);
  assert.deepEqual(gOff.data.manualResendBlockers, []);
  const pOff = await apiCall(env, order.id, 'preview', {
    version: gOff.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId] },
  });
  assert.equal(pOff.status, 409);
  const archiveKeysOff = [...b.data.keys()].filter(k => k.startsWith('private/dashboard-customer-payload-archive/'));
  assert.equal(archiveKeysOff.length, 0, 'disabled sender must perform 0 archive writes');

  // Gap 2: source message lacking valid approvalKey/approvalSeal (both inline AND archived) cannot be overridden -> 0 archive/provider writes
  const envNoApp = await setupEnv({ activate: true });
  const ambNoApp = await createAmbiguousTracking(envNoApp.env, envNoApp.order.id, { code: 'NO-APP-1' });
  const opKey = 'business-operations/' + envNoApp.order.id + '.json';
  const opRaw = JSON.parse(envNoApp.b.data.get(opKey).text);
  delete opRaw.customerComms.messages[0].approvalKey;
  delete opRaw.customerComms.messages[0].approvalSeal;
  await envNoApp.b.put(opKey, JSON.stringify(opRaw));
  const gNoApp = await apiCall(envNoApp.env, envNoApp.order.id, '');
  assert.equal(gNoApp.data.manualResendEligible, false);
  const pNoApp = await apiCall(envNoApp.env, envNoApp.order.id, 'preview', {
    version: gNoApp.data.version, kind: 'tracking',
    resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [ambNoApp.eventId] },
  });
  assert.equal(pNoApp.status, 409);
  const archiveKeysNoApp = [...envNoApp.b.data.keys()].filter(k => k.startsWith('private/dashboard-customer-payload-archive/'));
  assert.equal(archiveKeysNoApp.length, 0, 'missing source approvalSeal must perform 0 archive writes');
  const opUnchanged = JSON.parse(envNoApp.b.data.get(opKey).text);
  assert.equal(opUnchanged.customerComms.messages[0].status, 'ambiguous');
  assert.equal(typeof opUnchanged.customerComms.messages[0].payload, 'string');
});

test('unresolved or in-flight operations.paidEmail blocks manual resend across GET, preview (0 archive writes), approve, deliver pre-claim and post-claim while allowing accepted/failed/dashboard_owned', async () => {
  // 1. All unresolved / in-flight legacy paidEmail statuses block GET & preview with 0 archive/provider writes
  for (const badStatus of ['pending', 'claimed', 'queued', 'sending', 'retryable', 'ambiguous', 'needs_review']) {
    const { b, env, order } = await setupEnv();
    const amb = await createAmbiguousTracking(env, order.id, { code: 'LEG-BLK-' + badStatus });
    const opKey = 'business-operations/' + order.id + '.json';
    const op = JSON.parse(b.data.get(opKey).text);
    op.paidEmail = { status: badStatus, eventId: 'legacy-' + badStatus, attempts: 1 };
    await b.put(opKey, JSON.stringify(op));

    const g = await apiCall(env, order.id, '');
    assert.equal(g.status, 200);
    assert.equal(g.data.manualResendEligible, false, 'GET must block manualResendEligible for legacy paidEmail=' + badStatus);
    assert.deepEqual(g.data.manualResendBlockers, []);
    const p = await apiCall(env, order.id, 'preview', {
      version: g.data.version, kind: 'tracking',
      resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId] },
    });
    assert.equal(p.status, 409, 'override preview must return 409 for legacy paidEmail=' + badStatus);
    const archives = [...b.data.keys()].filter(k => k.startsWith('private/dashboard-customer-payload-archive/'));
    assert.equal(archives.length, 0, 'must perform 0 archive writes when legacy paidEmail=' + badStatus);
  }

  // 2. Allowed legacy paidEmail statuses (accepted, failed, dashboard_owned) MUST remain eligible (preserving #F465FD6D)
  for (const okStatus of ['accepted', 'failed', 'dashboard_owned']) {
    const { b, env, order } = await setupEnv();
    const amb = await createAmbiguousTracking(env, order.id, { code: 'LEG-OK-' + okStatus });
    const opKey = 'business-operations/' + order.id + '.json';
    const op = JSON.parse(b.data.get(opKey).text);
    op.paidEmail = okStatus === 'dashboard_owned' ? { status: 'dashboard_owned', owner: 'dashboard-v1' } : { status: okStatus, eventId: 'legacy-' + okStatus, providerId: 'leg-id' };
    await b.put(opKey, JSON.stringify(op));
    const g = await apiCall(env, order.id, '');
    assert.equal(g.data.manualResendEligible, true, 'GET must allow manualResendEligible for legacy paidEmail=' + okStatus);
    assert.deepEqual(g.data.manualResendBlockers, [amb.eventId]);
  }

  // 3. Legacy blocker introduced AFTER preview -> approve rejects 409 (0 provider calls)
  {
    const { b, env, order } = await setupEnv();
    const amb = await createAmbiguousTracking(env, order.id, { code: 'LEG-AFTER-PREV' });
    const g = await apiCall(env, order.id, '');
    const p = await apiCall(env, order.id, 'preview', {
      version: g.data.version, kind: 'tracking',
      resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId] },
    });
    assert.equal(p.status, 200);
    const opKey = 'business-operations/' + order.id + '.json';
    const op = JSON.parse(b.data.get(opKey).text);
    op.paidEmail = { status: 'ambiguous', eventId: 'legacy-late-1', attempts: 1 };
    await b.put(opKey, JSON.stringify(op));
    const a = await apiCall(env, order.id, 'approve', {
      eventId: p.data.eventId, version: p.data.version, digest: p.data.digest,
      key: '5'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId],
    }, { transport: async () => { throw new Error('must not call provider'); } });
    assert.equal(a.status, 409);
  }

  // 4. Legacy blocker introduced AFTER approve (deliver pre-claim) -> needs_review resend_override_invalidated (0 provider calls)
  {
    const { b, env, order } = await setupEnv();
    const amb = await createAmbiguousTracking(env, order.id, { code: 'LEG-PRECLAIM' });
    const flow = service.service(env, { provider: async () => { throw new Error('must not call provider'); } });
    const g = await flow.get(order.id);
    const p = await flow.preview(order.id, {
      version: g.version, kind: 'tracking',
      resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId] },
    }, 'operator@example.invalid');
    await flow.approve(order.id, {
      eventId: p.eventId, version: p.version, digest: p.digest,
      key: '6'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId],
    }, 'operator@example.invalid');
    const opKey = 'business-operations/' + order.id + '.json';
    const op = JSON.parse(b.data.get(opKey).text);
    op.paidEmail = { status: 'pending', eventId: 'legacy-preclaim' };
    await b.put(opKey, JSON.stringify(op));
    const res = await flow.deliver(order.id, { eventId: p.eventId });
    assert.equal(res.status, 'needs_review');
    assert.equal(res.reviewReason, 'resend_override_invalidated');
  }

  // 5. Legacy blocker introduced AFTER claim reservation (deliver post-claim) -> needs_review resend_override_invalidated (0 provider calls)
  {
    const { b, env, order } = await setupEnv();
    const amb = await createAmbiguousTracking(env, order.id, { code: 'LEG-POSTCLAIM' });
    const baseStore = service.storeFor(env);
    let injectOnNextRead = false;
    const raceStore = {
      ...baseStore,
      async cas(id, etag, next) {
        const ok = await baseStore.cas(id, etag, next);
        if (ok && next.messages.some(m => m.status === 'sending')) injectOnNextRead = true;
        return ok;
      },
      async read(id) {
        if (injectOnNextRead) {
          injectOnNextRead = false;
          const opKey = 'business-operations/' + id + '.json';
          const op = JSON.parse(b.data.get(opKey).text);
          op.paidEmail = { status: 'claimed', eventId: 'legacy-postclaim' };
          await b.put(opKey, JSON.stringify(op));
        }
        return baseStore.read(id);
      },
    };
    const flow = trackingMod.workflow({
      store: raceStore,
      secret: crypto.createHmac('sha256', SECRET).update('asheerah/dashboard-customer/v1').digest('hex'),
      provider: async () => { throw new Error('must not call provider'); },
    });
    const g = await flow.get(order.id);
    const p = await flow.preview(order.id, {
      version: g.version, kind: 'tracking',
      resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId] },
    }, 'operator@example.invalid');
    await flow.approve(order.id, {
      eventId: p.eventId, version: p.version, digest: p.digest,
      key: '7'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [amb.eventId],
    }, 'operator@example.invalid');
    const res = await flow.deliver(order.id, { eventId: p.eventId });
    assert.equal(res.status, 'needs_review');
    assert.equal(res.reviewReason, 'resend_override_invalidated');
  }
});

test('UI policy copy reflects explicit manual resend option without claiming non-send or encouraging automatic retry', async () => {
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  assert.match(html, /Resultados por confirmar exigem verificação ou um reenvio manual com confirmação explícita do risco de duplicado\./);
  assert.doesNotMatch(html, /Resultados por confirmar exigem verificação antes de outro envio\./);

  const { env, order } = await setupEnv();
  const api = backendUiApi(env, async () => new Response(null, { status: 302, headers: { Location: 'https://blocked.invalid' } }));
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'COPY-AMB-1';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  await h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });

  assert.match(h.nodes.get('customerNotice').textContent, /Não repitas automaticamente; consulta o histórico e as opções disponíveis\./);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /Verifica no fornecedor antes de tentar outro envio\./);
  assert.match(h.nodes.get('customerBlocker').textContent, /Reenviar mesmo sem confirmação/);
});
