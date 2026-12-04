const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const before = JSON.parse(execFileSync('git', ['show', 'e1926c9:catalog.json'], {encoding:'utf8'}));
const after = require('../catalog.json');
test('every variant increases by exactly 20 euros and stays below unchanged base', () => {
  assert.equal(after.products.length, before.products.length);
  for (let i=0;i<before.products.length;i++) {
    const old=before.products[i], updated=after.products[i];
    assert.equal(updated.handle,old.handle);
    assert.equal(updated.variants.length,old.variants.length);
    for (let j=0;j<old.variants.length;j++) {
      const a=old.variants[j], b=updated.variants[j];
      assert.equal(b.title,a.title);
      assert.equal(Math.round(b.price_eur*100),Math.round(a.price_eur*100)+2000,`${old.handle} ${a.title}`);
      assert.equal(b.compare_eur,a.compare_eur);
      assert.ok(b.price_eur < b.compare_eur,`${old.handle} ${a.title}`);
    }
  }
});
