// RPC pool and the real chain reader, with scripted fake providers (spec T9-T11). No network.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { createRpcPool } = require('../src/rpc');
const { createEvmChain } = require('../src/chain');
const { buildNetworks } = require('../src/networks');
const { providersBy } = require('./fake-providers');

const CHAIN_URL = 'https://a.test';
const FAST = { timeoutMs: 40, attempts: 2, retryDelayMs: 1 };
const never = () => new Promise(() => {});

describe('RPC pool: failover', () => {
  test('the first url throws -> the second answers', async () => {
    const { createProvider, calls } = providersBy({ A: { getBlockNumber: async () => { throw new Error('down'); }, getLogs: async () => { throw new Error('down'); } }, B: { getBlockNumber: async () => 100, getLogs: async () => ['ok'] } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    assert.deepEqual(await pool.getLogs({ toBlock: 50 }), ['ok']);
    assert.ok(calls.A.length >= 2, 'the first url was tried with a repeat');
  });

  test('the first url hangs -> timeout -> the second answers', async () => {
    const { createProvider } = providersBy({ A: { getBlockNumber: never }, B: { getBlockNumber: async () => 7, getLogs: async () => [] } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    const started = Date.now();
    assert.deepEqual(await pool.getLogs({ toBlock: 5 }), []);
    assert.ok(Date.now() - started < 1000);
  });

  test('a single failure is repeated on the same url before moving on', async () => {
    let n = 0;
    const { createProvider, calls } = providersBy({ A: { getBlockNumber: async () => { if (++n === 1) throw new Error('blip'); return 9; } }, B: { getBlockNumber: async () => 1 } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    assert.equal(await pool.getHeadBlock(), 1); // min of the two
    assert.equal(calls.A.length, 2);
  });

  test('all urls down -> an error, not a hang', async () => {
    const { createProvider } = providersBy({ A: { getBlockNumber: never, getLogs: never }, B: { getBlockNumber: async () => { throw new Error('x'); }, getLogs: async () => { throw new Error('x'); } } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    await assert.rejects(pool.getLogs({ toBlock: 1 }), /all RPC/);
    await assert.rejects(pool.getHeadBlock(), /all RPC/);
  });
});

describe('RPC pool: glitch guards', () => {
  test('head = the lowest answer of the urls that are close to each other', async () => {
    const { createProvider } = providersBy({ A: { getBlockNumber: async () => 1050 }, B: { getBlockNumber: async () => 1000 } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    assert.equal(await pool.getHeadBlock(), 1000);
  });

  test('one url that claims a huge head cannot make young blocks look deep (2 urls: refused, W5)', async () => {
    const { createProvider } = providersBy({ A: { getBlockNumber: async () => 999_999_999 }, B: { getBlockNumber: async () => 1000 } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    await assert.rejects(pool.getHeadBlock(), (err) => err.code === 'RPC_LAGGING');
  });

  test('a huge head with 3 urls: the liar is the only one left on top, the honest ones are "lagging" -> refused', async () => {
    const { createProvider } = providersBy({ A: { getBlockNumber: async () => 999_999_999 }, B: { getBlockNumber: async () => 1000 }, C: { getBlockNumber: async () => 1001 } });
    const pool = createRpcPool({ urls: ['A', 'B', 'C'], ...FAST, createProvider });
    await assert.rejects(pool.getHeadBlock(), (err) => err.code === 'RPC_LAGGING');
  });

  test('head: one url down, the other one answers', async () => {
    const { createProvider } = providersBy({ A: { getBlockNumber: async () => { throw new Error('x'); } }, B: { getBlockNumber: async () => 42 } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    assert.equal(await pool.getHeadBlock(), 42);
  });

  test('a url that is behind the requested range is skipped for getLogs (it would answer "nothing")', async () => {
    const { createProvider, calls } = providersBy({
      A: { getBlockNumber: async () => 90, getLogs: async () => [] }, // lags: cannot know block 100
      B: { getBlockNumber: async () => 105, getLogs: async () => ['the real log'] },
    });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    assert.deepEqual(await pool.getLogs({ toBlock: 100 }), ['the real log']);
    assert.ok(!calls.A.includes('getLogs'));
  });

  test('finalized block = the lowest answer too', async () => {
    const { createProvider } = providersBy({ A: { getBlock: async () => ({ number: 500 }) }, B: { getBlock: async () => ({ number: 480 }) } });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    assert.equal(await pool.getFinalizedBlock(), 480);
  });
});

describe('W5 lagging urls are dropped from the head', () => {
  const heads = (map) => providersBy(Object.fromEntries(Object.entries(map).map(([url, n]) => [url, { getBlockNumber: async () => n, getBlock: async () => ({ number: n }) }])));

  test('a broken url (head 0) among 3 is dropped, a warning names its position and not the url', async () => {
    const { createProvider } = heads({ 'https://a.test/KEY': 0, 'https://b.test': 1000, 'https://c.test': 1002 });
    const lines = [];
    const logger = { warn: (event, fields) => lines.push([event, JSON.stringify(fields)]), info() {}, error() {} };
    const pool = createRpcPool({ urls: ['https://a.test/KEY', 'https://b.test', 'https://c.test'], ...FAST, createProvider, logger });
    assert.equal(await pool.getHeadBlock(), 1000);
    assert.equal(await pool.getFinalizedBlock(), 1000);
    const lag = lines.find(([event]) => event === 'rpc.lagging');
    assert.ok(lag, 'rpc.lagging is logged');
    assert.ok(!lag[1].includes('KEY') && !lag[1].includes('a.test'));
    assert.equal(JSON.parse(lag[1]).urlIndex, 0);
  });

  test('2 urls, one broken: refused with RPC_LAGGING (a lone url is not trusted)', async () => {
    const { createProvider } = heads({ A: 0, B: 1000 });
    const pool = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider });
    await assert.rejects(pool.getHeadBlock(), (err) => err.code === 'RPC_LAGGING' && /lag/i.test(err.message));
  });

  test('a network with ONE url is believed as before', async () => {
    const { createProvider } = heads({ A: 1000 });
    const pool = createRpcPool({ urls: ['A'], ...FAST, createProvider });
    assert.equal(await pool.getHeadBlock(), 1000);
  });

  test('the allowed lag is an option', async () => {
    const { createProvider } = heads({ A: 900, B: 1000 });
    const loose = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider, maxHeadLagBlocks: 500 });
    assert.equal(await loose.getHeadBlock(), 900);
    const strict = createRpcPool({ urls: ['A', 'B'], ...FAST, createProvider, maxHeadLagBlocks: 50 });
    await assert.rejects(strict.getHeadBlock(), (err) => err.code === 'RPC_LAGGING');
  });
});

describe('the real chain reader', () => {
  const networks = buildNetworks({ rpcUrls: { POLYGON: [CHAIN_URL] } });
  const token = networks.POLYGON.tokens.USDT;
  const address = ethers.Wallet.createRandom().address;
  const topicTo = ethers.zeroPadValue(address, 32);
  const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
  const log = (over = {}) => ({
    address: token.address, topics: [TRANSFER_TOPIC, ethers.zeroPadValue(ethers.Wallet.createRandom().address, 32), topicTo],
    data: ethers.toBeHex(1_500_000n, 32), blockNumber: 100, index: 3, transactionHash: '0xabc', removed: false, ...over,
  });

  function chainWith(logs) {
    const requests = [];
    const { createProvider } = providersBy({
      [CHAIN_URL]: {
        getBlockNumber: async () => 1000,
        getLogs: async (filter) => { requests.push(filter); return logs; },
        getBlock: async (n) => ({ number: n, timestamp: 1_700_000_000 + n }),
      },
    });
    return { chain: createEvmChain(networks, { ...FAST, createProvider }), requests };
  }

  test('asks only for the token contract, Transfer topic and the payment address; converts amount, block time', async () => {
    const { chain, requests } = chainWith([log()]);
    const found = await chain.getTransfers({ network: 'POLYGON', token: 'USDT', address, fromBlock: 90, toBlock: 110 });
    assert.deepEqual(requests[0], { address: token.address, topics: [TRANSFER_TOPIC, null, topicTo], fromBlock: 90, toBlock: 110 });
    assert.deepEqual(found, [{ txHash: '0xabc', logIndex: 3, blockNumber: 100, amount: 1.5, blockTimeMs: (1_700_000_000 + 100) * 1000 }]);
  });

  test('drops logs of another contract, another recipient, another event, removed, outside the range, zero value', async () => {
    const other = ethers.Wallet.createRandom().address;
    const { chain } = chainWith([
      log({ address: other }),
      log({ topics: [TRANSFER_TOPIC, ethers.zeroPadValue(other, 32), ethers.zeroPadValue(other, 32)] }),
      log({ topics: [ethers.id('Approval(address,address,uint256)'), ethers.zeroPadValue(other, 32), topicTo] }),
      log({ removed: true }),
      log({ blockNumber: 500 }),
      log({ data: ethers.toBeHex(0n, 32) }),
      log({ topics: [TRANSFER_TOPIC, topicTo] }),
      log({ index: 4, transactionHash: '0xgood' }),
    ]);
    const found = await chain.getTransfers({ network: 'POLYGON', token: 'USDT', address, fromBlock: 90, toBlock: 110 });
    assert.deepEqual(found.map((f) => f.txHash), ['0xgood']);
  });

  test('18-decimal token amount (BSC)', async () => {
    const bsc = buildNetworks({ networks: ['BSC'], rpcUrls: { BSC: [CHAIN_URL] } });
    const { createProvider } = providersBy({ [CHAIN_URL]: { getBlockNumber: async () => 1000, getLogs: async () => [log({ address: bsc.BSC.tokens.USDT.address, data: ethers.toBeHex(ethers.parseUnits('2.25', 18), 32) })], getBlock: async () => ({ timestamp: 1 }) } });
    const chain = createEvmChain(bsc, { ...FAST, createProvider });
    const [t] = await chain.getTransfers({ network: 'BSC', token: 'USDT', address, fromBlock: 90, toBlock: 110 });
    assert.equal(t.amount, 2.25);
  });

  test('head, finalized block and block time go through the pool', async () => {
    const { chain } = chainWith([]);
    assert.equal(await chain.getHeadBlock({ network: 'POLYGON' }), 1000);
    assert.equal(await chain.getBlockTime({ network: 'POLYGON', blockNumber: 5 }), (1_700_000_000 + 5) * 1000);
  });
});
