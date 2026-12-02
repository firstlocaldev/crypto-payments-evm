const { ethers } = require('ethers');
const { createCryptoPayments } = require('../src');
const { openTestDatabase } = require('./db');

const XPUB = ethers.HDNodeWallet.createRandom(undefined, "m/44'/60'/0'").neuter().extendedKey;

const START_HEADS = { POLYGON: 1_000_000, BSC: 2_000_000 };
const DEEP_ENOUGH = 70; // more than any default `confirmations`
const FINALIZED_DEPTH = 10;

// Fake blockchain: blocks, their times and Transfer logs are set by the test, nothing touches the network.
// Same shape as the `chain` option (see src/chain.js).
function fakeChain() {
  const heads = { ...START_HEADS };
  const blockTimes = new Map(); // `${network}|${number}` -> ms
  let logs = [];
  let txCounter = 0;
  const broken = new Set();
  const key = (network, address, token) => `${network}|${address.toLowerCase()}|${token}`;

  const chain = {
    broken,
    key,
    failAll: false,
    heads,
    get logs() { return logs; },

    // ---- test controls ----
    mine(network, count = 1, at = Date.now()) {
      for (let i = 0; i < count; i++) blockTimes.set(`${network}|${++heads[network]}`, at);
    },
    // A Transfer in a new block; `confirmed: false` leaves it at the top of the chain.
    addTransfer({ network, token, address, amount, at = Date.now(), confirmed = true, txHash, logIndex = 0 }) {
      chain.mine(network, 1, at);
      const log = { network, token, address: address.toLowerCase(), amount, blockNumber: heads[network], blockTimeMs: at, txHash: txHash || `0x${(++txCounter).toString(16).padStart(64, '0')}`, logIndex };
      logs.push(log);
      if (confirmed) chain.mine(network, DEEP_ENOUGH, at);
      return log;
    },
    dropTransfer(txHash) { logs = logs.filter((l) => l.txHash !== txHash); }, // reorg: the log is gone

    // ---- the chain interface used by the module ----
    async getHeadBlock({ network }) {
      if (chain.failAll) throw new Error('RPC timeout');
      return heads[network];
    },
    async getFinalizedBlock({ network }) {
      if (chain.failAll) throw new Error('RPC timeout');
      return heads[network] - FINALIZED_DEPTH;
    },
    async getBlockTime({ network, blockNumber }) {
      if (chain.failAll) throw new Error('RPC timeout');
      return blockTimes.get(`${network}|${blockNumber}`) ?? Date.now();
    },
    async getTransfers({ network, address, token, fromBlock, toBlock }) {
      if (broken.has(key(network, address, token)) || chain.failAll) throw new Error('RPC timeout');
      return logs
        .filter((l) => l.network === network && l.token === token && l.address === address.toLowerCase() && l.blockNumber >= fromBlock && l.blockNumber <= toBlock && l.blockNumber <= heads[network])
        .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
        .map(({ txHash, logIndex, blockNumber, amount, blockTimeMs }) => ({ txHash, logIndex, blockNumber, amount, blockTimeMs }));
    },
  };
  return chain;
}

const formatLog = (...args) => args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');

// A logger that remembers every call: `lines` = { level, event, fields, text }, `errors` = texts of the error level.
function recordingLogger() {
  const lines = [];
  const errors = [];
  const at = (level) => (event, fields) => {
    const text = formatLog(event, fields);
    lines.push({ level, event, fields, text });
    if (level === 'error') errors.push(text);
  };
  return { lines, errors, logger: { info: at('info'), warn: at('warn'), error: at('error') } };
}

// Fresh database (SQLite in memory, or Postgres with TEST_DB=postgres) + module instance for each test.
// `database` / `sequelize` let a test play several instances on one database (see setupCluster).
async function setup(options = {}) {
  const database = await openTestDatabase();
  const { sequelize } = database;
  const chain = options.chain || fakeChain();
  const paid = [];
  const log = recordingLogger();
  const payments = createCryptoPayments({
    sequelize,
    xpub: XPUB,
    chain,
    onPaid: async (payment) => { paid.push(payment); },
    logger: log.logger,
    ...options,
  });
  await payments.init();
  const Payment = payments.models.Payment;
  return {
    database,
    sequelize,
    chain,
    paid,
    errors: log.errors,
    logs: log.lines,
    payments,
    Payment,
    Transfer: payments.models.Transfer,
    // a customer sends `amount` to a payment's address (confirmed by default); opts: network, token, at, confirmed, txHash, logIndex
    pay: (p, amount, opts = {}) => chain.addTransfer({ network: p.network, token: p.token, address: p.address, amount, ...opts }),
    tick: (p) => payments.pollPending({ ids: [].concat(p).map((x) => x.id) }),
    status: async (p) => (await Payment.findByPk(p.id)).status,
    close: () => database.close(),
  };
}

// `count` module instances, each with its own connection, on ONE database and ONE fake chain:
// the tests' stand-in for several processes. Postgres only.
async function setupCluster(count, options = {}) {
  const first = await setup(options);
  const nodes = [first];
  for (let i = 1; i < count; i++) {
    const log = recordingLogger();
    const payments = createCryptoPayments({
      sequelize: first.database.connect(),
      xpub: XPUB,
      chain: first.chain,
      onPaid: async (payment) => { first.paid.push(payment); },
      logger: log.logger,
      ...options,
    });
    await payments.init();
    nodes.push({ payments, errors: log.errors, logs: log.lines, Payment: payments.models.Payment, Transfer: payments.models.Transfer });
  }
  return { nodes, ...first };
}

module.exports = { setup, setupCluster, recordingLogger, XPUB, ethers, fakeChain };
