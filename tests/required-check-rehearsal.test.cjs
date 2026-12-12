const test = require('node:test');
const assert = require('node:assert/strict');

test('Temporary check for branch protection, close without merging', () => {
  assert.fail('Expected failure for the required check rehearsal');
});
