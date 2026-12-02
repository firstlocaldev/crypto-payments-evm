// Spec L1-L3: structured logs through the `logger` option, and nothing secret inside them.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { Sequelize } = require('sequelize');
const { createCryptoPayments } = require('../src');
const { createEvmChain } = require('../src/chain');
const { buildNetworks } = require('../src/networks');
const { setup, XPUB, recordingLogger } = require('./helpers');
const { providersBy } = require('./fake-providers');

const HOUR = 3600e3;
const base = { ownerId: 'u1', amountUsdt: 5, network: 'POLYGON', token: 'USDT' };
const eventsOf = (t, name) => t.logs.filter((l) => l.event === name);

describe('L1 events of a payment life', () => {
  test('created, credited, paid carry paymentId, network and the facts', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    const created = eventsOf(t, 'payment.created');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].fields, { paymentId: p.id, network: 'POLYGON', token: 'USDT' });
    assert.equal(created[0].level, 'info');

    const sent = t.pay(p, 5);
    await t.tick(p);
    const credited = eventsOf(t, 'transfer.credited');
    assert.equal(credited.length, 1);
    assert.deepEqual(credited[0].fields, { paymentId: p.id, network: 'POLYGON', txHash: sent.txHash, logIndex: 0, amountUsdt: 5 });
    const paid = eventsOf(t, 'payment.paid');
    assert.equal(paid.length, 1);
    assert.deepEqual(paid[0].fields, { paymentId: p.id, network: 'POLYGON', txHash: sent.txHash, amountUsdt: 5 });
    await t.close();
  });

  test('expired, and a late Transfer is a warning', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - HOUR) }, { where: { id: p.id } });
    const sent = t.pay(p, 5);
    await t.tick(p); await t.tick(p);
    assert.deepEqual(eventsOf(t, 'payment.expired').map((l) => l.fields), [{ paymentId: p.id, network: 'POLYGON' }]);
    const late = eventsOf(t, 'transfer.late');
    assert.equal(late.length, 1);
    assert.equal(late[0].level, 'warn');
    assert.equal(late[0].fields.txHash, sent.txHash);
    assert.equal(eventsOf(t, 'transfer.credited').length, 0);
    await t.close();
  });

  test('onPaid fails -> onpaid.failed (error) with the reason; the retry works', async () => {
    let fail = true;
    const t = await setup({ onPaid: async () => { if (fail) throw new Error('shop is down'); } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 5);
    await t.tick(p);
    const failed = eventsOf(t, 'onpaid.failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].level, 'error');
    assert.equal(failed[0].fields.paymentId, p.id);
    assert.match(failed[0].fields.reason, /shop is down/);
    fail = false;
    assert.equal(await t.payments.redeliverPaid(), 1);
    await t.close();
  });

  test('the chain does not answer: chain.unavailable on create, poll.failed on a pass', async () => {
    const t = await setup();
    t.chain.failAll = true;
    await assert.rejects(t.payments.createPayment(base), { code: 'CHAIN_UNAVAILABLE' });
    assert.equal(eventsOf(t, 'chain.unavailable').length, 1);
    t.chain.failAll = false;
    const p = await t.payments.createPayment(base);
    t.chain.failAll = true;
    await t.tick(p);
    assert.equal(eventsOf(t, 'poll.failed')[0].fields.paymentId, p.id);
    await t.close();
  });
});

describe('L1 events of the RPC pool', () => {
  const URL_A = 'https://a.test/v2/KEY-SECRET-A';
  const URL_B = 'https://b.test/v2/KEY-SECRET-B';
  const FAST = { timeoutMs: 40, attempts: 1, retryDelayMs: 1 };
  const nets = buildNetworks({ rpcUrls: { POLYGON: [URL_A, URL_B] } });
  const address = ethers.Wallet.createRandom().address;
  const ASK = { network: 'POLYGON', token: 'USDT', address, fromBlock: 90, toBlock: 110 };
  const base = { getBlockNumber: async () => 1000, getBlock: async (n) => ({ number: n, timestamp: 1 }) };
  const chainWith = (A, B) => {
    const rec = recordingLogger();
    const { createProvider } = providersBy({ [URL_A]: { ...base, ...A }, [URL_B]: { ...base, ...B } });
    return { rec, chain: createEvmChain(nets, { ...FAST, createProvider, logger: rec.logger }) };
  };

  test('first url down: endpoint_failed, then failover to the next one; the url never appears', async () => {
    const URL_C = 'https://c.test/v2/KEY-SECRET-C';
    const rec = recordingLogger();
    const { createProvider } = providersBy({
      [URL_A]: { ...base, getLogs: async () => { throw new Error(`down: ${URL_A}`); } },
      [URL_B]: { ...base, getLogs: async () => [] },
      [URL_C]: { ...base, getLogs: async () => [] },
    });
    const chain = createEvmChain(buildNetworks({ rpcUrls: { POLYGON: [URL_A, URL_B, URL_C] } }), { ...FAST, createProvider, logger: rec.logger });
    assert.deepEqual(await chain.getTransfers(ASK), []);
    const failed = rec.lines.filter((l) => l.event === 'rpc.endpoint_failed');
    assert.deepEqual(failed.map((l) => l.fields.urlIndex), [0], 'the dead url is asked once per read');
    assert.equal(failed[0].level, 'warn');
    assert.deepEqual(rec.lines.find((l) => l.event === 'rpc.failover').fields, { network: 'POLYGON', urlIndex: 1 });
    assert.ok(!rec.lines.some((l) => l.text.includes('KEY-SECRET') || l.text.includes('a.test')), 'no url in the logs');
  });

  test('every url down: rpc.all_failed (error)', async () => {
    const down = { getBlockNumber: async () => { throw new Error('boom'); } };
    const { rec, chain } = chainWith(down, down);
    await assert.rejects(chain.getHeadBlock({ network: 'POLYGON' }));
    assert.equal(rec.lines.filter((l) => l.event === 'rpc.endpoint_failed').length, 2);
    const all = rec.lines.filter((l) => l.event === 'rpc.all_failed');
    assert.equal(all.length, 1);
    assert.equal(all[0].level, 'error');
  });

  test('a Transfer the second url does not confirm: rpc.transfer_unconfirmed with the tx hash', async () => {
    const TX = '0x' + 'ab'.repeat(32);
    const topicTo = ethers.zeroPadValue(address, 32);
    const log = { address: nets.POLYGON.tokens.USDT.address, topics: [ethers.id('Transfer(address,address,uint256)'), ethers.zeroPadValue(ethers.Wallet.createRandom().address, 32), topicTo], data: ethers.toBeHex(1_500_000n, 32), blockNumber: 100, index: 3, transactionHash: TX, removed: false };
    const { rec, chain } = chainWith({ getLogs: async () => [log] }, { getLogs: async () => [log], getTransactionReceipt: async () => null });
    await assert.rejects(chain.getTransfers(ASK), /not confirmed/);
    const lines = rec.lines.filter((l) => l.event === 'rpc.transfer_unconfirmed');
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, 'error');
    assert.equal(lines[0].fields.txHash, TX);
    assert.equal(lines[0].fields.network, 'POLYGON');
  });
});

describe('L2 nothing secret in the logs', () => {
  test('a full life with secrets in meta / owner / rpc errors: none of them is logged', async () => {
    const META_SECRET = 'META-SECRET-9f3';
    const OWNER_SECRET = 'OWNER-SECRET-7c1';
    const RPC_URL = 'https://node.test/v2/RPC-KEY-4d2';
    let failOnPaid = true;
    const t = await setup({ onPaid: async () => { if (failOnPaid) throw new Error(`delivery failed for ${RPC_URL}`); } });
    const p = await t.payments.createPayment({ ...base, ownerId: OWNER_SECRET, meta: { token: META_SECRET } });
    const realHead = t.chain.getHeadBlock; // an RPC error text that holds a url with a key
    t.chain.getHeadBlock = async () => { throw new Error(`request to ${RPC_URL} failed`); };
    await t.tick(p);
    t.chain.getHeadBlock = realHead;
    t.pay(p, 5);
    await t.tick(p);
    failOnPaid = false;
    await t.payments.redeliverPaid();
    await t.payments.findLatePayments();
    await t.payments.findStuckPayments();

    assert.ok(t.logs.length >= 4);
    const everything = t.logs.map((l) => l.text).join('\n');
    for (const secret of [META_SECRET, OWNER_SECRET, 'RPC-KEY-4d2', 'node.test', XPUB]) {
      assert.ok(!everything.includes(secret), `${secret} must not be logged`);
    }
    await t.close();
  });

  test('a long reason is cut', async () => {
    const t = await setup({ onPaid: async () => { throw new Error('x'.repeat(5000)); } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 5);
    await t.tick(p);
    assert.ok(eventsOf(t, 'onpaid.failed')[0].fields.reason.length <= 300);
    await t.close();
  });
});

describe('L1/L3 the logger option', () => {
  const make = (logger) => {
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    return createCryptoPayments({ sequelize, xpub: XPUB, chain: {}, onPaid() {}, ...(logger === undefined ? {} : { logger }) });
  };

  test('default: silent (nothing goes to the console)', async () => {
    const calls = [];
    const saved = {};
    for (const m of ['log', 'info', 'warn', 'error']) { saved[m] = console[m]; console[m] = (...a) => calls.push(a); }
    try {
      const t = await setup({ logger: undefined });
      const p = await t.payments.createPayment(base);
      t.chain.failAll = true;
      await t.tick(p);
      await t.close();
    } finally {
      Object.assign(console, saved);
    }
    assert.deepEqual(calls, []);
  });

  test('a logger with only some levels, or one that throws, does not break a payment', async () => {
    for (const logger of [{ error() {} }, { info() { throw new Error('logger is broken'); }, warn() { throw new Error('x'); }, error() { throw new Error('x'); } }]) {
      const t = await setup({ logger });
      const p = await t.payments.createPayment(base);
      t.pay(p, 5);
      await t.tick(p);
      assert.equal(await t.status(p), 'paid');
      assert.equal(t.paid.length, 1);
      await t.close();
    }
  });

  test('console is accepted as it is', () => {
    assert.doesNotThrow(() => make(console));
  });

  test('a logger that is not an object is a config error', () => {
    for (const bad of ['console', 5, true, () => {}]) assert.throws(() => make(bad), /logger/);
  });
});
