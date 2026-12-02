// Error with an HTTP-like status, so the host app can pass it straight to its API layer.
class PaymentError extends Error {
  constructor(status, code) {
    super(code);
    this.name = 'PaymentError';
    this.status = status;
    this.code = code;
  }
}

// Why a scan of a payment keeps failing (stored on the payment, see findStuckPayments).
const SCAN_FAILURE = Object.freeze({
  RPC_FAILING: 'RPC_FAILING', // the chain does not answer
  TRANSFER_UNCONFIRMED: 'TRANSFER_UNCONFIRMED', // a second RPC does not confirm a Transfer: the first one lies or is wrong
  RPC_LAGGING: 'RPC_LAGGING', // urls are far apart or behind: fewer than two good ones are left, nothing can be trusted
});

// What findStuckPayments reports.
const STUCK_KIND = Object.freeze({
  ONPAID_UNDELIVERED: 'ONPAID_UNDELIVERED',
  SCAN_STALLED: 'SCAN_STALLED',
  ...SCAN_FAILURE,
});

module.exports = { PaymentError, SCAN_FAILURE, STUCK_KIND };
