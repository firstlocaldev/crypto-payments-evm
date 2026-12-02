const { DataTypes } = require('sequelize');

// Why and since when the scan of a payment fails (see findStuckPayments). Empty while the scan works.
module.exports = {
  version: 4,
  name: 'payment scan failure',
  async up({ queryInterface: qi, transaction }) {
    await qi.addColumn('crypto_payments', 'scanErrorCode', { type: DataTypes.STRING(32), allowNull: true }, { transaction });
    await qi.addColumn('crypto_payments', 'scanError', { type: DataTypes.STRING(255), allowNull: true }, { transaction });
    await qi.addColumn('crypto_payments', 'scanErrorAt', { type: DataTypes.DATE, allowNull: true }, { transaction });
  },
};
