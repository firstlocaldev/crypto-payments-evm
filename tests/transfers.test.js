// Crediting by Transfer events (spec T1-T11, U3-U4). The blockchain is the fake one from helpers.js.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Sequelize } = require('sequelize');
const { createCryptoPayments } = require('../src');
const { setup, XPUB } = require('./helpers');

const HOUR = 3600e3;
const base = { ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' };
const POLYGON_DEPTH = 64; // default `confirmations` of POLYGON

const transferRows = (t, where = {}) => t.Transfer.findAll({ where, order: [['blockNumber', 'ASC']] });
const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

describe('T3 every Transfer is counted once', () => {
  test('repeated and parallel polls', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 2);
    for (let i = 0; i < 3; i++) await t.tick(p);
    await Promise.all([t.tick(p), t.tick(p), t.tick(p)]);
    assert.equal((await transferRows(t)).length, 1);
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.seenAmountUsdt, 2);
    assert.equal(s.remainingUsdt, 3);
    await t.close();
  });

  test('cursor rewound (lost update, restored backup) -> the same logs are read again, still counted once', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 2); await t.tick(p);
    const row = await t.Payment.findByPk(p.id);
    await t.Payment.update({ scannedBlock: row.startBlock - 1 }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal((await transferRows(t)).length, 1);
    assert.equal((await t.payments.getStatus(p.id, 'u1')).seenAmountUsdt, 2);
    await t.close();
  });

  test('a second module instance on the same database does not double count either', async () => {
    const t = await setup();
    const other = createCryptoPayments({ sequelize: t.sequelize, xpub: XPUB, chain: t.chain, onPaid: async () => {}, logger: { error() {} } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 2); await t.tick(p);
    await t.Payment.update({ scannedBlock: (await t.Payment.findByPk(p.id)).startBlock - 1 }, { where: { id: p.id } });
    await other.pollPending({ ids: [p.id] });
    await t.tick(p);
    assert.equal((await transferRows(t)).length, 1);
    assert.equal((await t.payments.getStatus(p.id, 'u1')).seenAmountUsdt, 2);
    await t.close();
  });

  test('the database itself refuses the same (network, txHash, logIndex) twice', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 2); await t.tick(p);
    const [row] = await transferRows(t);
    const copy = { ...row.get(), id: undefined };
    await assert.rejects(t.Transfer.create(copy));
    await t.close();
  });

  test('the same transfer replayed to a second payment is not credited twice', async () => {
    const t = await setup();
    const a = await t.payments.createPayment({ ...base, ownerId: 'a', amountUsdt: 1 });
    const b = await t.payments.createPayment({ ...base, ownerId: 'b', amountUsdt: 1 });
    const log = t.pay(a, 1);
    t.chain.logs.push({ ...log, address: b.address.toLowerCase() }); // same txHash+logIndex, other recipient
    await t.tick([a, b]);
    assert.equal(await t.status(a), 'paid');
    assert.equal(await t.status(b), 'pending');
    await t.close();
  });
});

describe('T1/T5 which Transfers count', () => {
  test('a Transfer before the payment was created is not counted', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    // a transfer to p's address in a block older than the payment (pre-funded address)
    t.chain.logs.push({ network: 'POLYGON', token: 'USDT', address: p.address.toLowerCase(), amount: 5, blockNumber: t.chain.heads.POLYGON - 10, blockTimeMs: Date.now(), txHash: '0xold', logIndex: 0 });
    t.chain.mine('POLYGON', 100);
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.equal((await transferRows(t, { paymentId: p.id })).length, 0);
    await t.close();
  });

  test('Transfers of a payment do not count for another payment', async () => {
    const t = await setup();
    const a = await t.payments.createPayment({ ...base, ownerId: 'a' });
    const b = await t.payments.createPayment({ ...base, ownerId: 'b' });
    t.pay(a, 5);
    await t.tick([a, b]);
    assert.equal(await t.status(a), 'paid');
    assert.equal(await t.status(b), 'pending');
    assert.equal((await t.payments.getStatus(b.id, 'b')).seenAmountUsdt, null);
    await t.close();
  });

  test('garbage from the chain reader (outside the range, zero, negative, NaN) is ignored', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.chain.mine('POLYGON', 100);
    const real = t.chain.getTransfers.bind(t.chain);
    t.chain.getTransfers = async (args) => [
      ...(await real(args)),
      { txHash: '0xa', logIndex: 0, blockNumber: args.toBlock + 1000, amount: 5, blockTimeMs: Date.now() },
      { txHash: '0xb', logIndex: 0, blockNumber: args.fromBlock, amount: 0, blockTimeMs: Date.now() },
      { txHash: '0xc', logIndex: 0, blockNumber: args.fromBlock, amount: -5, blockTimeMs: Date.now() },
      { txHash: '0xd', logIndex: 0, blockNumber: args.fromBlock, amount: NaN, blockTimeMs: Date.now() },
      { txHash: 'x'.repeat(200), logIndex: 0, blockNumber: args.fromBlock, amount: 5, blockTimeMs: Date.now() },
    ];
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.equal((await transferRows(t)).length, 0);
    await t.close();
  });
});

describe('T2 confirmations and reorgs', () => {
  test('a Transfer in a young block is not counted; it is counted exactly when it is deep enough', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 5, { confirmed: false });
    await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    t.chain.mine('POLYGON', POLYGON_DEPTH - 1);
    await t.tick(p);
    assert.equal(await t.status(p), 'pending', 'one block short');
    assert.equal(t.paid.length, 0);
    t.chain.mine('POLYGON', 1);
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('BSC uses its own depth (15)', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ...base, network: 'BSC' });
    t.pay(p, 5, { confirmed: false });
    t.chain.mine('BSC', 14); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    t.chain.mine('BSC', 1); await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('reorg: a log that vanishes before it is deep enough is never counted', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const log = t.pay(p, 5, { confirmed: false });
    t.chain.mine('POLYGON', 30); await t.tick(p);
    t.chain.dropTransfer(log.txHash);
    t.chain.mine('POLYGON', 100); await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.equal((await transferRows(t)).length, 0);
    assert.equal(t.paid.length, 0);
    await t.close();
  });

  test('confirmations can be the "finalized" tag', async () => {
    const t = await setup({ confirmations: { POLYGON: 'finalized' } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 5, { confirmed: false });
    t.chain.mine('POLYGON', 9); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    t.chain.mine('POLYGON', 1); await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('confirmations can be set per network', async () => {
    const t = await setup({ confirmations: { POLYGON: 3 } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 5, { confirmed: false });
    t.chain.mine('POLYGON', 2); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    t.chain.mine('POLYGON', 1); await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });
});

describe('T4 cursor and ranges', () => {
  test('long ranges are read in pieces of at most maxLogRangeBlocks, with no gaps and no overlap', async () => {
    const t = await setup({ maxLogRangeBlocks: 10 });
    const p = await t.payments.createPayment(base);
    const calls = [];
    const real = t.chain.getTransfers.bind(t.chain);
    t.chain.getTransfers = async (args) => { calls.push([args.fromBlock, args.toBlock]); return real(args); };
    t.chain.mine('POLYGON', 250);
    t.pay(p, 5); // far away: beyond what one pass may read (20 pieces)
    await t.tick(p);
    assert.equal(await t.status(p), 'pending', 'not reached yet');
    assert.ok(calls.length > 0 && calls.length <= 20);
    for (const [from, to] of calls) assert.ok(to - from + 1 <= 10);
    for (let i = 1; i < calls.length; i++) assert.equal(calls[i][0], calls[i - 1][1] + 1);
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('a closed payment is not expired while the pass limit left blocks unread (an in-time Transfer may be there)', async () => {
    const t = await setup({ maxLogRangeBlocks: 10 });
    const p = await t.payments.createPayment(base);
    t.chain.mine('POLYGON', 250, Date.now() - 10000);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.pay(p, 5, { at: Date.now() - 5000 }); // in time, but far from the cursor
    t.chain.mine('POLYGON', 100);
    await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('a pass reads the new blocks and the rescan window below the cursor; with nothing new it is the window only', async () => {
    const t = await setup({ rescanDepthBlocks: 20 });
    const p = await t.payments.createPayment(base);
    const calls = [];
    const real = t.chain.getTransfers.bind(t.chain);
    t.chain.getTransfers = async (args) => { calls.push([args.fromBlock, args.toBlock]); return real(args); };
    t.chain.mine('POLYGON', 100);
    await t.tick(p);
    assert.equal(calls.length, 1);
    const cursor = (await t.Payment.findByPk(p.id)).scannedBlock;
    await t.tick(p);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], [cursor + 1 - 20, cursor], 'only the window, up to the same safe block');
    assert.equal((await t.Payment.findByPk(p.id)).scannedBlock, cursor, 'the cursor does not move back');
    t.chain.mine('POLYGON', 5);
    await t.tick(p);
    assert.deepEqual(calls[2], [cursor + 1 - 20, cursor + 5]);
    await t.close();
  });

  test('a failed read does not move the cursor: the Transfer is found after the chain comes back', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 5);
    const cursor = (await t.Payment.findByPk(p.id)).scannedBlock;
    t.chain.failAll = true;
    await t.tick(p);
    assert.equal((await t.Payment.findByPk(p.id)).scannedBlock, cursor);
    assert.equal(await t.status(p), 'pending');
    assert.ok(t.errors.length >= 1);
    t.chain.failAll = false;
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });
});

describe('U1/U3/U4 amounts and late money with Transfers', () => {
  test('underpay with two Transfers: the sum decides, txHash is the one that completed it', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 3); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    const second = t.pay(p, 2); await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal(t.paid[0].txHash, second.txHash);
    approx(t.paid[0].paidAmountUsdt, 5);
    assert.equal((await transferRows(t)).length, 2);
    await t.close();
  });

  test('two Transfers of the same size in one transaction (logIndex 0 and 1) are two payments of money', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 2.5, { txHash: '0xsame', logIndex: 0 });
    t.pay(p, 2.5, { txHash: '0xsame', logIndex: 1 });
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('overpay with one big Transfer: the real amount is stored', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 12); await t.tick(p);
    approx(Number((await t.Payment.findByPk(p.id)).paidAmountUsdt), 12);
    await t.close();
  });

  test('a late Transfer (block after closesAt) is stored as late, never credited, reported', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - HOUR) }, { where: { id: p.id } });
    t.pay(p, 5);
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    assert.equal(t.paid.length, 0);
    const rows = await transferRows(t);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].late, true);
    const late = await t.payments.findLatePayments();
    assert.equal(late.length, 1);
    assert.equal(late[0].balance, 5);
    await t.close();
  });

  test('money that arrives after expiry is found by findLatePayments (reads new blocks of expired payments)', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    assert.deepEqual(await t.payments.findLatePayments(), []);
    t.pay(p, 3);
    const late = await t.payments.findLatePayments();
    assert.equal(late[0].balance, 3);
    assert.deepEqual(await t.payments.findLatePayments(), late, 'asking again does not add it up twice');
    await t.close();
  });

  test('an in-time underpay counts after the window closed if it was read late; a Transfer after the close does not', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 3, { at: Date.now() - 5000 });
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.pay(p, 2); // after closing: late, although 3 + 2 would be enough
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    assert.equal(t.paid.length, 0);
    assert.equal((await t.payments.getStatus(p.id, 'u1')).seenAmountUsdt, 3);
    await t.close();
  });
});

describe('T7 expiring', () => {
  test('a closed payment waits until every block up to closesAt has been read', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.chain.mine('POLYGON', 80, Date.now() - 10000); // the deep blocks are older than the close time
    await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    t.chain.mine('POLYGON', 80); // now the safe block is newer than closesAt
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    await t.close();
  });

  test('a Transfer from the last minute before closing is still credited, not skipped by expiry', async () => {
    const t = await setup();
    t.chain.mine('POLYGON', 80, Date.now() - 10000); // the chain behind the payment is older than the close time
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.pay(p, 5, { at: Date.now() - 2000, confirmed: false });
    t.chain.mine('POLYGON', 10, Date.now() - 1500);
    await t.tick(p);
    assert.equal(await t.status(p), 'pending'); // young block: not readable yet
    t.chain.mine('POLYGON', 80);
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });
});

describe('T9 the chain is down', () => {
  test('all RPC down during a pass: nothing changes, nothing is lost, the error is logged', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 5);
    t.chain.failAll = true;
    await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.ok(t.errors.some((e) => e.includes('RPC timeout')));
    t.chain.failAll = false;
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });
});

describe('A7 config', () => {
  const make = (extra) => () => createCryptoPayments({ sequelize: new Sequelize('sqlite::memory:', { logging: false }), xpub: XPUB, onPaid() {}, ...extra });

  test('confirmations must be a map of integers >= 1 or "finalized"', () => {
    for (const confirmations of [2, '5', [1], { POLYGON: 0 }, { POLYGON: -1 }, { POLYGON: 1.5 }, { POLYGON: 'latest' }, { POLYGON: null }, { ETH: 5 }]) {
      assert.throws(make({ confirmations }), /confirmations/i, JSON.stringify(confirmations));
    }
    assert.doesNotThrow(make({ confirmations: { POLYGON: 12, BSC: 'finalized' } }));
  });

  test('rpcUrls: one url, or a list; an empty list or a bad url inside a list is refused', () => {
    assert.doesNotThrow(make({ rpcUrls: { POLYGON: 'https://a.example.org' } }));
    assert.doesNotThrow(make({ rpcUrls: { POLYGON: ['https://a.example.org', 'http://b.example.org'] } }));
    for (const list of [[], ['https://a.example.org', 'file:///etc/passwd'], ['not a url'], [null], 'ftp://x']) {
      assert.throws(make({ rpcUrls: { POLYGON: list } }), /rpc/i, JSON.stringify(list));
    }
  });

  test('numeric settings must be positive numbers', () => {
    for (const name of ['rpcTimeoutMs', 'rpcAttempts', 'rpcRetryDelayMs', 'maxLogRangeBlocks']) {
      for (const value of [0, -1, NaN, '5']) assert.throws(make({ [name]: value }), new RegExp(name));
    }
  });
});
