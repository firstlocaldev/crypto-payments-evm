# Spec: crypto payments (EVM, USDT)

The host app gives the module an `ownerId`, an `amountUsdt` and optional `meta`.
The module gives back a payment with its own deposit address and calls `onPaid(payment)` once, after the money is seen.
The module knows nothing about tariffs, subscriptions or users.

## Creating a payment
- C1. `createPayment({ ownerId, amountUsdt, network, token, meta })` returns a pending payment with a unique address derived from the xpub (`m/.../0/i`, i starts at 1, one shared counter for all EVM networks).
- C2. Addresses are unique: 20 parallel creates -> 20 different addresses; Polygon and BSC never share an address.
- C3. Window: the client sees `expiresAt = created + paymentWindowMs`; the real close time `closesAt` is `graceMs` later.
- C4. Same owner + network + token + amount + meta (key order does not matter), still has >= 10 min left -> the same payment is returned (same id, same address). 10 parallel calls -> 1 row.
- C5. A partly paid payment is returned again only for that same request (the client tops up the same address). Another amount or other meta -> a NEW payment (limits of C7 apply: the error is TOO_MANY_PENDING). A payment is never handed out for a request it was not made for (H2).
- C6. Different network/token/amount -> a new payment.
- C7. Limits per owner: at most `maxPendingPerOwner` open payments (-> TOO_MANY_PENDING), at most `maxNewPerDay` new addresses per 24 h (-> TOO_MANY_PAYMENTS_TODAY). Reusing does not count.
- C8. Start block (T5): at creation the module reads the chain head (the lowest answer of the configured RPC urls) and stores it as `startBlock`. Only Transfers in blocks >= `startBlock` can count; money that was on the address earlier is not the customer's (this replaces the old balance baseline). If the chain does not answer, nothing is created: `PaymentError 503 CHAIN_UNAVAILABLE`, the address number is not used up.

## Input attacks (all rejected with a 4xx `PaymentError`, never a crash, nothing written)
- A1. Amount: 0, negative, NaN, Infinity, string, null, object, > `maxAmountUsdt`; amount that rounds to 0 at 6 decimals -> INVALID_AMOUNT / AMOUNT_TOO_LARGE.
- A2. Network / token not enabled: `ETH`, `polygon`, `__proto__`, `constructor`, `USDC` -> UNSUPPORTED_NETWORK_TOKEN.
- A3. Bad `ownerId` (empty, object, > 128 chars) -> INVALID_OWNER. Bad `meta` (not a plain object, > 4 KB, BigInt, circular, throwing/empty `toJSON`) -> INVALID_META.
- A4. The amount and status always come from the host call and the database. The client has no way to pass them.
- A5. RPC addresses come only from config (`rpcUrls`: a URL or an array of URLs per network); the factory refuses non-http(s) URLs and an empty list. No function takes a URL or address from the caller.
- A6. xpub must be a public extended key. A private one (`xprv`) or garbage is refused at startup.
- A7. `confirmations` must be `{ NETWORK: integer >= 1 | 'finalized' }`; a plain number (old meaning: polls) is refused.

## Reading status
- S1. `getStatus(id, ownerId)` returns the client shape: id, status, amountUsdt, address, network, token, expiresAt, closesAt, seenAmountUsdt, remainingUsdt, paidAmountUsdt. No ownerId, meta, txHash.
- S2. Someone else's payment, a random id, an invalid id (`abc`, `' OR 1=1 --`, number, array, null) -> NOT_FOUND (404). Same answer for "exists but not yours" and "does not exist".

## Polling and crediting (by Transfer events)
- T1. Money is counted from ERC-20 `Transfer` logs of the configured token contract with `to` = the payment address (`eth_getLogs`), never from the balance. A Transfer of another contract / another network / to another address is ignored.
- T2. Only blocks <= safe block are read. Safe block = head - `confirmations` of the network (`confirmations` option, default `{ POLYGON: 64, BSC: 15 }`; or the string `'finalized'` = the chain's finalized tag). A Transfer in a younger block is not counted yet; a later pass counts it when it is deep enough. A log that disappears before that (reorg) is never counted.
- T3. Each Transfer is counted once: table `crypto_transfers` has a UNIQUE index (network, txHash, logIndex). Repeated polls, two modules on one database, a rewound cursor: still once.
- T4. Every payment keeps a cursor (`scannedBlock`): blocks are read from the cursor to the safe block in pieces of at most `maxLogRangeBlocks` (default 2000; at most 20 pieces per pass); the cursor moves only after the pieces are saved. A failed read leaves the cursor, nothing is lost.
- T5. Transfers in blocks < `startBlock` are never read (a pre-funded address).
- T6. A Transfer whose BLOCK time is after `closesAt` is stored as `late` and not counted; `findLatePayments` reports it. A Transfer in time but found by a pass after `closesAt` (polling was down) IS counted. The first counted underpay extends the window once (U1).
- T7. A pending payment is expired only when it is closed AND the safe block itself is newer than `closesAt` (every block that could hold an in-time Transfer was read). Until then it stays pending.
- T8. Paid = counted sum >= amount (tolerance 1e-9); credit happens in the pass that reads the confirming Transfer (the block depth replaces the old "two polls in a row"). The `txHash` of the last counted Transfer is saved in the payment.
- T9. Several RPC urls per network: every request has a timeout (`rpcTimeoutMs`, 10 s), `rpcAttempts` tries (2) with `rpcRetryDelayMs` pause, then the next url. All down -> the pass leaves the payment alone (create: CHAIN_UNAVAILABLE).
- T10. Head glitch guard: the head is the LOWEST answer of the answering urls (after W5 drops the lagging ones), so one wrong (too high) answer cannot make a young block look deep. A url whose own head is behind the requested range is skipped for `getLogs` (a lagging node would return nothing and the cursor would skip a Transfer).
- T11. The reader drops logs that do not match the request (other contract, other topics, other recipient, removed, outside the range, zero value).
- P1. `pollPending({ ids })` checks pending payments (all pending if `ids` is not given).
- P3. An RPC error leaves the payment untouched; other payments in the same pass are still checked.
- P5. Polling passes of one process run one at a time. Credited exactly once: 3 pollers in parallel, 5 rounds -> `onPaid` called once, one `paidAt`. `markPaid` on a paid payment does nothing and returns it.
- P6. Overpay is credited; the real amount is stored in `paidAmountUsdt`. A dust difference below 1e-9 (BSC has 18 decimals) counts as paid.
- P7a. `onPaid` is called only after an atomic claim in the database (`claimedAt`, `UPDATE ... WHERE notifiedAt IS NULL`): timer, manual `redeliverPaid`, stale lists - one winner (H4). A hanging `onPaid` is cut after `onPaidTimeoutMs` (default 60 s), the claim is released and it is retried; a claim older than the timeout counts as dead (process crash). `onPaid` must still be idempotent.
- P7. `onPaid` gets the full record (ownerId, amountUsdt, paidAmountUsdt, txHash, meta). If `onPaid` throws, the payment stays paid, the error is logged, and `redeliverPaid()` calls it again later (until it succeeds).
- P9. `markPaid` on an `expired` payment -> 409 `PAYMENT_EXPIRED`; only a human can credit it with `allowExpired: true`. The poller never does.
- P8. Not paid and `closesAt` passed (T7) -> `expired`.

## Underpay and late payment
- U1. Less than the amount arrived in time: `seenAmountUsdt` is saved, `remainingUsdt` = missing amount rounded UP to 6 decimals, the window is extended once to `topupWindowMs` (default 24 h) + grace. Another Transfer updates the amount, does not extend again. Two Transfers that add up to the amount = paid.
- U2. A top-up to the same address that reaches the amount inside the window -> paid (paidAmountUsdt = the sum of counted Transfers).
- U3. Underpaid and the top-up window is over: a later Transfer is late (T6) -> `expired`, no silent revival.
- U4. Expired, then money arrives -> stays `expired`, `onPaid` is never called. `findLatePayments()` reads the new blocks of expired payments and lists those that hold Transfers (id, ownerId, address, network, token, balance = sum of all their Transfers) so a human can refund or credit by hand.
- U5. Amounts are stored with 18 decimals. Dust (0.000001) is an underpay: remaining 1.499999.

## Several processes on one database (stage 2)
The in-memory queue is only an optimisation; the database decides. The whole suite runs on SQLite and on Postgres (`npm test`, `npm run test:pg`); the tests marked (pg) need several connections and run on Postgres only.
- M1. (pg) The address counter is one atomic `UPDATE ... RETURNING` on the counter row: 3 instances (3 connections) creating 30 payments in parallel -> 30 different indexes and addresses, no gaps are required but no duplicates. A failed create (chain down) rolls the number back.
- M2. (pg) Per-owner limits hold across instances: the owner is locked in the database (`pg_advisory_xact_lock`) while a payment is created. 3 instances, one owner, 6 parallel creates with different amounts -> at most `maxPendingPerOwner` rows; the same request in parallel -> one row.
- M3. A polling pass takes a payment with a lease (`lockedUntil`, atomic `UPDATE ... WHERE lockedUntil IS NULL OR < now`): while one instance holds a payment, another skips it. The lease is released after the check (also after an error). A lease older than `pollLeaseMs` (default 5 min) is dead (crashed process): the payment is taken over.
- M4. (pg) 3 instances poll in parallel, several rounds: every Transfer is stored once, the payment is credited once, `onPaid` is called once.
- M5. After taking the lease the payment is read again; if it is no longer in the status the pass selected it with (another instance finished it), it is skipped without touching the cursor.

## Migrations (stage 2)
- G1. `migrate()` (and `init()`, which is the same) creates the version table `crypto_schema_versions` and applies the missing migrations in one transaction, serialised by an advisory lock on Postgres. Running it again, or from two processes at once, changes nothing.
- G2. The module never calls `Model.sync()`. Migration 1 = the schema of the first release (3 tables, indexes); 2 adds `lockedUntil`; 3 puts the address counter row (`EVM`, 1) in place if missing; 4 adds the scan failure columns (`scanErrorCode`, `scanError`, `scanErrorAt`).
- G3. A database created by the old `init()` (tables exist, no version table) is adopted: version 1 is recorded without running it, then 2, 3 and 4 are applied. Existing data and the counter stay.
- G4. After `migrate()` every column of every model exists in its table (the migrations cannot drift from the models).

## Second RPC confirms the logs (stage 2)
- R1. With 2 or more RPC urls a Transfer is counted only if a DIFFERENT url (not the one that gave the logs) confirms it with `eth_getTransactionReceipt`: status success, same block, and a Transfer log with the same index, token contract, recipient and amount. A mismatch, an unknown tx or a failing second url -> `getTransfers` throws, nothing is counted, the cursor stays, the error is logged (the pass retries later).
- R2. With one url there is nobody to ask: no confirmation (documented).
- R3. One receipt request per transaction even if it has several Transfers.

## Logs (stage 3)
The `logger` option is an object with any of `info(event, fields)`, `warn(...)`, `error(...)`. Default: silent. A missing method, or a logger that throws, never breaks a payment. `console` works as is.
- L1. Events and fields (all carry `paymentId` when there is one): `payment.created` {paymentId, network, token}; `transfer.credited` {paymentId, network, txHash, logIndex, amountUsdt}; `transfer.late` (warn, a Transfer after the close time, not credited); `payment.paid` {paymentId, network, txHash, amountUsdt}; `payment.expired` {paymentId, network}; `rpc.endpoint_failed` (warn) {network, urlIndex, reason}; `rpc.failover` (warn, another url answered) {network, urlIndex}; `rpc.all_failed` (error) {network, reason}; `rpc.transfer_unconfirmed` (error) {network, txHash, reason}; `onpaid.failed` (error) {paymentId, reason}; `poll.failed` (error) {paymentId, reason}; `chain.unavailable` (error) {reason}. Also (error): `late.check_failed` {paymentId, reason}, `polling.round_failed` {reason}; and `payment.stuck` (warn, see S).
- L2. Logs never hold: the xpub, `meta`, `ownerId`, an RPC url (it may carry a key; a url inside an error text is replaced by `[url]`). A reason is cut to a fixed length. Test: a full life of a payment with a secret in `meta`, a failing `onPaid`, a failing RPC whose error text holds a url with a key -> none of them is in any logged line.
- L3. A `logger` that is not an object is a config error.

## Stuck payments (stage 3)
`findStuckPayments()` lists what needs a human or an RPC fix and logs each as `payment.stuck` (warn). Thresholds are options with named defaults: `stuckOnPaidAfterMs` (10 min), `stuckScanAfterMs` (10 min).
- S1. `ONPAID_UNDELIVERED`: status paid, `onPaid` not finished, paid longer ago than `stuckOnPaidAfterMs`. A younger one, or a delivered one, is not listed.
- S2. `SCAN_STALLED`: pending and the cursor has not moved for `stuckScanAfterMs` with no error recorded (the poller is not running). A fresh one, and one that was just polled, is not listed.
- S3. `RPC_FAILING`: pending and the scan has been failing (chain error) for longer than `stuckScanAfterMs`. The failure start and a short reason are stored on the payment (`scanErrorCode`, `scanError`, `scanErrorAt`) and cleared by the first scan that works. A failure younger than the threshold is not listed.
- S4. `TRANSFER_UNCONFIRMED`: the same, when the failure is "a second RPC does not confirm a Transfer" (a lying RPC). Listed apart so the operator knows the RPC is wrong, not down.
- S5. Paid, expired and healthy pending payments are never listed. The list is capped. Each item: `{ id, ownerId, kind, network, token, address, since, reason }` (`reason` only for S3/S4).
- S6. Not part of a failed payment's life: the failure columns do not change `status`, the cursor or amounts; the first successful pass credits it as before.

## Audit fixes (0.2.0, audit of 03.12)
A load-balanced or lagging RPC can answer `getBlockNumber` fine and `getLogs` with an EMPTY list; one broken url can drag the head to 0.

- W1. Rescan depth. Every pass re-reads the last `rescanDepthBlocks` (default 128) blocks BELOW the cursor too: from = max(`startBlock`, cursor + 1 - depth). Repeats are harmless (unique index, T3). The cursor never moves back by a pass. A Transfer that a stale answer hid once is found by a later pass while it is still inside the window.
- W2. Two urls must agree. With 2+ urls a range is "seen" only if two different urls answered `getLogs` for it (the first that answers, and the next one that answers; a third url replaces a dead one). Fewer than two answers -> the pass throws, the cursor stays, `RPC_FAILING`. The logs of the two answers are joined (union by txHash + logIndex): a log that only one url shows is counted only if the receipt from a url OTHER than the one that showed it holds that log (R1). A log nobody can confirm -> `TRANSFER_UNCONFIRMED`, the cursor stays, the next pass tries again (a lagging url catches up). A difference is logged as warn `rpc.logs_disagree` {network, fromBlock, toBlock, onlyInFirstUrl, onlyInSecondUrl} (counts, no urls). Each url is asked at most once per read: the second answer comes from the urls after the first one. Audit case: two urls, A answers `[]`, B shows a log in block 1010, A knows the receipt -> counted. A empty and does not know the receipt -> not counted, cursor stays, `scanErrorCode = TRANSFER_UNCONFIRMED`, later (A caught up) -> counted.
- W3. `rescanPayment(id, { fromBlock })` (host app only, never reachable by a customer): the manual "read it again from block N". `fromBlock` is clamped to >= `startBlock` (omitted = `startBlock`); a non-integer -> 400 `INVALID_BLOCK`; unknown id -> 404; `paid` -> 409 `ALREADY_PAID`; another process holds the payment -> 409 `PAYMENT_BUSY`. The read starts at fromBlock (never above cursor + 1, so unread blocks are never skipped; never below `startBlock`) under the polling lease; the cursor follows the saved ranges from there (it may be moved back, a failed rescan leaves it at the last saved range, re-reading is harmless). A `pending` payment is judged by the normal rules (credited if the Transfers are in time and enough). An `expired` payment is NEVER credited by the rescan (P9): its Transfers are saved (in time or late), the status stays and `findLatePayments()` lists it for a human who may credit it with `markPaid(..., { allowExpired: true })`. Returns `{ id, status, fromBlock, caughtUp, countedUsdt, allUsdt }`; a pass reads at most 20 ranges (T4), `caughtUp: false` = the poller (or `findLatePayments()` for an expired payment) goes on from the saved cursor. The host app decides who may call it (admin only); it takes no address or url.
- W4. Lease owner. A pass releases only the lease it took: if its lease ran out and another process took the payment, the release does not free the other's lease.
- W5. Lagging urls. A head (or finalized block) answer more than `maxHeadLagBlocks` (default 100) below the highest answer is dropped and logged as warn `rpc.lagging` {network, urlIndex, behindBlocks}. The head is the lowest of the rest. If fewer than 2 answers are left while 2+ urls are configured (a one-url network is believed, R2), the call throws with code `RPC_LAGGING`: a lone url, possibly the one with the glitched too-high head, is not trusted. findStuckPayments lists such a payment as `RPC_LAGGING` (not `SCAN_STALLED`). A url that is simply down is not "lagging" (T9).
- W6. `migrate()` on a database of the very first build (0.1.0: `crypto_payments` without `startBlock`, or no `crypto_transfers`) throws an error that says to start with empty tables; nothing is changed, no version is recorded.
- W7. Only Postgres and SQLite are supported (MySQL has no `UPDATE ... RETURNING`).

## Known limits (not fixed on purpose)
- With one RPC url the logs are believed; with several the receipt of each Transfer is checked by another url, but a forged `rpcUrls` = full control over crediting: keep RPC config in the host's secrets. A lying first url that invents a Transfer blocks the payment (R1 error every pass) instead of crediting it; use your own endpoints.
- A reorg deeper than `confirmations` is not handled (counted Transfers are never taken back).
- Scanning is one `getLogs` per payment per pass (no batching by address).
- Leases use the clock of the instance taking them: keep the instances' clocks within seconds (lease is minutes).

## Out of scope
Moving money from deposit addresses (sweep) needs the private key and lives outside the module.
