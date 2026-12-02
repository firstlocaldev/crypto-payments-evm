// Runs the whole suite on a throwaway embedded Postgres (nothing outside the temp folder is touched).
// Port: TEST_PG_PORT (default 55440).
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.TEST_PG_PORT || 55440);
const PASSWORD = 'testpw';

async function main() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const dir = mkdtempSync(path.join(tmpdir(), 'crypto-payments-pg-'));
  const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), user: 'postgres', password: PASSWORD, port: PORT, persistent: false });
  let code = 1;
  try {
    await pg.initialise();
    await pg.start();
    const env = { ...process.env, TEST_DB: 'postgres', TEST_PG_URL: `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres` };
    const args = ['--test', ...process.argv.slice(2).filter(Boolean)];
    if (args.length === 1) args.push('tests/**/*.test.js');
    code = await new Promise((resolve) => spawn(process.execPath, args, { stdio: 'inherit', env }).on('exit', (c) => resolve(c ?? 1)));
  } finally {
    await pg.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
