const { remainingAmount } = require('./amount');

// What a payment looks like to whom.
function createShapes({ cfg }) {
  // For the end customer: nothing internal (no owner, meta, tx hash).
  function clientShape(row) {
    const seen = row.seenAmountUsdt == null ? null : Number(row.seenAmountUsdt);
    return {
      id: row.id,
      status: row.status,
      amountUsdt: Number(row.amountUsdt),
      address: row.address,
      network: row.network,
      token: row.token,
      expiresAt: new Date(new Date(row.expiresAt).getTime() - cfg.graceMs), // what the customer sees
      closesAt: row.expiresAt, // real limit, after it money is no longer credited
      seenAmountUsdt: seen,
      remainingUsdt: seen == null ? null : remainingAmount(seen, row.amountUsdt),
      paidAmountUsdt: row.paidAmountUsdt == null ? null : Number(row.paidAmountUsdt),
    };
  }

  // For the host app (onPaid): everything.
  function fullRecord(row) {
    return {
      id: row.id,
      ownerId: row.ownerId,
      network: row.network,
      token: row.token,
      address: row.address,
      amountUsdt: Number(row.amountUsdt),
      paidAmountUsdt: row.paidAmountUsdt == null ? null : Number(row.paidAmountUsdt),
      txHash: row.txHash,
      meta: row.meta,
      status: row.status,
      createdAt: row.createdAt,
      paidAt: row.paidAt,
    };
  }

  return { clientShape, fullRecord };
}

module.exports = { createShapes };
