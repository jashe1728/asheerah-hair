'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const dashboard = require('../backend/business-dashboard.cjs');
const service = require('../backend/dashboard-customer-service.cjs');
const trackingMod = require('../backend/dashboard-tracking.cjs');
const { makeCustomerPdf } = require('../backend/dashboard-customer-pdf.cjs');
const { buildManifest } = require('../backend/dashboard-customer-inventory.cjs');
const { fixture, ID } = require('./helpers/dashboard-synthetic.cjs');

function memoryBucket() {
  const data = new Map();
  let v = 0;
  return {
    data,
    async get(k) {
      const o = data.get(k);
      return o ? { etag: o.etag, text: async () => o.text } : null;
    },
    async put(k, text, opts = {}) {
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

async function setupEnv({ orderOverrides = {}, opOverrides = {}, activate = true } = {}) {
  const b = memoryBucket();
  const order = { ...fixture().order, ...orderOverrides };
  const op = { version: 0, stage: 'courier_accepted', notes: '', tracking: '', events: [], ...opOverrides };
  const env = {
    REVIEW_MEDIA: b,
    DASHBOARD_CUSTOMER_EMAIL_UI_ENABLED: '1',
    DASHBOARD_CUSTOMER_EMAIL_SECRET: 'synthetic-tracking-secret-with-32-chars',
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

function backendApi(env, transport, { now } = {}) {
  const origin = 'https://asheerahhair.com';
  return async (subpath, body) => {
    const m = subpath.match(/^orders\/([a-f0-9-]+)\/customer-email(?:\/(record|preview|approve|resolve))?$/);
    if (!m) throw new Error('Unexpected API path: ' + subpath);
    const req = new Request(origin + '/management-api/' + subpath, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const res = await service.handle(req, env, 'operator@example.invalid', m[1], m[2], { fetch: transport, now });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data.error || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  };
}

function makeUiHarness({ api, timers, urlApi } = {}) {
  const nodes = new Map();
  const docEvents = {};
  const downloads = [];
  const createdNodes = [];
  function makeNode(id, tag = 'DIV') {
    const listeners = {};
    const node = {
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
        if (sel === 'button[type="submit"]') return this._submitBtn || nodes.get(this.id === 'customerTrackingForm' ? 'customerTrackingSubmit' : '') || null;
        return null;
      },
      addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
      dispatch(name, ev = {}) { for (const fn of (listeners[name] || [])) fn(ev); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this[k]; delete this.attrs[k]; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      scrollIntoView() { this._scrolled = (this._scrolled || 0) + 1; },
      focus() { this._focused = (this._focused || 0) + 1; },
      click() { if (this.tagName === 'A' && this.download) downloads.push({ href: this.href, download: this.download }); },
    };
    return node;
  }
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  for (const m of html.matchAll(/<([a-z]+)[^>]*\bid="(customer[^"]+)"/g)) {
    nodes.set(m[2], makeNode(m[2], m[1].toUpperCase()));
  }
  const scheduled = [];
  const revoked = [];
  const URLObj = urlApi || {
    createObjectURL(blob) { return 'blob:synthetic/' + (blob?.size ?? 0) + '/' + downloads.length; },
    revokeObjectURL(u) { revoked.push(u); },
  };
  const ctx = {
    window: {},
    URL: URLObj,
    Blob,
    document: {
      getElementById: id => nodes.get(id) || null,
      createElement: tag => { const n = makeNode('', tag.toUpperCase()); createdNodes.push(n); return n; },
      addEventListener: (name, fn) => { docEvents[name] = fn; },
    },
    crypto: crypto.webcrypto,
    Uint8Array, Date, JSON, Array, Error, Set, Number, String, Object,
    ...(timers ? {
      setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; scheduled.push(entry); return entry; },
      clearTimeout: entry => { if (entry) entry.cleared = true; },
    } : {
      setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; scheduled.push(entry); return entry; },
      clearTimeout: entry => { if (entry) entry.cleared = true; },
    }),
  };
  vm.runInNewContext(fs.readFileSync('gestao/customer-email.js', 'utf8'), ctx);
  docEvents.DOMContentLoaded();
  return { ui: ctx.window.AHCustomerEmail, nodes, scheduled, downloads, revoked, createdNodes, api };
}

test('PDF unsupported glyph returns explicit HTTP 422 without silently stripping characters or altering supported PDF bytes', async () => {
  // Supported order PDF bytes stay valid and unchanged
  const validBytes = await makeCustomerPdf(fixture().order, { carrier: 'DHL', code: 'VALID-1', url: trackingMod.CARRIERS.DHL });
  assert.match(validBytes.toString('latin1'), /^%PDF-1\.7/);

  // Non-WinAnsi / invisible joiner / emoji characters MUST NOT be silently stripped; must reject with status 422
  for (const badName of ['Ana\u200BSilva', 'Ana\u200DSilva', 'Ana\u200ESilva', 'Ana ✨ Silva', 'Łukasz']) {
    const baseOrder = fixture().order;
    const { env, order } = await setupEnv({
      orderOverrides: { customer: { ...baseOrder.customer, name: badName } },
    });
    const origin = 'https://asheerahhair.com';
    const post = (action, body) => service.handle(
      new Request(origin + '/management-api/orders/' + order.id + '/customer-email/' + action, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env, 'operator@example.invalid', order.id, action
    );
    const rec = await post('record', { version: 0, carrier: 'DHL', code: 'GLYPH-422' });
    assert.equal(rec.status, 200);
    const prev = await post('preview', { version: 1, kind: 'tracking' });
    assert.equal(prev.status, 422, 'Expected 422 for unsupported glyph in ' + JSON.stringify(badName));
    const body = await prev.json();
    assert.match(body.error, /PDF não suporta/i);
    assert.match(body.error, /Nenhum novo envio foi aprovado nesta revisão/i);
  }
});

test('isTrackingEligible and record preserve independent internal tracking while GET exposes read-only trackingPreviewEligible=false for invalid amounts', async () => {
  const { b, env, order } = await setupEnv({
    orderOverrides: { discountCents: undefined },
  });
  const origin = 'https://asheerahhair.com';
  const req = (action, body) => service.handle(
    new Request(origin + '/management-api/orders/' + order.id + '/customer-email' + (action ? '/' + action : ''), {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    env, 'operator@example.invalid', order.id, action
  );

  // Broad safeOrder eligibility remains true so internal tracking can still be recorded
  const safe = dashboard.safeOrder(order, { version: 0, stage: 'courier_accepted', notes: '', tracking: '', events: [] }, env);
  assert.equal(safe.dashboardTrackingEligible, true);

  // Authenticated GET exposes separate read-only preview eligibility without repairing amounts
  const getRes = await req('');
  assert.equal(getRes.status, 200);
  const state = await getRes.json();
  assert.equal(state.trackingEligible, true);
  assert.equal(state.trackingPreviewEligible, false);
  assert.equal(state.trackingPreviewReason, 'invalid_amounts');

  // Record still succeeds independently
  const recRes = await req('record', { version: 0, carrier: 'DHL', code: 'INT-ONLY-1' });
  assert.equal(recRes.status, 200);
  const savedOrder = JSON.parse(b.data.get('business-orders/' + order.id + '.json').text);
  assert.equal(savedOrder.discountCents, undefined, 'must never auto-repair stored financial amounts');

  // UI explains preview blocked up front and saves internally without attempting email preview
  const api = backendApi(env, async () => { throw new Error('must not call provider'); });
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, mode: 'tracking' });
  assert.equal(h.nodes.get('customerBlocker').hidden, false);
  assert.match(h.nodes.get('customerBlocker').textContent, /valores/i);
  h.nodes.get('customerCarrier').value = 'FedEx';
  h.nodes.get('customerCode').value = 'INT-ONLY-2';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('customerReview').hidden, true);
  assert.match(h.nodes.get('customerNotice').textContent, /guardado internamente/i);
  assert.match(h.nodes.get('customerNotice').textContent, /nenhum e-mail/i);
});

test('lost approve response binds event before POST, recovers authoritative accepted+ID on Atualizar estado without auto-replay, and handles draft race honestly', async () => {
  // Case A: Server accepted, client lost response -> Atualizar estado MUST update #customerNotice to accepted + providerId
  const { env, order } = await setupEnv();
  let outboundCalls = 0;
  const transport = async () => {
    outboundCalls++;
    return new Response(JSON.stringify({ id: 'synthetic-lost-ack-99' }), { status: 200 });
  };
  const realApi = backendApi(env, transport);
  let dropApproveOnce = true;
  let approvePostCount = 0;
  const flakyApi = async (subpath, body) => {
    if (subpath.endsWith('/approve')) approvePostCount++;
    const res = await realApi(subpath, body);
    if (subpath.endsWith('/approve') && dropApproveOnce) {
      dropApproveOnce = false;
      throw new TypeError('Synthetic lost acknowledgement');
    }
    return res;
  };
  const h = makeUiHarness({ api: flakyApi });
  await h.ui.open(order, { api: flakyApi, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'REC-ACK-01';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  await h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });
  assert.match(h.nodes.get('customerNotice').textContent, /incerto/i);
  assert.equal(h.nodes.get('customerApprove').disabled, true);

  await h.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerRefresh') });
  assert.equal(approvePostCount, 1, 'must never auto-replay approve');
  assert.equal(outboundCalls, 1);
  assert.equal(h.nodes.get('customerReview').hidden, true);
  assert.match(h.nodes.get('customerNotice').textContent, /Enviado ao serviço de e-mail/i);
  assert.match(h.nodes.get('customerNotice').textContent, /synthetic-lost-ack-99/);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /incerto/i);

  // Case B: Transport failed before reaching server; GET still sees draft -> must NOT claim definitive non-send and must keep same approval key
  const envB = await setupEnv();
  const realApiB = backendApi(envB.env, async () => new Response(JSON.stringify({ id: 'synthetic-key-reuse-1' }), { status: 200 }));
  const seenKeys = [];
  let failBeforeReach = true;
  const apiB = async (subpath, body) => {
    if (subpath.endsWith('/approve')) {
      seenKeys.push(body.key);
      if (failBeforeReach) {
        failBeforeReach = false;
        throw new TypeError('Failed to fetch');
      }
    }
    return realApiB(subpath, body);
  };
  const hB = makeUiHarness({ api: apiB });
  await hB.ui.open(envB.order, { api: apiB, mode: 'tracking' });
  hB.nodes.get('customerCarrier').value = 'FedEx';
  hB.nodes.get('customerCode').value = 'DRAFT-RACE-01';
  await hB.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  hB.nodes.get('customerAck').checked = true;
  hB.nodes.get('customerAck').onchange();
  await hB.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hB.nodes.get('customerApprove') });
  await hB.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: hB.nodes.get('customerRefresh') });
  // Still draft: must stay conservative (not claim definitive non-send) and preserve review + same key
  assert.equal(seenKeys.length, 1, 'refresh must not auto-POST approve');
  assert.doesNotMatch(hB.nodes.get('customerNotice').textContent, /confirmado como não enviado/i);
  assert.match(hB.nodes.get('customerNotice').textContent, /por aprovar|aguarda/i);
  assert.equal(hB.nodes.get('customerReview').hidden, false);
  // If operator manually clicks approve again, exact same approval key is reused
  await hB.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hB.nodes.get('customerApprove') });
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[0], seenKeys[1], 'must preserve exact approval key across manual retry of same draft');
});

test('post-approve refresh or afterSave failure never overwrites accepted+ID with uncertainty; expired 409 says review expired without claiming uncertain delivery', async () => {
  // Case A: approve returns accepted+ID, then refresh() throws -> accepted+ID stays in #customerNotice + separate refresh warning
  const { env, order } = await setupEnv();
  const realApi = backendApi(env, async () => new Response(JSON.stringify({ id: 'synthetic-accepted-keep-1' }), { status: 200 }));
  let failNextGet = false;
  const flakyGetApi = async (subpath, body) => {
    if (!body && failNextGet) {
      failNextGet = false;
      throw new Error('Temporary refresh drop');
    }
    const res = await realApi(subpath, body);
    if (subpath.endsWith('/approve')) failNextGet = true;
    return res;
  };
  const h = makeUiHarness({ api: flakyGetApi });
  await h.ui.open(order, { api: flakyGetApi, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'KEEP-ACC-01';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  await h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });
  assert.match(h.nodes.get('customerNotice').textContent, /synthetic-accepted-keep-1/);
  assert.match(h.nodes.get('customerNotice').textContent, /Enviado ao serviço de e-mail/);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /incerto/i);
  assert.match(h.nodes.get('customerNotice').textContent, /Atualizar estado/i);

  // Case B: afterSave throws after accepted+ID -> accepted+ID still preserved, and subsequent manual refresh clears stale warning
  const envB = await setupEnv();
  const apiB = backendApi(envB.env, async () => new Response(JSON.stringify({ id: 'synthetic-aftersave-keep-2' }), { status: 200 }));
  const hB = makeUiHarness({ api: apiB });
  await hB.ui.open(envB.order, {
    api: apiB,
    mode: 'tracking',
    afterSave: async () => { throw new Error('Outer list sync hiccup'); },
  });
  hB.nodes.get('customerCarrier').value = 'DHL';
  hB.nodes.get('customerCode').value = 'KEEP-ACC-02';
  await hB.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  hB.nodes.get('customerAck').checked = true;
  hB.nodes.get('customerAck').onchange();
  await hB.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hB.nodes.get('customerApprove') });
  assert.match(hB.nodes.get('customerNotice').textContent, /synthetic-aftersave-keep-2/);
  assert.doesNotMatch(hB.nodes.get('customerNotice').textContent, /incerto/i);
  assert.match(hB.nodes.get('customerNotice').textContent, /Não foi possível atualizar/i);
  // Subsequent manual Atualizar estado must clear stale warning while retaining accepted+ID
  await hB.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: hB.nodes.get('customerRefresh') });
  assert.match(hB.nodes.get('customerNotice').textContent, /synthetic-aftersave-keep-2/);
  assert.doesNotMatch(hB.nodes.get('customerNotice').textContent, /Não foi possível atualizar/i);

  // Case B2: approve returns sending snapshot, refresh reads accepted+ID, afterSave throws -> MUST NOT downgrade accepted back to stale sending summary
  const envB2 = await setupEnv();
  const realApiB2 = backendApi(envB2.env, async () => new Response(JSON.stringify({ id: 'synthetic-later-accepted-id' }), { status: 200 }));
  const raceApiB2 = async (subpath, body) => {
    const res = await realApiB2(subpath, body);
    if (subpath.endsWith('/approve')) return { status: 'sending', eventId: res.eventId };
    return res;
  };
  const hB2 = makeUiHarness({ api: raceApiB2 });
  await hB2.ui.open(envB2.order, {
    api: raceApiB2,
    mode: 'tracking',
    afterSave: async () => { throw new Error('Outer list sync failed'); },
  });
  hB2.nodes.get('customerCarrier').value = 'DHL';
  hB2.nodes.get('customerCode').value = 'RACE-AFTERSAVE-1';
  await hB2.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  hB2.nodes.get('customerAck').checked = true;
  hB2.nodes.get('customerAck').onchange();
  await hB2.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hB2.nodes.get('customerApprove') });
  assert.match(hB2.nodes.get('customerNotice').textContent, /Enviado ao serviço de e-mail/);
  assert.match(hB2.nodes.get('customerNotice').textContent, /synthetic-later-accepted-id/);
  assert.doesNotMatch(hB2.nodes.get('customerNotice').textContent, /^A enviar/);
  assert.match(hB2.nodes.get('customerNotice').textContent, /Não foi possível atualizar/i);
  // Manual refresh clears the stale warning cleanly
  await hB2.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: hB2.nodes.get('customerRefresh') });
  assert.match(hB2.nodes.get('customerNotice').textContent, /synthetic-later-accepted-id/);
  assert.doesNotMatch(hB2.nodes.get('customerNotice').textContent, /Não foi possível atualizar/i);

  // Case C: Expired 15-min draft 409 says review expired without claiming uncertain delivery
  let clock = Date.now();
  const envC = await setupEnv();
  const apiC = backendApi(envC.env, async () => { throw new Error('must not send'); }, { now: () => clock });
  const hC = makeUiHarness({ api: apiC });
  await hC.ui.open(envC.order, { api: apiC, mode: 'tracking' });
  hC.nodes.get('customerCarrier').value = 'DHL';
  hC.nodes.get('customerCode').value = 'EXP-409-01';
  await hC.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  clock += 16 * 60000;
  hC.nodes.get('customerAck').checked = true;
  hC.nodes.get('customerAck').onchange();
  await hC.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hC.nodes.get('customerApprove') });
  assert.match(hC.nodes.get('customerNotice').textContent, /expirou|desatualizada/i);
  assert.doesNotMatch(hC.nodes.get('customerNotice').textContent, /incerto/i);

  // Case D: Generic 409 conflict (e.g. concurrent approval race) stays conservative and recovers authoritative state on Atualizar estado
  const envD = await setupEnv();
  let conflictThenAccepted = true;
  const realApiD = backendApi(envD.env, async () => new Response(JSON.stringify({ id: 'synthetic-race-409-id' }), { status: 200 }));
  const raceApiD = async (subpath, body) => {
    if (subpath.endsWith('/approve') && conflictThenAccepted) {
      conflictThenAccepted = false;
      await realApiD(subpath, body); // concurrent tab actually approved & sent
      const err = new Error('Conflito. Atualiza e revê novamente.');
      err.status = 409;
      throw err;
    }
    return realApiD(subpath, body);
  };
  const hD = makeUiHarness({ api: raceApiD });
  await hD.ui.open(envD.order, { api: raceApiD, mode: 'tracking' });
  hD.nodes.get('customerCarrier').value = 'DHL';
  hD.nodes.get('customerCode').value = 'RACE-409-01';
  await hD.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  hD.nodes.get('customerAck').checked = true;
  hD.nodes.get('customerAck').onchange();
  await hD.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hD.nodes.get('customerApprove') });
  assert.match(hD.nodes.get('customerNotice').textContent, /incerto/i);
  await hD.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: hD.nodes.get('customerRefresh') });
  assert.match(hD.nodes.get('customerNotice').textContent, /synthetic-race-409-id/);
  assert.doesNotMatch(hD.nodes.get('customerNotice').textContent, /incerto/i);
});

test('cross-order switch or reset during in-flight approve cannot pollute the new order context', async () => {
  const { env, order } = await setupEnv();
  const order2 = { ...order, id: '00000000-0000-4000-8000-00000000de99' };
  let releaseApprove;
  const approveGate = new Promise(r => { releaseApprove = r; });
  const realApi = backendApi(env, async () => {
    await approveGate;
    return new Response(JSON.stringify({ id: 'synthetic-stale-order-1' }), { status: 200 });
  });
  const api = async (subpath, body) => {
    if (subpath.startsWith('orders/' + order2.id)) {
      return {
        version: 0, order: order2, operations: { stage: 'courier_accepted' },
        tracking: null, carriers: trackingMod.CARRIERS, messages: [], history: [], audit: [],
        senderEnabled: true, delayEligible: true, trackingEligible: true, trackingPreviewEligible: true,
      };
    }
    return realApi(subpath, body);
  };
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'STALE-01';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();

  const inFlight = h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });
  // Switch to order2 while order1 approve is still in flight
  await h.ui.open(order2, { api, mode: 'tracking' });
  const order2Heading = h.nodes.get('customerHeading').textContent;
  const order2Notice = h.nodes.get('customerNotice').textContent;
  releaseApprove();
  await inFlight;

  assert.equal(h.nodes.get('customerHeading').textContent, order2Heading);
  assert.equal(h.nodes.get('customerNotice').textContent, order2Notice);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /synthetic-stale-order-1/);
});

test('sending poll is bounded, non-overlapping, counts completed polls, surfaces transient poll error without downgrading accepted, and cancels on reset', async () => {
  let state = {
    version: 1,
    order: fixture().order,
    operations: { stage: 'courier_accepted' },
    tracking: { carrier: 'DHL', code: 'POLL-1', url: trackingMod.CARRIERS.DHL },
    carriers: trackingMod.CARRIERS,
    messages: [{ eventId: 'ev-poll', kind: 'tracking', status: 'sending', attempts: 1, firstAttemptAt: Date.now() }],
    history: [{ id: 'dashboard:ev-poll', eventId: 'ev-poll', source: 'dashboard', kind: 'tracking', status: 'sending', mutableEventId: 'ev-poll', at: Date.now() }],
    audit: [],
    senderEnabled: true,
    delayEligible: true,
    trackingEligible: true,
    trackingPreviewEligible: true,
  };
  let failGet = false;
  const api = async () => {
    if (failGet) throw new Error('Transient poll network error');
    return structuredClone(state);
  };
  const h = makeUiHarness({ api, timers: true });
  await h.ui.open(state.order, { api, mode: 'tracking' });
  assert.equal(h.scheduled.length, 1, 'exactly one timer armed initially');

  // Completed poll #1 still sending -> arms poll #2, MUST NOT yet show exhausted waiting banner
  await h.scheduled[0].fn();
  assert.equal(h.scheduled.length, 2, 'poll #2 armed after poll #1 completes');
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /Ainda a aguardar/i);

  // Completed poll #2 still sending -> stops scheduling and NOW shows waiting banner
  await h.scheduled[1].fn();
  assert.equal(h.scheduled.length, 2, 'bounded to 2 completed polls');
  assert.match(h.nodes.get('customerNotice').textContent, /Ainda a aguardar/i);

  // Transient poll error surfaces cleanly and stops polling
  const hErr = makeUiHarness({ api, timers: true });
  await hErr.ui.open(state.order, { api, mode: 'tracking' });
  failGet = true;
  await hErr.scheduled[0].fn();
  assert.match(hErr.nodes.get('customerNotice').textContent, /Não foi possível atualizar|Atualizar estado/i);
  assert.equal(hErr.scheduled.length, 1);

  // Manual refresh preserves dirty tracking inputs even while sending
  failGet = false;
  hErr.nodes.get('customerCarrier').value = 'FedEx';
  hErr.nodes.get('customerCarrier').dispatch('change');
  hErr.nodes.get('customerCode').value = 'DIRTY-POLL-99';
  hErr.nodes.get('customerCode').dispatch('input');
  await hErr.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.equal(hErr.nodes.get('customerCarrier').value, 'FedEx');
  assert.equal(hErr.nodes.get('customerCode').value, 'DIRTY-POLL-99');

  // Reset cancels armed poll timer
  failGet = false;
  const hReset = makeUiHarness({ api, timers: true });
  await hReset.ui.open(state.order, { api, mode: 'tracking' });
  assert.equal(hReset.scheduled[0].cleared, false);
  hReset.ui.reset();
  assert.equal(hReset.scheduled[0].cleared, true);
});

test('guarded PDF download uses authenticated fetch->blob->revokeObjectURL, prevents navigation, handles 410/401 inline without leaking body or invalidating review', async () => {
  const { env, order } = await setupEnv();
  const api = backendApi(env, async () => new Response(JSON.stringify({ id: 'synthetic-pdf-ok' }), { status: 200 }));
  let pdfMode = 'ok';
  const fetchCalls = [];
  const fetchFile = async (url) => {
    fetchCalls.push(url);
    if (pdfMode === 'ok') {
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="Asheerah-Hair-0000DE01.pdf"' },
      });
    }
    if (pdfMode === '410') return new Response(JSON.stringify({ error: 'INTERNAL-SECRET-DETAIL-MUST-NOT-LEAK' }), { status: 410 });
    return new Response(JSON.stringify({ error: 'Unauthorized raw' }), { status: 401 });
  };
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, fetchFile, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'PDF-DL-01';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });

  let prevented = false;
  await h.nodes.get('customerPdf').onclick({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'must prevent raw anchor navigation');
  assert.equal(fetchCalls.length, 1);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].download, 'Asheerah-Hair-0000DE01.pdf');
  // Flush scheduled URL.revokeObjectURL
  for (const t of h.scheduled) if (!t.cleared) t.fn();
  assert.equal(h.revoked.length, 1);
  // Review and approval still intact
  assert.equal(h.nodes.get('customerReview').hidden, false);
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  assert.equal(h.nodes.get('customerApprove').disabled, false);

  // 410 handled inline without leaking raw JSON body
  pdfMode = '410';
  await h.nodes.get('customerPdf').onclick({ preventDefault() {} });
  assert.match(h.nodes.get('customerNotice').textContent, /expirou/i);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /INTERNAL-SECRET-DETAIL/);

  // 401 handled inline without leaking raw JSON body
  pdfMode = '401';
  await h.nodes.get('customerPdf').onclick({ preventDefault() {} });
  assert.match(h.nodes.get('customerNotice').textContent, /sessão|e-mail/i);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /Unauthorized raw/);

  // Preview iframe sandbox and CSP remain safe
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  assert.match(html, /<iframe[^>]*id="customerHtml"[^>]*sandbox="allow-same-origin"/);
  assert.doesNotMatch(html, /allow-scripts/);
});

test('blocked tracking disables form controls with safe support entry, carrier has explicit placeholder (no silent DHL default), and form submit is single-flight without event.submitter', async () => {
  // Case A: Active ambiguous blocker disables tracking inputs and offers safe support button
  const blockedState = {
    version: 2,
    order: fixture().order,
    operations: { stage: 'courier_accepted', tracking: 'OLD-CODE' },
    tracking: { carrier: 'DHL', code: 'OLD-CODE', url: trackingMod.CARRIERS.DHL },
    carriers: trackingMod.CARRIERS,
    messages: [{ eventId: 'amb-1', kind: 'tracking', status: 'ambiguous', attempts: 1 }],
    history: [{ id: 'dashboard:amb-1', eventId: 'amb-1', source: 'dashboard', kind: 'tracking', status: 'ambiguous', mutableEventId: 'amb-1', at: Date.now() }],
    audit: [],
    senderEnabled: true,
    delayEligible: true,
    trackingEligible: true,
    trackingPreviewEligible: true,
  };
  const hBlocked = makeUiHarness({ api: async () => structuredClone(blockedState) });
  await hBlocked.ui.open(blockedState.order, { api: async () => structuredClone(blockedState), mode: 'tracking' });
  assert.equal(hBlocked.nodes.get('customerBlocker').hidden, false);
  assert.match(hBlocked.nodes.get('customerBlocker').textContent, /Seguimento/i);
  assert.equal(hBlocked.nodes.get('customerCarrier').disabled, true);
  assert.equal(hBlocked.nodes.get('customerCode').disabled, true);
  assert.equal(hBlocked.nodes.get('customerTrackingSubmit').disabled, true);
  assert.equal(hBlocked.nodes.get('customerSupportDetails').open, false, 'technical support stays collapsed until operator clicks');

  // Case B: Unsaved op.tracking prefill forces explicit carrier placeholder (no silent DHL default) and rejects pasted URL
  const { env, order } = await setupEnv({
    opOverrides: { version: 1, stage: 'courier_accepted', tracking: 'CP123456789PT' },
  });
  let recordCalls = 0;
  const realApi = backendApi(env, async () => { throw new Error('must not send'); });
  const countingApi = async (subpath, body) => {
    if (subpath.endsWith('/record')) {
      recordCalls++;
      await new Promise(r => setTimeout(r, 15));
    }
    return realApi(subpath, body);
  };
  const h = makeUiHarness({ api: countingApi });
  await h.ui.open(order, { api: countingApi, mode: 'tracking' });
  assert.equal(h.nodes.get('customerCode').value, 'CP123456789PT');
  assert.equal(h.nodes.get('customerCarrier').value, '', 'must not silently default to DHL');
  assert.match(h.nodes.get('customerSaved').textContent, /CP123456789PT/);

  // Submitting without carrier fails cleanly client-side
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  assert.equal(recordCalls, 0);
  assert.match(h.nodes.get('customerNotice').textContent, /transportadora/i);

  // Pasting a URL as tracking code gives clear code-only hint
  h.nodes.get('customerCarrier').value = '17TRACK';
  h.nodes.get('customerCode').value = 'https://www.dhl.com/track/123';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  assert.equal(recordCalls, 0);
  assert.match(h.nodes.get('customerNotice').textContent, /apenas o código/i);

  // Case C: Double Enter submit with event.submitter absent is strictly single-flight
  h.nodes.get('customerCode').value = 'SINGLE-FLIGHT-1';
  const formNode = h.nodes.get('customerTrackingForm');
  await Promise.all([
    formNode.onsubmit({ preventDefault() {}, currentTarget: formNode }),
    formNode.onsubmit({ preventDefault() {}, currentTarget: formNode }),
  ]);
  assert.equal(recordCalls, 1, 'concurrent Enter submit without submitter must be single-flight');
});

test('pre-approval refresh caching draft never downgrades accepted+ID when post-approve GET fails, and subsequent refresh clears warning', async () => {
  const { env, order } = await setupEnv();
  const realApi = backendApi(env, async () => new Response(JSON.stringify({ id: 'synthetic-pre-refresh-acc-1' }), { status: 200 }));
  let failGetAfterApprove = false;
  const api = async (subpath, body) => {
    if (!body && failGetAfterApprove) {
      failGetAfterApprove = false;
      throw new Error('Post-approve GET failed');
    }
    const res = await realApi(subpath, body);
    if (subpath.endsWith('/approve')) failGetAfterApprove = true;
    return res;
  };
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'PRE-REF-01';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });

  // Intermediate PRE-approval Atualizar estado caches draft in context.state.messages
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerRefresh') });
  assert.equal(h.nodes.get('customerReview').hidden, false);

  // Approve returns accepted+providerId, then post-approve GET throws
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  await h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });

  const noticeAfterFail = h.nodes.get('customerNotice').textContent;
  assert.match(noticeAfterFail, /Enviado ao serviço de e-mail/);
  assert.match(noticeAfterFail, /synthetic-pre-refresh-acc-1/);
  assert.doesNotMatch(noticeAfterFail, /Por aprovar/i);
  assert.match(noticeAfterFail, /Não foi possível atualizar/i);
  // Visible history must ALSO reflect the known accepted+ID result rather than leaving cached 'Por aprovar (não enviado)'
  const historyAfterFail = h.nodes.get('customerMessages').children
    .map(card => card.children.map(el => el.textContent).join(' | '))
    .join('\n');
  assert.doesNotMatch(historyAfterFail, /Por aprovar \(não enviado\)/i);
  assert.match(historyAfterFail, /Enviado ao serviço de e-mail/);
  assert.match(historyAfterFail, /synthetic-pre-refresh-acc-1/);

  // Subsequent manual Atualizar estado clears stale warning and preserves accepted+ID
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerRefresh') });
  const noticeAfterRecover = h.nodes.get('customerNotice').textContent;
  assert.match(noticeAfterRecover, /synthetic-pre-refresh-acc-1/);
  assert.doesNotMatch(noticeAfterRecover, /Não foi possível atualizar/i);
});

test('transport loss while server still shows draft marks ONLY that tracked event uncertain in visible history without mutating server draft', async () => {
  const { b, env, order } = await setupEnv();
  const realApi = backendApi(env, async () => new Response(JSON.stringify({ id: 'synthetic-never-called' }), { status: 200 }));
  let approvePosts = 0;
  const api = async (subpath, body) => {
    if (subpath.endsWith('/approve')) {
      approvePosts++;
      throw new TypeError('Synthetic transport drop before reaching server');
    }
    return realApi(subpath, body);
  };
  const h = makeUiHarness({ api });
  await h.ui.open(order, { api, mode: 'tracking' });
  h.nodes.get('customerCarrier').value = 'FedEx';
  h.nodes.get('customerCode').value = 'HIST-DRAFT-UNCERTAIN';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  await h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });

  // Refresh while server still holds draft
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerRefresh') });
  assert.equal(approvePosts, 1, 'refresh must not auto-POST approve');

  const historyText = h.nodes.get('customerMessages').children
    .map(card => card.children.map(el => el.textContent).join(' | '))
    .join('\n');
  assert.doesNotMatch(historyText, /Por aprovar \(não enviado\)/i, 'history must not falsely assert não enviado for uncertain tracked event');
  assert.match(historyText, /Por confirmar|falha de ligação/i);

  // Server stored record remains untouched draft
  const persisted = JSON.parse(b.data.get('business-operations/' + order.id + '.json').text);
  assert.equal(persisted.customerComms.messages.length, 1);
  assert.equal(persisted.customerComms.messages[0].status, 'draft');
});

test('manual Atualizar estado supersedes in-flight automatic poll GET, prevents overlapping auto polls and stale snapshot overwrites, and keeps dirty inputs', async () => {
  let getCount = 0;
  let activeGets = 0;
  let maxAutoOverlap = 0;
  let resolvePoll1;
  const poll1Deferred = new Promise(r => { resolvePoll1 = r; });

  const baseState = {
    version: 1,
    order: fixture().order,
    operations: { stage: 'courier_accepted' },
    tracking: { carrier: 'DHL', code: 'OVERLAP-1', url: trackingMod.CARRIERS.DHL },
    carriers: trackingMod.CARRIERS,
    messages: [{ eventId: 'ev-send', kind: 'tracking', status: 'sending', attempts: 1, firstAttemptAt: Date.now() }],
    history: [{ id: 'dashboard:ev-send', eventId: 'ev-send', source: 'dashboard', kind: 'tracking', status: 'sending', mutableEventId: 'ev-send', at: Date.now() }],
    audit: [],
    senderEnabled: true,
    delayEligible: true,
    trackingEligible: true,
    trackingPreviewEligible: true,
  };
  let currentServerState = structuredClone(baseState);

  const api = async () => {
    const idx = ++getCount;
    activeGets++;
    try {
      if (idx === 2) {
        // First automatic poll GET hangs until manually released
        const snapshotAtStart = structuredClone(currentServerState);
        await poll1Deferred;
        return snapshotAtStart;
      }
      if (idx >= 4) {
        maxAutoOverlap = Math.max(maxAutoOverlap, activeGets);
      }
      return structuredClone(currentServerState);
    } finally {
      activeGets--;
    }
  };

  const h = makeUiHarness({ api, timers: true });
  await h.ui.open(baseState.order, { api, mode: 'tracking' });
  assert.equal(getCount, 1);
  assert.equal(h.scheduled.length, 1);

  // Dirty inputs before manual refresh
  h.nodes.get('customerCarrier').value = 'FedEx';
  h.nodes.get('customerCarrier').dispatch('change');
  h.nodes.get('customerCode').value = 'DIRTY-KEEP-1';
  h.nodes.get('customerCode').dispatch('input');

  // Fire automatic poll #1 (GET #2 starts and stays unresolved)
  const poll1Promise = h.scheduled[0].fn();
  assert.equal(getCount, 2);
  assert.equal(activeGets, 1);

  // Server moves to version 2 (still sending, e.g. updated attempts: 2)
  currentServerState.version = 2;
  currentServerState.messages[0].attempts = 2;

  // User clicks manual Atualizar estado while poll #1 GET is still unresolved
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerRefresh') });
  assert.equal(getCount, 3);
  // Dirty inputs preserved
  assert.equal(h.nodes.get('customerCarrier').value, 'FedEx');
  assert.equal(h.nodes.get('customerCode').value, 'DIRTY-KEEP-1');
  // While superseded poll #1 GET is STILL in flight, NO new automatic poll timer should fire an overlapping GET
  const activeTimersWhileHung = h.scheduled.filter(t => !t.cleared);
  assert.equal(activeTimersWhileHung.length, 1, 'no new automatic poll timer armed while superseded GET still in flight');

  // Now superseded poll #1 finally resolves with stale version 1
  resolvePoll1();
  await poll1Promise;
  assert.equal(activeGets, 0);

  // Stale poll #1 must NOT overwrite newer version 2 state, and now cleanly starts bounded 2-poll cycle
  const newTimers = h.scheduled.slice(1).filter(t => !t.cleared);
  assert.equal(newTimers.length, 1, 'fresh bounded cycle timer armed once superseded GET finishes');

  // Complete 2 polls in the new cycle -> bounded to 2 completed polls
  await newTimers[0].fn();
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /Ainda a aguardar/i);
  const poll2Timer = h.scheduled.at(-1);
  await poll2Timer.fn();
  assert.match(h.nodes.get('customerNotice').textContent, /Ainda a aguardar/i);
  assert.equal(maxAutoOverlap, 1, 'automatic polls must never overlap');
});

test('resolve handler checks generation after async afterSave so switching orders cannot overwrite new order notice', async () => {
  let releaseAfterSave;
  const afterSaveGate = new Promise(r => { releaseAfterSave = r; });
  const order1 = fixture().order;
  const order2 = { ...order1, id: '00000000-0000-4000-8000-00000000de98' };
  const makeState = (o, msgs = []) => ({
    version: 2, order: o, operations: { stage: 'courier_accepted' },
    tracking: null, carriers: trackingMod.CARRIERS, messages: msgs, history: msgs.map(m => ({ ...m, id: 'dashboard:' + m.eventId, source: 'dashboard', mutableEventId: m.eventId, at: Date.now() })),
    audit: [], senderEnabled: true, delayEligible: true, trackingEligible: true, trackingPreviewEligible: true,
  });
  let resolved = false;
  const api = async (subpath, body) => {
    if (subpath.startsWith('orders/' + order2.id)) return makeState(order2, []);
    if (subpath.endsWith('/resolve')) { resolved = true; return { status: 'failed' }; }
    return makeState(order1, resolved ? [{ eventId: 'amb-res', kind: 'tracking', status: 'failed', resolved: true, resolvedAt: Date.now() }] : [{ eventId: 'amb-res', kind: 'tracking', status: 'ambiguous', attempts: 1 }]);
  };
  const h = makeUiHarness({ api });
  await h.ui.open(order1, { api, mode: 'history', afterSave: () => afterSaveGate });

  // Open resolve for amb-res via rendered support button
  const card = h.nodes.get('customerMessages').children[0];
  const details = card.children.find(c => c.tagName === 'DETAILS');
  const resolveBtn = details.children.find(c => c.tagName === 'BUTTON');
  resolveBtn.onclick();
  h.nodes.get('customerOutcome').value = 'confirmed_not_sent';
  h.nodes.get('customerEvidence').value = 'Verified not sent in synthetic provider log';
  h.nodes.get('customerResolveAck').checked = true;

  const resolveInFlight = h.nodes.get('customerResolveForm').onsubmit({ preventDefault() {} });
  // Wait a tick for resolve + refresh to reach afterSave
  await new Promise(r => setTimeout(r, 10));
  // Switch to order 2 before order 1 afterSave resolves
  await h.ui.open(order2, { api, mode: 'tracking' });
  const order2Notice = h.nodes.get('customerNotice').textContent;
  releaseAfterSave();
  await resolveInFlight;

  assert.equal(h.nodes.get('customerNotice').textContent, order2Notice);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /reconciliado/i);
});

test('deferred afterSave rejecting after automatic poll observes accepted+ID preserves accepted+ID in notice and history, clears warning on refresh, and ignores if replaced by new review', async () => {
  // Case A: approve->sending, immediate GET->sending, auto-poll->accepted+ID while afterSave pending, then afterSave rejects
  const { env, order } = await setupEnv();
  let serverPhase = 'sending';
  const realApi = backendApi(env, async () => new Response(JSON.stringify({ id: 'accepted-during-aftersave' }), { status: 200 }));
  const api = async (subpath, body) => {
    const res = await realApi(subpath, body);
    if (subpath.endsWith('/approve')) {
      return { status: 'sending', eventId: res.eventId };
    }
    if (!body && serverPhase === 'sending' && res.messages.some(m => m.status === 'accepted')) {
      const sendingCopy = structuredClone(res);
      for (const m of sendingCopy.messages) {
        if (m.status === 'accepted') { m.status = 'sending'; delete m.providerId; delete m.acceptedAt; }
      }
      for (const m of sendingCopy.history) {
        if (m.status === 'accepted') { m.status = 'sending'; delete m.providerId; delete m.acceptedAt; }
      }
      return sendingCopy;
    }
    return res;
  };
  let rejectAfterSave;
  const afterSaveDeferred = new Promise((_, rej) => { rejectAfterSave = rej; });
  let afterSaveCount = 0;
  const h = makeUiHarness({ api, timers: true });
  await h.ui.open(order, {
    api,
    mode: 'tracking',
    afterSave: () => {
      afterSaveCount++;
      if (afterSaveCount === 2) return afterSaveDeferred; // 1st is after record, 2nd is after approve
      return Promise.resolve();
    },
  });
  h.nodes.get('customerCarrier').value = 'DHL';
  h.nodes.get('customerCode').value = 'POLL-DURING-AFTERSAVE';
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();

  const approveInFlight = h.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerApprove') });
  // Wait for approve + immediate sending GET to reach deferred afterSave and arm poll #1
  await new Promise(r => setTimeout(r, 25));
  assert.equal(afterSaveCount, 2);
  const pollTimer = h.scheduled.find(t => !t.cleared);
  assert.ok(pollTimer, 'sending poll timer must be armed');

  // Auto-poll now observes authoritative accepted + providerId while afterSave is still pending
  serverPhase = 'accepted';
  await pollTimer.fn();
  assert.match(h.nodes.get('customerNotice').textContent, /Enviado ao serviço de e-mail/);
  assert.match(h.nodes.get('customerNotice').textContent, /accepted-during-aftersave/);

  // Now deferred afterSave rejects -> MUST keep accepted+ID (never downgrade to 'A enviar...')
  rejectAfterSave(new Error('Deferred outer refresh failed'));
  await approveInFlight;

  const noticeAfterReject = h.nodes.get('customerNotice').textContent;
  assert.match(noticeAfterReject, /Enviado ao serviço de e-mail/);
  assert.match(noticeAfterReject, /accepted-during-aftersave/);
  assert.doesNotMatch(noticeAfterReject, /^A enviar/);
  assert.match(noticeAfterReject, /Não foi possível atualizar/i);
  const historyAfterReject = h.nodes.get('customerMessages').children
    .map(card => card.children.map(el => el.textContent).join(' | '))
    .join('\n');
  assert.match(historyAfterReject, /Enviado ao serviço de e-mail/);
  assert.match(historyAfterReject, /accepted-during-aftersave/);

  // Subsequent manual Atualizar estado clears stale refresh warning cleanly
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {}, currentTarget: h.nodes.get('customerRefresh') });
  assert.match(h.nodes.get('customerNotice').textContent, /accepted-during-aftersave/);
  assert.doesNotMatch(h.nodes.get('customerNotice').textContent, /Não foi possível atualizar/i);

  // Case B: If user starts a new review on the SAME order while deferred afterSave is pending, late rejection must not overwrite new review notice
  let rejectAfterSaveB;
  const afterSaveDeferredB = new Promise((_, rej) => { rejectAfterSaveB = rej; });
  const envB = await setupEnv();
  const realApiB = backendApi(envB.env, async () => new Response(JSON.stringify({ id: 'first-sent-id' }), { status: 200 }));
  let saveCallsB = 0;
  const hB = makeUiHarness({ api: realApiB });
  await hB.ui.open(envB.order, {
    api: realApiB,
    mode: 'tracking',
    afterSave: () => {
      saveCallsB++;
      if (saveCallsB === 2) return afterSaveDeferredB; // approve's afterSave
      return Promise.resolve();
    },
  });
  hB.nodes.get('customerCarrier').value = 'DHL';
  hB.nodes.get('customerCode').value = 'CODE-ONE';
  await hB.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  hB.nodes.get('customerAck').checked = true;
  hB.nodes.get('customerAck').onchange();
  const approveInFlightB = hB.nodes.get('customerApprove').onclick({ preventDefault() {}, currentTarget: hB.nodes.get('customerApprove') });
  await new Promise(r => setTimeout(r, 25));
  // User enters a new code and opens a correction review on the SAME order while prior afterSave is still pending
  hB.nodes.get('customerCode').value = 'CODE-TWO';
  hB.nodes.get('customerCode').dispatch('input');
  await hB.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  const newReviewNotice = hB.nodes.get('customerNotice').textContent;
  assert.match(newReviewNotice, /Revê o email e o PDF/i);

  rejectAfterSaveB(new Error('Late outer list failure'));
  await approveInFlightB;
  assert.equal(hB.nodes.get('customerNotice').textContent, newReviewNotice);
});
