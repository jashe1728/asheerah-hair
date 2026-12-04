const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('mobile purchase bar renders both selected variant prices using shared accessible pricing', () => {
  const source = fs.readFileSync('assets/js/app.js', 'utf8');
  const bar = source.slice(source.indexOf('<div class="mobile-purchase-bar">'), source.indexOf('${productReviewsHTML(p)}'));
  assert.match(bar, /priceHTML\(price,\s*was,\s*cur\)/);
  assert.match(bar, /pricing\.found/);
  assert.match(bar, /combo_unavailable/);
});
