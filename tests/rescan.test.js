// Spec W1 (rescan depth) and W3 (rescanPayment): a hidden Transfer is found again. The blockchain is the fake one from helpers.js.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');

const base = { ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' };
const DEFAULT_RESCAN_DEPTH = 128;
const FAR = 600; // more blocks than the default rescan depth

// The chain reader answers "no logs" while `hidden.on` (a stale RPC); the cursor happily moves on.
function hideTransfers(t) {
  const hidden = { on: true, ranges: [] };
  const real = t.chain.getTransfers.bind(t.chain);
  t.chain.getTransfers = async (args) => {
    hidden.ranges.push([args.fromBlock, args.toBlock]);
    return hidden.on ? [] : real(args);
  };
  return hidden;
}

// A payment whose Transfer was hidden once and whose cursor then went far past it.
async function lostMoney(options = {}) {
  const t = await setup(options);
  const p = await t.payments.createPayment(base);
  const hidden = hideTransfers(t);
  t.pay(p, 5);
  await t.tick(p);
  t.chain.mine('POLYGON', FAR);
  await t.tick(p);
  assert.equal(await t.status(p), 'pending', 'hidden: nothing counted');
  return { t, p, hidden };
}

describe('W1 the last blocks below the cursor are read again', () => {
  test('a Transfer hidden by a stale answer is found by the next pass', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const hidden = hideTransfers(t);
    t.pay(p, 5);
    await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.ok((await t.Payment.findByPk(p.id)).scannedBlock > (await t.Payment.findByPk(p.id)).startBlock, 'the cursor moved over the hidden Transfer');
    hidden.on = false;
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal(t.paid.length, 1);
    assert.equal(await t.Transfer.count(), 1);
    await t.close();
  });

  test('the window is rescanDepthBlocks: before the cursor-depth it is not read again by a normal pass', async () => {
    const { t, p, hidden } = await lostMoney();
    hidden.on = false;
    hidden.ranges.length = 0;
    await t.tick(p);
    assert.equal(await t.status(p), 'pending', 'out of the window');
    const cursor = (await t.Payment.findByPk(p.id)).scannedBlock;
    assert.ok(hidden.ranges.length > 0, 'the window is read every pass');
    assert.equal(hidden.ranges[0][0], cursor + 1 - DEFAULT_RESCAN_DEPTH, 'starts exactly depth blocks below the cursor');
    await t.close();
  });

  test('a deeper window is an option', async () => {
    const t = await setup({ rescanDepthBlocks: 1000 });
    const p = await t.payments.createPayment(base);
    const hidden = hideTransfers(t);
    t.pay(p, 5);
    await t.tick(p);
    t.chain.mine('POLYGON', FAR);
    await t.tick(p);
    hidden.on = false;
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('never before startBlock, and the cursor never moves back', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const { startBlock } = await t.Payment.findByPk(p.id);
    const hidden = hideTransfers(t);
    t.chain.mine('POLYGON', 100);
    await t.tick(p);
    const cursor = (await t.Payment.findByPk(p.id)).scannedBlock;
    await t.tick(p);
    await t.tick(p);
    assert.ok(hidden.ranges.every(([from]) => from >= startBlock), 'nothing below startBlock is read');
    assert.equal((await t.Payment.findByPk(p.id)).scannedBlock, cursor, 'the cursor stays when nothing new is safe');
    await t.close();
  });

  test('the window must be a positive number', async () => {
    for (const bad of [0, -1, NaN, '128']) await assert.rejects(setup({ rescanDepthBlocks: bad }), /rescanDepthBlocks/);
  });
});

describe('W3 rescanPayment: read it again by hand', () => {
  test('a pending payment with a lost Transfer is credited by the normal rules', async () => {
    const { t, p, hidden } = await lostMoney();
    hidden.on = false;
    const result = await t.payments.rescanPayment(p.id);
    assert.equal(result.status, 'paid');
    assert.equal(result.countedUsdt, 5);
    assert.equal(t.paid.length, 1);
    assert.equal(await t.Transfer.count(), 1);
    await t.payments.rescanPayment(p.id).then(() => assert.fail('paid'), (err) => assert.equal(err.code, 'ALREADY_PAID'));
    await t.close();
  });

  test('fromBlock narrows the start; below startBlock it is raised to startBlock; the cursor is never moved forward', async () => {
    const { t, p, hidden } = await lostMoney();
    const { startBlock, scannedBlock } = await t.Payment.findByPk(p.id);
    hidden.on = false;
    hidden.ranges.length = 0;
    const result = await t.payments.rescanPayment(p.id, { fromBlock: startBlock + FAR });
    assert.equal(result.fromBlock, startBlock + FAR);
    assert.equal(result.status, 'pending', 'the lost Transfer is below fromBlock');
    assert.equal(hidden.ranges[0][0], startBlock + FAR);

    hidden.ranges.length = 0;
    const low = await t.payments.rescanPayment(p.id, { fromBlock: 1 });
    assert.equal(low.fromBlock, startBlock);
    assert.equal(hidden.ranges[0][0], startBlock);
    assert.equal(low.status, 'paid');
    assert.ok((await t.Payment.findByPk(p.id)).scannedBlock >= scannedBlock);
    await t.close();
  });

  test('an expired payment is never credited by a rescan: the Transfer is saved, findLatePayments lists it, onPaid is not called', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const hidden = hideTransfers(t);
    t.pay(p, 5, { at: Date.now() - 5000 }); // in time
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.chain.mine('POLYGON', 80);
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    t.chain.mine('POLYGON', FAR);
    assert.deepEqual(await t.payments.findLatePayments(), []);
    hidden.on = false;
    assert.deepEqual(await t.payments.findLatePayments(), [], 'out of the window: still lost');

    const result = await t.payments.rescanPayment(p.id);
    assert.equal(result.status, 'expired');
    assert.equal(result.allUsdt, 5);
    assert.equal(await t.Transfer.count(), 1);
    assert.equal(t.paid.length, 0);
    assert.equal(await t.status(p), 'expired');
    const late = await t.payments.findLatePayments();
    assert.deepEqual(late.map((l) => [l.id, l.balance]), [[p.id, 5]]);
    await t.close();
  });

  test('bad input: unknown id, not an id, bad fromBlock, a payment held by another process', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const code = (promise) => promise.then(() => null, (err) => [err.status, err.code]);
    assert.deepEqual(await code(t.payments.rescanPayment('11111111-1111-4111-8111-111111111111')), [404, 'NOT_FOUND']);
    assert.deepEqual(await code(t.payments.rescanPayment("' OR 1=1 --")), [404, 'NOT_FOUND']);
    assert.deepEqual(await code(t.payments.rescanPayment(undefined)), [404, 'NOT_FOUND']);
    for (const bad of [1.5, '100', NaN, Infinity, null, {}, [1]]) {
      assert.deepEqual(await code(t.payments.rescanPayment(p.id, { fromBlock: bad })), [400, 'INVALID_BLOCK'], String(bad));
    }
    await t.Payment.update({ lockedUntil: new Date(Date.now() + 60_000) }, { where: { id: p.id } });
    assert.deepEqual(await code(t.payments.rescanPayment(p.id)), [409, 'PAYMENT_BUSY']);
    await t.close();
  });

  test('a rescan that the chain cannot answer leaves the cursor and says so', async () => {
    const { t, p } = await lostMoney();
    const before = await t.Payment.findByPk(p.id);
    t.chain.failAll = true;
    await assert.rejects(t.payments.rescanPayment(p.id), /RPC/);
    assert.equal((await t.Payment.findByPk(p.id)).lockedUntil, null, 'the lease is given back');
    t.chain.failAll = false;
    assert.ok((await t.Payment.findByPk(p.id)).scannedBlock >= before.startBlock);
    await t.close();
  });
});
