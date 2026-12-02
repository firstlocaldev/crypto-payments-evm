// Spec S1-S6: findStuckPayments() tells the operator what is stuck. Time is moved by writing the stored timestamps.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createEvmChain } = require('../src/chain');
const { buildNetworks } = require('../src/networks');
const { providersBy } = require('./fake-providers');
const { setup } = require('./helpers');

const MINUTE = 60e3;
const base = { ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' };
const DEEP_ENOUGH = 70; // more than any default `confirmations`
const DEFAULT_THRESHOLD_MS = 10 * MINUTE;

const ago = (ms) => new Date(Date.now() - ms);
// Plain SQL: the ORM would refresh updatedAt. Column names here are the test's own constants.
// The time is written the way the ORM stores it (UTC, "+00:00"): a raw Date would be printed in the local zone.
const asStored = (date) => date.toISOString().replace('T', ' ').replace('Z', ' +00:00');
const setColumn = (t, column, date, id) =>
  t.sequelize.query(`UPDATE crypto_payments SET "${column}" = :value${id ? ' WHERE id = :id' : ''}`, { replacements: { value: asStored(date), id } });
const makeOld = async (t, p, fields) => {
  for (const [column, value] of Object.entries(fields)) await setColumn(t, column, value, p.id);
};
const stuckOf = async (t) => (await t.payments.findStuckPayments()).map((s) => [s.id, s.kind]);

// a delivery that always fails: the payment is paid, onPaid is not done
const stuckOnPaid = async (t) => {
  const p = await t.payments.createPayment(base);
  t.pay(p, 5);
  await t.tick(p);
  assert.equal(await t.status(p), 'paid');
  return p;
};

describe('S1 onPaid not delivered', () => {
  test('listed only after the threshold; delivered ones are not listed', async () => {
    const t = await setup({ onPaid: async () => { throw new Error('shop is down'); } });
    const p = await stuckOnPaid(t);
    assert.deepEqual(await stuckOf(t), [], 'paid a moment ago: still normal');
    await makeOld(t, p, { paidAt: ago(DEFAULT_THRESHOLD_MS + MINUTE) });
    const [item] = await t.payments.findStuckPayments();
    assert.deepEqual([item.id, item.kind, item.network, item.ownerId], [p.id, 'ONPAID_UNDELIVERED', 'POLYGON', 'u1']);
    assert.ok(item.since instanceof Date);
    assert.ok(Math.abs(item.since.getTime() - (Date.now() - DEFAULT_THRESHOLD_MS - MINUTE)) < 5000);

    await t.Payment.update({ notifiedAt: new Date() }, { where: { id: p.id } }); // delivered
    assert.deepEqual(await stuckOf(t), []);
    await t.close();
  });

  test('the threshold is an option', async () => {
    const t = await setup({ onPaid: async () => { throw new Error('down'); }, stuckOnPaidAfterMs: 1000 });
    const p = await stuckOnPaid(t);
    await makeOld(t, p, { paidAt: ago(5000) });
    assert.deepEqual(await stuckOf(t), [[p.id, 'ONPAID_UNDELIVERED']]);
    await t.close();
  });

  test('a bad threshold is a config error', async () => {
    for (const bad of [0, -1, NaN, '10']) {
      await assert.rejects(setup({ stuckOnPaidAfterMs: bad }), /stuckOnPaidAfterMs/);
      await assert.rejects(setup({ stuckScanAfterMs: bad }), /stuckScanAfterMs/);
    }
  });
});

describe('S2 the scan stalled (nobody polls)', () => {
  test('a pending payment whose cursor has not moved for the threshold is listed; a poll clears it', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    assert.deepEqual(await stuckOf(t), [], 'fresh');
    await makeOld(t, p, { updatedAt: ago(DEFAULT_THRESHOLD_MS + MINUTE) });
    assert.deepEqual(await stuckOf(t), [[p.id, 'SCAN_STALLED']]);
    t.chain.mine('POLYGON', DEEP_ENOUGH);
    await t.tick(p);
    assert.deepEqual(await stuckOf(t), []);
    await t.close();
  });
});

describe('S3 the chain keeps failing', () => {
  test('failure start and reason are stored; listed after the threshold; the first good scan clears it and credits', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 5);
    t.chain.failAll = true;
    await t.tick(p);
    let row = await t.Payment.findByPk(p.id);
    assert.equal(row.scanErrorCode, 'RPC_FAILING');
    assert.match(row.scanError, /RPC timeout/);
    assert.ok(row.scanErrorAt);
    assert.equal(row.status, 'pending');
    assert.deepEqual(await stuckOf(t), [], 'failing for a moment is not stuck');

    const since = row.scanErrorAt.getTime();
    await t.tick(p); // fails again: the start of the failure stays
    assert.equal((await t.Payment.findByPk(p.id)).scanErrorAt.getTime(), since);

    await makeOld(t, p, { scanErrorAt: ago(DEFAULT_THRESHOLD_MS + MINUTE), updatedAt: ago(DEFAULT_THRESHOLD_MS + MINUTE) });
    const [item] = await t.payments.findStuckPayments();
    assert.equal(item.kind, 'RPC_FAILING', 'not also reported as stalled');
    assert.match(item.reason, /RPC timeout/);
    assert.equal((await t.payments.findStuckPayments()).length, 1);

    t.chain.failAll = false;
    await t.tick(p);
    row = await t.Payment.findByPk(p.id);
    assert.equal(row.status, 'paid');
    assert.deepEqual([row.scanErrorCode, row.scanError, row.scanErrorAt], [null, null, null]);
    assert.deepEqual(await stuckOf(t), []);
    await t.close();
  });
});

describe('S4 a lying RPC', () => {
  test('"not confirmed by a second RPC" is its own kind', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const real = t.chain.getTransfers;
    t.chain.getTransfers = async () => { throw Object.assign(new Error('Transfer in 0xabc not confirmed by a second RPC'), { code: 'TRANSFER_UNCONFIRMED' }); };
    t.chain.mine('POLYGON', DEEP_ENOUGH); // deep enough to be read
    await t.tick(p);
    assert.equal((await t.Payment.findByPk(p.id)).scanErrorCode, 'TRANSFER_UNCONFIRMED');
    await makeOld(t, p, { scanErrorAt: ago(DEFAULT_THRESHOLD_MS + MINUTE) });
    const [item] = await t.payments.findStuckPayments();
    assert.equal(item.kind, 'TRANSFER_UNCONFIRMED');
    assert.match(item.reason, /not confirmed/);
    t.chain.getTransfers = real;
    await t.tick(p);
    assert.deepEqual(await stuckOf(t), []);
    await t.close();
  });
});

describe('S5 what is never listed', () => {
  test('delivered, expired and healthy payments, however old', async () => {
    const t = await setup();
    const old = { updatedAt: ago(5 * DEFAULT_THRESHOLD_MS), paidAt: ago(5 * DEFAULT_THRESHOLD_MS) };
    const paid = await t.payments.createPayment(base);
    t.pay(paid, 5);
    await t.tick(paid);
    assert.equal(t.paid.length, 1);
    const expired = await t.payments.createPayment({ ...base, amountUsdt: 6 });
    await t.Payment.update({ status: 'expired' }, { where: { id: expired.id } });
    await makeOld(t, paid, old);
    await makeOld(t, expired, old);
    const healthy = await t.payments.createPayment({ ...base, amountUsdt: 7 });
    assert.deepEqual(healthy.status, 'pending');
    assert.deepEqual(await stuckOf(t), []);
    await t.close();
  });

  test('every item is logged as payment.stuck (warn) and has the documented fields', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await makeOld(t, p, { updatedAt: ago(DEFAULT_THRESHOLD_MS + MINUTE) });
    const [item] = await t.payments.findStuckPayments();
    assert.deepEqual(Object.keys(item).sort(), ['address', 'id', 'kind', 'network', 'ownerId', 'reason', 'since', 'token']);
    const logged = t.logs.filter((l) => l.event === 'payment.stuck');
    assert.equal(logged.length, 1);
    assert.equal(logged[0].level, 'warn');
    assert.deepEqual([logged[0].fields.paymentId, logged[0].fields.kind], [p.id, 'SCAN_STALLED']);
    assert.ok(!('ownerId' in logged[0].fields) && !('address' in logged[0].fields));
    await t.close();
  });

  test('the list is capped', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const row = (await t.Payment.findByPk(p.id)).get({ plain: true });
    const CAP = 200;
    const many = Array.from({ length: CAP + 5 }, (_, i) => ({ ...row, id: undefined, address: `0x${String(i).padStart(40, '0')}` }));
    await t.Payment.bulkCreate(many);
    await setColumn(t, 'updatedAt', ago(DEFAULT_THRESHOLD_MS + MINUTE));
    assert.equal((await t.payments.findStuckPayments()).length, CAP);
    await t.close();
  });
});

describe('W5 a broken RPC is named, not "the poller is not running"', () => {
  test('2 urls, one of them stuck at block 0: RPC_LAGGING with the reason, after the threshold', async () => {
    const urls = ['https://a.test', 'https://b.test'];
    const heads = { 'https://a.test': 1000, 'https://b.test': 1000 };
    const scripted = (url) => ({ getBlockNumber: async () => heads[url], getBlock: async () => ({ number: heads[url], timestamp: 1 }), getLogs: async () => [] });
    const { createProvider } = providersBy({ [urls[0]]: scripted(urls[0]), [urls[1]]: scripted(urls[1]) });
    const rpcUrls = { POLYGON: urls };
    const chain = createEvmChain(buildNetworks({ networks: ['POLYGON'], rpcUrls }), { timeoutMs: 40, attempts: 1, retryDelayMs: 1, createProvider });
    const t = await setup({ chain, networks: ['POLYGON'], rpcUrls });
    const p = await t.payments.createPayment(base);

    heads[urls[0]] = 0; // the load balancer sends us to a dead backend
    heads[urls[1]] = 1200;
    await t.tick(p);
    await makeOld(t, p, { scanErrorAt: ago(DEFAULT_THRESHOLD_MS + MINUTE), updatedAt: ago(DEFAULT_THRESHOLD_MS + MINUTE) });
    const [item, ...rest] = await t.payments.findStuckPayments();
    assert.equal(rest.length, 0);
    assert.deepEqual([item.id, item.kind], [p.id, 'RPC_LAGGING']);
    assert.match(item.reason, /lag/i);
    assert.ok(!item.reason.includes('a.test'), 'no url in the reason');
    assert.ok(t.logs.some((l) => l.event === 'poll.failed'));

    heads[urls[0]] = 1199; // the backend recovered
    await t.tick(p);
    assert.deepEqual(await stuckOf(t), []);
    await t.close();
  });
});
