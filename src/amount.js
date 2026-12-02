// A payment counts when the address holds AT LEAST the expected amount (one transfer or several —
// every payment has its own address, so the balance only grows). Overpay is credited, not refunded.
const EPSILON = 1e-9;
const DECIMALS = 6; // USDT precision
const SCALE = 10 ** DECIMALS;

function isEnoughAmount(received, expected) {
  return Number(received) >= Number(expected) - EPSILON;
}

// How much is still missing, rounded UP to 6 decimals: rounding down would leave the client
// one micro-cent short again.
function remainingAmount(received, expected) {
  const diff = Number(expected) - Number(received);
  if (diff <= EPSILON) return 0;
  return Math.ceil(diff * SCALE - 1e-6) / SCALE;
}

function roundAmount(value) {
  return Math.round(value * SCALE) / SCALE;
}

module.exports = { isEnoughAmount, remainingAmount, roundAmount, EPSILON, DECIMALS };
