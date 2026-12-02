const { isEnoughAmount } = require('./amount');
const { FINALIZED } = require('./networks');
const { createLogger } = require('./logger');

const DEFAULT_RESCAN_DEPTH_BLOCKS = 128; // blocks below the cursor that every pass reads again (a stale RPC answer may have hidden a Transfer)
const MAX_PIECES_PER_SCAN = 20; // one pass reads at most this many ranges per payment; the rest waits for the next pass
const MAX_TX_HASH_LENGTH = 80;

const isInRange = (value, from, to) => Number.isSafeInteger(value) && value >= from && value <= to;

// A reader answer is only a claim: take what is well formed and inside the asked range.
function isWellFormed(tr, fromBlock, toBlock) {
  return (
    tr &&
    isInRange(tr.blockNumber, fromBlock, toBlock) &&
    Number.isSafeInteger(tr.logIndex) && tr.logIndex >= 0 &&
    typeof tr.txHash === 'string' && tr.txHash.length > 0 && tr.txHash.length <= MAX_TX_HASH_LENGTH &&
    typeof tr.amount === 'number' && Number.isFinite(tr.amount) && tr.amount > 0 &&
    Number.isFinite(tr.blockTimeMs)
  );
}

// Reads incoming Transfers of a payment address and records them (see spec T1-T7).
// Policy (paid / expired) stays with the caller; this part only keeps the books:
// every Transfer once (unique index), a cursor per payment, in-time or late by block time.
function createScanner({ chain, networks, models: { Payment, Transfer }, sequelize, cfg, logger, now = Date.now }) {
  const log = createLogger(logger);
  // Newest block that is deep enough to trust. Throws if the chain does not answer.
  async function safeBlockOf(network) {
    const { confirmations } = networks[network];
    const head = await chain.getHeadBlock({ network });
    if (!Number.isSafeInteger(head)) throw new Error('bad head block from the chain reader');
    if (confirmations === FINALIZED) return Math.min(head, await chain.getFinalizedBlock({ network }));
    return head - confirmations;
  }

  // What the payment has got: `counted` (in time) and `all` (with late ones), hash of the last counted Transfer.
  async function totalsOf(paymentId, transaction) {
    const rows = await Transfer.findAll({ where: { paymentId }, order: [['blockNumber', 'ASC'], ['logIndex', 'ASC']], transaction });
    const totals = { counted: 0, all: 0, lastTxHash: null };
    for (const row of rows) {
      const amount = Number(row.amountUsdt);
      totals.all += amount;
      if (!row.late) {
        totals.counted += amount;
        totals.lastTxHash = row.txHash;
      }
    }
    return totals;
  }

  // Saves one range: new Transfers + the cursor, in one transaction. `window.closesAtMs` may grow (first underpay).
  async function recordPiece(row, transfers, cursor, window) {
    const events = []; // written to the log after the commit: a rolled back piece did not happen
    await sequelize.transaction(async (t) => {
      const before = await totalsOf(row.id, t);
      const expected = Number(row.amountUsdt);
      let counted = before.counted;
      const closesBefore = window.closesAtMs;

      for (const tr of transfers) {
        const known = await Transfer.findOne({ where: { network: row.network, txHash: tr.txHash, logIndex: tr.logIndex }, transaction: t });
        if (known) continue;
        const late = tr.blockTimeMs > window.closesAtMs;
        const fields = { paymentId: row.id, network: row.network, txHash: tr.txHash, logIndex: tr.logIndex, amountUsdt: tr.amount };
        events.push(late ? ['warn', 'transfer.late', fields] : ['info', 'transfer.credited', fields]);
        await Transfer.create(
          { paymentId: row.id, network: row.network, txHash: tr.txHash, logIndex: tr.logIndex, blockNumber: tr.blockNumber, amountUsdt: tr.amount, blockTime: new Date(tr.blockTimeMs), late },
          { transaction: t }
        );
        if (late) continue;
        // The first money that is not enough gives the customer time to top up (once).
        if (counted === 0 && window.canExtend && !isEnoughAmount(tr.amount, expected)) {
          window.closesAtMs = Math.max(window.closesAtMs, now() + cfg.topupWindowMs + cfg.graceMs);
        }
        counted += tr.amount;
      }

      const update = { scannedBlock: cursor };
      if (counted !== before.counted) update.seenAmountUsdt = counted;
      if (window.closesAtMs !== closesBefore) update.expiresAt = new Date(window.closesAtMs);
      await Payment.update(update, { where: { id: row.id, status: row.status }, transaction: t });
    });
    for (const [level, event, fields] of events) log[level](event, fields);
  }

  // Reads up to `safeBlock`, starting `cfg.rescanDepthBlocks` below the cursor (never below startBlock): Transfers that
  // were already saved are skipped, a Transfer that an earlier stale answer hid is found. The cursor only moves forward.
  // `fromBlock` (manual rescan) starts there instead, but never above the cursor (unread blocks are never skipped) and never
  // below startBlock; the cursor then follows the saved ranges from that block on.
  // Returns { caughtUp, fromBlock }: caughtUp is false if the pass limit stopped it.
  // Throws if the chain fails; the cursor stays where the last saved range ended.
  async function scanPayment(row, safeBlock, { fromBlock: requested } = {}) {
    const closesAtMs = new Date(row.expiresAt).getTime();
    const window = { closesAtMs, canExtend: row.status === 'pending' && now() <= closesAtMs };
    const startBlock = Number(row.startBlock);
    let cursor = Number(row.scannedBlock);
    let from = Math.max(startBlock, requested === undefined ? cursor + 1 - cfg.rescanDepthBlocks : Math.min(requested, cursor + 1));
    const firstBlock = from;
    if (requested !== undefined) cursor = from - 1;
    for (let pieces = 0; from <= safeBlock && pieces < MAX_PIECES_PER_SCAN; pieces++) {
      const to = Math.min(from + cfg.maxLogRangeBlocks - 1, safeBlock);
      const answer = await chain.getTransfers({ network: row.network, token: row.token, address: row.address, fromBlock: from, toBlock: to });
      const transfers = (Array.isArray(answer) ? answer : [])
        .filter((tr) => isWellFormed(tr, from, to))
        .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      cursor = Math.max(cursor, to);
      await recordPiece(row, transfers, cursor, window);
      from = to + 1;
    }
    return { caughtUp: from > safeBlock, fromBlock: firstBlock };
  }

  return { safeBlockOf, scanPayment, totalsOf };
}

module.exports = { createScanner, DEFAULT_RESCAN_DEPTH_BLOCKS };
