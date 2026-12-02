// Holes found by the independent review. Each test checks the CORRECT behaviour (see spec: H1-H9).
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { setup, XPUB, ethers } = require('./helpers');

const HOUR = 3600 * 1000;
const base = { ownerId: 'u1', network: 'POLYGON', token: 'USDT', amountUsdt: 5 };

async function rejects(promise, status, code) {
  await assert.rejects(promise, (e) => e.name === 'PaymentError' && e.status === status && e.code === code);
}

// the first address the module will hand out (index 1): lets a test fund it BEFORE the payment exists
const firstAddress = () => ethers.HDNodeWallet.fromExtendedKey(XPUB).derivePath('0/1').address;
const prefund = (t, amount) => t.chain.addTransfer({ network: 'POLYGON', token: 'USDT', address: firstAddress(), amount });

describe('H1 start block', () => {
  test('money that was on the address before the payment is not a payment', async () => {
    const t = await setup();
    prefund(t, 5); // pre-funded address (old service, restored DB, leftover)
    const p = await t.payments.createPayment(base);
    await t.tick(p); await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.equal(t.paid.length, 0);
    t.pay(p, 5); // the customer really sends 5
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal(Number((await t.Payment.findByPk(p.id)).paidAmountUsdt), 5);
    await t.close();
  });

  test('underpay on a pre-funded address counts only the growth', async () => {
    const t = await setup();
    prefund(t, 3);
    const p = await t.payments.createPayment(base);
    t.pay(p, 1); await t.tick(p);
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.seenAmountUsdt, 1);
    assert.equal(s.remainingUsdt, 4);
    await t.close();
  });

  test('no answer from the chain at creation -> 503, no row, the address number is not burnt', async () => {
    const t = await setup();
    t.chain.failAll = true;
    await rejects(t.payments.createPayment(base), 503, 'CHAIN_UNAVAILABLE');
    assert.equal(await t.Payment.count(), 0);
    t.chain.failAll = false;
    const p = await t.payments.createPayment(base);
    assert.equal((await t.payments.models.WalletIndex.findByPk('EVM')).nextIndex, 2);
    assert.ok(p.address);
    await t.close();
  });
});

describe('H2 repeated request', () => {
  test('a partly paid payment is not returned for another amount', async () => {
    const t = await setup({ maxPendingPerOwner: 10 });
    const cheap = await t.payments.createPayment({ ...base, meta: { orderId: 1 } });
    t.pay(cheap, 0.000001); await t.tick(cheap);
    const dear = await t.payments.createPayment({ ...base, amountUsdt: 100, meta: { orderId: 2 } });
    assert.notEqual(dear.id, cheap.id);
    assert.equal(dear.amountUsdt, 100);
    assert.equal((await t.Payment.findByPk(dear.id)).meta.orderId, 2);
    await t.close();
  });

  test('same amount but other meta -> a new payment; same meta (any key order) -> the same one', async () => {
    const t = await setup({ maxPendingPerOwner: 10 });
    const a = await t.payments.createPayment({ ...base, meta: { orderId: 1, plan: 'x' } });
    const b = await t.payments.createPayment({ ...base, meta: { orderId: 2, plan: 'x' } });
    assert.notEqual(a.id, b.id);
    const again = await t.payments.createPayment({ ...base, meta: { plan: 'x', orderId: 1 } });
    assert.equal(again.id, a.id);
    const noMeta = await t.payments.createPayment(base);
    assert.notEqual(noMeta.id, a.id);
    await t.close();
  });

  test('a partly paid payment is returned for the identical request', async () => {
    const t = await setup();
    const a = await t.payments.createPayment(base);
    t.pay(a, 1); await t.tick(a);
    assert.equal((await t.payments.createPayment(base)).id, a.id);
    await t.close();
  });
});

describe('H3 money first seen after the close time', () => {
  test('is not credited even if the payment is still pending', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - HOUR) }, { where: { id: p.id } });
    t.pay(p, 5); // arrived (or was first noticed) an hour after closing
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    assert.equal(t.paid.length, 0);
    assert.equal((await t.payments.findLatePayments()).length, 1);
    await t.close();
  });

  test('dust after the close time does not extend the window', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 60000) }, { where: { id: p.id } });
    t.pay(p, 0.000001); await t.tick(p);
    const row = await t.Payment.findByPk(p.id);
    assert.equal(row.status, 'expired');
    assert.ok(new Date(row.expiresAt).getTime() < Date.now());
    await t.close();
  });

  test('a Transfer from before the close time is credited by a pass that runs after it', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 5, { at: Date.now() - 5000 });
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal((await t.Transfer.findAll({ where: { late: false } })).length, 1);
    await t.close();
  });
});

describe('H4 onPaid exactly once', () => {
  test('a stale redeliver list does not call onPaid twice', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const calls = {};
    const t = await setup({
      onPaid: async (pay) => {
        calls[pay.id] = (calls[pay.id] || 0) + 1;
        if (pay.meta.first && calls[pay.id] === 1) await gate;
      },
    });
    const a = await t.payments.createPayment({ ...base, ownerId: 'a', amountUsdt: 1, meta: { first: true } });
    const b = await t.payments.createPayment({ ...base, ownerId: 'b', amountUsdt: 2, meta: {} });
    await t.Payment.update({ status: 'paid', paidAt: new Date(), paidAmountUsdt: 1 }, { where: { id: [a.id, b.id] } });
    const first = t.payments.redeliverPaid(); // blocks on A
    await new Promise((r) => setTimeout(r, 50));
    await t.payments.redeliverPaid(); // skips A (claimed), delivers B
    release(); await first; // the first loop reaches B with a stale list
    assert.equal(calls[b.id], 1);
    assert.equal(calls[a.id], 1);
    await t.close();
  });

  test('many parallel redeliver calls -> one onPaid per payment', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ status: 'paid', paidAt: new Date(), paidAmountUsdt: 5 }, { where: { id: p.id } });
    await Promise.all(Array.from({ length: 8 }, () => t.payments.redeliverPaid()));
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('a hanging onPaid is given up after the timeout and retried later', async () => {
    let hang = true;
    const t = await setup({ onPaidTimeoutMs: 50, onPaid: async () => { if (hang) await new Promise(() => {}); } });
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ status: 'paid', paidAt: new Date(), paidAmountUsdt: 5 }, { where: { id: p.id } });
    await t.payments.redeliverPaid();
    assert.ok(t.errors.some((e) => e.includes('timed out')));
    assert.equal((await t.Payment.findByPk(p.id)).notifiedAt, null);
    hang = false;
    await t.payments.redeliverPaid();
    assert.ok((await t.Payment.findByPk(p.id)).notifiedAt);
    await t.close();
  });
});

describe('H5 smaller holes', () => {
  test('meta that cannot be serialised -> INVALID_META', async () => {
    const t = await setup();
    const loop = {}; loop.self = loop;
    for (const meta of [{ x: 1n }, loop, { toJSON() { throw new Error('boom'); } }, { toJSON() {} }]) {
      await rejects(t.payments.createPayment({ ...base, meta }), 400, 'INVALID_META');
    }
    assert.equal(await t.Payment.count(), 0);
    await t.close();
  });

  test('markPaid refuses an expired payment unless allowExpired is given', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ status: 'expired' }, { where: { id: p.id } });
    await rejects(t.payments.markPaid(p.id, { receivedAmount: 5 }), 409, 'PAYMENT_EXPIRED');
    assert.equal(t.paid.length, 0);
    await t.payments.markPaid(p.id, { receivedAmount: 5, allowExpired: true });
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('polling passes never run in parallel (confirmation counters are not shared)', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 5);
    let active = 0; let maxActive = 0;
    const original = t.chain.getTransfers.bind(t.chain);
    t.chain.getTransfers = async (args) => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      try { return await original(args); } finally { active--; }
    };
    await Promise.all([t.tick(p), t.tick(p), t.tick(p)]);
    assert.equal(maxActive, 1);
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('a tiny shortfall is kept exactly: not rounded to "nothing missing"', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ...base, network: 'BSC', amountUsdt: 1.5 });
    t.pay(p, 1.4999996); await t.tick(p);
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.status, 'pending');
    assert.equal(s.seenAmountUsdt, 1.4999996);
    assert.ok(s.remainingUsdt > 0);
    await t.close();
  });
});
