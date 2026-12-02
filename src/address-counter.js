const { QueryTypes } = require('sequelize');

const EVM_COUNTER_KEY = 'EVM';
const FIRST_INDEX = 1; // index 0 is the main wallet address that you sweep funds to: never handed out

// Hands out the next address index. One atomic UPDATE ... RETURNING on the counter row: no read-then-write,
// so any number of processes get different numbers. Inside a transaction the number is rolled back with it.
async function claimNextIndex(sequelize, transaction) {
  const [row] = await sequelize.query(
    'UPDATE crypto_wallet_index SET "nextIndex" = "nextIndex" + 1 WHERE "key" = :key RETURNING "nextIndex"',
    { replacements: { key: EVM_COUNTER_KEY }, transaction, type: QueryTypes.SELECT }
  );
  if (!row) throw new Error('Address counter row is missing: call payments.migrate() once at start, before creating payments');
  return Math.max(Number(row.nextIndex) - 1, FIRST_INDEX);
}

module.exports = { claimNextIndex, EVM_COUNTER_KEY, FIRST_INDEX };
