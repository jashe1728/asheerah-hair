'use strict';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;
function upstreamTimeoutMs(env, key = 'UPSTREAM_TIMEOUT_MS', fallback = DEFAULT_UPSTREAM_TIMEOUT_MS) {
  const n = Number(env && env[key]);
  return Number.isFinite(n) && n >= 1 && n <= 30_000 ? Math.floor(n) : fallback;
}
async function withDeadline(operation, timeoutMs, timeoutDiagnostic) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Upstream operation timed out');
      err.diagnostic = timeoutDiagnostic;
      reject(err);
      controller.abort();
    }, timeoutMs);
  });
  try {
    // The race also bounds adapters/storage that do not implement AbortSignal.
    return await Promise.race([Promise.resolve().then(() => operation(controller.signal)), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
module.exports = { DEFAULT_UPSTREAM_TIMEOUT_MS, upstreamTimeoutMs, withDeadline };
