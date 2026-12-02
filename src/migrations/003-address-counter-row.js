const { QueryTypes } = require('sequelize');
const { EVM_COUNTER_KEY, FIRST_INDEX } = require('../address-counter');

// The counter row must exist before the first payment: the index is taken with one UPDATE, no find-or-create.
module.exports = {
  version: 3,
  name: 'address counter row',
  async up({ sequelize, transaction }) {
    await sequelize.query(
      'INSERT INTO crypto_wallet_index ("key", "nextIndex") SELECT :key, :first WHERE NOT EXISTS (SELECT 1 FROM crypto_wallet_index WHERE "key" = :key)',
      { replacements: { key: EVM_COUNTER_KEY, first: FIRST_INDEX }, transaction, type: QueryTypes.INSERT }
    );
  },
};
