const { DataTypes, QueryTypes } = require('sequelize');
const { lockKey } = require('../locks');

const VERSIONS_TABLE = 'crypto_schema_versions';
const MIGRATION_LOCK_KEY = 'crypto-payments-evm:migrate';
const LEGACY_TABLE = 'crypto_payments'; // exists in a database that the old init() (Model.sync) created
const LEGACY_VERSION = 1; // what such a database already has
const TRANSFERS_TABLE = 'crypto_transfers';
const FIRST_BUILD_COLUMN = 'startBlock'; // the first 0.1.0 builds counted a balance and had neither this column nor the transfers table

// Ordered list. Add a new file here, never edit an old one.
const MIGRATIONS = [require('./001-initial'), require('./002-poll-lease'), require('./003-address-counter-row'), require('./004-scan-failure')];

// Applies the missing migrations, all in one transaction (serialised between processes on Postgres).
// Returns the versions that were applied now: [] when the schema is current.
function createMigrator(sequelize, { migrations = MIGRATIONS } = {}) {
  const queryInterface = sequelize.getQueryInterface();

  async function appliedVersions(transaction) {
    const rows = await sequelize.query(`SELECT version FROM ${VERSIONS_TABLE}`, { transaction, type: QueryTypes.SELECT });
    return new Set(rows.map((r) => Number(r.version)));
  }

  const record = (migration, transaction) =>
    sequelize.query(`INSERT INTO ${VERSIONS_TABLE} (version, name, "appliedAt") VALUES (:version, :name, :appliedAt)`, {
      replacements: { version: migration.version, name: migration.name, appliedAt: new Date() },
      transaction,
      type: QueryTypes.INSERT,
    });

  // The earliest builds (0.1.0, balance based) cannot be upgraded: say so before touching anything.
  async function assertNotFirstBuild(transaction) {
    const columns = await queryInterface.describeTable(LEGACY_TABLE, { transaction });
    const hasTransfers = await queryInterface.tableExists(TRANSFERS_TABLE, { transaction });
    if (!Object.hasOwn(columns, FIRST_BUILD_COLUMN) || !hasTransfers) {
      throw new Error(
        `The table ${LEGACY_TABLE} comes from crypto-payments-evm 0.1.0 (balance based, no ${FIRST_BUILD_COLUMN} column or ${TRANSFERS_TABLE} table) and cannot be upgraded. ` +
        'Nothing was changed. Start with empty tables: back up and rename or drop the old crypto_* tables, then call migrate() again'
      );
    }
  }

  async function migrate() {
    return sequelize.transaction(async (transaction) => {
      await lockKey(sequelize, transaction, MIGRATION_LOCK_KEY);
      await queryInterface.createTable(VERSIONS_TABLE, {
        version: { type: DataTypes.INTEGER, primaryKey: true },
        name: { type: DataTypes.STRING(80), allowNull: false },
        appliedAt: { type: DataTypes.DATE, allowNull: false },
      }, { transaction });

      let applied = await appliedVersions(transaction);
      if (applied.size === 0 && (await queryInterface.tableExists(LEGACY_TABLE, { transaction }))) {
        await assertNotFirstBuild(transaction);
        // made by the old init(): the tables of version 1 are there, only record it
        await record(migrations.find((m) => m.version === LEGACY_VERSION), transaction);
        applied = await appliedVersions(transaction);
      }

      const done = [];
      for (const migration of migrations) {
        if (applied.has(migration.version)) continue;
        await migration.up({ sequelize, queryInterface, transaction });
        await record(migration, transaction);
        done.push(migration.version);
      }
      return done;
    });
  }

  return { migrate };
}

module.exports = { createMigrator, MIGRATIONS, VERSIONS_TABLE };
