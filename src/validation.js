const { ethers } = require('ethers');
const { PaymentError } = require('./errors');
const { roundAmount } = require('./amount');

const MAX_OWNER_ID_LENGTH = 128;
const MAX_META_BYTES = 4096;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (id) => typeof id === 'string' && UUID_RE.test(id);

function positive(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`Option ${name} must be a positive number (got ${String(value)}); remove it to use the default`);
  return value;
}

function parseXpub(xpub) {
  let node;
  try {
    node = ethers.HDNodeWallet.fromExtendedKey(xpub);
  } catch {
    throw new Error("Invalid xpub: expected an extended PUBLIC key (starts with 'xpub'), made at account level m/44'/60'/0'");
  }
  if (!(node instanceof ethers.HDNodeVoidWallet)) throw new Error('Invalid xpub: this is a PRIVATE key (xprv). Never give it to the server: export the public key (xpub) from your wallet instead');
  return node;
}

// Same content = same string, whatever the key order (decides if a request repeats an open payment).
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// Everything comes from the host app, but we still check it.
function createValidators({ cfg, networks }) {
  function normalizeOwner(ownerId) {
    const ok = typeof ownerId === 'string' || (typeof ownerId === 'number' && Number.isFinite(ownerId)) || typeof ownerId === 'bigint';
    const value = ok ? String(ownerId) : '';
    if (!value || value.length > MAX_OWNER_ID_LENGTH) throw new PaymentError(400, 'INVALID_OWNER');
    return value;
  }

  function normalizeAmount(amountUsdt) {
    if (typeof amountUsdt !== 'number' || !Number.isFinite(amountUsdt) || amountUsdt <= 0) throw new PaymentError(400, 'INVALID_AMOUNT');
    const amount = roundAmount(amountUsdt);
    if (amount <= 0) throw new PaymentError(400, 'INVALID_AMOUNT');
    if (amount > cfg.maxAmountUsdt) throw new PaymentError(400, 'AMOUNT_TOO_LARGE');
    return amount;
  }

  function assertSupported(network, token) {
    const ok =
      typeof network === 'string' && typeof token === 'string' &&
      Object.hasOwn(networks, network) && Object.hasOwn(networks[network].tokens, token);
    if (!ok) throw new PaymentError(400, 'UNSUPPORTED_NETWORK_TOKEN');
  }

  function normalizeMeta(meta) {
    if (meta === undefined || meta === null) return null;
    const plain = typeof meta === 'object' && !Array.isArray(meta) && Object.getPrototypeOf(meta) === Object.prototype;
    if (!plain) throw new PaymentError(400, 'INVALID_META');
    let json;
    try {
      json = JSON.stringify(meta); // BigInt, cycles, a throwing toJSON: not storable
    } catch {
      throw new PaymentError(400, 'INVALID_META');
    }
    if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_META_BYTES) throw new PaymentError(400, 'INVALID_META');
    return JSON.parse(json); // store exactly what will be read back
  }

  return { normalizeOwner, normalizeAmount, assertSupported, normalizeMeta };
}

module.exports = { createValidators, parseXpub, positive, stableStringify, isUuid };
