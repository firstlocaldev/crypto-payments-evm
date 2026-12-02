const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isEnoughAmount, remainingAmount } = require('../src/amount');

test('isEnoughAmount tolerates 1e-9 dust only', () => {
  assert.equal(isEnoughAmount(1.5, 1.5), true);
  assert.equal(isEnoughAmount(1.4999999999999, 1.5), true);
  assert.equal(isEnoughAmount(1.499999, 1.5), false);
  assert.equal(isEnoughAmount(0, 1.5), false);
});

test('remainingAmount rounds up to 6 decimals, no float tails', () => {
  assert.equal(remainingAmount(1.2, 1.28), 0.08);
  assert.equal(remainingAmount(1.4, '1.50'), 0.1);
  assert.equal(remainingAmount(1.4999999, 1.5), 0.000001);
  assert.equal(remainingAmount(1.5, 1.5), 0);
  assert.equal(remainingAmount(1.6, 1.5), 0);
  assert.equal(remainingAmount(0.333333333, 1), 0.666667);
});
