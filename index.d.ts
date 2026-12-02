import type { Sequelize, Model, ModelStatic } from 'sequelize';

export type NetworkName = 'POLYGON' | 'BSC';
export type PaymentStatus = 'pending' | 'paid' | 'expired';

/** Free-form data you attach to a payment; it is stored as JSON (up to 4096 bytes) and handed back to onPaid. */
export type PaymentMeta = Record<string, unknown>;

/** Anything with some of these methods; `console` fits. Without a logger the module is silent. */
export interface Logger {
  info?(event: string, fields: Record<string, unknown>): void;
  warn?(event: string, fields: Record<string, unknown>): void;
  error?(event: string, fields: Record<string, unknown>): void;
}

export interface TokenConfig {
  /** Contract address (0x + 40 hex characters). */
  address: string;
  decimals: number;
}

export interface CryptoPaymentsOptions {
  /** Your Sequelize instance (Postgres in production). */
  sequelize: Sequelize;
  /** Extended PUBLIC key at account level m/44'/60'/0'. A private key (xprv) is refused. */
  xpub: string;
  /** Called once the money is there. May run more than once for one payment: use `payment.id` as the key. */
  onPaid: (payment: PaidPayment) => void | Promise<void>;

  /** Enabled networks. Default: both. */
  networks?: NetworkName[];
  /** One url or a list per network (http/https, up to 10). Default: public RPCs. */
  rpcUrls?: Partial<Record<NetworkName, string | string[]>>;
  /** Blocks a Transfer must be buried under (integer >= 1) or 'finalized'. Default: POLYGON 64, BSC 15. */
  confirmations?: Partial<Record<NetworkName, number | 'finalized'>>;
  /** Override or add tokens: { BSC: { USDT: { address, decimals } } }. */
  tokens?: Partial<Record<NetworkName, Record<string, TokenConfig>>>;
  logger?: Logger;

  /** Time the customer sees. Default 30 min. */
  paymentWindowMs?: number;
  /** Hidden extra time for late-arriving transfers. Default 15 min. */
  graceMs?: number;
  /** Time to top up after an underpay. Default 24 h. */
  topupWindowMs?: number;
  /** Give the same payment again only if this much time is left. Default 10 min. */
  reuseMinLeftMs?: number;
  /** Upper limit of one payment. Default 10000. */
  maxAmountUsdt?: number;
  /** Open payments per owner. Default 3. */
  maxPendingPerOwner?: number;
  /** New payments per owner per 24 h. Default 6. */
  maxNewPerDay?: number;
  /** A hanging onPaid is given up after this and retried. Default 60 s. */
  onPaidTimeoutMs?: number;
  /** One RPC request. Default 10 s. */
  rpcTimeoutMs?: number;
  /** Tries per RPC url before the next url. Default 2. */
  rpcAttempts?: number;
  /** Pause between tries. Default 500 ms. */
  rpcRetryDelayMs?: number;
  /** Size of one getLogs range. Default 2000. */
  maxLogRangeBlocks?: number;
  /** Every pass reads this many blocks below the cursor again (a stale RPC answer may have hidden a Transfer). Default 128. */
  rescanDepthBlocks?: number;
  /** An RPC url this many blocks behind the highest one is dropped from the head. Default 100. */
  maxHeadLagBlocks?: number;
  /** A polling pass owns a payment this long. Default 5 min. */
  pollLeaseMs?: number;
  /** A paid payment whose onPaid is still not done after this is "stuck". Default 10 min. */
  stuckOnPaidAfterMs?: number;
  /** A pending payment not scanned (or whose scan fails) for this long is "stuck". Default 10 min. */
  stuckScanAfterMs?: number;

  /** Replace the blockchain reader (tests). Same shape as the default one. */
  chain?: unknown;
}

/** What the customer may see: nothing internal. */
export interface ClientPayment {
  id: string;
  status: PaymentStatus;
  amountUsdt: number;
  address: string;
  network: NetworkName;
  token: string;
  /** What the customer sees. */
  expiresAt: Date;
  /** Real limit: after it money is no longer credited. */
  closesAt: Date;
  seenAmountUsdt: number | null;
  remainingUsdt: number | null;
  paidAmountUsdt: number | null;
}

/** What your onPaid and markPaid get: everything. */
export interface PaidPayment {
  id: string;
  ownerId: string;
  network: NetworkName;
  token: string;
  address: string;
  amountUsdt: number;
  paidAmountUsdt: number | null;
  txHash: string | null;
  meta: PaymentMeta | null;
  status: PaymentStatus;
  createdAt: Date;
  paidAt: Date | null;
}

export interface CreatePaymentInput {
  ownerId: string | number | bigint;
  /** Decide it on the server, never take it from the customer. */
  amountUsdt: number;
  network: NetworkName;
  token: string;
  meta?: PaymentMeta | null;
}

export interface MarkPaidOptions {
  receivedAmount?: number;
  txHash?: string;
  /** Credit an expired payment on purpose (a human decided). */
  allowExpired?: boolean;
}

export interface LatePayment {
  id: string;
  ownerId: string;
  address: string;
  network: NetworkName;
  token: string;
  /** Money that arrived after the payment closed. */
  balance: number;
}

export interface RescanResult {
  id: string;
  status: PaymentStatus;
  /** The block the read really started at (never below the payment's start block). */
  fromBlock: number;
  /** false: the pass limit stopped it; the poller (or findLatePayments for an expired payment) goes on from the saved cursor. */
  caughtUp: boolean;
  /** Sum of the Transfers that count. */
  countedUsdt: number;
  /** Sum of all Transfers of the payment, late ones too. */
  allUsdt: number;
}

export type StuckKind = 'ONPAID_UNDELIVERED' | 'SCAN_STALLED' | 'RPC_FAILING' | 'TRANSFER_UNCONFIRMED' | 'RPC_LAGGING';

export interface StuckPayment {
  id: string;
  ownerId: string;
  kind: StuckKind;
  network: NetworkName;
  token: string;
  address: string;
  /** Since when it is stuck. */
  since: Date;
  /** Short reason (no urls); only for RPC_FAILING, TRANSFER_UNCONFIRMED and RPC_LAGGING. */
  reason: string | null;
}

export type PaymentErrorCode =
  | 'INVALID_AMOUNT'
  | 'AMOUNT_TOO_LARGE'
  | 'INVALID_OWNER'
  | 'INVALID_META'
  | 'UNSUPPORTED_NETWORK_TOKEN'
  | 'TOO_MANY_PENDING'
  | 'TOO_MANY_PAYMENTS_TODAY'
  | 'NOT_FOUND'
  | 'CHAIN_UNAVAILABLE'
  | 'PAYMENT_EXPIRED'
  | 'INVALID_BLOCK'
  | 'ALREADY_PAID'
  | 'PAYMENT_BUSY';

/** Error with an HTTP-like status (400, 404, 409, 429, 503): pass it straight to your API layer. */
export class PaymentError extends Error {
  name: 'PaymentError';
  status: number;
  code: PaymentErrorCode;
  constructor(status: number, code: PaymentErrorCode);
}

export interface CryptoPayments {
  /** Creates / upgrades the tables; returns the versions applied now. Safe on every start. */
  migrate(): Promise<number[]>;
  /** Same as migrate(). */
  init(): Promise<number[]>;
  createPayment(input: CreatePaymentInput): Promise<ClientPayment>;
  /** Throws PaymentError 404 for someone else's payment. */
  getStatus(id: string, ownerId: string | number | bigint): Promise<ClientPayment>;
  markPaid(id: string, options?: MarkPaidOptions): Promise<PaidPayment>;
  /** One polling pass; `ids` limits it to some payments. */
  pollPending(options?: { ids?: string[] }): Promise<void>;
  /**
   * Host-app tool: read a pending or expired payment again from `fromBlock` (default: its start block).
   * A pending payment is judged by the normal rules; an expired one is only read (see findLatePayments).
   */
  rescanPayment(id: string, options?: { fromBlock?: number }): Promise<RescanResult>;
  /** Calls onPaid again where it failed; returns how many payments were tried. */
  redeliverPaid(): Promise<number>;
  /** Expired payments that now hold money. */
  findLatePayments(options?: { ids?: string[] }): Promise<LatePayment[]>;
  /** Payments that need a human or a better RPC. Call it from your monitoring. */
  findStuckPayments(): Promise<StuckPayment[]>;
  startPolling(intervalMs?: number): void;
  stopPolling(): void;
  supportedOptions(): Array<{ network: NetworkName; tokens: string[] }>;
  models: {
    Payment: ModelStatic<Model>;
    WalletIndex: ModelStatic<Model>;
    Transfer: ModelStatic<Model>;
  };
}

export function createCryptoPayments(options: CryptoPaymentsOptions): CryptoPayments;
