const { DataTypes } = require('sequelize');

// The schema of the first release: payments, the address counter, the Transfers that reached a payment.
// Frozen on purpose: later changes are new migrations, never edits of this file.
module.exports = {
  version: 1,
  name: 'initial schema',
  async up({ queryInterface: qi, transaction }) {
    const stamps = { createdAt: { type: DataTypes.DATE, allowNull: false }, updatedAt: { type: DataTypes.DATE, allowNull: false } };

    await qi.createTable('crypto_payments', {
      id: { type: DataTypes.UUID, primaryKey: true },
      ownerId: { type: DataTypes.STRING(128), allowNull: false },
      network: { type: DataTypes.STRING(16), allowNull: false },
      token: { type: DataTypes.STRING(16), allowNull: false },
      address: { type: DataTypes.STRING(64), allowNull: false, unique: true },
      amountUsdt: { type: DataTypes.DECIMAL(20, 6), allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'pending' },
      startBlock: { type: DataTypes.INTEGER, allowNull: false },
      scannedBlock: { type: DataTypes.INTEGER, allowNull: false },
      seenAmountUsdt: { type: DataTypes.DECIMAL(38, 18), allowNull: true },
      paidAmountUsdt: { type: DataTypes.DECIMAL(38, 18), allowNull: true },
      txHash: { type: DataTypes.STRING(80), allowNull: true },
      meta: { type: DataTypes.JSON, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
      paidAt: { type: DataTypes.DATE, allowNull: true },
      claimedAt: { type: DataTypes.DATE, allowNull: true },
      notifiedAt: { type: DataTypes.DATE, allowNull: true },
      ...stamps,
    }, { transaction });
    await qi.addIndex('crypto_payments', ['ownerId', 'status'], { name: 'crypto_payments_owner_status', transaction });
    await qi.addIndex('crypto_payments', ['status'], { name: 'crypto_payments_status', transaction });

    await qi.createTable('crypto_wallet_index', {
      key: { type: DataTypes.STRING(16), primaryKey: true },
      nextIndex: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    }, { transaction });

    await qi.createTable('crypto_transfers', {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      paymentId: { type: DataTypes.UUID, allowNull: false },
      network: { type: DataTypes.STRING(16), allowNull: false },
      txHash: { type: DataTypes.STRING(80), allowNull: false },
      logIndex: { type: DataTypes.INTEGER, allowNull: false },
      blockNumber: { type: DataTypes.INTEGER, allowNull: false },
      amountUsdt: { type: DataTypes.DECIMAL(38, 18), allowNull: false },
      blockTime: { type: DataTypes.DATE, allowNull: false },
      late: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      ...stamps,
    }, { transaction });
    await qi.addIndex('crypto_transfers', ['network', 'txHash', 'logIndex'], { name: 'crypto_transfers_unique_log', unique: true, transaction });
    await qi.addIndex('crypto_transfers', ['paymentId'], { name: 'crypto_transfers_payment', transaction });
  },
};
