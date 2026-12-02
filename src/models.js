const { DataTypes } = require('sequelize');

// Three tables, defined inside the sequelize instance you pass in. They are created by the migrations (src/migrations),
// not by sync(): a change here needs a new migration.
function defineModels(sequelize) {
  const Payment = sequelize.define(
    'CryptoPayment',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      ownerId: { type: DataTypes.STRING(128), allowNull: false },
      network: { type: DataTypes.STRING(16), allowNull: false },
      token: { type: DataTypes.STRING(16), allowNull: false },
      address: { type: DataTypes.STRING(64), allowNull: false, unique: true },
      amountUsdt: { type: DataTypes.DECIMAL(20, 6), allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'pending' }, // pending | paid | expired
      // 18 decimals: BSC tokens have 18; rounding to 6 would show "nothing missing" for an incomplete payment
      startBlock: { type: DataTypes.INTEGER, allowNull: false }, // chain head when the payment was created: earlier blocks never count
      scannedBlock: { type: DataTypes.INTEGER, allowNull: false }, // cursor: logs up to this block are already read
      seenAmountUsdt: { type: DataTypes.DECIMAL(38, 18), allowNull: true }, // what counted so far (sum of Transfers in time)
      paidAmountUsdt: { type: DataTypes.DECIMAL(38, 18), allowNull: true },
      txHash: { type: DataTypes.STRING(80), allowNull: true },
      meta: { type: DataTypes.JSON, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: false }, // real close time (window + grace)
      paidAt: { type: DataTypes.DATE, allowNull: true },
      lockedUntil: { type: DataTypes.DATE, allowNull: true }, // a polling pass works on this payment until then (lease, see locks.js)
      claimedAt: { type: DataTypes.DATE, allowNull: true }, // onPaid is being called (claim for exactly-once delivery)
      notifiedAt: { type: DataTypes.DATE, allowNull: true }, // onPaid finished without error
      scanErrorCode: { type: DataTypes.STRING(32), allowNull: true }, // the scan keeps failing: why (SCAN_FAILURE) ...
      scanError: { type: DataTypes.STRING(255), allowNull: true }, // ... a short reason, without urls ...
      scanErrorAt: { type: DataTypes.DATE, allowNull: true }, // ... and since when; all three are empty while the scan works
    },
    {
      tableName: 'crypto_payments',
      indexes: [{ fields: ['ownerId', 'status'] }, { fields: ['status'] }],
    }
  );

  // One shared counter for all EVM networks (the same xpub gives the same address on every one).
  const WalletIndex = sequelize.define(
    'CryptoWalletIndex',
    {
      key: { type: DataTypes.STRING(16), primaryKey: true },
      nextIndex: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    },
    { tableName: 'crypto_wallet_index', timestamps: false }
  );

  // One row per Transfer log that reached a payment address. The unique index makes counting once a database fact.
  const Transfer = sequelize.define(
    'CryptoTransfer',
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      paymentId: { type: DataTypes.UUID, allowNull: false },
      network: { type: DataTypes.STRING(16), allowNull: false },
      txHash: { type: DataTypes.STRING(80), allowNull: false },
      logIndex: { type: DataTypes.INTEGER, allowNull: false },
      blockNumber: { type: DataTypes.INTEGER, allowNull: false },
      amountUsdt: { type: DataTypes.DECIMAL(38, 18), allowNull: false },
      blockTime: { type: DataTypes.DATE, allowNull: false },
      late: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }, // block is after the payment's close time: not counted
    },
    {
      tableName: 'crypto_transfers',
      indexes: [{ unique: true, fields: ['network', 'txHash', 'logIndex'] }, { fields: ['paymentId'] }],
    }
  );

  return { Payment, WalletIndex, Transfer };
}

module.exports = { defineModels };
