// Spec M1-M5: several module instances (own connections) on one database. M1, M2, M4 need Postgres.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { setup, setupCluster } = require('./helpers');
const { isPostgres } = require('./db');

const pgOnly = { skip: !isPostgres && 'Postgres only (needs several connections)' };
const NODES = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = (promises) => Promise.allSettled(promises);

describe('M1 the address counter is atomic across instances', () => {
  test('3 instances create 30 payments in parallel: 30 different addresses, the counter ends at 31', pgOnly, async () => {
    const t = await setupCluster(NODES, { maxPendingPerOwner: 100, maxNewPerDay: 100 });
    const jobs = [];
    for (let i = 0; i < 30; i++) jobs.push(t.nodes[i % NODES].payments.createPayment({ ownerId: `u${i}`, amountUsdt: 5, network: 'POLYGON', token: 'USDT' }));
    const made = await Promise.all(jobs);
    assert.equal(new Set(made.map((p) => p.address)).size, 30);
    assert.equal((await t.payments.models.WalletIndex.findByPk('EVM')).nextIndex, 31);
    await t.close();
  });
});

describe('M2 per-owner limits hold across instances', () => {
  test('6 parallel creates with different amounts for one owner: at most maxPendingPerOwner rows', pgOnly, async () => {
    const t = await setupCluster(NODES);
    for (let round = 0; round < 3; round++) {
      const owner = `owner-${round}`;
      const results = await settled([1, 2, 3, 4, 5, 6].map((amount, i) => t.nodes[i % NODES].payments.createPayment({ ownerId: owner, amountUsdt: amount, network: 'POLYGON', token: 'USDT' })));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3, `round ${round}`);
      assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'TOO_MANY_PENDING'));
      assert.equal(await t.Payment.count({ where: { ownerId: owner } }), 3);
    }
    await t.close();
  });

  test('the same request in parallel from all instances: one row, one address', pgOnly, async () => {
    const t = await setupCluster(NODES);
    const made = await Promise.all(Array.from({ length: 9 }, (_, i) => t.nodes[i % NODES].payments.createPayment({ ownerId: 'same', amountUsdt: 5, network: 'POLYGON', token: 'USDT' })));
    assert.equal(new Set(made.map((p) => p.id)).size, 1);
    assert.equal(await t.Payment.count({ where: { ownerId: 'same' } }), 1);
    await t.close();
  });
});

describe('M3 a payment is taken with a lease', () => {
  test('a payment held by another instance is skipped; a dead lease is taken over and released after', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' });
    t.pay(p, 5);

    await t.Payment.update({ lockedUntil: new Date(Date.now() + 60_000) }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal(await t.status(p), 'pending', 'held by someone else: not touched');
    assert.equal(await t.Transfer.count(), 0);

    await t.Payment.update({ lockedUntil: new Date(Date.now() - 1000) }, { where: { id: p.id } }); // the holder died
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal((await t.Payment.findByPk(p.id)).lockedUntil, null, 'released');
    await t.close();
  });

  test('the lease is released after a failed check too', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' });
    t.chain.failAll = true;
    await t.tick(p);
    assert.equal((await t.Payment.findByPk(p.id)).lockedUntil, null);
    t.chain.failAll = false;
    await t.close();
  });

  test('findLatePayments leaves a leased expired payment alone', async () => {
    const t = await setup({ paymentWindowMs: 1, graceMs: 1 });
    const p = await t.payments.createPayment({ ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' });
    await sleep(20);
    t.chain.mine('POLYGON', 80);
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    t.pay(p, 5, { at: Date.now() + 5000 });
    await t.Payment.update({ lockedUntil: new Date(Date.now() + 60_000) }, { where: { id: p.id } });
    assert.deepEqual(await t.payments.findLatePayments(), []);
    await t.Payment.update({ lockedUntil: null }, { where: { id: p.id } });
    assert.equal((await t.payments.findLatePayments()).length, 1);
    await t.close();
  });
});

describe('M4 parallel polling on one database', () => {
  test('3 instances, 6 payments, several rounds: every Transfer once, every payment paid once, onPaid once', pgOnly, async () => {
    const t = await setupCluster(NODES, { maxPendingPerOwner: 100, maxNewPerDay: 100 });
    // reading is slow, so the instances really overlap; one address is never read by two at once
    const inFlight = new Set();
    let overlaps = 0;
    const original = t.chain.getTransfers;
    t.chain.getTransfers = async (args) => {
      if (inFlight.has(args.address)) overlaps++;
      inFlight.add(args.address);
      try {
        await sleep(15);
        return await original(args);
      } finally {
        inFlight.delete(args.address);
      }
    };
    const made = [];
    for (let i = 0; i < 6; i++) made.push(await t.nodes[i % NODES].payments.createPayment({ ownerId: `u${i}`, amountUsdt: 5, network: 'POLYGON', token: 'USDT' }));
    for (const p of made) t.pay(p, 5);

    for (let round = 0; round < 4; round++) await Promise.all(t.nodes.map((n) => n.payments.pollPending()));

    assert.equal(overlaps, 0, 'two instances read one payment at the same time');
    assert.equal(await t.Transfer.count(), 6);
    assert.equal(await t.Payment.count({ where: { status: 'paid' } }), 6);
    assert.equal(t.paid.length, 6);
    assert.equal(new Set(t.paid.map((p) => p.id)).size, 6);
    assert.deepEqual(t.nodes.flatMap((n) => n.errors), []);
    await t.close();
  });
});

describe('M5 a payment finished by another instance is skipped', () => {
  test('status changed between the list and the lease -> the cursor is not touched', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' });
    t.pay(p, 5);
    const findAll = t.Payment.findAll.bind(t.Payment);
    t.Payment.findAll = async (...args) => {
      const rows = await findAll(...args);
      await t.Payment.update({ status: 'paid', paidAt: new Date(), notifiedAt: new Date() }, { where: { id: p.id } }); // someone else was faster
      return rows;
    };
    let reads = 0;
    const original = t.chain.getTransfers;
    t.chain.getTransfers = async (args) => { reads++; return original(args); };
    await t.tick(p);
    t.Payment.findAll = findAll;
    assert.equal(reads, 0);
    assert.equal(t.paid.length, 0);
    await t.close();
  });
});
