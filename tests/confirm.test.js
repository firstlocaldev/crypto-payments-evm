// Spec R1-R3: a second RPC url confirms the logs the first one gave. Scripted fake providers, no network.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { createEvmChain } = require('../src/chain');
const { buildNetworks } = require('../src/networks');
const { createCryptoPayments } = require('../src');
const { Sequelize } = require('sequelize');
const { providersBy } = require('./fake-providers');
const { XPUB, recordingLogger } = require('./helpers');

const FAST = { timeoutMs: 40, attempts: 1, retryDelayMs: 1 };
const URL_A = 'https://a.test';
const URL_B = 'https://b.test';
const networks = buildNetworks({ rpcUrls: { POLYGON: [URL_A, URL_B] } });
const token = networks.POLYGON.tokens.USDT;
const address = ethers.Wallet.createRandom().address;
const topicTo = ethers.zeroPadValue(address, 32);
const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const sender = ethers.zeroPadValue(ethers.Wallet.createRandom().address, 32);
const TX = '0x' + 'ab'.repeat(32);
const NOW_S = Math.floor(Date.now() / 1000);

const logOf = (over = {}) => ({ address: token.address, topics: [TRANSFER_TOPIC, sender, topicTo], data: ethers.toBeHex(1_500_000n, 32), blockNumber: 100, index: 3, transactionHash: TX, removed: false, ...over });
const receiptOf = (logs, over = {}) => ({ status: 1, blockNumber: 100, logs, ...over });
const ASK = { network: 'POLYGON', token: 'USDT', address, fromBlock: 90, toBlock: 110 };

// A and B are the scripted methods of the two urls; `calls.A` / `calls.B` list what each one was asked.
// A url without its own `getLogs` answers like the other one (the two agree, see W2); say it explicitly to make them differ.
function chainWith({ A = {}, B = {}, urls = [URL_A, URL_B] }) {
  const nets = buildNetworks({ rpcUrls: { POLYGON: urls } });
  if (!B.getLogs && A.getLogs) B = { ...B, getLogs: A.getLogs };
  if (!A.getLogs && B.getLogs) A = { ...A, getLogs: B.getLogs };
  const base = { getBlockNumber: async () => 1000, getBlock: async (n) => ({ number: n, timestamp: NOW_S }) };
  const { createProvider, calls } = providersBy({ [URL_A]: { ...base, ...A }, [URL_B]: { ...base, ...B } });
  return { chain: createEvmChain(nets, { ...FAST, createProvider }), calls: { get A() { return calls[URL_A] || []; }, get B() { return calls[URL_B] || []; } } };
}

describe('R1 a different url confirms each Transfer', () => {
  test('the other url confirms -> the Transfer is returned; it was asked, not the url that gave the logs', async () => {
    const { chain, calls } = chainWith({ A: { getLogs: async () => [logOf()] }, B: { getTransactionReceipt: async () => receiptOf([logOf()]) } });
    const found = await chain.getTransfers(ASK);
    assert.deepEqual(found.map((f) => f.txHash), [TX]);
    assert.ok(calls.B.includes('getTransactionReceipt'));
    assert.ok(!calls.A.includes('getTransactionReceipt'));
  });

  test('the first url is down for logs: the second one alone is not enough (W2), a third url makes two', async () => {
    const down = async () => { throw new Error('down'); };
    const two = chainWith({ A: { getLogs: down, getTransactionReceipt: async () => receiptOf([logOf()]) }, B: { getLogs: async () => [logOf()] } });
    await assert.rejects(two.chain.getTransfers(ASK), /second RPC/);

    const URL_C = 'https://c.test';
    const nets = buildNetworks({ rpcUrls: { POLYGON: [URL_A, URL_B, URL_C] } });
    const base = { getBlockNumber: async () => 1000, getBlock: async (n) => ({ number: n, timestamp: NOW_S }) };
    const { createProvider } = providersBy({
      [URL_A]: { ...base, getLogs: down, getTransactionReceipt: async () => receiptOf([logOf()]) },
      [URL_B]: { ...base, getLogs: async () => [logOf()] },
      [URL_C]: { ...base, getLogs: async () => [logOf()] },
    });
    const three = createEvmChain(nets, { ...FAST, createProvider });
    assert.equal((await three.getTransfers(ASK)).length, 1);
  });

  const lies = {
    'the transaction is unknown to the second url': () => null,
    'the transaction failed (status 0)': () => receiptOf([logOf()], { status: 0 }),
    'the receipt is from another block': () => receiptOf([logOf()], { blockNumber: 101 }),
    'the receipt has no logs': () => receiptOf([]),
    'a log with another amount': () => receiptOf([logOf({ data: ethers.toBeHex(9_000_000n, 32) })]),
    'a log with another index': () => receiptOf([logOf({ index: 4 })]),
    'a log of another contract': () => receiptOf([logOf({ address: ethers.Wallet.createRandom().address })]),
    'a log to another recipient': () => receiptOf([logOf({ topics: [TRANSFER_TOPIC, sender, ethers.zeroPadValue(ethers.Wallet.createRandom().address, 32)] })]),
    'a log of another event': () => receiptOf([logOf({ topics: [ethers.id('Approval(address,address,uint256)'), sender, topicTo] })]),
  };
  for (const [name, answer] of Object.entries(lies)) {
    test(`a lying first url: ${name} -> nothing is returned, an error`, async () => {
      const { chain } = chainWith({ A: { getLogs: async () => [logOf()] }, B: { getTransactionReceipt: async () => answer() } });
      await assert.rejects(chain.getTransfers(ASK), /not confirmed/);
    });
  }

  test('the second url fails or hangs -> an error, not a credit', async () => {
    const broken = chainWith({ A: { getLogs: async () => [logOf()] }, B: { getTransactionReceipt: async () => { throw new Error('down'); } } });
    await assert.rejects(broken.chain.getTransfers(ASK), /not confirmed/);
    const hanging = chainWith({ A: { getLogs: async () => [logOf()] }, B: { getTransactionReceipt: () => new Promise(() => {}) } });
    await assert.rejects(hanging.chain.getTransfers(ASK), /not confirmed/);
  });

  test('no logs -> no receipt requests', async () => {
    const { chain, calls } = chainWith({ A: { getLogs: async () => [] } });
    assert.deepEqual(await chain.getTransfers(ASK), []);
    assert.ok(!calls.B.includes('getTransactionReceipt'));
  });
});

describe('W2 the two urls must agree about the logs', () => {
  const stale = async () => []; // answers the head, shows no logs: a lagging backend behind a load balancer

  test('A shows nothing, B shows the Transfer, A knows the receipt -> counted', async () => {
    const { chain } = chainWith({ A: { getLogs: stale, getTransactionReceipt: async () => receiptOf([logOf()]) }, B: { getLogs: async () => [logOf()] } });
    assert.deepEqual((await chain.getTransfers(ASK)).map((f) => f.txHash), [TX]);
  });

  test('A shows the Transfer, B shows nothing, B knows the receipt -> counted', async () => {
    const { chain } = chainWith({ A: { getLogs: async () => [logOf()] }, B: { getLogs: stale, getTransactionReceipt: async () => receiptOf([logOf()]) } });
    assert.equal((await chain.getTransfers(ASK)).length, 1);
  });

  test('only B shows it and A does not know the transaction -> an error (the cursor stays), not "no money"', async () => {
    const { chain } = chainWith({ A: { getLogs: stale, getTransactionReceipt: async () => null }, B: { getLogs: async () => [logOf()] } });
    await assert.rejects(chain.getTransfers(ASK), (err) => err.code === 'TRANSFER_UNCONFIRMED');
  });

  test('both show nothing -> an empty answer, the range is seen', async () => {
    const { chain, calls } = chainWith({ A: { getLogs: stale }, B: { getLogs: stale } });
    assert.deepEqual(await chain.getTransfers(ASK), []);
    assert.ok(calls.A.includes('getLogs') && calls.B.includes('getLogs'), 'both urls were asked');
  });

  test('a second url that cannot answer getLogs -> an error, not an "empty" answer', async () => {
    const { chain } = chainWith({ A: { getLogs: stale }, B: { getLogs: async () => { throw new Error('rate limited'); } } });
    await assert.rejects(chain.getTransfers(ASK), /second RPC/);
  });

  test('a second url behind the requested range is skipped, so there is no second answer -> an error', async () => {
    const { chain } = chainWith({ A: { getLogs: stale }, B: { getBlockNumber: async () => 100, getLogs: async () => [] } });
    await assert.rejects(chain.getTransfers(ASK), /second RPC/);
  });

  test('a liar that invents a log is still not counted when the other url denies the receipt', async () => {
    const { chain } = chainWith({ A: { getLogs: async () => [logOf()] }, B: { getLogs: stale, getTransactionReceipt: async () => null } });
    await assert.rejects(chain.getTransfers(ASK), (err) => err.code === 'TRANSFER_UNCONFIRMED');
  });
});

describe('R2 one url: nobody to ask', () => {
  test('a single url is believed, no receipt request', async () => {
    const { chain, calls } = chainWith({ urls: [URL_A], A: { getLogs: async () => [logOf()] } });
    assert.equal((await chain.getTransfers(ASK)).length, 1);
    assert.ok(!calls.A.includes('getTransactionReceipt'));
  });
});

describe('R3 one receipt per transaction', () => {
  test('two Transfers of one transaction -> one receipt request', async () => {
    const two = [logOf(), logOf({ index: 5, data: ethers.toBeHex(2_000_000n, 32) })];
    const { chain, calls } = chainWith({ A: { getLogs: async () => two }, B: { getTransactionReceipt: async () => receiptOf(two) } });
    assert.equal((await chain.getTransfers(ASK)).length, 2);
    assert.equal(calls.B.filter((m) => m === 'getTransactionReceipt').length, 1);
  });
});

describe('R1 end to end: a lying url does not get a payment credited', () => {
  test('forged log -> not credited, the cursor stays, the error is logged; the truth later -> credited', async () => {
    let head = 1000;
    let receipt = () => null; // the second url does not know the transaction
    const logAt = () => logOf({ blockNumber: 1010, index: 1 });
    const providers = {
      A: { getBlockNumber: async () => head, getBlock: async (n) => ({ number: n, timestamp: NOW_S }), getLogs: async () => [logAt()] },
      B: { getBlockNumber: async () => head, getBlock: async (n) => ({ number: n, timestamp: NOW_S }), getLogs: async () => [logAt()], getTransactionReceipt: async () => receipt() },
    };
    const { createProvider } = providersBy({ [URL_A]: providers.A, [URL_B]: providers.B });
    const chain = createEvmChain(networks, { ...FAST, createProvider });
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    const log = recordingLogger();
    const errors = log.errors;
    const paid = [];
    const payments = createCryptoPayments({ sequelize, xpub: XPUB, chain, networks: ['POLYGON'], rpcUrls: { POLYGON: [URL_A, URL_B] }, onPaid: async (p) => paid.push(p), logger: log.logger });
    await payments.init();
    const p = await payments.createPayment({ ownerId: 'u1', amountUsdt: 1.5, network: 'POLYGON', token: 'USDT' });
    // the log is for the address of this payment
    const real = (over) => logOf({ blockNumber: 1010, index: 1, topics: [TRANSFER_TOPIC, sender, ethers.zeroPadValue(p.address, 32)], ...over });
    providers.A.getLogs = async () => [real()];
    providers.B.getLogs = async () => [real()];
    head = 1100;

    await payments.pollPending();
    const row = await payments.models.Payment.findByPk(p.id);
    assert.equal(row.status, 'pending');
    assert.equal(await payments.models.Transfer.count(), 0);
    assert.equal(row.scannedBlock, 999, 'the cursor did not move');
    assert.equal(row.scanErrorCode, 'TRANSFER_UNCONFIRMED', 'findStuckPayments can tell a lying RPC from a dead one');
    assert.ok(errors.some((e) => /not confirmed/.test(e)), 'logged');
    assert.equal(paid.length, 0);

    receipt = () => receiptOf([real()], { blockNumber: 1010 });
    await payments.pollPending();
    assert.equal((await payments.models.Payment.findByPk(p.id)).status, 'paid');
    assert.equal(paid.length, 1);
    await sequelize.close();
  });
});

describe('W2 end to end: the audit case (two urls, the first one is stale)', () => {
  async function world() {
    let head = 1000;
    const providers = {
      A: { getBlockNumber: async () => head, getBlock: async (n) => ({ number: n, timestamp: NOW_S }), getLogs: async () => [], getTransactionReceipt: async () => null },
      B: { getBlockNumber: async () => head, getBlock: async (n) => ({ number: n, timestamp: NOW_S }), getLogs: async () => [], getTransactionReceipt: async () => null },
    };
    const { createProvider } = providersBy({ [URL_A]: providers.A, [URL_B]: providers.B });
    const log = recordingLogger();
    const chain = createEvmChain(networks, { ...FAST, createProvider, logger: log.logger });
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    const paid = [];
    const payments = createCryptoPayments({ sequelize, xpub: XPUB, chain, networks: ['POLYGON'], rpcUrls: { POLYGON: [URL_A, URL_B] }, onPaid: async (p) => paid.push(p), logger: log.logger });
    await payments.init();
    const p = await payments.createPayment({ ownerId: 'u1', amountUsdt: 1.5, network: 'POLYGON', token: 'USDT' });
    const real = logOf({ blockNumber: 1010, index: 1, topics: [TRANSFER_TOPIC, sender, ethers.zeroPadValue(p.address, 32)] });
    return { payments, p, paid, providers, real, lines: log.lines, sequelize, setHead: (n) => { head = n; } };
  }

  test('the Transfer is only on B, A knows the receipt -> credited in the first pass, the difference is logged without urls', async () => {
    const w = await world();
    w.providers.B.getLogs = async () => [w.real];
    w.providers.A.getTransactionReceipt = async () => receiptOf([w.real], { blockNumber: 1010 });
    w.setHead(1100);
    await w.payments.pollPending();
    assert.equal((await w.payments.models.Payment.findByPk(w.p.id)).status, 'paid');
    assert.equal(w.paid.length, 1);
    assert.ok(w.lines.some((l) => l.event === 'rpc.logs_disagree'));
    assert.ok(!JSON.stringify(w.lines).includes('a.test'), 'no url in the logs');
    await w.sequelize.close();
  });

  test('A does not know the receipt yet: not credited, the cursor stays, the failure is visible; A catches up -> credited', async () => {
    const w = await world();
    w.providers.B.getLogs = async () => [w.real];
    w.setHead(1100);
    await w.payments.pollPending();
    let row = await w.payments.models.Payment.findByPk(w.p.id);
    assert.equal(row.status, 'pending');
    assert.equal(row.scannedBlock, 999, 'the cursor did not move over the hidden Transfer');
    assert.equal(row.scanErrorCode, 'TRANSFER_UNCONFIRMED');
    assert.equal(w.paid.length, 0);

    w.providers.A.getLogs = async () => [w.real];
    w.providers.A.getTransactionReceipt = async () => receiptOf([w.real], { blockNumber: 1010 });
    w.providers.B.getTransactionReceipt = async () => receiptOf([w.real], { blockNumber: 1010 });
    await w.payments.pollPending();
    row = await w.payments.models.Payment.findByPk(w.p.id);
    assert.equal(row.status, 'paid');
    assert.equal(row.scanErrorCode, null);
    await w.sequelize.close();
  });
});
