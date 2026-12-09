'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const dashboard = require('../backend/business-dashboard.cjs');
const { fixture, ID } = require('./helpers/dashboard-synthetic.cjs');

function htmlHarness(stateFactory, apiImpl) {
  const nodes = new Map();
  const events = {};
  function makeNode(id, tag = 'DIV') {
    const n = {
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
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      querySelector() { return this.option ??= { disabled: false }; },
      addEventListener(name, fn) { this['on' + name] = fn; this[name] = fn; },
      removeAttribute(k) { delete this[k]; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      scrollCount: 0,
      focusCount: 0,
      scrollIntoView() { this.scrollCount++; },
      focus() { this.focusCount++; },
    };
    return n;
  }
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  for (const m of html.matchAll(/<([a-z]+)[^>]*\bid="(customer[^"]+)"/g)) {
    nodes.set(m[2], makeNode(m[2], m[1].toUpperCase()));
  }
  if (nodes.has('customerDelayEta')) nodes.get('customerDelayEta').value = 'none';
  const document = {
    getElementById: id => {
      assert.ok(nodes.has(id), 'Missing DOM element #' + id);
      return nodes.get(id);
    },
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
  const api = async (path, input) => {
    if (!input) return structuredClone(stateFactory());
    return apiImpl(path, input);
  };
  return { nodes, ui: ctx.window.AHCustomerEmail, api, html };
}

function collectText(node) {
  return [node.textContent || '', ...(node.children || []).map(collectText)].join(' ');
}

test('safeOrder derives dashboardDelayEligible server-side for paid delivery and pickup without exposing sensitive raw fields', () => {
  const env = { DASHBOARD_CUSTOMER_EMAIL_UI_ENABLED: '1' };
  const base = fixture();
  const delivOk = dashboard.safeOrder(base.order, { version: 0, stage: 'supplier_accepted', events: [] }, env);
  assert.equal(delivOk.dashboardDelayEligible, true);

  const pickupOk = dashboard.safeOrder(
    { ...base.order, fulfillmentMethod: 'pickup' },
    { version: 0, stage: 'supplier_accepted', events: [] },
    env
  );
  assert.equal(pickupOk.dashboardDelayEligible, true);

  const pickupReady = dashboard.safeOrder(
    { ...base.order, fulfillmentMethod: 'pickup' },
    { version: 0, stage: 'pickup_ready', events: [] },
    env
  );
  assert.equal(pickupReady.dashboardDelayEligible, false);

  const manualUnpaid = dashboard.safeOrder(
    { ...base.order, method: 'manual_dashboard', status: 'awaiting_payment', version: 1, manualRequestHash: 'a'.repeat(64) },
    { version: 0, stage: 'new', events: [] },
    env
  );
  assert.equal(manualUnpaid.dashboardDelayEligible, false);
  assert.equal(manualUnpaid.manualRequestHash, undefined);
});

test('focused delay mode hides tracking/PDF controls, shows honest PT accepted result without claiming delivered, and tucks support details', async () => {
  let state = {
    delayEligible: true,
    version: 0,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'pickup' },
    operations: { stage: 'supplier_accepted' },
    tracking: null,
    messages: [],
    carriers: { DHL: 'https://example.invalid' },
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  const h = htmlHarness(
    () => state,
    async (path, input) => {
      if (path.endsWith('/preview')) {
        return {
          eventId: 'evt-1',
          version: 0,
          digest: 'a'.repeat(64),
          expiresAt: Date.now() + 60000,
          payload: { from: 'noreply@example.invalid', to: ['cliente@example.invalid'], reply_to: 'reply@example.invalid', subject: 'Atraso #0000DE01', text: 'Texto exato' },
        };
      }
      if (path.endsWith('/approve')) {
        const acceptedAt = Date.parse('2026-12-09T15:00:00Z');
        state.version = 1;
        state.messages = [{
          eventId: 'evt-1',
          kind: 'delay',
          status: 'accepted',
          providerId: 'synthetic-resend-id-123',
          acceptedAt,
          tracking: { etaPreset: '1_week', note: 'Chega em breve' },
        }];
        return { status: 'accepted', eventId: 'evt-1', providerId: 'synthetic-resend-id-123', acceptedAt };
      }
      throw Error('Unexpected ' + path);
    }
  );

  await h.ui.open(state.order, { api: h.api, mode: 'delay' });
  assert.equal(h.nodes.get('customerDelaySection').hidden, false);
  assert.equal(h.nodes.get('customerTrackingSection').hidden, true);
  assert.equal(h.nodes.get('customerBlocker').hidden, true);
  assert.equal(h.nodes.get('customerSupportDetails').open, false);

  h.nodes.get('customerDelayEta').value = '1_week';
  h.nodes.get('customerDelayNote').value = 'Chega em breve';
  await h.nodes.get('customerDelayForm').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('customerReview').hidden, false);
  assert.equal(h.nodes.get('customerPdfWrap').hidden, true);
  assert.equal(h.nodes.get('customerApprove').disabled, true);
  assert.match(h.html, /Confirmar e enviar agora/);

  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  assert.equal(h.nodes.get('customerApprove').disabled, false);

  await h.nodes.get('customerApprove').onclick({ preventDefault() {} });
  const notice = h.nodes.get('customerNotice').textContent;
  assert.match(notice, /Enviado ao serviço de e-mail/);
  assert.match(notice, /synthetic-resend-id-123/);
  assert.match(notice, /Entrega na caixa de entrada ainda não confirmada/);
  assert.doesNotMatch(notice, /\bEntregue\b/);

  const historyText = collectText(h.nodes.get('customerMessages'));
  assert.match(historyText, /Enviado ao serviço de e-mail/);
  assert.match(historyText, /synthetic-resend-id-123/);
});

test('upfront blocker and safe PT reviewReason appear even when delay section is hidden, and queued does not claim accepted', async () => {
  let state = {
    delayEligible: false,
    version: 2,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'delivery' },
    operations: { stage: 'delivered' },
    tracking: null,
    messages: [{
      eventId: 'evt-amb',
      kind: 'tracking',
      status: 'ambiguous',
      firstAttemptAt: Date.parse('2026-12-08T17:01:01Z'),
      reviewReason: 'transport_error',
    }],
    carriers: { DHL: 'https://example.invalid' },
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  const h = htmlHarness(() => state, async () => { throw Error('No write'); });
  await h.ui.open(state.order, { api: h.api, mode: 'delay' });
  assert.equal(h.nodes.get('customerDelaySection').hidden, true);
  assert.equal(h.nodes.get('customerBlocker').hidden, false);
  assert.match(h.nodes.get('customerBlocker').textContent, /verificar|confirmar/i);
  const historyText = collectText(h.nodes.get('customerMessages'));
  assert.match(historyText, /Não foi possível confirmar/);
  assert.match(historyText, /Falha de ligação ao serviço de e-mail/);

  // Queued response (e.g. rate_limited) must not falsely mention accepted/delivered
  state = {
    delayEligible: true,
    version: 0,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'delivery' },
    operations: { stage: 'new' },
    tracking: null,
    messages: [],
    carriers: { DHL: 'https://example.invalid' },
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  const h2 = htmlHarness(
    () => state,
    async (path) => {
      if (path.endsWith('/preview')) {
        return { eventId: 'evt-q', version: 0, digest: 'b'.repeat(64), expiresAt: Date.now() + 60000, payload: { from: 'a', to: ['b'], reply_to: 'c', subject: 's', text: 't' } };
      }
      if (path.endsWith('/approve')) {
        state.messages = [{ eventId: 'evt-q', kind: 'delay', status: 'queued' }];
        return { status: 'queued', eventId: 'evt-q', dispatch: 'rate_limited' };
      }
      throw Error('Unexpected ' + path);
    }
  );
  await h2.ui.open(state.order, { api: h2.api, mode: 'delay' });
  await h2.nodes.get('customerDelayForm').onsubmit({ preventDefault() {} });
  h2.nodes.get('customerAck').checked = true;
  h2.nodes.get('customerAck').onchange();
  await h2.nodes.get('customerApprove').onclick({ preventDefault() {} });
  assert.match(h2.nodes.get('customerNotice').textContent, /fila/i);
  assert.doesNotMatch(h2.nodes.get('customerNotice').textContent, /Aceite não significa entregue/);
});

test('dashboard order detail renders direct Avisar atraso button only when server marks dashboardDelayEligible true', () => {
  const js = fs.readFileSync('gestao/dashboard.js', 'utf8');
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  assert.match(js, /dashboardDelayEligible/);
  assert.match(js, /Avisar atraso/);
  assert.match(js, /mode:\s*'delay'/);
  assert.match(html, /customer-email\.js\?v=20261209-delay-v3/);
  assert.match(html, /customer-email\.css\?v=20261209-delay-v3/);
  assert.match(html, /dashboard\.js\?v=20261209-delay-v2/);
});

test('preview iframe uses sandbox="allow-same-origin" without allow-scripts while backend CSP remains sandboxed and script-free', () => {
  const html = fs.readFileSync('gestao/index.html', 'utf8');
  const iframeMatch = html.match(/<iframe\b[^>]*\bid="customerHtml"[^>]*>/);
  assert.ok(iframeMatch, 'Missing #customerHtml iframe');
  assert.match(iframeMatch[0], /\bsandbox="allow-same-origin"/);
  assert.doesNotMatch(iframeMatch[0], /allow-scripts/);
  assert.match(html, /<details id="customerHtmlDetails"[^>]*><summary>Ver aspeto do email<\/summary><iframe id="customerHtml"/);
  assert.match(html, /<p id="customerNotice" role="status" tabindex="-1"><\/p>/);

  const serviceSrc = fs.readFileSync('backend/dashboard-customer-service.cjs', 'utf8');
  assert.match(serviceSrc, /'Content-Security-Policy':"default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox"/);
});

test('visual HTML preview starts collapsed, retains exact preview URL, resets closed on new review/reset, and approve/error scrolls and focuses #customerNotice', async () => {
  let failApprove = false;
  let state = {
    delayEligible: true,
    version: 0,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'delivery' },
    operations: { stage: 'supplier_accepted' },
    tracking: null,
    messages: [],
    carriers: { DHL: 'https://example.invalid' },
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  let previewSeq = 0;
  const h = htmlHarness(
    () => state,
    async (path) => {
      if (path.endsWith('/preview')) {
        const eid = 'evt-prev-' + (++previewSeq);
        return { eventId: eid, version: state.version, digest: 'd'.repeat(64), expiresAt: Date.now() + 60000, payload: { from: 'a', to: ['cliente@example.invalid'], reply_to: 'c', subject: 'Assunto', text: 'Texto exato' } };
      }
      if (path.endsWith('/approve')) {
        if (failApprove) throw Error('Falha simulada');
        const acceptedAt = Date.parse('2026-12-09T15:55:00Z');
        state.version++;
        state.messages = [{ eventId: 'evt-prev-' + previewSeq, kind: 'delay', status: 'accepted', providerId: 'synthetic-focus-ok', acceptedAt }];
        return { status: 'accepted', eventId: 'evt-prev-' + previewSeq, providerId: 'synthetic-focus-ok', acceptedAt };
      }
      throw Error('Unexpected ' + path);
    }
  );

  await h.ui.open(state.order, { api: h.api, mode: 'delay' });
  await h.nodes.get('customerDelayForm').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('customerHtmlDetails').open, false, 'visual HTML preview must start collapsed');
  assert.equal(
    h.nodes.get('customerHtml').src,
    `/management-api/orders/${encodeURIComponent(ID)}/customer-email/previews/evt-prev-1/html`
  );

  // Opening visual preview and then starting a new preview must reset <details> closed
  h.nodes.get('customerHtmlDetails').open = true;
  await h.nodes.get('customerDelayForm').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('customerHtmlDetails').open, false, 'new preview must reset visual HTML preview closed');
  assert.equal(
    h.nodes.get('customerHtml').src,
    `/management-api/orders/${encodeURIComponent(ID)}/customer-email/previews/evt-prev-2/html`
  );

  // Approve error scrolls and focuses #customerNotice
  failApprove = true;
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  const noticeEl = h.nodes.get('customerNotice');
  const beforeErrScroll = noticeEl.scrollCount;
  const beforeErrFocus = noticeEl.focusCount;
  await h.nodes.get('customerApprove').onclick({ preventDefault() {} });
  assert.ok(noticeEl.scrollCount > beforeErrScroll, 'approve error must scroll #customerNotice into view');
  assert.ok(noticeEl.focusCount > beforeErrFocus, 'approve error must focus #customerNotice');

  // Approve success scrolls and focuses #customerNotice and never claims Entregue
  failApprove = false;
  const beforeOkScroll = noticeEl.scrollCount;
  const beforeOkFocus = noticeEl.focusCount;
  await h.nodes.get('customerApprove').onclick({ preventDefault() {} });
  assert.ok(noticeEl.scrollCount > beforeOkScroll, 'approve result must scroll #customerNotice into view');
  assert.ok(noticeEl.focusCount > beforeOkFocus, 'approve result must focus #customerNotice');
  assert.match(noticeEl.textContent, /Enviado ao serviço de e-mail/);
  assert.match(noticeEl.textContent, /synthetic-focus-ok/);
  assert.doesNotMatch(noticeEl.textContent, /\bEntregue\b/);

  // Reset closes visual HTML details
  h.nodes.get('customerHtmlDetails').open = true;
  h.ui.reset();
  assert.equal(h.nodes.get('customerHtmlDetails').open, false);
});

test('refresh updates customerNotice on sending -> accepted and sending -> ambiguous without clearing form edits, tucks reconciliation inside details, and keeps ID-backed delay-last copy', async () => {
  let state = {
    delayEligible: true,
    version: 0,
    order: { id: ID, method: 'stripe', status: 'paid', language: 'pt', fulfillmentMethod: 'delivery' },
    operations: { stage: 'new' },
    tracking: null,
    messages: [],
    carriers: { DHL: 'https://example.invalid' },
    audit: [],
    senderEnabled: true,
    receiptAvailable: false,
  };
  const h = htmlHarness(
    () => state,
    async (path) => {
      if (path.endsWith('/preview')) {
        return { eventId: 'evt-send', version: 0, digest: 'c'.repeat(64), expiresAt: Date.now() + 60000, payload: { from: 'a', to: ['b'], reply_to: 'c', subject: 's', text: 't' } };
      }
      if (path.endsWith('/approve')) {
        state.version = 1;
        state.messages = [{ eventId: 'evt-send', kind: 'delay', status: 'sending', attempts: 1, firstAttemptAt: Date.now() }];
        return { status: 'sending', eventId: 'evt-send' };
      }
      throw Error('Unexpected ' + path);
    }
  );

  await h.ui.open(state.order, { api: h.api, mode: 'delay' });
  h.nodes.get('customerDelayNote').value = 'Nota mantida';
  await h.nodes.get('customerDelayForm').onsubmit({ preventDefault() {} });
  h.nodes.get('customerAck').checked = true;
  h.nodes.get('customerAck').onchange();
  await h.nodes.get('customerApprove').onclick({ preventDefault() {} });
  assert.match(h.nodes.get('customerNotice').textContent, /A enviar ao serviço de e-mail/);

  // Simulate background completion -> accepted with providerId -> manual refresh updates prominent notice without wiping note
  state.messages = [{ eventId: 'evt-send', kind: 'delay', status: 'accepted', providerId: 'synthetic-poll-ok', acceptedAt: Date.parse('2026-12-09T15:30:00Z'), attempts: 1, firstAttemptAt: Date.parse('2026-12-09T15:29:59Z') }];
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.match(h.nodes.get('customerNotice').textContent, /Enviado ao serviço de e-mail/);
  assert.match(h.nodes.get('customerNotice').textContent, /synthetic-poll-ok/);
  assert.equal(h.nodes.get('customerDelayNote').value, 'Nota mantida');

  // Simulate sending -> ambiguous on another open session: notice updates and reconciliation button lives inside per-message <details>, not outer box
  state.messages = [{ eventId: 'evt-send', kind: 'delay', status: 'ambiguous', attempts: 1, firstAttemptAt: Date.parse('2026-12-09T15:29:59Z'), reviewReason: 'timeout' }];
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.match(h.nodes.get('customerNotice').textContent, /Não foi possível confirmar/);
  assert.match(h.nodes.get('customerNotice').textContent, /Tempo limite excedido/);
  const card = h.nodes.get('customerMessages').children[0];
  assert.equal(card.children.some(c => c.tagName === 'BUTTON'), false, 'reconciliation button must be tucked inside <details>');
  const details = card.children.find(c => c.tagName === 'DETAILS');
  assert.ok(details && details.children.some(c => c.tagName === 'BUTTON' && /Reconciliar/.test(c.textContent)));

  // Post-attempt needs_review (via attempts > 0 or attempt_outcome_unknown) must not be mislabeled "Não enviado"
  state.messages = [{ eventId: 'evt-nr', kind: 'delay', status: 'needs_review', attempts: 1, reviewReason: 'attempt_outcome_unknown' }];
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.match(collectText(h.nodes.get('customerMessages')), /Não foi possível confirmar · pedir apoio/);

  // Accepted delay lacking providerId must not say "enviado" in customerDelayLast
  state.messages = [{ eventId: 'evt-noid', kind: 'delay', status: 'accepted', acceptedAt: Date.parse('2026-12-09T15:30:00Z') }];
  await h.nodes.get('customerRefresh').onclick({ preventDefault() {} });
  assert.doesNotMatch(h.nodes.get('customerDelayLast').textContent, /enviado/i);
  assert.match(h.nodes.get('customerDelayLast').textContent, /sem identificador/);
});
