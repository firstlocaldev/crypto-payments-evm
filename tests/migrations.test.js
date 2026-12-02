// Spec G1-G4: schema versions instead of Model.sync(). Runs on SQLite and on Postgres.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createCryptoPayments } = require('../src');
const { defineModels } = require('../src/models');
const { openTestDatabase, isPostgres } = require('./db');
const { XPUB } = require('./helpers');

const VERSIONS_TABLE = 'crypto_schema_versions';
const LATEST_VERSION = 4;

const moduleOn = (sequelize) => createCryptoPayments({ sequelize, xpub: XPUB, chain: {}, onPaid() {}, logger: { error() {} } });
const versionsOf = async (sequelize) =>
  (await sequelize.query(`SELECT version FROM ${VERSIONS_TABLE} ORDER BY version`, { type: 'SELECT' })).map((r) => Number(r.version));

describe('G1 migrate() is idempotent', () => {
  test('first run applies everything, the second changes nothing; init() is the same', async () => {
    const db = await openTestDatabase();
    const payments = moduleOn(db.sequelize);
    assert.deepEqual(await payments.migrate(), [1, 2, 3, 4]);
    assert.deepEqual(await payments.migrate(), []);
    await payments.init();
    assert.deepEqual(await versionsOf(db.sequelize), [1, 2, 3, 4]);
    assert.equal(LATEST_VERSION, 4);
    await db.close();
  });

  test('the counter row is in place after migrating, the module works', async () => {
    const db = await openTestDatabase();
    const payments = moduleOn(db.sequelize);
    await payments.migrate();
    const row = await payments.models.WalletIndex.findByPk('EVM');
    assert.equal(row.nextIndex, 1);
    await db.close();
  });

  test('(pg) two processes migrating at once: no error, every version once', { skip: !isPostgres && 'Postgres only' }, async () => {
    const db = await openTestDatabase();
    const a = moduleOn(db.connect());
    const b = moduleOn(db.connect());
    const c = moduleOn(db.connect());
    await Promise.all([a.migrate(), b.migrate(), c.migrate()]);
    assert.deepEqual(await versionsOf(db.sequelize), [1, 2, 3, 4]);
    await db.close();
  });
});

describe('G2 the module never uses Model.sync()', () => {
  test('without migrate() there are no tables (init is the only way to create them)', async () => {
    const db = await openTestDatabase();
    const payments = moduleOn(db.sequelize);
    await assert.rejects(payments.models.Payment.findAll());
    await db.close();
  });
});

describe('G3 a database made by the old init() is adopted', () => {
  test('tables exist, no version table -> version 1 recorded, 2-4 applied, data and counter stay', async () => {
    const db = await openTestDatabase();
    const { sequelize } = db;
    // the old init(): sync of the three models, without the column that came later
    const old = defineModels(sequelize);
    await old.Payment.sync();
    await old.WalletIndex.sync();
    await old.Transfer.sync();
    for (const column of ['lockedUntil', 'scanErrorCode', 'scanError', 'scanErrorAt']) {
      await sequelize.getQueryInterface().removeColumn('crypto_payments', column);
    }
    await old.WalletIndex.create({ key: 'EVM', nextIndex: 7 });
    // raw insert: the old table has no lockedUntil or scan columns, a model insert would name it
    await sequelize.query(
      `INSERT INTO crypto_payments (id, "ownerId", network, token, address, "amountUsdt", "startBlock", "scannedBlock", status, "expiresAt", "createdAt", "updatedAt")
       VALUES (:id, 'u1', 'POLYGON', 'USDT', :address, 5, 10, 9, 'pending', :now, :now, :now)`,
      { replacements: { id: '11111111-1111-4111-8111-111111111111', address: '0x' + '1'.repeat(40), now: new Date() } }
    );

    const payments = moduleOn(sequelize);
    assert.deepEqual(await payments.migrate(), [2, 3, 4]);
    assert.deepEqual(await versionsOf(sequelize), [1, 2, 3, 4]);
    assert.equal((await payments.models.WalletIndex.findByPk('EVM')).nextIndex, 7);
    const [kept] = await payments.models.Payment.findAll();
    assert.equal(kept.ownerId, 'u1');
    assert.equal(kept.lockedUntil, null);
    assert.equal(kept.scanErrorCode, null);
    await db.close();
  });
});

describe('W6 a database of the very first build is refused', () => {
  const firstBuild = async (db, columns) => {
    await db.sequelize.getQueryInterface().createTable('crypto_payments', columns);
  };
  const id = { type: 'UUID', primaryKey: true };

  test('crypto_payments without startBlock -> a clear error, nothing is recorded', async () => {
    const db = await openTestDatabase();
    await firstBuild(db, { id, address: { type: 'VARCHAR(64)' }, balanceBaseline: { type: 'DECIMAL(20,6)' } });
    const payments = moduleOn(db.sequelize);
    await assert.rejects(payments.migrate(), /0\.1\.0.*empty tables|empty tables.*0\.1\.0/s);
    const tables = await db.sequelize.getQueryInterface().showAllTables();
    assert.ok(!tables.map((t) => (typeof t === 'string' ? t : t.tableName)).includes(VERSIONS_TABLE), 'the failed migrate left no version table');
    await db.close();
  });

  test('startBlock is there but crypto_transfers is not -> the same error', async () => {
    const db = await openTestDatabase();
    await firstBuild(db, { id, startBlock: { type: 'INTEGER' } });
    await assert.rejects(moduleOn(db.sequelize).migrate(), /empty tables/);
    await db.close();
  });
});

describe('G4 migrations and models agree', () => {
  test('every column of every model exists after migrate()', async () => {
    const db = await openTestDatabase();
    const payments = moduleOn(db.sequelize);
    await payments.migrate();
    const qi = db.sequelize.getQueryInterface();
    for (const model of Object.values(payments.models)) {
      const columns = Object.keys(await qi.describeTable(model.tableName));
      for (const field of Object.values(model.rawAttributes).map((a) => a.field)) {
        assert.ok(columns.includes(field), `${model.tableName}.${field} is missing`);
      }
    }
    await db.close();
  });
});
