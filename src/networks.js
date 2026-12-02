const { ethers } = require('ethers');

const FINALIZED = 'finalized';
const MAX_RPC_URLS = 10;

// Default networks. Contract addresses are the official USDT contracts; override with the
// `tokens` option if you need something else. Note: USDT on BSC is a Binance-Peg token with 18 decimals.
// `confirmations`: how many blocks a Transfer must be buried under before it counts (or 'finalized').
//   Polygon: 64 blocks = about 2 minutes. Reorgs on Polygon are rare and short; 'finalized' is stricter
//   but depends on the RPC supporting that tag, so it is an option, not the default.
//   BSC: 15 blocks = about 45 seconds (BSC finalizes within a few blocks).
// The default RPC urls are public and rate limited: pass your own `rpcUrls` for real money.
const DEFAULT_NETWORKS = {
  POLYGON: {
    chainId: 137,
    rpcUrls: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
    confirmations: 64,
    tokens: { USDT: { address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 } },
  },
  BSC: {
    chainId: 56,
    rpcUrls: ['https://bsc-rpc.publicnode.com', 'https://bsc.drpc.org'],
    confirmations: 15,
    tokens: { USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 } },
  },
};

function normalizeRpcUrls(name, value) {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || list.length > MAX_RPC_URLS) throw new Error(`Invalid rpcUrls.${name}: give 1 to ${MAX_RPC_URLS} urls (one url or an array of urls)`);
  for (const item of list) {
    let url;
    try {
      url = new URL(item);
    } catch {
      throw new Error(`Invalid rpcUrls.${name}: not a URL, expected something like https://polygon-rpc.example.com/KEY`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`Invalid rpcUrls.${name}: only http:// and https:// urls are allowed`);
  }
  return list;
}

function assertConfirmations(name, value) {
  if (value !== FINALIZED && !(Number.isInteger(value) && value >= 1)) {
    throw new Error(`Invalid confirmations.${name}: use a whole number of blocks >= 1 (e.g. 64) or '${FINALIZED}'`);
  }
}

function assertToken(network, symbol, token) {
  if (!token || !ethers.isAddress(token.address)) throw new Error(`Invalid token ${network}/${symbol}: address is not a valid contract address (0x + 40 hex characters)`);
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
    throw new Error(`Invalid token ${network}/${symbol}: decimals must be a whole number from 0 to 36 (USDT: 6 on Polygon, 18 on BSC)`);
  }
}

// Builds the final config: enabled networks, RPC urls, confirmations and tokens (defaults + overrides).
function buildNetworks({ networks = Object.keys(DEFAULT_NETWORKS), rpcUrls = {}, tokens = {}, confirmations = {} } = {}) {
  if (!Array.isArray(networks) || networks.length === 0) throw new Error('Option networks must be a non-empty array like ["POLYGON", "BSC"]');
  if (!confirmations || typeof confirmations !== 'object' || Array.isArray(confirmations)) {
    throw new Error('Option confirmations must be an object like { POLYGON: 64, BSC: 15 }');
  }
  const result = {};
  for (const name of networks) {
    if (!Object.hasOwn(DEFAULT_NETWORKS, name)) throw new Error(`Unknown network: ${String(name)}. Supported: ${Object.keys(DEFAULT_NETWORKS).join(', ')}`);
    const def = DEFAULT_NETWORKS[name];
    const merged = { ...def, tokens: { ...def.tokens, ...(tokens[name] || {}) } };
    if (rpcUrls[name] !== undefined) merged.rpcUrls = normalizeRpcUrls(name, rpcUrls[name]);
    if (Object.hasOwn(confirmations, name)) merged.confirmations = confirmations[name];
    for (const [symbol, token] of Object.entries(merged.tokens)) assertToken(name, symbol, token);
    result[name] = merged;
  }
  for (const [name, value] of Object.entries(rpcUrls)) normalizeRpcUrls(name, value);
  for (const [name, value] of Object.entries(confirmations)) {
    if (!Object.hasOwn(DEFAULT_NETWORKS, name)) throw new Error(`Invalid confirmations.${name}: unknown network (supported: ${Object.keys(DEFAULT_NETWORKS).join(', ')})`);
    assertConfirmations(name, value);
  }
  return result;
}

module.exports = { DEFAULT_NETWORKS, buildNetworks, FINALIZED };
