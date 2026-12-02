const { Op } = require('sequelize');
const { STUCK_KIND } = require('./errors');
const { createLogger } = require('./logger');

const STUCK_REPORT_LIMIT = 200;

// What needs a human or a better RPC: onPaid that was never delivered, a poller that does not run,
// a chain that keeps failing, an RPC that lies or lags. Call it from your monitoring.
function createMonitoring({ Payment, cfg, logger }) {
  const log = createLogger(logger);

  async function findStuckPayments() {
    const onPaidBefore = new Date(Date.now() - cfg.stuckOnPaidAfterMs);
    const scanBefore = new Date(Date.now() - cfg.stuckScanAfterMs);
    const find = (where, order) => Payment.findAll({ where, order: [[order, 'ASC']], limit: STUCK_REPORT_LIMIT });
    const [undelivered, stalled, failing] = await Promise.all([
      find({ status: 'paid', notifiedAt: null, paidAt: { [Op.lt]: onPaidBefore } }, 'paidAt'),
      find({ status: 'pending', scanErrorCode: null, updatedAt: { [Op.lt]: scanBefore } }, 'updatedAt'),
      find({ status: 'pending', scanErrorCode: { [Op.ne]: null }, scanErrorAt: { [Op.lt]: scanBefore } }, 'scanErrorAt'),
    ]);
    const item = (row, kind, since, reason = null) => ({
      id: row.id, ownerId: row.ownerId, kind, network: row.network, token: row.token, address: row.address, since, reason,
    });
    const stuck = [
      ...undelivered.map((r) => item(r, STUCK_KIND.ONPAID_UNDELIVERED, r.paidAt)),
      ...stalled.map((r) => item(r, STUCK_KIND.SCAN_STALLED, r.updatedAt)),
      ...failing.map((r) => item(r, r.scanErrorCode, r.scanErrorAt, r.scanError)),
    ].slice(0, STUCK_REPORT_LIMIT);
    for (const s of stuck) log.warn('payment.stuck', { paymentId: s.id, kind: s.kind, network: s.network, since: new Date(s.since).toISOString(), reason: s.reason });
    return stuck;
  }

  return { findStuckPayments };
}

module.exports = { createMonitoring };
