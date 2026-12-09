'use strict';
// Local-only full-stack workerd harness & browser demo for the real gestao/ UI
// and real backend/worker.mjs bundle under production compatibility settings
// (compatibility_date = "2025-06-01", compatibility_flags = ["nodejs_compat"]).
//
// Isolation guarantees:
// - Loopback 127.0.0.1 only; never published or imported by backend/worker.mjs.
// - Synthetic .invalid emails/data only; ephemeral per-run random session token.
// - All outbound fetch calls from workerd are intercepted in-memory by Miniflare
//   outboundService (zero external network, zero real Resend requests/keys).
//
// Usage:
//   node tests/dashboard-delay-local-demo.cjs --check
//   node tests/dashboard-delay-local-demo.cjs --serve [--no-send] [--port 8799]
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { buildManifest } = require('../backend/dashboard-customer-inventory.cjs');
const { COOKIE } = require('../backend/management-auth.cjs');
const { workflow: trackingWorkflow } = require('../backend/dashboard-tracking.cjs');
const { memoryStore } = require('./helpers/dashboard-synthetic.cjs');
const DEMO_SECRET_RAW = 'synthetic-local-demo-secret-32-characters';
const DEMO_SIGNING_KEY = crypto.createHmac('sha256', DEMO_SECRET_RAW).update('asheerah/dashboard-customer/v1').digest('hex');

const ROOT = path.resolve(__dirname, '..');
function makeTempDir(prefix) {
  const base = path.join(ROOT, 'tmp');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}
const OPERATOR_EMAIL = 'operator@example.invalid';
const ORIGIN_HOST = 'asheerahhair.com';

const IDS = Object.freeze({
  deliveryAccepted: '00000000-0000-4000-8000-00000000de11',
  pickupAccepted: '00000000-0000-4000-8000-00000000de12',
  deliveryAmbiguous: '00000000-0000-4000-8000-00000000de13',
  pickupReadyBlocked: '00000000-0000-4000-8000-00000000de14',
  pickupAutoArchived: '00000000-0000-4000-8000-00000000de15',
  manualLegacyAccepted: '00000000-0000-4000-8000-00000000de16',
  unpaidOrangeMoney: '00000000-0000-4000-8000-00000000de17',
  deliveryTrackingEligible: '00000000-0000-4000-8000-00000000de18',
  incompleteEmpty: '00000000-0000-4000-8000-00000000de19',
  deliveryTrackingGlyph422: '00000000-0000-4000-8000-00000000de20',
  deliveryTrackingBadAmounts: '00000000-0000-4000-8000-00000000de21',
  deliveryTrackingBlockedAmbiguous: '00000000-0000-4000-8000-00000000de22',
});

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function resolveTooling() {
  const searchPaths = [
    __dirname,
    ROOT,
    path.join(ROOT, 'backend'),
    path.join(ROOT, 'tmp/worker-tools'),
  ];
  let miniflarePath = process.env.MINIFLARE_MODULE || null;
  let wranglerBin = process.env.WRANGLER_BIN || null;

  if (!wranglerBin) {
    for (const p of searchPaths) {
      const candidate = path.join(p, 'node_modules/wrangler/bin/wrangler.js');
      if (fs.existsSync(candidate)) { wranglerBin = candidate; break; }
    }
  }
  if (!wranglerBin && miniflarePath) {
    const sibling = path.resolve(path.dirname(miniflarePath), 'wrangler/bin/wrangler.js');
    if (fs.existsSync(sibling)) wranglerBin = sibling;
  }
  if (!miniflarePath) {
    for (const pkg of ['miniflare', 'wrangler']) {
      try {
        const resolved = require.resolve(pkg, { paths: searchPaths });
        miniflarePath = pkg === 'miniflare'
          ? resolved
          : require.resolve('miniflare', { paths: [path.dirname(resolved)] });
        break;
      } catch {}
    }
  }
  if (!miniflarePath || !wranglerBin) {
    throw new Error(
      'Unable to resolve miniflare/wrangler. Set MINIFLARE_MODULE (and optionally WRANGLER_BIN) or run: npm install --prefix tmp/worker-tools --no-save --ignore-scripts --no-audit --no-fund wrangler'
    );
  }
  const { Miniflare } = require(miniflarePath);
  return { Miniflare, wranglerBin };
}

function readProductionCompat() {
  const toml = fs.readFileSync(path.join(ROOT, 'backend/wrangler.toml'), 'utf8');
  const dateMatch = toml.match(/^\s*compatibility_date\s*=\s*"([^"]+)"/m);
  const flagsMatch = toml.match(/^\s*compatibility_flags\s*=\s*\[([^\]]*)\]/m);
  assert.ok(dateMatch && flagsMatch);
  const flags = [...flagsMatch[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  assert.equal(dateMatch[1], '2025-06-01');
  assert.deepEqual(flags, ['nodejs_compat']);
  return { compatibilityDate: dateMatch[1], compatibilityFlags: flags };
}

function bundleActualWorker(wranglerBin, outDir) {
  execFileSync(
    process.execPath,
    [wranglerBin, 'deploy', '--dry-run', '--config', path.join(ROOT, 'tests/wrangler.dashboard-bundle.toml'), '--outdir', outDir],
    { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'pipe' }
  );
  const entry = path.join(outDir, 'worker.js');
  assert.ok(fs.existsSync(entry), 'Bundled worker.js missing');
  return fs.readFileSync(entry, 'utf8');
}

async function syntheticFixtures() {
  const mk = (id, { name, email, fulfillmentMethod, fulfillmentAddress, stage, method = 'stripe', status = 'paid', extraOrder = {}, extraOp = null, noOp = false }) => {
    const order = {
      version: 1,
      id,
      createdAt: '2026-12-01T10:00:00Z',
      language: 'pt',
      method,
      status,
      customer: {
        name,
        email,
        phone: '+351 000 000 000',
        address: 'Rua Fictícia 10',
        city: 'Lisboa',
        postalCode: '0000-000',
        country: 'PT',
      },
      items: [{
        qty: 1,
        title: 'Lamara Chocolate',
        variant: '26″ · HD Lace · Cap M',
        unitCents: 15000,
        image: '/assets/logo-sm.png',
      }],
      subtotalCents: 15000,
      discountCents: 0,
      shippingCents: fulfillmentMethod === 'pickup' ? 0 : 1000,
      totalCents: fulfillmentMethod === 'pickup' ? 15000 : 16000,
      fulfillmentMethod,
      fulfillmentAddress,
      ...extraOrder,
    };
    const op = noOp ? null : { version: 0, stage, tracking: '', notes: 'SYNTHETIC LOCAL DEMO ONLY', events: [], ...(extraOp || {}) };
    return { order, op };
  };
  const manualOrder = mk(IDS.manualLegacyAccepted, {
    name: 'Eva Manual (Sintético)',
    email: 'manual-legacy@example.invalid',
    fulfillmentMethod: 'delivery',
    fulfillmentAddress: 'Rua Fictícia 30, Lisboa, PT',
    stage: 'supplier_sent',
    method: 'manual_dashboard',
    status: 'awaiting_payment',
    extraOrder: { manualRequestHash: 'a'.repeat(64) },
  });
  manualOrder.op.paymentConfirmation = {
    amountCents: manualOrder.order.totalCents,
    orderDigest: sha256(JSON.stringify(manualOrder.order)),
    reference: 'SYNTHETIC-RECEIPT',
    by: OPERATOR_EMAIL,
    at: '2026-12-02T10:00:00Z',
  };
  manualOrder.op.paidEmail = {
    status: 'accepted',
    eventId: 'synthetic-legacy-paid-01',
    createdAt: '2026-12-02T10:05:00Z',
    firstAttemptAt: '2026-12-02T10:06:00Z',
    acceptedAt: '2026-12-02T10:06:02Z',
    providerId: 'synthetic-legacy-manual-id',
  };
  return [
    mk(IDS.deliveryAccepted, {
      name: 'Ana Entrega (Sintético)',
      email: 'delivery-ok@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 10, Lisboa, PT',
      stage: 'supplier_accepted',
    }),
    mk(IDS.pickupAccepted, {
      name: 'Beatriz Recolha (Sintético)',
      email: 'pickup-ok@example.invalid',
      fulfillmentMethod: 'pickup',
      fulfillmentAddress: 'Loja Fictícia Amadora',
      stage: 'supplier_sent',
    }),
    mk(IDS.deliveryAmbiguous, {
      name: 'Carla Incerto (Sintético)',
      email: 'ambiguous-demo@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 20, Porto, PT',
      stage: 'new',
    }),
    mk(IDS.pickupReadyBlocked, {
      name: 'Diana Pronta (Sintético)',
      email: 'pickup-ready@example.invalid',
      fulfillmentMethod: 'pickup',
      fulfillmentAddress: 'Loja Fictícia Amadora',
      stage: 'pickup_ready',
    }),
    mk(IDS.pickupAutoArchived, {
      name: 'Filipa Recolha Auto (Sintético)',
      email: 'pickup-archived@example.invalid',
      fulfillmentMethod: 'pickup',
      fulfillmentAddress: 'Loja Fictícia Amadora',
      stage: 'supplier_accepted',
      extraOrder: {
        emailAttemptAt: '2026-11-29T19:40:50.000Z',
        emailSentAt: '2026-11-29T19:40:55.124Z',
        emailProviderId: 'synthetic-archived-auto-id',
      },
    }),
    manualOrder,
    mk(IDS.unpaidOrangeMoney, {
      name: 'Gisela Orange Money (Sintético)',
      email: 'om-unpaid@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 40, Bissau, GW',
      stage: 'new',
      method: 'orange_money',
      status: 'awaiting_payment',
      noOp: true,
      extraOrder: {
        emailSentAt: '2026-12-05T14:00:00.000Z',
        emailProviderId: 'synthetic-om-request-id',
      },
    }),
    mk(IDS.deliveryTrackingEligible, {
      name: 'Helena Seguimento (Sintético)',
      email: 'tracking-ok@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 50, Lisboa, PT',
      stage: 'courier_accepted',
    }),
    mk(IDS.incompleteEmpty, {
      name: 'Inês Incompleta (Sintético)',
      email: 'incomplete-empty@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 60, Lisboa, PT',
      stage: 'new',
      status: 'pending_checkout',
      noOp: true,
    }),
    mk(IDS.deliveryTrackingGlyph422, {
      name: 'Łukasz Glyph (Sintético)',
      email: 'tracking-glyph@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 70, Lisboa, PT',
      stage: 'courier_accepted',
    }),
    mk(IDS.deliveryTrackingBadAmounts, {
      name: 'Joana Valores (Sintético)',
      email: 'tracking-amounts@example.invalid',
      fulfillmentMethod: 'delivery',
      fulfillmentAddress: 'Rua Fictícia 80, Lisboa, PT',
      stage: 'courier_accepted',
      extraOrder: { discountCents: undefined },
    }),
    await (async () => {
      const base = mk(IDS.deliveryTrackingBlockedAmbiguous, {
        name: 'Kátia Bloqueada (Sintético)',
        email: 'tracking-blocked@example.invalid',
        fulfillmentMethod: 'delivery',
        fulfillmentAddress: 'Rua Fictícia 90, Lisboa, PT',
        stage: 'courier_accepted',
      });
      // Seed with a genuinely v1-sealed + approval-sealed ~866KB ambiguous tracking attempt
      // matching live #EB0A8E20 structure so S1 archive-before-CAS and chained manual resends run end-to-end.
      const seedStore = memoryStore({
        version: 0, order: base.order, operations: base.op, tracking: null, messages: [], audit: [],
      });
      const seedFlow = trackingWorkflow({
        store: seedStore, secret: DEMO_SIGNING_KEY, now: () => Date.parse('2026-12-08T16:56:00Z'),
        provider: async () => ({ status: 'ambiguous', reason: 'unexpected_redirect', httpStatus: 302 }),
      });
      await seedFlow.record(base.order.id, { version: 0, carrier: 'DHL', code: 'SYNTHETIC-OLD-AMBIG' }, OPERATOR_EMAIL);
      const p = await seedFlow.preview(base.order.id, { version: 1, kind: 'tracking' }, OPERATOR_EMAIL);
      await seedFlow.approve(base.order.id, { eventId: p.eventId, version: p.version, digest: p.digest, key: 'a'.repeat(48), acknowledged: true }, OPERATOR_EMAIL);
      await seedFlow.deliver(base.order.id, { eventId: p.eventId });
      const seeded = (await seedStore.read(base.order.id)).value;
      return {
        order: base.order,
        op: {
          ...seeded.operations,
          version: seeded.version,
          tracking: seeded.tracking.code,
          customerComms: {
            schema: 1, receiptOwner: null, tracking: seeded.tracking, messages: seeded.messages, audit: seeded.audit,
          },
        },
      };
    })(),
  ];
}

async function createIsolatedRuntime({ sendEnabled = true, bundleCode, compat, Miniflare }) {
  const rootPath = makeTempDir('delay-demo-');
  const emptyManifest = buildManifest([{
    schemaVersion: 1,
    kind: 'dashboard-customer-inventory-page',
    hashScope: 'page-only-not-activation',
    canonicalization: 'sorted-object-keys-v1',
    requestedCursor: null,
    entries: [],
    cursor: null,
    pageDigest: sha256('[]'),
  }]);

  const outboundCalls = [];
  const textEnv = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, { type: 'text', value: String(v) }]));
  const mf = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'asheerah-local-delay-demo',
          compatibilityDate: compat.compatibilityDate,
          compatibilityFlags: compat.compatibilityFlags,
          env: {
            ...textEnv({
              MANAGEMENT_CAPTURE_ENABLED: '1',
              MANAGEMENT_ALLOWED_EMAILS: OPERATOR_EMAIL,
              DASHBOARD_CUSTOMER_EMAIL_UI_ENABLED: '1',
              DASHBOARD_CUSTOMER_EMAIL_SEND_ENABLED: sendEnabled ? '1' : '0',
              DASHBOARD_CUSTOMER_EMAIL_INVENTORY_HASH: emptyManifest.inventoryHash,
              DASHBOARD_CUSTOMER_EMAIL_SECRET: 'synthetic-local-demo-secret-32-characters',
              RESEND_API_KEY: sendEnabled ? 'synthetic-never-live-key' : '',
              ORDER_EMAIL_ENABLED: '0',
              MANUAL_PAID_SCHEDULER_ENABLED: '0',
              NEWSLETTER_ENABLED: '0',
              SITE_ORIGIN: 'https://' + ORIGIN_HOST,
            }),
            REVIEW_MEDIA: { type: 'r2', name: 'synthetic-demo-bucket' },
          },
          manifest: {
            mainModule: 'worker.js',
            modules: { 'worker.js': { type: 'esm', contents: bundleCode } },
          },
        },
        dev: {
          rootPath,
          unsafeRegisterWorker: false,
          outboundService: {
            type: 'fetcher',
            handler: async (request) => {
              const rawBody = await request.text();
              let parsed = null;
              try { parsed = JSON.parse(rawBody); } catch {}
              const recipient = parsed?.to?.[0] || '';
              outboundCalls.push({
                url: request.url,
                method: request.method,
                idem: request.headers.get('idempotency-key'),
                recipient,
                bodyDigest: sha256(rawBody),
              });
              if (request.url !== 'https://api.resend.com/emails') {
                return new Response('Blocked non-synthetic host', { status: 403 });
              }
              if (recipient === 'ambiguous-demo@example.invalid') {
                // Simulates unexpected 302 redirect (must NOT be followed; becomes ambiguous + unexpected_redirect)
                return new Response(null, { status: 302, headers: { Location: 'https://blocked-redirect.invalid/steal' } });
              }
              if (recipient === 'tracking-blocked@example.invalid') {
                // 1st manual resend returns 302 (tests ambiguous resend chain); 2nd+ returns 200 accepted
                const priorForBlocked = outboundCalls.filter(c => c.recipient === 'tracking-blocked@example.invalid').length;
                if (priorForBlocked === 1) {
                  return new Response(null, { status: 302, headers: { Location: 'https://blocked-redirect.invalid/resend-chain' } });
                }
                return new Response(
                  JSON.stringify({ id: 'synthetic-demo-resend-accepted-' + priorForBlocked }),
                  { status: 200, headers: { 'Content-Type': 'application/json' } }
                );
              }
              const tag = recipient.startsWith('pickup') ? 'pickup' : 'delivery';
              return new Response(
                JSON.stringify({ id: 'synthetic-demo-' + tag + '-' + outboundCalls.length }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              );
            },
          },
        },
      },
    ],
  });

  const bucket = await mf.getR2Bucket('REVIEW_MEDIA');
  for (const { order, op } of await syntheticFixtures()) {
    await bucket.put('business-orders/' + order.id + '.json', JSON.stringify(order));
    if (op) await bucket.put('business-operations/' + order.id + '.json', JSON.stringify(op));
  }
  await bucket.put('business-backfill-complete', 'synthetic-local-only');
  if (sendEnabled) {
    const past = new Date(Date.now() - 60000).toISOString();
    await bucket.put('private/dashboard-customer-email-activation.json', JSON.stringify({
      inventoryHash: emptyManifest.inventoryHash,
      inventoryKind: emptyManifest.kind,
      inventorySchemaVersion: emptyManifest.schemaVersion,
      inventoryPageCount: emptyManifest.pageCount,
      inventoryEntryCount: emptyManifest.entryCount,
      approvedBy: OPERATOR_EMAIL,
      authorizedAt: past,
      notBefore: past,
    }));
  }

  async function mintSessionToken() {
    const token = crypto.randomBytes(32).toString('hex');
    await bucket.put('management-auth/sessions/' + sha256(token) + '.json', JSON.stringify({
      email: OPERATOR_EMAIL,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      idleMinutes: 30,
      expiresAt: Date.now() + 3600000,
    }));
    return token;
  }

  async function api(token, apiPath, body) {
    const r = await mf.dispatchFetch('https://' + ORIGIN_HOST + apiPath, {
      method: body ? 'POST' : 'GET',
      headers: {
        Cookie: COOKIE + '=' + token,
        Origin: 'https://' + ORIGIN_HOST,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, data: await r.json() };
  }

  return {
    mf,
    outboundCalls,
    mintSessionToken,
    api,
    async dispose() {
      await mf.dispose();
      fs.rmSync(rootPath, { recursive: true, force: true });
    },
  };
}

async function runCheck() {
  const { Miniflare, wranglerBin } = resolveTooling();
  const compat = readProductionCompat();
  const bundleDir = makeTempDir('worker-bundle-');
  try {
    const bundleCode = bundleActualWorker(wranglerBin, bundleDir);

    // 1. Active synthetic provider mode: delivery accepted, pickup accepted, ambiguous blocked redirect, pickup_ready ineligible
    const active = await createIsolatedRuntime({ sendEnabled: true, bundleCode, compat, Miniflare });
    try {
      const token = await active.mintSessionToken();
      const ordersRes = await active.api(token, '/management-api/orders');
      assert.equal(ordersRes.status, 200);
      const byId = Object.fromEntries(ordersRes.data.orders.map(o => [o.id, o]));
      assert.equal(byId[IDS.deliveryAccepted].dashboardDelayEligible, true);
      assert.equal(byId[IDS.pickupAccepted].dashboardDelayEligible, true);
      assert.equal(byId[IDS.deliveryAmbiguous].dashboardDelayEligible, true);
      assert.equal(byId[IDS.pickupReadyBlocked].dashboardDelayEligible, false);

      // Delivery delay -> preview -> immediate exact-event approval -> accepted
      const dPrev = await active.api(token, `/management-api/orders/${IDS.deliveryAccepted}/customer-email/preview`, {
        version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: 'Envio sintético atrasado' },
      });
      assert.equal(dPrev.status, 200);
      const dApp = await active.api(token, `/management-api/orders/${IDS.deliveryAccepted}/customer-email/approve`, {
        eventId: dPrev.data.eventId, version: dPrev.data.version, digest: dPrev.data.digest, key: 'a'.repeat(48), acknowledged: true,
      });
      assert.equal(dApp.status, 200);
      assert.equal(dApp.data.status, 'accepted');
      assert.match(dApp.data.providerId, /^synthetic-demo-delivery-/);
      assert.equal(active.outboundCalls.length, 1);
      assert.equal(active.outboundCalls[0].bodyDigest, dPrev.data.digest);

      // Same-key replay returns accepted without a second outbound call
      const dReplay = await active.api(token, `/management-api/orders/${IDS.deliveryAccepted}/customer-email/approve`, {
        eventId: dPrev.data.eventId, version: dPrev.data.version, digest: dPrev.data.digest, key: 'a'.repeat(48), acknowledged: true,
      });
      assert.equal(dReplay.status, 200);
      assert.equal(dReplay.data.status, 'accepted');
      assert.equal(active.outboundCalls.length, 1);

      // Pickup delay -> preview (no PDF) -> immediate approval -> accepted
      const pPrev = await active.api(token, `/management-api/orders/${IDS.pickupAccepted}/customer-email/preview`, {
        version: 0, kind: 'delay', delay: { etaPreset: '3_5_business_days', note: 'Recolha sintética' },
      });
      assert.equal(pPrev.status, 200);
      assert.equal(pPrev.data.payload.attachments.some(a => a.filename.endsWith('.pdf')), false);
      const pApp = await active.api(token, `/management-api/orders/${IDS.pickupAccepted}/customer-email/approve`, {
        eventId: pPrev.data.eventId, version: pPrev.data.version, digest: pPrev.data.digest, key: 'b'.repeat(48), acknowledged: true,
      });
      assert.equal(pApp.status, 200);
      assert.equal(pApp.data.status, 'accepted');
      assert.match(pApp.data.providerId, /^synthetic-demo-pickup-/);
      assert.equal(active.outboundCalls.length, 2);

      // Ambiguous outcome (unexpected 302 redirect never followed)
      const aPrev = await active.api(token, `/management-api/orders/${IDS.deliveryAmbiguous}/customer-email/preview`, {
        version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' },
      });
      assert.equal(aPrev.status, 200);
      const aApp = await active.api(token, `/management-api/orders/${IDS.deliveryAmbiguous}/customer-email/approve`, {
        eventId: aPrev.data.eventId, version: aPrev.data.version, digest: aPrev.data.digest, key: 'c'.repeat(48), acknowledged: true,
      });
      assert.equal(aApp.status, 200);
      assert.equal(aApp.data.status, 'ambiguous');
      assert.equal(aApp.data.reviewReason, 'unexpected_redirect');
      assert.equal(active.outboundCalls.length, 3);

      // Replay of ambiguous does not resend
      const aReplay = await active.api(token, `/management-api/orders/${IDS.deliveryAmbiguous}/customer-email/approve`, {
        eventId: aPrev.data.eventId, version: aPrev.data.version, digest: aPrev.data.digest, key: 'c'.repeat(48), acknowledged: true,
      });
      assert.equal(aReplay.data.status, 'ambiguous');
      assert.equal(active.outboundCalls.length, 3);

      // Ineligible pickup_ready denied on server
      const denied = await active.api(token, `/management-api/orders/${IDS.pickupReadyBlocked}/customer-email/preview`, {
        version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' },
      });
      assert.equal(denied.status, 409);

      // 6. Archived automatic pickup receipt appears in unified history with no spool record
      assert.equal(byId[IDS.pickupAutoArchived].emailProviderId, undefined);
      assert.equal(byId[IDS.pickupAutoArchived].dashboardTrackingEligible, false);
      const arch = await active.api(token, `/management-api/orders/${IDS.pickupAutoArchived}/customer-email`);
      assert.equal(arch.status, 200);
      assert.equal(arch.data.messages.length, 0);
      assert.equal(arch.data.history.length, 1);
      assert.equal(arch.data.history[0].source, 'automatic_order');
      assert.equal(arch.data.history[0].providerId, 'synthetic-archived-auto-id');
      assert.equal(arch.data.history[0].mutableEventId, null);

      // 7. Legacy manual paid acceptance appears in unified history and rejects dashboard resolve
      const leg = await active.api(token, `/management-api/orders/${IDS.manualLegacyAccepted}/customer-email`);
      assert.equal(leg.status, 200);
      assert.equal(leg.data.history.length, 1);
      assert.equal(leg.data.history[0].source, 'legacy_manual_paid');
      assert.equal(leg.data.history[0].providerId, 'synthetic-legacy-manual-id');
      assert.equal(leg.data.history[0].mutableEventId, null);

      // 8. Unpaid Orange Money exposes read-only initial automatic email history and blocks sends
      const unpaid = await active.api(token, `/management-api/orders/${IDS.unpaidOrangeMoney}/customer-email`);
      assert.equal(unpaid.status, 200);
      assert.equal(unpaid.data.delayEligible, false);
      assert.equal(unpaid.data.trackingEligible, false);
      assert.equal(unpaid.data.history.length, 1);
      assert.equal(unpaid.data.history[0].providerId, 'synthetic-om-request-id');
      const unpaidPreview = await active.api(token, `/management-api/orders/${IDS.unpaidOrangeMoney}/customer-email/preview`, {
        version: 0, kind: 'delay', delay: { etaPreset: 'none', note: '' },
      });
      assert.equal(unpaidPreview.status, 409);

      // 9. Delivery courier_accepted exposes focused tracking eligibility, serves authenticated PDF preview, and sends tracking
      assert.equal(byId[IDS.deliveryTrackingEligible].dashboardTrackingEligible, true);
      const tRec = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingEligible}/customer-email/record`, {
        version: 0, carrier: 'FedEx', code: 'SYNTHETIC-TRK-01',
      });
      assert.equal(tRec.status, 200);
      const tPrev = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingEligible}/customer-email/preview`, {
        version: 1, kind: 'tracking',
      });
      assert.equal(tPrev.status, 200);
      const pdfRes = await active.mf.dispatchFetch(
        `https://${ORIGIN_HOST}/management-api/orders/${IDS.deliveryTrackingEligible}/customer-email/previews/${tPrev.data.eventId}/pdf`,
        { method: 'GET', headers: { Cookie: `${COOKIE}=${token}` } }
      );
      assert.equal(pdfRes.status, 200);
      assert.match(pdfRes.headers.get('content-type') || '', /application\/pdf/i);
      const tApp = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingEligible}/customer-email/approve`, {
        eventId: tPrev.data.eventId, version: tPrev.data.version, digest: tPrev.data.digest, key: 'e'.repeat(48), acknowledged: true,
      });
      assert.equal(tApp.status, 200);
      assert.equal(tApp.data.status, 'accepted');
      // Pruned/expired preview PDF returns 410 JSON (never navigates when fetched by UI)
      const pdfGone = await active.mf.dispatchFetch(
        `https://${ORIGIN_HOST}/management-api/orders/${IDS.deliveryTrackingEligible}/customer-email/previews/${tPrev.data.eventId}/pdf`,
        { method: 'GET', headers: { Cookie: `${COOKIE}=${token}` } }
      );
      assert.equal(pdfGone.status, 410);

      // 10. Incomplete checkout returns empty history with zero fabricated records
      const empty = await active.api(token, `/management-api/orders/${IDS.incompleteEmpty}/customer-email`);
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.data.history, []);

      // 11. Unsupported PDF glyph returns explicit 422 after independent record, zero outbound
      const callsBeforeEdges = active.outboundCalls.length;
      const gRec = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingGlyph422}/customer-email/record`, {
        version: 0, carrier: 'DHL', code: 'SYNTHETIC-GLYPH-1',
      });
      assert.equal(gRec.status, 200);
      const gPrev = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingGlyph422}/customer-email/preview`, {
        version: 1, kind: 'tracking',
      });
      assert.equal(gPrev.status, 422);

      // 12. Invalid amounts keep internal record available while GET flags trackingPreviewEligible=false
      const badGet = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBadAmounts}/customer-email`);
      assert.equal(badGet.status, 200);
      assert.equal(badGet.data.trackingEligible, true);
      assert.equal(badGet.data.trackingPreviewEligible, false);
      assert.equal(badGet.data.trackingPreviewReason, 'invalid_amounts');
      const badRec = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBadAmounts}/customer-email/record`, {
        version: 0, carrier: '17TRACK', code: 'SYNTHETIC-AMT-1',
      });
      assert.equal(badRec.status, 200);
      const badPrev = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBadAmounts}/customer-email/preview`, {
        version: 1, kind: 'tracking',
      });
      assert.equal(badPrev.status, 409);

      // 13. Pre-existing ambiguous tracking record blocks generic record/preview (409),
      // then exercises S1 archive-before-CAS + chained same-code manual resend (ambiguous -> accepted)
      const ambGet0 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email`);
      assert.equal(ambGet0.status, 200);
      assert.equal(ambGet0.data.manualResendEligible, true);
      assert.equal(ambGet0.data.manualResendBlockers.length, 1);
      const oldEventId = ambGet0.data.manualResendBlockers[0];
      const ambRec = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/record`, {
        version: ambGet0.data.version, carrier: 'DHL', code: 'SYNTHETIC-NEW',
      });
      assert.equal(ambRec.status, 409);
      assert.equal(active.outboundCalls.length, callsBeforeEdges);

      // Same-code manual resend #1 -> archives old payload under 1.5MB cap, intercepted 302 -> ambiguous chain
      const resendPrev1 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/preview`, {
        version: ambGet0.data.version, kind: 'tracking',
        resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [oldEventId], carrier: 'DHL', code: 'SYNTHETIC-OLD-AMBIG' },
      });
      assert.equal(resendPrev1.status, 200);
      // Old archived PDF remains readable via authenticated preview route
      const oldArchivedPdf = await active.mf.dispatchFetch(
        `https://${ORIGIN_HOST}/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/previews/${oldEventId}/pdf`,
        { method: 'GET', headers: { Cookie: `${COOKIE}=${token}` } }
      );
      assert.equal(oldArchivedPdf.status, 200);
      assert.match(oldArchivedPdf.headers.get('content-type') || '', /application\/pdf/i);
      const resendApp1 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/approve`, {
        eventId: resendPrev1.data.eventId, version: resendPrev1.data.version, digest: resendPrev1.data.digest,
        key: 'f'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: [oldEventId],
      });
      assert.equal(resendApp1.status, 200);
      assert.equal(resendApp1.data.status, 'ambiguous');

      // Now 2 blockers exist; partial sourceEventIds rejected (409)
      const ambGet1 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email`);
      assert.equal(ambGet1.data.manualResendBlockers.length, 2);
      const partialResend = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/preview`, {
        version: ambGet1.data.version, kind: 'tracking',
        resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [oldEventId], carrier: 'DHL', code: 'SYNTHETIC-OLD-AMBIG' },
      });
      assert.equal(partialResend.status, 409);

      // Same-code manual resend #2 binding BOTH blockers -> accepted -> supersedes BOTH ancestors while keeping status='ambiguous'
      const resendPrev2 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/preview`, {
        version: ambGet1.data.version, kind: 'tracking',
        resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: ambGet1.data.manualResendBlockers, carrier: 'DHL', code: 'SYNTHETIC-OLD-AMBIG' },
      });
      assert.equal(resendPrev2.status, 200);
      const resendApp2 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/approve`, {
        eventId: resendPrev2.data.eventId, version: resendPrev2.data.version, digest: resendPrev2.data.digest,
        key: '1'.repeat(48), acknowledged: true, duplicateRiskAcknowledged: true, sourceEventIds: ambGet1.data.manualResendBlockers,
      });
      assert.equal(resendApp2.status, 200);
      assert.equal(resendApp2.data.status, 'accepted');
      const ambGet2 = await active.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email`);
      assert.equal(ambGet2.data.manualResendEligible, false);
      for (const ancId of ambGet1.data.manualResendBlockers) {
        const anc = ambGet2.data.messages.find(m => m.eventId === ancId);
        assert.equal(anc.status, 'ambiguous');
        assert.equal(anc.superseded, true);
        assert.equal(anc.supersededBy, resendPrev2.data.eventId);
      }
    } finally {
      await active.dispose();
    }

    // 2. No-send mode: preview works, server rejects approve & resend override preview with 409, zero outbound calls
    const noSend = await createIsolatedRuntime({ sendEnabled: false, bundleCode, compat, Miniflare });
    try {
      const token = await noSend.mintSessionToken();
      const getState = await noSend.api(token, `/management-api/orders/${IDS.deliveryAccepted}/customer-email`);
      assert.equal(getState.status, 200);
      assert.equal(getState.data.senderEnabled, false);
      const prev = await noSend.api(token, `/management-api/orders/${IDS.deliveryAccepted}/customer-email/preview`, {
        version: 0, kind: 'delay', delay: { etaPreset: '1_week', note: '' },
      });
      assert.equal(prev.status, 200);
      const blocked = await noSend.api(token, `/management-api/orders/${IDS.deliveryAccepted}/customer-email/approve`, {
        eventId: prev.data.eventId, version: prev.data.version, digest: prev.data.digest, key: 'd'.repeat(48), acknowledged: true,
      });
      assert.equal(blocked.status, 409);
      const ambOff = await noSend.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email`);
      assert.equal(ambOff.data.manualResendEligible, false);
      const ambOffPrev = await noSend.api(token, `/management-api/orders/${IDS.deliveryTrackingBlockedAmbiguous}/customer-email/preview`, {
        version: ambOff.data.version, kind: 'tracking',
        resendOverride: { duplicateRiskAcknowledged: true, sourceEventIds: [ambOff.data.messages[0].eventId], carrier: 'DHL', code: 'SYNTHETIC-OLD-AMBIG' },
      });
      assert.equal(ambOffPrev.status, 409);
      assert.equal(noSend.outboundCalls.length, 0);
    } finally {
      await noSend.dispose();
    }

    console.log(JSON.stringify({
      pass: true,
      mode: 'full-stack actual backend/worker.mjs bundle in workerd',
      compatibilityDate: compat.compatibilityDate,
      compatibilityFlags: compat.compatibilityFlags,
      externalNetworkUsed: false,
      scenarios: [
        'delivery-delay-accepted-and-replay',
        'pickup-delay-accepted-no-pdf',
        'unexpected-redirect-ambiguous-no-follow-no-retry',
        'pickup-ready-ineligible-409',
        'no-send-mode-approval-blocked-409',
        'archived-auto-pickup-history-no-spool',
        'legacy-manual-paid-history-readonly',
        'unpaid-orange-money-history-and-409-send',
        'delivery-focused-tracking-accepted',
        'incomplete-empty-history',
        'tracking-unsupported-glyph-422',
        'tracking-invalid-amounts-preview-blocked-record-preserved',
        'tracking-ambiguous-blocker-409',
        'tracking-manual-resend-s1-archive-chained-ambiguous-then-accepted',
        'tracking-manual-resend-sender-off-409',
      ],
    }, null, 2));
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
}

async function runServe(noSend, port) {
  execFileSync(process.execPath, [path.join(ROOT, 'backend/prepare-dashboard-local.cjs')], { cwd: ROOT, stdio: 'inherit' });
  const { Miniflare, wranglerBin } = resolveTooling();
  const compat = readProductionCompat();
  const bundleDir = makeTempDir('worker-bundle-');
  const bundleCode = bundleActualWorker(wranglerBin, bundleDir);
  const runtime = await createIsolatedRuntime({ sendEnabled: !noSend, bundleCode, compat, Miniflare });
  const assetsRoot = path.join(ROOT, 'tmp/dashboard-assets');
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname === '/__local-demo-session') {
        const token = await runtime.mintSessionToken();
        res.writeHead(302, {
          Location: '/gestao/',
          'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      if (url.pathname === '/gestao') {
        res.writeHead(302, { Location: '/gestao/' });
        res.end();
        return;
      }
      if (url.pathname.startsWith('/gestao/') || url.pathname.startsWith('/assets/')) {
        const rel = url.pathname === '/gestao/' ? '/gestao/index.html' : url.pathname;
        const resolved = path.resolve(assetsRoot, '.' + rel);
        if (!resolved.startsWith(assetsRoot) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          res.writeHead(404); res.end('Not found'); return;
        }
        res.writeHead(200, {
          'Content-Type': mime[path.extname(resolved)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
        });
        fs.createReadStream(resolved).pipe(res);
        return;
      }
      if (url.pathname.startsWith('/management-api/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string' && !['host', 'origin'].includes(k.toLowerCase())) headers.set(k, v);
        }
        if (req.headers.origin === `http://127.0.0.1:${port}`) headers.set('Origin', 'https://' + ORIGIN_HOST);
        const workerRes = await runtime.mf.dispatchFetch('https://' + ORIGIN_HOST + url.pathname + url.search, {
          method: req.method,
          headers,
          ...(body && !['GET', 'HEAD'].includes(req.method) ? { body } : {}),
        });
        const outHeaders = {};
        workerRes.headers.forEach((v, k) => { outHeaders[k] = v; });
        res.writeHead(workerRes.status, outHeaders);
        res.end(Buffer.from(await workerRes.arrayBuffer()));
        return;
      }
      res.writeHead(404); res.end('Loopback local demo only');
    } catch (e) {
      res.writeHead(500); res.end('Local demo error: ' + e.message);
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log('\n=== LOCAL SYNTHETIC BROWSER DEMO (NO REAL NETWORK / NO REAL DATA) ===');
    console.log(`Mode: ${noSend ? 'NO-SEND (client & server approve blocked)' : 'ACTIVE INTERCEPTED SYNTHETIC PROVIDER'}`);
    console.log(`Open in browser: http://127.0.0.1:${port}/__local-demo-session`);
    console.log('Synthetic orders (.invalid):');
    console.log(`  - #0000DE11 (Ana Entrega · delivery)  -> intercepted ACCEPTED`);
    console.log(`  - #0000DE12 (Beatriz Recolha · pickup) -> intercepted ACCEPTED (no PDF)`);
    console.log(`  - #0000DE13 (Carla Incerto · delivery) -> intercepted AMBIGUOUS (unexpected_redirect)`);
    console.log(`  - #0000DE14 (Diana Pronta · pickup_ready) -> delay ineligible (no Avisar atraso button)`);
    console.log(`  - #0000DE15 (Filipa Recolha Auto · pickup supplier_accepted) -> archived automatic email in history + 'Preparar recolha na loja'`);
    console.log(`  - #0000DE16 (Eva Manual · manual_dashboard) -> legacy manual accepted email in history`);
    console.log(`  - #0000DE17 (Gisela Orange Money · awaiting_payment) -> unpaid read-only history with initial request email`);
    console.log(`  - #0000DE18 (Helena Seguimento · delivery courier_accepted) -> focused Enviar seguimento mode`);
    console.log(`  - #0000DE19 (Inês Incompleta · pending_checkout) -> empty history state`);
    console.log(`  - #0000DE20 (Łukasz Glyph · delivery courier_accepted) -> internal record OK, PDF preview explicit 422`);
    console.log(`  - #0000DE21 (Joana Valores · delivery courier_accepted) -> trackingPreviewEligible=false, internal record OK`);
    console.log(`  - #0000DE22 (Kátia Bloqueada · delivery courier_accepted) -> real sealed ~866KB ambiguous tracking blocker; 1st manual resend -> 302 ambiguous chain, 2nd manual resend -> accepted superseding both`);
    console.log('Key UI selectors: #openDelayEmail, #openTrackingEmail, #openEmailHistory, #customerDelayEta, #customerDelayNote, #customerDelaySubmit, #customerCarrier, #customerCode, #customerTrackingSubmit, #customerResendOpen, #customerResendSection, #customerResendRiskAck, #customerResendCarrier, #customerResendCode, #customerResendPreview, #customerReviewRiskBanner, #customerPdf, #customerAck, #customerApprove, #customerNotice, #customerBlocker, #customerBlockerSupport, #customerMessages, #customerHtmlDetails, #customerSupportDetails');
    console.log('Press Ctrl+C to stop.\n');
  });

  const shutdown = async () => {
    server.close();
    await runtime.dispose();
    fs.rmSync(bundleDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const args = process.argv.slice(2);
if (args.includes('--serve')) {
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8799;
  runServe(args.includes('--no-send'), port).catch((e) => { console.error(e); process.exitCode = 1; });
} else {
  runCheck().catch((e) => { console.error(e); process.exitCode = 1; });
}
