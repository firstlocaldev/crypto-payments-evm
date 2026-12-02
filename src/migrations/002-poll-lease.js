const { DataTypes } = require('sequelize');

// A polling pass leases a payment (see locks.js), so several processes can poll one database.
module.exports = {
  version: 2,
  name: 'payment poll lease',
  async up({ queryInterface: qi, transaction }) {
    await qi.addColumn('crypto_payments', 'lockedUntil', { type: DataTypes.DATE, allowNull: true }, { transaction });
  },
};
