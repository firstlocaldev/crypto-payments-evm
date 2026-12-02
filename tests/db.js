const { Sequelize } = require('sequelize');
const { Client } = require('pg');

const isPostgres = process.env.TEST_DB === 'postgres';
const TEST_DB_PREFIX = 't_'; // only databases created here are ever removed
let counter = 0;

const quote = (name) => `"${name}"`;

async function withAdmin(fn) {
  const client = new Client({ connectionString: process.env.TEST_PG_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// A fresh empty database for one test: in-memory SQLite, or a new database on the throwaway Postgres
// started by `npm run test:pg`. `connect()` opens one more connection to the same database
// (that is how "several processes" are played in the tests).
async function openTestDatabase() {
  if (!isPostgres) {
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    return { dialect: 'sqlite', sequelize, connect: () => sequelize, close: () => sequelize.close() };
  }
  const name = `${TEST_DB_PREFIX}${process.pid}_${Date.now().toString(36)}_${++counter}`;
  await withAdmin((c) => c.query(`CREATE DATABASE ${quote(name)}`));
  const url = new URL(process.env.TEST_PG_URL);
  url.pathname = `/${name}`;
  const opened = [];
  const connect = () => {
    const s = new Sequelize(url.toString(), { logging: false, dialect: 'postgres', pool: { max: 5 } });
    opened.push(s);
    return s;
  };
  const sequelize = connect();
  return {
    dialect: 'postgres',
    sequelize,
    connect,
    async close() {
      await Promise.all(opened.map((s) => s.close().catch(() => {})));
      // the database belongs to this test and lives in the throwaway server; keep the disk small
      await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`));
    },
  };
}

module.exports = { openTestDatabase, isPostgres };
