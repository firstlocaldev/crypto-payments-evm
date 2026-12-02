const { Op } = require('sequelize');
const { isEnoughAmount } = require('./amount');
const { PaymentError, SCAN_FAILURE } = require('./errors');
const { createLogger, describeError } = require('./logger');
const { isUuid } = require('./validation');

const LATE_REPORT_LIMIT = 200;

const isScanFailureCode = (code) => Object.values(SCAN_FAILURE).includes(code);

// Reading the chain for open and expired payments: the polling pass, the late-money report.
// `markPaid` and the queue come from the caller (they are shared with the rest of the module).
function createPoller({ Payment, chain, scanner, leases, markPaid, serialPoll, logger }) {
  const log = createLogger(logger);

  async function expire(row) {
    const [changed] = await Payment.update({ status: 'expired' }, { where: { id: row.id, status: 'pending' } });
    if (changed) log.info('payment.expired', { paymentId: row.id, network: row.network });
  }

  // What the scan of a payment last failed with (findStuckPayments reads it). The start of the failure is kept.
  async function recordScanFailure(row, err) {
    const code = err && isScanFailureCode(err.code) ? err.code : SCAN_FAILURE.RPC_FAILING;
    await Payment.update({ scanErrorCode: code, scanError: describeError(err) }, { where: { id: row.id }, silent: true });
    await Payment.update({ scanErrorAt: new Date() }, { where: { id: row.id, scanErrorAt: null }, silent: true });
  }
  const clearScanFailure = (id) =>
    Payment.update({ scanErrorCode: null, scanError: null, scanErrorAt: null }, { where: { id, scanErrorCode: { [Op.ne]: null } }, silent: true });

  // One pass asks each network for its safe block once, not once per payment.
  const createPassContext = () => {
    const safeBlocks = new Map();
    return {
      safeBlock(network) {
        if (!safeBlocks.has(network)) safeBlocks.set(network, scanner.safeBlockOf(network));
        return safeBlocks.get(network);
      },
    };
  };

  // Closed for good: past closesAt AND the newest block we trust is newer than closesAt too,
  // so every block that could hold an in-time Transfer has been read.
  async function isSettledAfterClose(row, safeBlock) {
    const closesAt = new Date(row.expiresAt).getTime();
    if (closesAt >= Date.now()) return false;
    return (await chain.getBlockTime({ network: row.network, blockNumber: safeBlock })) > closesAt;
  }

  // Reads the payment and decides: paid, expired or still waiting. `scanOptions.fromBlock` = manual rescan.
  async function checkOne(row, pass, scanOptions) {
    const safeBlock = await pass.safeBlock(row.network); // a chain error here leaves the payment alone
    const { caughtUp, fromBlock } = await scanner.scanPayment(row, safeBlock, scanOptions);
    await row.reload();
    if (row.status !== 'pending') return { caughtUp, fromBlock };

    const { counted, lastTxHash } = await scanner.totalsOf(row.id);
    if (isEnoughAmount(counted, Number(row.amountUsdt))) {
      await markPaid(row.id, { receivedAmount: counted, txHash: lastTxHash });
    } else if (caughtUp && (await isSettledAfterClose(row, safeBlock))) {
      await expire(row);
    }
    return { caughtUp, fromBlock };
  }

  // Runs `work(row)` for a payment this process has leased (see locks.js). Skips it if another process holds the
  // lease, or finished the payment between our list and our lease. The lease is always given back.
  async function withLease(row, status, work) {
    const lease = await leases.acquire(row.id, status);
    if (!lease) return undefined;
    try {
      await row.reload();
      if (row.status !== status) return undefined;
      return await work(row);
    } finally {
      await leases.release(row.id, lease).catch(() => {});
    }
  }

  // Checks pending payments. `ids` limits the check to specific payments (tests, manual checks).
  const pollPendingPass = async ({ ids } = {}) => {
    const where = { status: 'pending' };
    if (ids) where.id = ids.filter(isUuid);
    const rows = await Payment.findAll({ where, order: [['createdAt', 'ASC']] });
    const pass = createPassContext();
    for (const row of rows) {
      try {
        await withLease(row, 'pending', async (leased) => {
          await checkOne(leased, pass);
          await clearScanFailure(leased.id);
        });
      } catch (err) {
        log.error('poll.failed', { paymentId: row.id, reason: describeError(err) });
        await recordScanFailure(row, err).catch(() => {}); // the failure note must not break the pass
      }
    }
  };

  // Expired payments that got Transfers: not credited automatically, a human decides (refund / credit).
  // Reads the new blocks of expired payments first, so money that came after the expiry is found.
  async function findLatePaymentsPass({ ids } = {}) {
    const where = { status: 'expired' };
    if (ids) where.id = ids.filter(isUuid);
    const rows = await Payment.findAll({ where, order: [['createdAt', 'DESC']], limit: LATE_REPORT_LIMIT });
    const pass = createPassContext();
    const late = [];
    for (const row of rows) {
      try {
        await withLease(row, 'expired', async (leased) => {
          await scanner.scanPayment(leased, await pass.safeBlock(leased.network));
          const { all } = await scanner.totalsOf(leased.id);
          if (all > 0) {
            late.push({ id: leased.id, ownerId: leased.ownerId, address: leased.address, network: leased.network, token: leased.token, balance: all });
          }
        });
      } catch (err) {
        log.error('late.check_failed', { paymentId: row.id, reason: describeError(err) });
      }
    }
    return late;
  }

  // Manual "read it again from block N" (see spec W3). A pending payment is judged by the normal rules; an expired one is
  // only read: its Transfers are saved and findLatePayments lists them, a human decides (P9).
  async function rescanPaymentPass(id, options) {
    const fromBlock = options?.fromBlock;
    if (!isUuid(id)) throw new PaymentError(404, 'NOT_FOUND');
    if (fromBlock !== undefined && !Number.isSafeInteger(fromBlock)) throw new PaymentError(400, 'INVALID_BLOCK');
    const row = await Payment.findByPk(id);
    if (!row) throw new PaymentError(404, 'NOT_FOUND');
    if (row.status === 'paid') throw new PaymentError(409, 'ALREADY_PAID');

    const from = fromBlock === undefined ? Number(row.startBlock) : fromBlock;
    const result = await withLease(row, row.status, async (leased) => {
      const pass = createPassContext();
      let scan;
      if (leased.status === 'pending') {
        scan = await checkOne(leased, pass, { fromBlock: from });
        await clearScanFailure(leased.id);
      } else {
        scan = await scanner.scanPayment(leased, await pass.safeBlock(leased.network), { fromBlock: from });
      }
      await leased.reload();
      const { counted, all } = await scanner.totalsOf(leased.id);
      return { id: leased.id, status: leased.status, fromBlock: scan.fromBlock, caughtUp: scan.caughtUp, countedUsdt: counted, allUsdt: all };
    });
    if (!result) throw new PaymentError(409, 'PAYMENT_BUSY');
    log.info('payment.rescanned', { paymentId: id, network: row.network, fromBlock: result.fromBlock });
    return result;
  }

  return {
    rescanPayment: (id, opts) => serialPoll(() => rescanPaymentPass(id, opts)),
    pollPending: (opts) => serialPoll(() => pollPendingPass(opts)),
    findLatePayments: (opts) => serialPoll(() => findLatePaymentsPass(opts)),
  };
}

module.exports = { createPoller };
