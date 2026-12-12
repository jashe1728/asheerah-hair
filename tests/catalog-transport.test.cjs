'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { readCatalog } = require('../backend/catalog.cjs');
const monitor = require('../backend/checkout-monitor.cjs');
const { handleRequest } = require('../backend/stripe-worker.cjs');
const url = 'https://asheerahhair.com/catalog.json';
const env = { CATALOG_URL: url };
const sample = {currency:'EUR',products:[{handle:'wig',variants:[{price_eur:10}]}]};

function intercept(t, fn) {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  global.fetch = fn;
}

test('configured production catalog goes directly to HTTPS without redirects or stored responses', async t => {
  const config = fs.readFileSync(require.resolve('../backend/wrangler.toml'), 'utf8');
  assert.equal(config.match(/^CATALOG_URL\s*=\s*"([^"]+)"/m)[1],url);
  intercept(t, async (target, options) => {
    assert.equal(target,url);
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'manual');
    assert.equal(options.cache,'no-store');
    assert.deepEqual(options.headers,{accept:'application/json'});
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json(sample);
  });
  assert.deepEqual(await readCatalog(env), sample);
});

test('stale or unexpected catalog settings stop before any outgoing call', async t => {
  let calls = 0;
  intercept(t, async () => { calls++; });
  for (const target of [undefined, '', url.replace('https:', 'http:'), url+'?v=old',
    'https://jashe1728.github.io/asheerah-hair/catalog.json', 'https://example.invalid/catalog.json']) {
    await assert.rejects(readCatalog({CATALOG_URL:target}), {monitorReason:'invalid_configuration'});
  }
  assert.equal(calls,0);
});

test('catalog rejects redirects, partial responses and failures without trying another source', async t => {
  let calls = 0, status;
  intercept(t, async () => {
    calls++;
    return Response.json(sample,{status,headers:{location:url}});
  });
  const statuses = [206,301,302,303,307,308,404,503];
  for (status of statuses) await assert.rejects(readCatalog(env), {monitorReason:'http_error'});
  assert.equal(calls,statuses.length);
});

test('invalid catalog bodies degrade the monitor and are unavailable to pricing', async t => {
  let reply;
  intercept(t, async () => reply());
  for (const [body,reason] of [['{','invalid_response'],['null','invalid_catalog'],
    [JSON.stringify({...sample,currency:'USD'}),'invalid_catalog'],
    [JSON.stringify({currency:'EUR',products:[null]}),'invalid_catalog']]) {
    reply = () => new Response(body);
    await assert.rejects(readCatalog(env), {diagnostic:'catalog_unavailable',monitorReason:reason});
    assert.equal((await monitor.run(env)).checks.catalog.reason,reason);
  }
});

test('monitor and pricing deadlines cover stalled catalog bodies and abort the request', async t => {
  const signals=[];
  intercept(t, async (_,options) => {
    signals.push(options.signal);
    return new Response(new ReadableStream({start(){}}));
  });
  await assert.rejects(readCatalog({...env,UPSTREAM_TIMEOUT_MS:20}), {diagnostic:'catalog_timeout'});
  const report=await monitor.run({...env,CHECKOUT_MONITOR_TIMEOUT_MS:20});
  assert.equal(report.checks.catalog.reason,'timeout');
  assert.equal(signals.length,2);
  assert.ok(signals.every(signal=>signal.aborted));
});

test('oversized streams are cancelled before EOF even with a misleading length', async t => {
  let cancelled = false;
  const chunk = new Uint8Array(256 * 1024).fill(32);
  intercept(t, async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { cancelled = true; }
  }), {headers:{'content-length':'100'}}));
  await assert.rejects(readCatalog(env,500), {monitorReason:'invalid_response'});
  assert.equal(cancelled,true);
});

test('a multibyte product name survives a chunk boundary', async t => {
  const data = {...sample, name:'Cabelo ondulado – pérola'};
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const split = bytes.indexOf(0xe2) + 1;
  intercept(t,async()=>new Response(new ReadableStream({
    start(c) { c.enqueue(bytes.slice(0,split)); c.enqueue(bytes.slice(split)); c.close(); }
  })));
  assert.deepEqual(await readCatalog(env),data);
});

test('checkout cannot start an order or contact a provider after a catalog redirect', async t => {
  const calls=[];
  intercept(t,async target=>{calls.push(target);return Response.redirect(url,307);});
  const origin='https://shop.invalid';
  const request=new Request(origin+'/create-checkout-session',{method:'POST',headers:{Origin:origin},body:'{}'});
  const result=await handleRequest(request,{...env,SITE_ORIGIN:origin,SITE_BASE_URL:origin,
    STRIPE_MODE:'test',STRIPE_SECRET_KEY:'sk_test_fixture',STRIPE_WEBHOOK_SECRET:'fixture',
    WORKER_GAS_SECRET:'fixture',GAS_WEBHOOK_URL:'https://ledger.invalid',CHECKOUT_DIAGNOSTIC:'1'});
  assert.equal(result.status,502);
  const message=await result.json();
  assert.equal(message.stage,'catalog');
  assert.equal(message.reason,'catalog_unavailable');
  assert.deepEqual(calls,[url]);
});
