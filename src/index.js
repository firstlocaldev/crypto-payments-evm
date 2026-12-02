const { Op } = require('sequelize');
const { defineModels } = require('./models');
const { buildNetworks } = require('./networks');
const { createEvmChain } = require('./chain');
const { createScanner, DEFAULT_RESCAN_DEPTH_BLOCKS } = require('./scanner');
const { DEFAULT_MAX_HEAD_LAG_BLOCKS } = require('./rpc');
const { createPoller } = require('./polling');
const { createMonitoring } = require('./monitoring');
const { createMigrator } = require('./migrations');
const { lockKey, createLeases } = require('./locks');
const { claimNextIndex } = require('./address-counter');
const { createValidators, parseXpub, positive, stableStringify, isUuid } = require('./validation');
const { createShapes } = require('./shapes');
const { withTimeout } = require('./timeout');
const { PaymentError } = require('./errors');
const { createLogger, describeError } = require('./logger');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const REDELIVER_LIMIT = 100;

const DEFAULTS = {
  paymentWindowMs: 30 * MINUTE, // time the client sees
  graceMs: 15 * MINUTE, // hidden extra time: a transfer sent in time may arrive late
  topupWindowMs: 24 * HOUR, // time to top up after an underpay
  reuseMinLeftMs: 10 * MINUTE, // give the same payment again only if this much time is left
  maxAmountUsdt: 10000,
  maxPendingPerOwner: 3,
  maxNewPerDay: 6,
  onPaidTimeoutMs: 60 * SECOND, // a hanging onPaid is given up after this and retried later
  rpcTimeoutMs: 10 * SECOND, // one RPC request
  rpcAttempts: 2, // tries per RPC url before the next url is used
  rpcRetryDelayMs: 500, // pause between tries
  maxLogRangeBlocks: 2000, // public RPCs refuse huge log ranges
  rescanDepthBlocks: DEFAULT_RESCAN_DEPTH_BLOCKS, // every pass reads this many blocks below the cursor again
  maxHeadLagBlocks: DEFAULT_MAX_HEAD_LAG_BLOCKS, // an RPC url this far behind the others is dropped
  pollLeaseMs: 5 * MINUTE, // a polling pass owns a payment this long; a crashed process loses it after this
  stuckOnPaidAfterMs: 10 * MINUTE, // a paid payment whose onPaid is still not done after this is "stuck"
  stuckScanAfterMs: 10 * MINUTE, // a pending payment that is not scanned (or whose scan fails) for this long is "stuck"
};

function createCryptoPayments(options = {}) {
  const { sequelize, xpub, onPaid, chain: customChain } = options;
  const log = createLogger(options.logger);
  if (!sequelize || typeof sequelize.define !== 'function') throw new Error('Option sequelize is required: pass your Sequelize instance, e.g. new Sequelize(DATABASE_URL)');
  if (typeof onPaid !== 'function') throw new Error('Option onPaid is required: pass async (payment) => { ... } that gives the customer what they paid for (it may run twice, use payment.id as the key)');
  const accountNode = parseXpub(xpub);

  const cfg = {};
  for (const [name, def] of Object.entries(DEFAULTS)) cfg[name] = positive(name, options[name] ?? def);
  const networks = buildNetworks({ networks: options.networks, rpcUrls: options.rpcUrls, tokens: options.tokens, confirmations: options.confirmations });
  const chain = customChain || createEvmChain(networks, { timeoutMs: cfg.rpcTimeoutMs, attempts: cfg.rpcAttempts, retryDelayMs: cfg.rpcRetryDelayMs, maxHeadLagBlocks: cfg.maxHeadLagBlocks, logger: log });
  const { Payment, WalletIndex, Transfer } = defineModels(sequelize);
  const scanner = createScanner({ chain, networks, models: { Payment, Transfer }, sequelize, cfg, logger: log });
  const leases = createLeases({ Payment, leaseMs: cfg.pollLeaseMs });
  const migrator = createMigrator(sequelize);
  const supportsRowLock = sequelize.getDialect() === 'postgres'; // SQLite has a single writer; MySQL is not supported (see README)
  const lockOf = (t) => (supportsRowLock ? t.LOCK.UPDATE : undefined);

  // Only an optimisation (fewer clashes inside one process). Between processes the database decides:
  // advisory lock per owner, atomic address counter, row locks, poll leases.
  const createQueue = () => {
    let queue = Promise.resolve();
    return (fn) => {
      const run = queue.then(fn, fn);
      queue = run.catch(() => {});
      return run;
    };
  };
  const serial = createQueue();
  const serialPoll = createQueue(); // one polling pass at a time
  const { normalizeOwner, normalizeAmount, assertSupported, normalizeMeta } = createValidators({ cfg, networks });
  const { clientShape, fullRecord } = createShapes({ cfg });
  const { pollPending, findLatePayments, rescanPayment } = createPoller({ Payment, chain, scanner, leases, markPaid, serialPoll, logger: log });
  const { findStuckPayments } = createMonitoring({ Payment, cfg, logger: log });

  // ---- addresses ----
  async function claimAddress(t) {
    const index = await claimNextIndex(sequelize, t);
    return accountNode.derivePath(`0/${index}`).address;
  }

  // ---- create ----
  async function createPayment({ ownerId, amountUsdt, network, token, meta } = {}) {
    const owner = normalizeOwner(ownerId);
    const amount = normalizeAmount(amountUsdt);
    assertSupported(network, token);
    const cleanMeta = normalizeMeta(meta);

    let created = null;
    const shape = await serial(() =>
      sequelize.transaction(async (t) => {
        await lockKey(sequelize, t, `owner:${owner}`); // limits and reuse are checked for this owner by one process at a time
        const now = Date.now();
        const metaKey = stableStringify(cleanMeta);
        const open = await Payment.findAll({
          where: { ownerId: owner, status: 'pending', expiresAt: { [Op.gt]: new Date(now) } },
          order: [['createdAt', 'DESC']],
          transaction: t,
          lock: lockOf(t),
        });

        const reusable = open.find(
          (p) =>
            p.network === network &&
            p.token === token &&
            // only an identical request: same amount and same meta (a partly paid one too: top up the same address)
            Number(p.amountUsdt) === amount &&
            stableStringify(p.meta) === metaKey &&
            new Date(p.expiresAt).getTime() - cfg.graceMs - now >= cfg.reuseMinLeftMs
        );
        if (reusable) return clientShape(reusable);

        if (open.length >= cfg.maxPendingPerOwner) throw new PaymentError(429, 'TOO_MANY_PENDING');
        const createdToday = await Payment.count({
          where: { ownerId: owner, createdAt: { [Op.gt]: new Date(now - 24 * HOUR) } },
          transaction: t,
        });
        if (createdToday >= cfg.maxNewPerDay) throw new PaymentError(429, 'TOO_MANY_PAYMENTS_TODAY');

        // Only Transfers from this block on count: what the address got before is not the customer's money.
        // No answer from the chain = no payment. The chain is asked before the address is taken, so the
        // counter row is locked only for the short time between the two statements and the commit.
        let startBlock;
        try {
          startBlock = await chain.getHeadBlock({ network });
        } catch (err) {
          log.error('chain.unavailable', { reason: describeError(err) });
          throw new PaymentError(503, 'CHAIN_UNAVAILABLE');
        }
        if (!Number.isSafeInteger(startBlock) || startBlock < 1) throw new PaymentError(503, 'CHAIN_UNAVAILABLE');
        const address = await claimAddress(t);
        const row = await Payment.create(
          {
            ownerId: owner,
            network,
            token,
            address,
            amountUsdt: amount,
            startBlock,
            scannedBlock: startBlock - 1,
            status: 'pending',
            meta: cleanMeta,
            expiresAt: new Date(now + cfg.paymentWindowMs + cfg.graceMs),
          },
          { transaction: t }
        );
        created = row;
        return clientShape(row);
      })
    );
    if (created) log.info('payment.created', { paymentId: created.id, network: created.network, token: created.token });
    return shape;
  }

  async function getStatus(id, ownerId) {
    let owner;
    try {
      owner = normalizeOwner(ownerId);
    } catch {
      throw new PaymentError(404, 'NOT_FOUND');
    }
    if (!isUuid(id)) throw new PaymentError(404, 'NOT_FOUND');
    const row = await Payment.findOne({ where: { id, ownerId: owner } });
    if (!row) throw new PaymentError(404, 'NOT_FOUND');
    return clientShape(row);
  }

  // ---- crediting ----
  // onPaid runs for a payment only after an atomic claim (UPDATE ... WHERE notifiedAt IS NULL): of any number of
  // callers (timer, manual redeliver, other loops) exactly one wins. A claim older than the timeout counts as dead
  // (the process died), so a crashed delivery is retried. A hung onPaid that finishes after the timeout may overlap
  // with the retry: that is why onPaid must be idempotent.
  async function deliver(id) {
    const [claimed] = await Payment.update(
      { claimedAt: new Date() },
      {
        where: {
          id,
          status: 'paid',
          notifiedAt: null,
          [Op.or]: [{ claimedAt: null }, { claimedAt: { [Op.lt]: new Date(Date.now() - cfg.onPaidTimeoutMs) } }],
        },
      }
    );
    if (!claimed) return;
    try {
      const row = await Payment.findByPk(id);
      await withTimeout(Promise.resolve().then(() => onPaid(fullRecord(row))), cfg.onPaidTimeoutMs, 'onPaid timed out');
      await Payment.update({ notifiedAt: new Date() }, { where: { id } });
    } catch (err) {
      log.error('onpaid.failed', { paymentId: id, reason: describeError(err) });
      await Payment.update({ claimedAt: null }, { where: { id, notifiedAt: null } }).catch(() => {});
    }
  }

  // Marks a payment as paid exactly once (row lock + status check in one transaction),
  // then calls onPaid. Safe to call again: a paid payment is returned untouched.
  // An expired payment is refused unless `allowExpired: true` (manual credit of a late transfer).
  async function markPaid(id, { receivedAmount, txHash, allowExpired = false } = {}) {
    if (!isUuid(id)) throw new PaymentError(404, 'NOT_FOUND');
    if (receivedAmount != null && !(Number.isFinite(receivedAmount) && receivedAmount >= 0)) throw new PaymentError(400, 'INVALID_AMOUNT');

    const { row, newlyPaid } = await serial(() =>
      sequelize.transaction(async (t) => {
        const found = await Payment.findByPk(id, { transaction: t, lock: lockOf(t) });
        if (!found) throw new PaymentError(404, 'NOT_FOUND');
        if (found.status === 'paid') return { row: found, newlyPaid: false };
        // an expired payment is credited only by a human on purpose (allowExpired), never by the poller
        if (found.status === 'expired' && !allowExpired) throw new PaymentError(409, 'PAYMENT_EXPIRED');
        found.status = 'paid';
        found.paidAmountUsdt = receivedAmount ?? null;
        found.txHash = txHash ?? found.txHash;
        found.paidAt = new Date();
        await found.save({ transaction: t });
        return { row: found, newlyPaid: true };
      })
    );
    if (newlyPaid) {
      log.info('payment.paid', { paymentId: id, network: row.network, txHash: row.txHash, amountUsdt: row.paidAmountUsdt == null ? null : Number(row.paidAmountUsdt) });
      await deliver(id);
    }
    return fullRecord(row);
  }

  // Calls onPaid again for paid payments where it failed (or the process died before it finished).
  // Your onPaid must therefore be idempotent: use payment.id as the key.
  async function redeliverPaid() {
    const rows = await Payment.findAll({ where: { status: 'paid', notifiedAt: null }, order: [['paidAt', 'ASC']], limit: REDELIVER_LIMIT });
    for (const row of rows) await deliver(row.id);
    return rows.length;
  }

  // Simple timer: poll + redeliver every N ms. Skips a round if the previous one is still running.
  let timer = null;
  function startPolling(intervalMs = 20000) {
    positive('intervalMs', intervalMs);
    if (timer) return;
    let running = false;
    timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await pollPending();
        await redeliverPaid();
      } catch (err) {
        log.error('polling.round_failed', { reason: describeError(err) });
      } finally {
        running = false;
      }
    }, intervalMs);
    timer.unref();
  }
  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  // Brings the tables to the current schema (see src/migrations). Safe to call on every start, from any number of processes.
  const migrate = () => migrator.migrate();

  const supportedOptions = () =>
    Object.entries(networks).map(([network, n]) => ({ network, tokens: Object.keys(n.tokens) }));

  return {
    init: migrate, // the same: there is no other way to create the tables
    migrate,
    createPayment,
    getStatus,
    markPaid,
    pollPending,
    rescanPayment,
    findLatePayments,
    findStuckPayments,
    redeliverPaid,
    startPolling,
    stopPolling,
    supportedOptions,
    models: { Payment, WalletIndex, Transfer },
  };
}

module.exports = { createCryptoPayments, PaymentError };
