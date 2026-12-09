'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { workflow } = require('../backend/dashboard-tracking.cjs');
const { fixture, memoryStore, ID } = require('./helpers/dashboard-synthetic.cjs');

function customerModalHarness(stateFactory, apiImpl = async () => { throw Error('Unexpected write'); }) {
  const nodes = new Map();
  const events = {};
  function makeNode(id, tag = 'DIV') {
    return {
      id,
      tagName: tag,
      className: '',
      children: [],
      value: '',
      textContent: '',
      hidden: false,
      disabled: false,
      checked: false,
      open: false,
      scrollCount: 0,
      focusCount: 0,
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) {
        this.children = items;
        if (this.tagName === 'SELECT' && items.length) {
          this.value = items[0].value ?? '';
        }
      },
      querySelector() { return this.option ??= { disabled: false }; },
      addEventListener(name, fn) { this['on' + name] = fn; this[name] = fn; },
      removeAttribute(k) { delete this[k]; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      scrollIntoView() { this.scrollCount++; },
      focus() { this.focusCount++; },
    };
  }
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  for (const m of html.matchAll(/<([a-z]+)[^>]*\bid="(customer[^"]+)"/g)) {
    nodes.set(m[2], makeNode(m[2], m[1].toUpperCase()));
  }
  if (nodes.has('customerDelayEta')) nodes.get('customerDelayEta').value = 'none';
  const document = {
    getElementById: id => { assert.ok(nodes.has(id), 'Missing #' + id); return nodes.get(id); },
    createElement: tag => makeNode('', tag.toUpperCase()),
    addEventListener: (name, fn) => { events[name] = fn; },
  };
  const ctx = {
    window: {},
    document,
    crypto: crypto.webcrypto,
    Uint8Array,
    Date,
    JSON,
    Array,
    Error,
    setTimeout: () => 0,
    clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync('gestao/customer-email.js', 'utf8'), ctx);
  events.DOMContentLoaded();
  const api = async (path, input) => (!input ? structuredClone(stateFactory()) : apiImpl(path, input));
  return { nodes, ui: ctx.window.AHCustomerEmail, api, html };
}

function collectText(node, skipTag = null) {
  if (!node || (skipTag && node.tagName === skipTag)) return '';
  return [node.textContent || '', ...(node.children || []).map(c => collectText(c, skipTag))].join(' ');
}

test('Atualizar estado preserves dirty tracking carrier and code, and re-hydrates after save or reset', async () => {
  const state = {
    delayEligible: true,
    trackingEligible: true,
    version: 0,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'delivery' },
    operations: { stage: 'courier_accepted', tracking: '' },
    tracking: null,
    carriers: { DHL: 'https://dhl.invalid', '17TRACK': 'https://17track.invalid', FedEx: 'https://fedex.invalid' },
    messages: [],
    history: [],
    audit: [],
    senderEnabled: false,
    receiptAvailable: false,
  };
  const h = customerModalHarness(() => state, async (path, input) => {
    if (path.endsWith('/record')) {
      state.tracking = { carrier: input.carrier, code: input.code, url: state.carriers[input.carrier] };
      state.operations.tracking = input.code;
      state.version++;
      return { status: 'saved', version: state.version };
    }
    if (path.endsWith('/preview')) {
      return { eventId: 'evt-t', version: state.version, digest: 'a'.repeat(64), expiresAt: Date.now() + 60000, payload: { from: 'a', to: ['b'], reply_to: 'c', subject: 's', text: 't' } };
    }
    throw Error('Unexpected ' + path);
  });

  await h.ui.open(state.order, { api: h.api, mode: 'tracking' });
  assert.equal(h.nodes.get('customerDelaySection').hidden, true);
  assert.equal(h.nodes.get('customerTrackingSection').hidden, false);

  // User enters unsaved carrier and tracking code
  h.nodes.get('customerCarrier').value = 'FedEx';
  h.nodes.get('customerCarrier').onchange();
  h.nodes.get('customerCode').value = 'UNSAVED-AUDIT-CODE';
  h.nodes.get('customerCode').oninput();

  // Clicking Atualizar estado MUST preserve unsaved carrier and code
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.equal(h.nodes.get('customerCarrier').value, 'FedEx');
  assert.equal(h.nodes.get('customerCode').value, 'UNSAVED-AUDIT-CODE');

  // After explicit save, fresh server state hydrates cleanly
  await h.nodes.get('customerTrackingForm').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('customerCarrier').value, 'FedEx');
  assert.equal(h.nodes.get('customerCode').value, 'UNSAVED-AUDIT-CODE');

  // Opening another order resets dirty state and hydrates from new order
  state.tracking = { carrier: 'DHL', code: 'SAVED-NEW', url: 'https://dhl.invalid' };
  await h.ui.open({ ...state.order, id: '00000000-0000-4000-8000-00000000de99' }, { api: h.api, mode: 'tracking' });
  assert.equal(h.nodes.get('customerCarrier').value, 'DHL');
  assert.equal(h.nodes.get('customerCode').value, 'SAVED-NEW');
});

test('resolved provider_500 accepted/confirmed_not_sent, cancelled-before-attempt, and definite 422 rejection render without contradiction while keeping original cause in support details', async () => {
  const results = [];
  for (const outcome of ['accepted', 'confirmed_not_sent']) {
    const flow = workflow({
      store: memoryStore(fixture()),
      secret: 'synthetic-audit-secret-longer-than-32-characters',
      provider: async () => ({ status: 'ambiguous', httpStatus: 500, reason: 'provider_http_error' }),
    });
    const p = await flow.preview(ID, { version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' } }, 'op@example.invalid');
    await flow.approve(ID, { eventId: p.eventId, version: p.version, digest: p.digest, key: 'a'.repeat(48), acknowledged: true }, 'op@example.invalid');
    await flow.deliver(ID);
    const before = await flow.get(ID);
    await flow.resolve(ID, {
      version: before.version,
      eventId: p.eventId,
      outcome,
      ...(outcome === 'accepted' ? { providerId: 'synthetic-verified-id' } : {}),
      acknowledged: true,
      evidence: 'Synthetic verified provider outcome for audit',
    }, 'op@example.invalid');
    results.push(await flow.get(ID));
  }

  // Case 1: provider_500 -> resolve(accepted)
  const hAcc = customerModalHarness(() => ({ ...results[0], senderEnabled: true, receiptAvailable: false }));
  await hAcc.ui.open(results[0].order, { api: hAcc.api, mode: 'history' });
  const accCard = hAcc.nodes.get('customerMessages').children[0];
  const accVisible = collectText(accCard, 'DETAILS');
  const accSupport = collectText(accCard.children.find(c => c.tagName === 'DETAILS'));
  assert.match(accVisible, /Enviado ao serviço de e-mail/);
  assert.match(accVisible, /synthetic-verified-id/);
  assert.match(accVisible, /Entrega na caixa de entrada ainda não confirmada/);
  assert.doesNotMatch(accVisible, /resultado por confirmar|HTTP 500/);
  assert.match(accSupport, /HTTP 500|provider_500/);

  // Case 2: provider_500 -> resolve(confirmed_not_sent)
  const hNotSent = customerModalHarness(() => ({ ...results[1], senderEnabled: true, receiptAvailable: false }));
  await hNotSent.ui.open(results[1].order, { api: hNotSent.api, mode: 'history' });
  const nsCard = hNotSent.nodes.get('customerMessages').children[0];
  const nsVisible = collectText(nsCard, 'DETAILS');
  const nsSupport = collectText(nsCard.children.find(c => c.tagName === 'DETAILS'));
  assert.match(nsVisible, /Confirmado como não enviado/);
  assert.doesNotMatch(nsVisible, /Rejeitado pelo serviço de e-mail/);
  assert.doesNotMatch(nsVisible, /resultado por confirmar/);
  assert.match(nsSupport, /HTTP 500|provider_500/);

  // Case 3: unattempted queued -> resolve(confirmed_not_sent) = Cancelado antes do envio; definite 422 = Rejeitado pelo serviço de e-mail
  const mixedState = {
    delayEligible: true,
    trackingEligible: false,
    version: 3,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'delivery' },
    operations: { stage: 'new' },
    tracking: null,
    carriers: { DHL: 'https://dhl.invalid' },
    messages: [],
    history: [
      { id: 'dashboard:evt-cancel', eventId: 'evt-cancel', source: 'dashboard', kind: 'delay', status: 'failed', at: Date.parse('2026-12-09T10:00:00Z'), resolvedAt: Date.parse('2026-12-09T10:00:00Z'), resolved: true, firstAttemptAt: null, mutableEventId: 'evt-cancel', bodyRetained: false },
      { id: 'dashboard:evt-422', eventId: 'evt-422', source: 'dashboard', kind: 'delay', status: 'failed', at: Date.parse('2026-12-09T09:00:00Z'), resolvedAt: null, resolved: false, firstAttemptAt: Date.parse('2026-12-09T09:00:00Z'), attempts: 1, reviewReason: 'provider_422', mutableEventId: 'evt-422', bodyRetained: false },
    ],
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  const hMix = customerModalHarness(() => mixedState);
  await hMix.ui.open(mixedState.order, { api: hMix.api, mode: 'history' });
  const cards = hMix.nodes.get('customerMessages').children;
  assert.match(collectText(cards[0], 'DETAILS'), /Cancelado antes do envio/);
  assert.match(collectText(cards[1], 'DETAILS'), /Rejeitado pelo serviço de e-mail/);
  assert.match(collectText(cards[1], 'DETAILS'), /HTTP 422/);
});

test('history mode shows unified automatic/legacy/dashboard records with no duplicated send forms, no legacy reconciliation buttons, and explicit empty states', async () => {
  const state = {
    delayEligible: true,
    trackingEligible: false,
    version: 0,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'pickup' },
    operations: { stage: 'supplier_accepted' },
    tracking: null,
    carriers: { DHL: 'https://dhl.invalid' },
    messages: [],
    history: [
      { id: 'auto:' + ID, source: 'automatic_order', kind: 'order_notification', status: 'accepted', at: Date.parse('2026-11-29T19:40:55.124Z'), acceptedAt: Date.parse('2026-11-29T19:40:55.124Z'), providerId: 're_synthetic_auto', mutableEventId: null, bodyRetained: false, idempotencyKey: 'order-confirmation/' + ID },
      { id: 'legacy_paid:leg-1', source: 'legacy_manual_paid', kind: 'manual_paid_confirmation', status: 'needs_review', at: Date.parse('2026-11-28T10:00:00Z'), providerId: null, reviewReason: 'provider_422', mutableEventId: null, bodyRetained: false },
    ],
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  const h = customerModalHarness(() => state);
  await h.ui.open(state.order, { api: h.api, mode: 'history' });
  assert.equal(h.nodes.get('customerDelaySection').hidden, true);
  assert.equal(h.nodes.get('customerTrackingSection').hidden, true);
  assert.equal(h.nodes.get('customerReviewSection').hidden, true);
  const cards = h.nodes.get('customerMessages').children;
  assert.equal(cards.length, 2);
  assert.match(collectText(cards[0], 'DETAILS'), /E-mail automático da encomenda/);
  assert.match(collectText(cards[0], 'DETAILS'), /re_synthetic_auto/);
  assert.match(collectText(cards[0], 'DETAILS'), /Conteúdo original não guardado/);
  // Legacy needs_review must NEVER expose dashboard reconciliation button
  assert.equal(collectText(cards[1]).includes('Reconciliar'), false);

  // Empty paid history -> honest empty state without claiming "no email was ever sent"
  state.history = [];
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.match(collectText(h.nodes.get('customerMessages')), /Sem registo disponível/i);

  // Empty unpaid/incomplete history -> clean empty state
  state.order.status = 'pending_checkout';
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.match(collectText(h.nodes.get('customerMessages')), /Sem e-mails registados/i);
});

test('pickup supplier_accepted label, Marcar pronta para recolha verb, grouped actions, dirty note preservation, and version bump', () => {
  const dashSrc = fs.readFileSync('gestao/dashboard.js', 'utf8');
  const html = fs.readFileSync('gestao/index.html', 'utf8');

  // Verify pickup-aware next() label via VM on exact dashboard.js helpers
  const grab = re => { const m = dashSrc.match(re); assert.ok(m, String(re)); return m[0]; };
  const snippet = [
    grab(/^const stageLabels=.*$/m),
    grab(/^function stageLabel\(.*$/m),
    grab(/^function paid\(o\).*$/m),
    grab(/^function stage\(o\).*$/m),
    grab(/^function incomplete\(o\).*$/m),
    grab(/^function next\(o\).*$/m),
  ].join('\n');
  const pickupNext = vm.runInNewContext(snippet + '\nnext({status:"paid",fulfillmentMethod:"pickup",operations:{stage:"supplier_accepted"}})');
  const deliveryNext = vm.runInNewContext(snippet + '\nnext({status:"paid",fulfillmentMethod:"delivery",operations:{stage:"supplier_accepted"}})');
  assert.equal(pickupNext, 'Preparar recolha na loja');
  assert.equal(deliveryNext, 'Aguardar transportadora');

  // Explicit labels and grouped actions
  assert.match(dashSrc, /Marcar pronta para recolha/);
  assert.match(dashSrc, /E-mails e histórico/);
  assert.doesNotMatch(dashSrc, /textContent='Comunicação à cliente'/);
  assert.match(dashSrc, /dashboardTrackingEligible/);
  assert.match(dashSrc, /PDF para fornecedor \(EN\)/);
  assert.match(dashSrc, /Copiar resumo para fornecedor/);

  // acceptCustomerOrder updates outer detail tracking + eligibility buttons without resetting dirty #internalNote or pagination
  const start = dashSrc.indexOf('function acceptCustomerOrder(');
  const end = dashSrc.indexOf('function renderDetail()', start);
  const state = { orders: [{ id: 'o1', operations: { version: 0 } }], selected: 'o1', cursor: 'p2' };
  const note = { textContent: '', hidden: true };
  const delayBtn = { hidden: false };
  const trackBtn = { hidden: true, textContent: 'Enviar seguimento' };
  const trackNote = { textContent: '', hidden: true };
  const dirtyNote = { value: 'nota interna por guardar' };
  const detail = { querySelector: s => (s === '.paid-email-status' ? note : null) };
  const map = { detail, openDelayEmail: delayBtn, openTrackingEmail: trackBtn, detailTrackingNote: trackNote, internalNote: dirtyNote };
  let renders = 0;
  const accept = vm.runInNewContext('(' + dashSrc.slice(start, end) + ')', {
    state,
    $: id => map[id] || null,
    render: () => renders++,
    paidEmailMessage: () => '',
  });
  accept({
    id: 'o1',
    dashboardCustomerEmailAvailable: true,
    dashboardDelayEligible: false,
    dashboardTrackingEligible: true,
    dashboardTrackingCorrection: true,
    operations: { version: 3, tracking: 'TRACK-99' },
  });
  assert.equal(delayBtn.hidden, true);
  assert.equal(trackBtn.hidden, false);
  assert.equal(trackBtn.textContent, 'Corrigir seguimento');
  assert.equal(trackNote.hidden, false);
  assert.match(trackNote.textContent, /TRACK-99/);
  assert.equal(dirtyNote.value, 'nota interna por guardar');
  assert.equal(state.cursor, 'p2');
  assert.equal(renders, 1);

  // Asset versions bumped and sandbox allow-same-origin preserved without scripts
  assert.match(html, /dashboard\.css\?v=20261209-comms1/);
  assert.match(html, /dashboard\.js\?v=20261209-track1/);
  assert.match(html, /customer-email\.css\?v=20261209-resend1/);
  assert.match(html, /customer-email\.js\?v=20261209-resend1/);
  assert.match(html, /<iframe id="customerHtml" title="Email exato à cliente" sandbox="allow-same-origin">/);
});
