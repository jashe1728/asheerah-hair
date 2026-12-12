'use strict';
const { upstreamTimeoutMs, withDeadline } = require('./upstream.cjs');

// Keep this independent of the configured URL. A stale deployment variable must
// never silently send authoritative price reads back through a redirect.
const CATALOG_URL = 'https://asheerahhair.com/catalog.json';
// The current catalog is about 490 KiB. Bound the decoded stream even if a
// response has no Content-Length or is compressed in transit.
const MAX_BYTES = 2 * 1024 * 1024;

function unavailable(reason) {
  const error = new Error('Catalog unavailable');
  error.diagnostic = 'catalog_unavailable';
  error.monitorReason = reason;
  return error;
}

async function parseBody(response, signal) {
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '', size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw unavailable('invalid_response');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function validCatalog(data) {
  return data?.currency === 'EUR' && Array.isArray(data.products) && data.products.length > 0 &&
    data.products.every(p => typeof p?.handle === 'string' && p.handle.length > 0 &&
      Array.isArray(p.variants) && p.variants.length > 0 &&
      p.variants.every(v => ['number','string'].includes(typeof v?.price_eur) &&
        Number.isFinite(Number(v.price_eur)) && Number(v.price_eur) > 0));
}

async function readCatalog(env, timeout = upstreamTimeoutMs(env)) {
  if (env.CATALOG_URL !== CATALOG_URL) throw unavailable('invalid_configuration');
  try {
    return await withDeadline(async signal => {
      const response = await fetch(CATALOG_URL, {
        method: 'GET', headers: { accept: 'application/json' },
        redirect: 'manual', cache: 'no-store', signal
      });
      if (response.status !== 200 || response.redirected ||
          (response.url && response.url !== CATALOG_URL)) {
        throw unavailable('http_error');
      }
      let data;
      try { data = await parseBody(response, signal); }
      catch { throw unavailable('invalid_response'); }
      if (!validCatalog(data)) throw unavailable('invalid_catalog');
      return data;
    }, timeout, 'catalog_timeout');
  } catch (error) {
    if (error?.diagnostic === 'catalog_timeout') {
      error.monitorReason = 'timeout';
      throw error;
    }
    if (error?.diagnostic === 'catalog_unavailable') throw error;
    throw unavailable('request_failed');
  }
}

module.exports = { readCatalog };
