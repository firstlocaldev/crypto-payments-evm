const { Op, QueryTypes } = require('sequelize');

const isPostgres = (sequelize) => sequelize.getDialect() === 'postgres';

// Serialises work on one key between ALL processes that use the database (Postgres only; released at commit).
// Other dialects have a single writer or are for tests: nothing to do there.
async function lockKey(sequelize, transaction, key) {
  if (!isPostgres(sequelize)) return;
  await sequelize.query('SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))', { replacements: { key }, transaction, type: QueryTypes.SELECT });
}

// A polling pass takes a payment for `leaseMs` before it reads the chain for it, so two processes never
// work on one payment at the same time. A process that dies leaves a lease that simply runs out.
function createLeases({ Payment, leaseMs, now = Date.now }) {
  return {
    // The lease (its end time, it is also the token for release) or null = the payment is not ours.
    // Atomic: only one UPDATE can match a free or expired lease.
    async acquire(id, status) {
      const until = new Date(now() + leaseMs);
      const [taken] = await Payment.update(
        { lockedUntil: until },
        { where: { id, status, [Op.or]: [{ lockedUntil: null }, { lockedUntil: { [Op.lt]: new Date(now()) } }] }, silent: true }
      );
      return taken === 1 ? until : null;
    },
    // Gives back only OUR lease: if it ran out and another process took the payment, that lease stays.
    release: (id, lease) => Payment.update({ lockedUntil: null }, { where: { id, lockedUntil: lease }, silent: true }),
  };
}

module.exports = { lockKey, createLeases };
