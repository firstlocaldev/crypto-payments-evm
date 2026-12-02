// Spec W4: a pass gives back only its own lease.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createLeases } = require('../src/locks');
const { setup } = require('./helpers');

const MINUTE = 60e3;
const LEASE_MS = 5 * MINUTE;
const base = { ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' };

describe('W4 lease owner', () => {
  test('a lease that ran out and was taken by another pass is not freed by the first pass', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    let clock = Date.now();
    const leases = createLeases({ Payment: t.Payment, leaseMs: LEASE_MS, now: () => clock });

    const first = await leases.acquire(p.id, 'pending');
    assert.ok(first, 'the first pass has the payment');
    assert.equal(await leases.acquire(p.id, 'pending'), null, 'taken: nobody else gets it');

    clock += LEASE_MS + 1000; // the first pass is slow, its lease ran out
    const second = await leases.acquire(p.id, 'pending');
    assert.ok(second, 'the second pass takes it over');

    await leases.release(p.id, first); // the slow first pass finishes
    assert.notEqual((await t.Payment.findByPk(p.id)).lockedUntil, null, "the second pass's lease stays");
    assert.equal(await leases.acquire(p.id, 'pending'), null, 'still not free for a third pass');

    await leases.release(p.id, second);
    assert.equal((await t.Payment.findByPk(p.id)).lockedUntil, null, 'the owner frees its own lease');
    await t.close();
  });

  test('a pass that finishes normally frees its lease (poll, error, late check)', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.tick(p);
    assert.equal((await t.Payment.findByPk(p.id)).lockedUntil, null);
    t.chain.failAll = true;
    await t.tick(p);
    assert.equal((await t.Payment.findByPk(p.id)).lockedUntil, null);
    await t.close();
  });
});
