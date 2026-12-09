'use strict';
// Offline workerd runtime regression for providerFor under production compatibility settings
// (compatibility_date = "2025-06-01", compatibility_flags = ["nodejs_compat"]).
// All outbound fetches are intercepted in memory via Miniflare outboundService: zero external network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function loadMiniflare() {
  const candidates = [];
  if (process.env.MINIFLARE_MODULE) candidates.push(process.env.MINIFLARE_MODULE);
  const searchPaths = [
    __dirname,
    path.resolve(__dirname, '..'),
    path.resolve(__dirname, '../backend'),
    path.resolve(__dirname, '../tmp/worker-tools'),
  ];
  for (const pkg of ['miniflare', 'wrangler']) {
    try {
      const resolved = require.resolve(pkg, { paths: searchPaths });
      if (pkg === 'miniflare') candidates.push(resolved);
      else candidates.push(require.resolve('miniflare', { paths: [path.dirname(resolved)] }));
    } catch {}
  }
  for (const target of candidates) {
    try {
      const mod = require(target);
      if (typeof mod?.Miniflare === 'function') return mod.Miniflare;
    } catch {}
  }
  throw new Error(
    'Unable to resolve miniflare for workerd runtime regression. Set MINIFLARE_MODULE or install wrangler into tmp/worker-tools (npm install --prefix tmp/worker-tools --no-save --ignore-scripts --no-audit --no-fund wrangler).'
  );
}

function readProductionCompat() {
  const toml = fs.readFileSync(path.resolve(__dirname, '../backend/wrangler.toml'), 'utf8');
  const dateMatch = toml.match(/^\s*compatibility_date\s*=\s*"([^"]+)"/m);
  const flagsMatch = toml.match(/^\s*compatibility_flags\s*=\s*\[([^\]]*)\]/m);
  assert.ok(dateMatch, 'compatibility_date missing from backend/wrangler.toml');
  assert.ok(flagsMatch, 'compatibility_flags missing from backend/wrangler.toml');
  const flags = [...flagsMatch[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  assert.equal(dateMatch[1], '2025-06-01', 'Production compatibility_date must remain 2025-06-01');
  assert.deepEqual(flags, ['nodejs_compat'], 'Production compatibility_flags must remain ["nodejs_compat"]');
  return { compatibilityDate: dateMatch[1], compatibilityFlags: flags };
}

function extractProviderFor() {
  const source = fs.readFileSync(path.resolve(__dirname, '../backend/dashboard-customer-service.cjs'), 'utf8');
  const start = source.indexOf('function providerFor(');
  const end = source.indexOf('\nfunction service(');
  assert.ok(start >= 0 && end > start, 'Could not locate providerFor in backend/dashboard-customer-service.cjs');
  const headerDefs = [];
  const reasonConst = source.match(/const PROVIDER_REASONS\s*=\s*Object\.freeze\([\s\S]*?\);/);
  if (reasonConst) headerDefs.push(reasonConst[0]);
  return headerDefs.join('\n') + '\n' + source.slice(start, end);
}

async function main() {
  const Miniflare = loadMiniflare();
  const { compatibilityDate, compatibilityFlags } = readProductionCompat();
  const providerSource = extractProviderFor();

  const workerScript = `
import resend from './resend-request.cjs';
${providerSource}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const mode = url.searchParams.get('mode') || 'ok';
    const timeoutMs = Number(url.searchParams.get('timeoutMs') || 20000);
    const env = { RESEND_API_KEY: 'synthetic-key-never-live' };
    const payload = JSON.stringify({ from: 'test@example.invalid', to: ['client@example.invalid'], subject: 'Synthetic ' + mode });
    const idempotencyKey = 'dashboard-customer/synthetic-' + mode;
    if (mode === 'shared-default') {
      const response = await resend.postEmail(env, { payload, idempotencyKey });
      return Response.json({ mode, result: await response.json() });
    }
    const result = await providerFor(env, (...args) => fetch(...args), timeoutMs)({ payload, idempotencyKey });
    return Response.json({ mode, result });
  }
};
`;

  const calls = [];
  const tmpBase = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(tmpBase, { recursive: true });
  const rootPath = fs.mkdtempSync(path.join(tmpBase, 'workerd-provider-repro-'));
  let activeMode = 'ok';
  const mf = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'provider-workerd-regression',
          compatibilityDate,
          compatibilityFlags,
          manifest: {
            mainModule: 'worker.mjs',
            modules: {
              'worker.mjs': { type: 'esm', contents: workerScript },
              'resend-request.cjs': { type: 'cjs', contents: fs.readFileSync(path.resolve(__dirname, '../backend/resend-request.cjs'), 'utf8') },
            },
          },
        },
        dev: {
          rootPath,
          unsafeRegisterWorker: false,
          outboundService: {
            type: 'fetcher',
            handler: async (request) => {
              const body = await request.text();
              calls.push({
                url: request.url,
                method: request.method,
                auth: request.headers.get('authorization'),
                idem: request.headers.get('idempotency-key'),
                body,
              });
              if (activeMode === 'ok' || activeMode === 'shared-default') {
                return new Response(JSON.stringify({ id: 'synthetic-provider-id' }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                });
              }
              if (/^redirect-\d{3}$/.test(activeMode)) {
                const status = Number(activeMode.split('-')[1]);
                return new Response(null, {
                  status,
                  headers: { Location: 'https://redirect-target.invalid/leak' },
                });
              }
              if (activeMode === 'rejected-422') {
                return new Response(JSON.stringify({ message: 'validation error' }), { status: 422 });
              }
              if (activeMode === 'rate-429') {
                return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
              }
              if (activeMode === 'server-500') {
                return new Response('upstream error', { status: 500 });
              }
              if (activeMode === 'invalid-json') {
                return new Response('not-json', { status: 200 });
              }
              if (activeMode === 'invalid-id') {
                return new Response(JSON.stringify({ id: '' }), { status: 200 });
              }
              if (activeMode === 'oversized') {
                return new Response('x'.repeat(5000), { status: 200 });
              }
              if (activeMode === 'timeout') {
                return new Response(new ReadableStream({ start() {} }), { status: 200 });
              }
              throw new Error('Unexpected test mode: ' + activeMode);
            },
          },
        },
      },
    ],
  });

  try {
    const run = async (mode, timeoutMs = 20000) => {
      activeMode = mode;
      const before = calls.length;
      const r = await mf.dispatchFetch(`http://offline.test/?mode=${encodeURIComponent(mode)}&timeoutMs=${timeoutMs}`);
      assert.equal(r.status, 200);
      const data = await r.json();
      return { result: data.result, delta: calls.slice(before) };
    };

    // 1. Accepted send under workerd 2025-06-01 + nodejs_compat
    const ok = await run('ok');
    assert.deepEqual(ok.result, { status: 'accepted', id: 'synthetic-provider-id' });
    assert.equal(ok.delta.length, 1);
    assert.equal(ok.delta[0].url, 'https://api.resend.com/emails');
    assert.equal(ok.delta[0].auth, 'Bearer synthetic-key-never-live');
    assert.equal(ok.delta[0].idem, 'dashboard-customer/synthetic-ok');

    // The working checkout path uses this same helper's default global fetch.
    const sharedDefault = await run('shared-default');
    assert.deepEqual(sharedDefault.result, { id: 'synthetic-provider-id' });
    assert.equal(sharedDefault.delta.length, 1);
    assert.equal(sharedDefault.delta[0].url, 'https://api.resend.com/emails');
    assert.equal(sharedDefault.delta[0].auth, 'Bearer synthetic-key-never-live');
    assert.equal(sharedDefault.delta[0].idem, 'dashboard-customer/synthetic-shared-default');

    // 2. Unexpected 3xx redirects are never followed and remain ambiguous with safe reason
    for (const status of [301, 302, 303, 307, 308]) {
      const redir = await run('redirect-' + status);
      assert.equal(redir.delta.length, 1, `redirect ${status} must never be followed`);
      assert.equal(redir.delta[0].url, 'https://api.resend.com/emails');
      assert.equal(redir.result.status, 'ambiguous', `redirect ${status} must be ambiguous`);
      assert.equal(redir.result.httpStatus, status);
      assert.equal(redir.result.reason, 'unexpected_redirect');
    }

    // 3. Definite 4xx rejection
    const rej = await run('rejected-422');
    assert.equal(rej.result.status, 'rejected');
    assert.equal(rej.result.httpStatus, 422);
    assert.equal(rej.result.reason, 'provider_rejected');

    // 4. 429 retryable with bounded retryAfterMs
    const rl = await run('rate-429');
    assert.equal(rl.result.status, 'retryable');
    assert.equal(rl.result.httpStatus, 429);
    assert.equal(rl.result.reason, 'provider_rate_limited');
    assert.equal(rl.result.retryAfterMs, 120000);

    // 5. 5xx ambiguous
    const err500 = await run('server-500');
    assert.equal(err500.result.status, 'ambiguous');
    assert.equal(err500.result.httpStatus, 500);
    assert.equal(err500.result.reason, 'provider_http_error');

    // 6. Post-2xx malformed / oversized / timeout safe reasons
    assert.deepEqual((await run('invalid-json')).result, { status: 'ambiguous', reason: 'invalid_json' });
    assert.deepEqual((await run('invalid-id')).result, { status: 'ambiguous', reason: 'invalid_provider_id' });
    assert.deepEqual((await run('oversized')).result, { status: 'ambiguous', reason: 'body_too_large' });
    assert.deepEqual((await run('timeout', 40)).result, { status: 'ambiguous', reason: 'timeout' });

    console.log(
      JSON.stringify(
        {
          pass: true,
          runtime: 'workerd (Miniflare 5)',
          compatibilityDate,
          compatibilityFlags,
          externalNetworkUsed: false,
          interceptedSyntheticCalls: calls.length,
        },
        null,
        2
      )
    );
  } finally {
    await mf.dispose();
    fs.rmSync(rootPath, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
