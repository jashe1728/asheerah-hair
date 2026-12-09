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

function syntheticFixtures() {
  const mk = (id, { name, email, fulfillmentMethod, fulfillmentAddress, stage }) => {
    const order = {
      version: 1,
      id,
      createdAt: '2026-12-01T10:00:00Z',
      language: 'pt',
      method: 'stripe',
      status: 'paid',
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
    };
    const op = { version: 0, stage, tracking: '', notes: 'SYNTHETIC LOCAL DEMO ONLY', events: [] };
    return { order, op };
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
  for (const { order, op } of syntheticFixtures()) {
    await bucket.put('business-orders/' + order.id + '.json', JSON.stringify(order));
    await bucket.put('business-operations/' + order.id + '.json', JSON.stringify(op));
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
    } finally {
      await active.dispose();
    }

    // 2. No-send mode: preview works, server rejects approve with 409, zero outbound calls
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
    console.log('Key UI selectors: #openDelayEmail, #customerDelayEta, #customerDelayNote, #customerDelaySubmit, #customerAck, #customerApprove, #customerNotice, #customerBlocker, #customerSupportDetails');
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
