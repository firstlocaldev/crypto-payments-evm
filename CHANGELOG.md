# Changelog

## 0.2.0

Money is now counted from token `Transfer` logs (not from the address balance), several processes can share one database, and the module can tell you when something is stuck.

### Breaking changes
- `confirmations` changed its meaning: it was a number of polls in a row that saw the money; it is now a map of block depth per network (`{ POLYGON: 64, BSC: 15 }`, or `'finalized'`).
- `init()` is now the same as `migrate()`. The module no longer calls `Model.sync()`: tables are made by versioned migrations (`src/migrations`) and recorded in `crypto_schema_versions`. Run `migrate()` at every start. A database made by the 0.1.x `init()` that already has the stage-1 columns is adopted as version 1 (back it up first); tables of the earliest 0.1.0 builds (balance based, no `startBlock`) are not adopted: start with empty tables.
- The default `logger` is silent (it used to be `console`). Pass `logger: console` to see the events.
- New columns on `crypto_payments`: `startBlock`, `scannedBlock`, `seenAmountUsdt`, `lockedUntil`, `scanErrorCode`, `scanError`, `scanErrorAt`. New tables: `crypto_transfers`, `crypto_schema_versions`. 

### Added
- `logger` option with structured events (`payment.created`, `transfer.credited`, `payment.paid`, `payment.expired`, `transfer.late`, `rpc.endpoint_failed`, `rpc.failover`, `rpc.all_failed`, `rpc.transfer_unconfirmed`, `onpaid.failed`, `poll.failed`, ...). No xpub, `meta`, owner id or RPC url is ever logged.
- `findStuckPayments()`: onPaid not delivered, scan stalled, RPC failing, RPC that lies. Options `stuckOnPaidAfterMs`, `stuckScanAfterMs`.
- `findLatePayments()` lists expired payments that received money.
- A second RPC url confirms every Transfer through its receipt before it is counted.
- Several processes on one database (Postgres): atomic address counter, per-owner advisory lock, polling leases, claimed `onPaid`.
- TypeScript types (`index.d.ts`), tests on Postgres (`npm run test:pg`), CI.

- `rescanPayment(id, { fromBlock })`: read a pending or expired payment again by hand (an expired one is never credited by it, `findLatePayments()` lists it).
- Options `rescanDepthBlocks` (128) and `maxHeadLagBlocks` (100). Events `rpc.lagging`, `rpc.logs_disagree`, `payment.rescanned`. Stuck kind `RPC_LAGGING`. Errors `INVALID_BLOCK`, `ALREADY_PAID`, `PAYMENT_BUSY`.

### Fixed (found by the audit before release)
- A lagging or load-balanced RPC that answered `getLogs` with an empty list could make a payment be missed for good. With 2+ urls every range is now read from two urls and the logs are joined; every pass also re-reads the last `rescanDepthBlocks` blocks below the cursor.
- One broken url (head 0, far behind) no longer stops everything: urls more than `maxHeadLagBlocks` behind the highest are dropped. If fewer than two good urls are left on a multi-url network, the scan waits and `findStuckPayments()` reports `RPC_LAGGING` (it used to say "the poller is not running").
- `migrate()` on a database of the first 0.1.0 builds now stops with a clear error, as promised above (it used to adopt it and fail later).
- A polling pass gives back only its own lease.
- Packages: `ws` (used by ethers, not by this module) is forced to a version without the known DoS advisory; `npm audit --omit=dev` is clean.

### Changed
- MySQL / MariaDB are not supported (stated in the README, the unused row-lock branch is gone).
- `src/index.js` is split into `validation.js`, `shapes.js`, `polling.js` and `monitoring.js`; no change in behaviour.
- With 2 urls both must answer `getLogs` for a range to count as read (use 3 urls to survive one dead url).
- Error messages of the configuration say what is wrong and how to fix it.
