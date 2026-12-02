const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Sequelize } = require('sequelize');
const { createCryptoPayments, PaymentError } = require('../src');
const { setup, XPUB, ethers } = require('./helpers');

const HOUR = 3600e3;
const base = { ownerId: 'u1', amountUsdt: 1.5, network: 'POLYGON', token: 'USDT' };
const rejects = (promise, status, code) =>
  assert.rejects(promise, (e) => e instanceof PaymentError && e.status === status && (!code || e.code === code));

describe('creating a payment', () => {
  test('C1 pending payment with a real derived address; index starts at 1', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    assert.equal(p.status, 'pending');
    assert.equal(p.amountUsdt, 1.5);
    assert.ok(ethers.isAddress(p.address));
    const expected = ethers.HDNodeWallet.fromExtendedKey(XPUB).derivePath('0/1').address;
    assert.equal(p.address, expected);
    assert.equal(p.id.length, 36);
    await t.close();
  });

  test('C2 20 parallel creates -> 20 different addresses; networks never share one', async () => {
    const t = await setup({ maxPendingPerOwner: 100, maxNewPerDay: 100 });
    const list = await Promise.all(
      Array.from({ length: 20 }, (_, i) => t.payments.createPayment({ ...base, ownerId: `o${i}`, network: i % 2 ? 'BSC' : 'POLYGON' }))
    );
    assert.equal(new Set(list.map((p) => p.address.toLowerCase())).size, 20);
    await t.close();
  });

  test('C3 client window and real close time differ by the grace', async () => {
    const t = await setup({ paymentWindowMs: 30 * 60e3, graceMs: 15 * 60e3 });
    const p = await t.payments.createPayment(base);
    const row = await t.Payment.findByPk(p.id);
    assert.ok(Math.abs(new Date(p.expiresAt) - new Date(row.createdAt) - 30 * 60e3) < 2000);
    assert.equal(new Date(p.closesAt) - new Date(p.expiresAt), 15 * 60e3);
    await t.close();
  });

  test('C4 same request returns the same payment; 10 parallel -> one row', async () => {
    const t = await setup();
    const a = await t.payments.createPayment(base);
    const all = await Promise.all(Array.from({ length: 10 }, () => t.payments.createPayment(base)));
    assert.ok(all.every((x) => x.id === a.id && x.address === a.address));
    assert.equal(await t.Payment.count(), 1);
    await t.close();
  });

  test('C4b parallel first creates also give one row', async () => {
    const t = await setup();
    const all = await Promise.all(Array.from({ length: 10 }, () => t.payments.createPayment(base)));
    assert.equal(new Set(all.map((x) => x.id)).size, 1);
    assert.equal(await t.Payment.count(), 1);
    await t.close();
  });

  test('C5 partly paid payment is returned again for the same request, also after the base window', async () => {
    const t = await setup();
    const a = await t.payments.createPayment(base);
    t.pay(a, 1);
    await t.tick(a);
    await t.Payment.update({ createdAt: new Date(Date.now() - 2 * HOUR) }, { where: { id: a.id }, silent: true });
    const again = await t.payments.createPayment(base);
    assert.equal(again.id, a.id);
    const other = await t.payments.createPayment({ ...base, amountUsdt: 3 });
    assert.notEqual(other.id, a.id);
    await t.close();
  });

  test('C6 other network, token or amount -> a new payment', async () => {
    const t = await setup({ maxPendingPerOwner: 10, tokens: { BSC: { USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 } } } });
    const a = await t.payments.createPayment(base);
    for (const change of [{ network: 'BSC' }, { amountUsdt: 2 }, { network: 'BSC', token: 'USDC' }]) {
      const b = await t.payments.createPayment({ ...base, ...change });
      assert.notEqual(b.id, a.id);
    }
    await t.close();
  });

  test('C7 pending limit and daily limit; reuse does not count', async () => {
    const t = await setup({ maxPendingPerOwner: 3, maxNewPerDay: 5 });
    for (const amountUsdt of [1, 2, 3]) await t.payments.createPayment({ ...base, amountUsdt });
    await t.payments.createPayment({ ...base, amountUsdt: 1 }); // reuse, fine
    await rejects(t.payments.createPayment({ ...base, amountUsdt: 4 }), 429, 'TOO_MANY_PENDING');
    // expire them, then the daily limit (5) is what stops us
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { status: 'pending' } });
    await t.payments.pollPending();
    await t.payments.createPayment({ ...base, amountUsdt: 5 });
    await t.payments.createPayment({ ...base, amountUsdt: 6 });
    await rejects(t.payments.createPayment({ ...base, amountUsdt: 7 }), 429, 'TOO_MANY_PAYMENTS_TODAY');
    await t.Payment.update({ createdAt: new Date(Date.now() - 25 * HOUR) }, { where: {}, silent: true });
    assert.ok((await t.payments.createPayment({ ...base, amountUsdt: 7 })).address);
    await t.close();
  });
});

describe('input attacks', () => {
  test('A1 bad amounts', async () => {
    const t = await setup({ maxAmountUsdt: 100 });
    for (const amountUsdt of [0, -1, NaN, Infinity, -Infinity, '1.5', null, undefined, {}, [1], 0.0000001]) {
      await rejects(t.payments.createPayment({ ...base, amountUsdt }), 400, 'INVALID_AMOUNT');
    }
    await rejects(t.payments.createPayment({ ...base, amountUsdt: 100.01 }), 400, 'AMOUNT_TOO_LARGE');
    assert.ok((await t.payments.createPayment({ ...base, amountUsdt: 100 })).address);
    assert.equal(await t.Payment.count(), 1);
    await t.close();
  });

  test('A2 bad network / token', async () => {
    const t = await setup();
    for (const [network, token] of [['ETH', 'USDT'], ['polygon', 'USDT'], ['__proto__', 'USDT'], ['constructor', 'USDT'],
      ['POLYGON', 'USDC'], ['POLYGON', 'constructor'], ['POLYGON', '__proto__'], [null, 'USDT'], ['POLYGON', {}]]) {
      await rejects(t.payments.createPayment({ ...base, network, token }), 400, 'UNSUPPORTED_NETWORK_TOKEN');
    }
    assert.equal(await t.Payment.count(), 0);
    await t.close();
  });

  test('A3 bad owner and meta', async () => {
    const t = await setup();
    for (const ownerId of ['', null, undefined, {}, [], 'x'.repeat(129)]) {
      await rejects(t.payments.createPayment({ ...base, ownerId }), 400, 'INVALID_OWNER');
    }
    for (const meta of ['str', 5, [1], { big: 'x'.repeat(5000) }]) {
      await rejects(t.payments.createPayment({ ...base, meta }), 400, 'INVALID_META');
    }
    assert.ok((await t.payments.createPayment({ ...base, ownerId: 123, meta: { order: 'a1' } })).address);
    await t.close();
  });

  test('A4 the client cannot pass status or address: extra fields are ignored', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ...base, status: 'paid', address: '0x1', paidAmountUsdt: 99 });
    const row = await t.Payment.findByPk(p.id);
    assert.equal(row.status, 'pending');
    assert.notEqual(row.address, '0x1');
    assert.equal(row.paidAmountUsdt, null);
    await t.close();
  });

  test('A5 rpcUrls must be http(s)', () => {
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    for (const url of ['file:///etc/passwd', 'ftp://x', 'javascript:1', 'not a url', '']) {
      assert.throws(() => createCryptoPayments({ sequelize, xpub: XPUB, onPaid() {}, rpcUrls: { POLYGON: url } }), /rpc/i);
    }
    assert.doesNotThrow(() => createCryptoPayments({ sequelize, xpub: XPUB, onPaid() {}, rpcUrls: { POLYGON: 'https://rpc.example.org' } }));
  });

  test('A6 private or broken xpub is refused', () => {
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    const xprv = ethers.HDNodeWallet.createRandom(undefined, "m/44'/60'/0'").extendedKey;
    for (const xpub of [xprv, 'garbage', '', undefined]) {
      assert.throws(() => createCryptoPayments({ sequelize, xpub, onPaid() {} }), /xpub/i);
    }
  });

  test('config errors: onPaid is required, bad network name', () => {
    const sequelize = new Sequelize('sqlite::memory:', { logging: false });
    assert.throws(() => createCryptoPayments({ sequelize, xpub: XPUB }), /onPaid/);
    assert.throws(() => createCryptoPayments({ sequelize, xpub: XPUB, onPaid() {}, networks: ['SOLANA'] }), /network/i);
  });
});

describe('reading status', () => {
  test('S1 client shape has no secrets', async () => {
    const t = await setup();
    const p = await t.payments.createPayment({ ...base, meta: { secret: 1 } });
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.deepEqual(Object.keys(s).sort(), ['address', 'amountUsdt', 'closesAt', 'expiresAt', 'id', 'network',
      'paidAmountUsdt', 'remainingUsdt', 'seenAmountUsdt', 'status', 'token'].sort());
    await t.close();
  });

  test('S2 someone else\'s payment and junk ids -> NOT_FOUND', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await rejects(t.payments.getStatus(p.id, 'u2'), 404, 'NOT_FOUND');
    for (const id of ['abc', '', null, undefined, 123, {}, ['x'], "' OR 1=1 --", '00000000-0000-0000-0000-000000000000']) {
      await rejects(t.payments.getStatus(id, 'u1'), 404, 'NOT_FOUND');
    }
    await rejects(t.payments.getStatus(p.id, null), 404, 'NOT_FOUND');
    await t.close();
  });
});

describe('polling and crediting', () => {
  test('P1 other token / other network ignored; one deep enough Transfer is enough', async () => {
    const t = await setup({ tokens: { POLYGON: { USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 } } } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 1.5, { token: 'USDC' });
    t.pay(p, 1.5, { network: 'BSC' });
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    assert.equal(t.paid.length, 0);
    t.pay(p, 1.5);
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('P3 RPC error leaves payment alone and does not stop the others', async () => {
    const t = await setup();
    const a = await t.payments.createPayment({ ...base, ownerId: 'a' });
    const b = await t.payments.createPayment({ ...base, ownerId: 'b' });
    t.pay(a, 1.5); t.pay(b, 1.5);
    t.chain.broken.add(t.chain.key('POLYGON', a.address, 'USDT'));
    await t.tick([a, b]);
    assert.equal(await t.status(a), 'pending');
    assert.equal(await t.status(b), 'paid');
    assert.equal(t.errors.length >= 1, true);
    await t.close();
  });

  test('P3b RPC error after the close time does not expire the payment', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.chain.failAll = true;
    await t.tick(p);
    assert.equal(await t.status(p), 'pending');
    t.chain.failAll = false;
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    await t.close();
  });

  test('P4 a Transfer from before closesAt is credited even if the pass that reads it runs after it', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1.5, { at: Date.now() - 5000 });
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('P5 3 pollers x 5 rounds -> credited once; markPaid twice is a no-op', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1.5);
    for (let i = 0; i < 5; i++) await Promise.all([t.tick(p), t.tick(p), t.tick(p)]);
    assert.equal(await t.status(p), 'paid');
    assert.equal(t.paid.length, 1);
    const paidAt = (await t.Payment.findByPk(p.id)).paidAt.getTime();
    await t.payments.markPaid(p.id, { receivedAmount: 99 });
    await t.payments.markPaid(p.id, { receivedAmount: 99 });
    const row = await t.Payment.findByPk(p.id);
    assert.equal(row.paidAt.getTime(), paidAt);
    assert.equal(Number(row.paidAmountUsdt), 1.5);
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('P5b parallel markPaid -> onPaid once', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await Promise.all(Array.from({ length: 8 }, () => t.payments.markPaid(p.id, { receivedAmount: 1.5, txHash: '0xa' })));
    assert.equal(t.paid.length, 1);
    await t.close();
  });

  test('P6 overpay is credited with the real amount; 18-decimal dust counts as paid', async () => {
    const t = await setup();
    const a = await t.payments.createPayment({ ...base, amountUsdt: 1.5 });
    t.pay(a, 2); await t.tick(a);
    assert.equal(Number((await t.Payment.findByPk(a.id)).paidAmountUsdt), 2);
    const b = await t.payments.createPayment({ ...base, ownerId: 'b', network: 'BSC' });
    t.pay(b, 1.4999999999999); await t.tick(b);
    assert.equal(await t.status(b), 'paid');
    await t.close();
  });

  test('P7 onPaid gets the full record; a failing onPaid keeps the payment paid and can be redelivered', async () => {
    let fail = true;
    const got = [];
    const t = await setup({ onPaid: async (p) => { got.push(p); if (fail) throw new Error('host is down'); } });
    const p = await t.payments.createPayment({ ...base, meta: { order: 'x7' } });
    const sent = t.pay(p, 1.5); await t.tick(p);
    assert.equal(await t.status(p), 'paid');
    assert.equal(got.length, 1);
    assert.equal(got[0].ownerId, 'u1');
    assert.equal(got[0].amountUsdt, 1.5);
    assert.equal(got[0].paidAmountUsdt, 1.5);
    assert.equal(got[0].txHash, sent.txHash);
    assert.deepEqual(got[0].meta, { order: 'x7' });
    assert.ok(t.errors.some((e) => e.includes('host is down')));
    fail = false;
    await t.payments.redeliverPaid();
    assert.equal(got.length, 2);
    await t.payments.redeliverPaid();
    assert.equal(got.length, 2, 'delivered ones are not sent again');
    await t.close();
  });

  test('P8 not paid after closesAt -> expired', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    await t.close();
  });
});

describe('underpay and late payment', () => {
  test('U1+U2 underpay saved, window extended, top-up completes it', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1.4); await t.tick(p);
    let s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.status, 'pending');
    assert.equal(s.seenAmountUsdt, 1.4);
    assert.equal(s.remainingUsdt, 0.1);
    const left = new Date(s.expiresAt) - Date.now();
    assert.ok(left > 23.9 * HOUR && left <= 24 * HOUR);
    assert.equal(new Date(s.closesAt) - new Date(s.expiresAt), 15 * 60e3);
    t.pay(p, 0.1); await t.tick(p);
    s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.status, 'paid');
    assert.equal(s.paidAmountUsdt, 1.5);
    await t.close();
  });

  test('U1b second underpay updates the amount but does not extend again', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1); await t.tick(p);
    const first = (await t.payments.getStatus(p.id, 'u1')).expiresAt;
    t.pay(p, 0.45); await t.tick(p);
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.seenAmountUsdt, 1.45);
    assert.equal(s.remainingUsdt, 0.05);
    assert.equal(new Date(s.expiresAt).getTime(), new Date(first).getTime());
    await t.close();
  });

  test('U1c underpay then a top-up -> paid with the sum of both Transfers', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1.3); await t.tick(p); t.pay(p, 0.4); await t.tick(p);
    assert.ok(Math.abs(Number((await t.Payment.findByPk(p.id)).paidAmountUsdt) - 1.7) < 1e-9);
    assert.equal(await t.status(p), 'paid');
    await t.close();
  });

  test('U1d underpay arriving after 30 min but before the close time still extends', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() + 5 * 60e3) }, { where: { id: p.id } });
    t.pay(p, 1); await t.tick(p);
    assert.ok(new Date((await t.payments.getStatus(p.id, 'u1')).expiresAt) - Date.now() > 23 * HOUR);
    await t.close();
  });

  test('U3 top-up window over -> expired even if the late Transfer would be enough', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1); await t.tick(p);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    t.pay(p, 0.5); // block time is after closesAt: late
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    assert.equal(t.paid.length, 0);
    await t.close();
  });

  test('U4 late money on an expired payment is not credited but is reported', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    t.pay(p, 1.5);
    await t.tick(p); await t.tick(p);
    assert.equal(await t.status(p), 'expired');
    assert.equal(t.paid.length, 0);
    const late = await t.payments.findLatePayments();
    assert.equal(late.length, 1);
    assert.deepEqual(late[0], { id: p.id, ownerId: 'u1', address: p.address, network: 'POLYGON', token: 'USDT', balance: 1.5 });
    await t.close();
  });

  test('U4b new request after expiry gets a new address', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 1); await t.tick(p);
    await t.Payment.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: p.id } });
    const fresh = await t.payments.createPayment(base);
    assert.notEqual(fresh.id, p.id);
    assert.notEqual(fresh.address, p.address);
    await t.close();
  });

  test('U5 dust: remaining rounds up to 6 decimals', async () => {
    const t = await setup();
    const p = await t.payments.createPayment(base);
    t.pay(p, 0.000001); await t.tick(p);
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.remainingUsdt, 1.499999);
    assert.equal(s.status, 'pending');
    await t.close();
  });

  test('foreign token money is not an underpay', async () => {
    const t = await setup({ tokens: { POLYGON: { USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 } } } });
    const p = await t.payments.createPayment(base);
    t.pay(p, 5, { token: 'USDC' }); await t.tick(p); await t.tick(p);
    const s = await t.payments.getStatus(p.id, 'u1');
    assert.equal(s.seenAmountUsdt, null);
    assert.equal(s.status, 'pending');
    await t.close();
  });
});
