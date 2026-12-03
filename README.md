# crypto-payments-evm

[![CI](https://github.com/firstlocaldev/crypto-payments-evm/actions/workflows/test.yml/badge.svg)](https://github.com/firstlocaldev/crypto-payments-evm/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![version](https://img.shields.io/badge/version-0.2.0-informational)

Accepts USDT on Polygon and BSC without any payment provider: every payment gets its own deposit address, derived from your **xpub** (public key only, no private key on the server).
The module watches the token `Transfer` events to that address, credits a payment exactly once and calls your `onPaid` function.
It knows nothing about your products or users: you pass an owner id, an amount and free-form `meta`.

No payment provider, no KYC, no outside account that can be frozen. The server holds only a public key, so a server breach cannot move the funds.
The same code is used inside `telegram-crypto-subscriptions`, where it is wired to a bot.

## Install

```sh
npm install ethers sequelize github:firstlocaldev/crypto-payments-evm
```

Create the xpub from your wallet at account level `m/44'/60'/0'` and keep the seed offline.

## Quick start

```js
const { createCryptoPayments } = require('crypto-payments-evm');

const payments = createCryptoPayments({
  sequelize,                                   // your Sequelize instance (Postgres in production; SQLite for tests)
  xpub: process.env.EVM_ACCOUNT_XPUB,          // public key at m/44'/60'/0'
  onPaid: async (payment) => grantAccess(payment.ownerId, payment.meta.orderId),   // may run twice: use payment.id
});
await payments.migrate();                      // creates / upgrades the tables; safe on every start
payments.startPolling();                       // checks the chain every 20 s

const p = await payments.createPayment({ ownerId: user.id, amountUsdt: 5, network: 'POLYGON', token: 'USDT', meta: { orderId: 42 } });
// show p.address, p.amountUsdt, p.expiresAt to the customer; later: await payments.getStatus(p.id, user.id)
```

## Settings

Only `sequelize`, `xpub` and `onPaid` are required. A wrong value throws an error that says what to fix.

| Option | Default | Meaning |
|---|---|---|
| `networks` | `['POLYGON','BSC']` | enabled networks |
| `rpcUrls` | public RPCs (2 per network) | `{ POLYGON: url or [urls], BSC: ... }`, http(s) only, up to 10 per network |
| `confirmations` | `{ POLYGON: 64, BSC: 15 }` | blocks a Transfer must be buried under; per network an integer >= 1 or `'finalized'` (see below) |
| `tokens` | USDT on both | override or add: `{ BSC: { USDT: { address, decimals } } }` |
| `logger` | silent | object with `info/warn/error(event, fields)`; `console` works (see Logs) |
| `paymentWindowMs` | 30 min | time the customer sees |
| `graceMs` | 15 min | hidden extra time for late-arriving transfers |
| `topupWindowMs` | 24 h | time to top up after an underpay |
| `reuseMinLeftMs` | 10 min | the same open payment is given again only if this much time is left |
| `maxAmountUsdt` | 10000 | upper limit of one payment |
| `maxPendingPerOwner` | 3 | open payments per owner |
| `maxNewPerDay` | 6 | new addresses per owner per 24 h |
| `onPaidTimeoutMs` | 60 s | a hanging `onPaid` is given up and retried |
| `rpcTimeoutMs` | 10 s | one RPC request |
| `rpcAttempts` | 2 | tries per url before the next url |
| `rpcRetryDelayMs` | 500 | pause between tries |
| `maxLogRangeBlocks` | 2000 | size of one `getLogs` range (public RPCs refuse big ones); at most 20 ranges per payment per pass |
| `rescanDepthBlocks` | 128 | every pass reads this many blocks below the cursor again, so a Transfer hidden by a stale RPC answer is still found |
| `maxHeadLagBlocks` | 100 | an RPC url this far behind the highest one is dropped from the head (see Monitoring: `RPC_LAGGING`) |
| `pollLeaseMs` | 5 min | a polling pass owns a payment this long; a crashed process loses it after this |
| `stuckOnPaidAfterMs` | 10 min | a paid payment whose `onPaid` is still not done after this is reported by `findStuckPayments()` |
| `stuckScanAfterMs` | 10 min | a pending payment that is not scanned (or whose scan keeps failing) for this long is reported |

TypeScript types come with the package (`index.d.ts`).

## What it does

- Creates a payment with a unique address (`m/44'/60'/0'/0/i`, one counter for all EVM networks).
- Gives the same open payment back if the customer presses "pay" again with the same amount and meta; any other request gets a new payment.
- Counts money from ERC-20 `Transfer` logs (`eth_getLogs`), not from the balance: every Transfer is counted once (unique `txHash + logIndex` in the database), only from the block the payment was created in, only when it is buried under enough blocks (reorg-safe), and by the time of its block (a late transfer is never credited).
- Several RPC urls per network: timeout, retry, failover; the chain head is the lowest answer of the urls that are close to each other (a url far behind is dropped), so one wrong answer cannot make a young block look final.
- Credits once, even with several pollers or several processes on one database (atomic address counter, per-owner lock, poll leases; Postgres).
- With 2+ RPC urls every range of blocks is read from two different urls and the logs are joined (an empty answer of a lagging url cannot hide a payment), and every Transfer is confirmed by a different url (its receipt must hold the same log) before it is counted. One url that cannot answer = the range is not marked as read.
- Every pass also reads the last `rescanDepthBlocks` blocks below the cursor again; `rescanPayment(id, { fromBlock })` re-reads a payment by hand.
- Underpay: remembers what arrived, shows what is missing, gives 24 h to top up the same address.
- Late money on an expired payment is never credited by itself; `findLatePayments()` lists it for a human.
- Never holds a private key. It refuses an `xprv`.

## API

| Method | Does |
|---|---|
| `createPayment({ ownerId, amountUsdt, network, token, meta })` | new or reused pending payment (client shape) |
| `getStatus(id, ownerId)` | client shape: status, address, amount, `expiresAt`, `seenAmountUsdt`, `remainingUsdt`, `paidAmountUsdt` |
| `migrate()` / `init()` | creates / upgrades the tables (see Migrations); returns the applied versions |
| `pollPending({ ids })` | one polling pass; `ids` limits it to some payments |
| `startPolling(ms)` / `stopPolling()` | simple timer around `pollPending` + `redeliverPaid` |
| `markPaid(id, { receivedAmount, txHash, allowExpired })` | manual credit (admin tool); does nothing if already paid; refuses an expired payment (409) unless `allowExpired: true` |
| `redeliverPaid()` | calls `onPaid` again where it failed |
| `rescanPayment(id, { fromBlock })` | admin tool: read a pending or expired payment again from `fromBlock` (default: its start block). Pending: credited by the normal rules. Expired: the Transfers are saved and shown by `findLatePayments()`, never credited by itself. Errors: `INVALID_BLOCK`, `ALREADY_PAID`, `PAYMENT_BUSY` |
| `findLatePayments()` | expired payments that now hold money |
| `findStuckPayments()` | payments that need a human or a better RPC (see Monitoring) |
| `supportedOptions()` | enabled networks and tokens, for a payment picker |

Errors are `PaymentError` with `status` (400/404/429) and `code`: `INVALID_AMOUNT`, `AMOUNT_TOO_LARGE`, `INVALID_OWNER`, `INVALID_META`, `UNSUPPORTED_NETWORK_TOKEN`, `TOO_MANY_PENDING`, `TOO_MANY_PAYMENTS_TODAY`, `NOT_FOUND`, `CHAIN_UNAVAILABLE` (503), `PAYMENT_EXPIRED` (409), `INVALID_BLOCK` (400), `ALREADY_PAID` (409), `PAYMENT_BUSY` (409).

## Limits

- Polling, not push: a payment is credited by the first poll after the Transfer is buried under `confirmations` blocks (Polygon about 2 min, BSC about 45 s).
- **Several processes on one database are supported on Postgres** (a second worker, an overlapping deploy): the address index is one atomic `UPDATE ... RETURNING`, the per-owner limits are guarded by an advisory lock, a polling pass leases each payment (`lockedUntil`), `onPaid` is claimed in the database. The in-memory queue is only an optimisation. Keep the clocks of the processes within seconds (the lease is minutes). SQLite is for tests and single-process use.
- **Your RPC is trusted, but not blindly.** With 2+ urls each Transfer is confirmed by another url (`eth_getTransactionReceipt`: success, same block, same log index, contract, recipient and amount); a Transfer that is not confirmed is not counted and the pass logs an error (a url that invents a Transfer therefore blocks that payment instead of crediting it). With one url the logs are believed. Keep `rpcUrls` in your secrets, use your own endpoints for real money. A reorg deeper than `confirmations` is not handled.
- **Databases: Postgres (production) and SQLite (tests, one process). MySQL / MariaDB are not supported** (the address counter needs `UPDATE ... RETURNING`).
- Tables made by the very first versions (before `startBlock`, `scannedBlock`, `crypto_transfers`) are not adopted: `migrate()` stops with an error and changes nothing, see Migrations.
- With 2 urls both must answer: one dead or lagging url stops the scan until it is back (the cursor waits, nothing is lost, `findStuckPayments()` says why). Use 3 urls so that any two can carry on.
- Public RPC endpoints can be slow or rate limited; use your own for real volume.
- One `getLogs` per pending payment per poll: with hundreds of open payments use your own RPC.
- Overpay is credited, not refunded. USDT only by default; two tokens on one network share the same address.
- **Moving the money out (sweep) is not part of this module.** It needs the private key; do it offline or in a separate tool. Index 0 is never handed out, so you can use it as the main address.

## Migrations

The module never calls `sync()`. `migrate()` (`init()` is the same) keeps a table `crypto_schema_versions` and applies the missing steps from `src/migrations/` in one transaction (on Postgres serialised by an advisory lock, so several processes can start at once). Run it at every start, or once from your own deploy script.

- **New database:** call `migrate()`. Nothing else.
- **Database made by the previous `init()` (it used `sync()`, tables exist, no version table):** call `migrate()`. It sees `crypto_payments`, records version 1 without touching it, then applies the later steps (adds `lockedUntil`, puts the address counter row in place). Data and the address counter stay. Take a dump first, as always.
- **Database of the very first 0.1.0 builds (no `startBlock` column or no `crypto_transfers` table):** `migrate()` refuses with an error that says so and changes nothing. Back up, rename or drop the old `crypto_*` tables and start empty.
- **Your own migration tool:** copy the steps (they are plain `queryInterface` calls with a `{ version, name, up }` shape) into your tool, or keep calling `migrate()` from it.
- The module's tables are `crypto_payments`, `crypto_wallet_index`, `crypto_transfers`, `crypto_schema_versions`. A schema change in a later version of the module = a new file in `src/migrations/`; old files are never edited.

## Why block depth and not `finalized` by default

`confirmations` is a number of blocks (default Polygon 64, BSC 15). It works on every RPC, the delay is predictable and it is easy to test. The `finalized` tag is stricter, but not every public RPC supports it (and on Polygon it has changed over time); you can switch a network to it with `confirmations: { POLYGON: 'finalized' }`. Either way only blocks that are deep enough are read, and the cursor never goes past them.

## Logs

`logger` receives `(event, fields)`; every event with a payment carries `paymentId`. Levels and events:
- info: `payment.created`, `transfer.credited`, `payment.paid`, `payment.expired`
- info: also `payment.rescanned`
- warn: `transfer.late`, `rpc.endpoint_failed`, `rpc.failover`, `rpc.lagging`, `rpc.logs_disagree`, `payment.stuck`
- error: `rpc.all_failed`, `rpc.transfer_unconfirmed`, `onpaid.failed`, `poll.failed`, `chain.unavailable`, `late.check_failed`, `polling.round_failed`

The logs never hold the xpub, `meta`, the owner id or an RPC url (urls inside error texts become `[url]`; they may carry a key). Example: `logger: console`, or `{ info: (e, f) => log.info(f, e), warn: ..., error: ... }` for pino.

## Monitoring

`findStuckPayments()` returns what a person should look at (and logs each as `payment.stuck`). Run it from a cron or a health check and alert when the list is not empty. Each item has `kind`:
- `ONPAID_UNDELIVERED` - paid, but your `onPaid` keeps failing (see `onpaid.failed`); fix it and call `redeliverPaid()`.
- `SCAN_STALLED` - nobody polled this payment for a while: the polling timer is not running.
- `RPC_FAILING` - the chain does not answer; check your RPC provider.
- `TRANSFER_UNCONFIRMED` - one RPC shows a Transfer that the other does not confirm: one of them is wrong or lying; replace it.
- `RPC_LAGGING` - an RPC url is more than `maxHeadLagBlocks` behind the others (or stuck), and fewer than two good urls are left, so nothing is trusted; fix or replace the lagging url (the `reason` says so). Nothing is lost, the scan goes on when it is fixed.

If a customer says "I paid" and nothing came: `rescanPayment(id)` reads the payment again from its start block.

Also check `findLatePayments()` from time to time: money that came after the payment closed is never credited by itself.

## Production checklist

- Your own RPC endpoints, at least 2 from different providers (public ones are slow and rate limited; the second one is what protects you from a lying RPC). Keep the urls in secrets.
- xpub only. Never put the seed or an xprv on the server (the module refuses an xprv).
- `onPaid` must be idempotent: use `payment.id` as the key; it can be called twice.
- Alert on `findStuckPayments()` and look at `findLatePayments()`.
- Back up the database (the payment tables are your record of who paid what) and keep the clocks of your servers in sync.
- Moving the money out (sweep) is not done by the module: do it offline or in a separate tool.
- Run `migrate()` at every start (or from your deploy script) and update with the CHANGELOG at hand.

## Tests

```
npm install
npm test          # in-memory SQLite
npm run test:pg    # the same suite on a throwaway embedded Postgres (port 55440, TEST_PG_PORT to change; nothing outside a temp folder is touched)
npm run test:types # the public types compile
```

The tests use SQLite or Postgres and a fake blockchain (blocks, block times, Transfer logs) plus scripted fake RPC providers, no network. The behaviour and the abuse cases are listed in `tests/spec/payments.md`.

## Origin

Extracted from a subscription service I have been building and running since October 2026, then made standalone and covered by its own tests.

## License

MIT, see [LICENSE](LICENSE).
