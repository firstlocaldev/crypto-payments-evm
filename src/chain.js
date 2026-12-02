const { ethers } = require('ethers');
const { createRpcPool } = require('./rpc');
const { createLogger, describeError } = require('./logger');
const { SCAN_FAILURE } = require('./errors');

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const TRANSFER_TOPIC_COUNT = 3; // event signature, from, to (value is in `data`)
const BLOCK_TIME_CACHE_LIMIT = 2000;
const RECEIPT_STATUS_SUCCESS = 1;

const logKey = (log) => `${log.transactionHash}#${log.index}`;
const sameHex = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// Does the receipt hold this very Transfer: success, same block, same contract, recipient, index and amount?
function receiptHasTransfer(receipt, log, { tokenAddress, topicTo }) {
  if (Number(receipt.status) !== RECEIPT_STATUS_SUCCESS || receipt.blockNumber !== log.blockNumber) return false;
  return (receipt.logs || []).some(
    (r) =>
      r.index === log.index &&
      sameHex(r.address, tokenAddress) &&
      r.topics.length === TRANSFER_TOPIC_COUNT &&
      sameHex(r.topics[0], TRANSFER_TOPIC) &&
      sameHex(r.topics[2], topicTo) &&
      BigInt(r.data) === BigInt(log.data)
  );
}

// Second opinion: every log must be found in the receipt that a DIFFERENT url gives (one receipt per transaction).
// Anything else throws: a log that only one url vouches for is not money.
async function confirmWithOtherUrl(pool, logs, urlIndex, expected, fail) {
  const byTx = new Map();
  for (const log of logs) byTx.set(log.transactionHash, [...(byTx.get(log.transactionHash) || []), log]);
  for (const [txHash, txLogs] of byTx) {
    let receipt;
    try {
      receipt = await pool.getReceiptElsewhere(txHash, urlIndex);
    } catch (err) {
      throw fail(txHash, `Transfer in ${txHash} not confirmed by a second RPC: ${err.message}`);
    }
    const bad = txLogs.find((log) => !receiptHasTransfer(receipt, log, expected));
    if (bad) throw fail(txHash, `Transfer ${txHash}#${bad.index} not confirmed by a second RPC: the receipt does not match`);
  }
}

// Default blockchain reader. Same shape as the `chain` option, so tests can swap it:
//   getHeadBlock({ network })                    -> number (lowest head of the RPC urls)
//   getFinalizedBlock({ network })               -> number
//   getBlockTime({ network, blockNumber })       -> ms
//   getTransfers({ network, token, address, fromBlock, toBlock })
//       -> [{ txHash, logIndex, blockNumber, amount (token units), blockTimeMs }], oldest first
//       With 2+ urls every Transfer is confirmed by another url (receipt); otherwise it throws (see spec R1).
// RPC urls come only from the config, never from callers.
function createEvmChain(networks, { logger, ...rpcOptions } = {}) {
  const log = createLogger(logger);
  const pools = {};
  const pool = (network) => {
    if (!pools[network]) pools[network] = createRpcPool({ ...rpcOptions, urls: networks[network].rpcUrls, chainId: networks[network].chainId, network, logger: log });
    return pools[network];
  };

  const blockTimes = new Map(); // `${network}|${block}` -> ms; old blocks never change
  async function blockTime(network, blockNumber) {
    const key = `${network}|${blockNumber}`;
    if (!blockTimes.has(key)) {
      const ms = await pool(network).getBlockTimeMs(blockNumber);
      if (blockTimes.size >= BLOCK_TIME_CACHE_LIMIT) blockTimes.clear();
      blockTimes.set(key, ms);
    }
    return blockTimes.get(key);
  }

  return {
    getHeadBlock: ({ network }) => pool(network).getHeadBlock(),
    getFinalizedBlock: ({ network }) => pool(network).getFinalizedBlock(),
    getBlockTime: ({ network, blockNumber }) => blockTime(network, blockNumber),

    // Incoming Transfers of the token to the address. The query is narrowed on the node, and every
    // answer is checked again here: a log that does not match the request is dropped.
    // With 2+ urls the range is read from TWO urls and the logs are joined: an empty or short answer of one
    // (lagging, load-balanced) url cannot hide a Transfer. Every log is then confirmed by a receipt (see spec W2, R1).
    async getTransfers({ network, token, address, fromBlock, toBlock }) {
      const t = networks[network].tokens[token];
      const topicTo = ethers.zeroPadValue(address, 32);
      const filter = { address: t.address, topics: [TRANSFER_TOPIC, null, topicTo], fromBlock, toBlock };
      const rpc = pool(network);
      const matches = (logs) => logs.filter(
        (log) =>
          !log.removed &&
          String(log.address).toLowerCase() === t.address.toLowerCase() &&
          log.topics.length === TRANSFER_TOPIC_COUNT &&
          log.topics[0] === TRANSFER_TOPIC &&
          String(log.topics[2]).toLowerCase() === topicTo.toLowerCase() &&
          log.blockNumber >= fromBlock &&
          log.blockNumber <= toBlock
      );
      // the error is marked, so a lying url can be told from a dead one (see findStuckPayments)
      const unconfirmed = (txHash, message) => {
        log.error('rpc.transfer_unconfirmed', { network, txHash, reason: describeError(message) });
        return Object.assign(new Error(message), { code: SCAN_FAILURE.TRANSFER_UNCONFIRMED });
      };

      const first = await rpc.getLogsFrom(filter);
      const matching = matches(first.logs);
      if (rpc.size >= 2) {
        let second;
        try {
          second = await rpc.getLogsNext(filter, first.urlIndex);
        } catch (err) {
          throw new Error(`a second RPC could not read the logs of blocks ${fromBlock}-${toBlock}, so an empty answer cannot be trusted: ${err.message}`);
        }
        const secondMatching = matches(second.logs);
        const known = new Set(matching.map(logKey));
        const onlySecond = secondMatching.filter((l) => !known.has(logKey(l)));
        const secondKeys = new Set(secondMatching.map(logKey));
        const onlyFirst = matching.filter((l) => !secondKeys.has(logKey(l)));
        if (onlyFirst.length + onlySecond.length > 0) {
          log.warn('rpc.logs_disagree', { network, fromBlock, toBlock, onlyInFirstUrl: onlyFirst.length, onlyInSecondUrl: onlySecond.length });
        }
        const expected = { tokenAddress: t.address, topicTo };
        await confirmWithOtherUrl(rpc, matching, first.urlIndex, expected, unconfirmed);
        await confirmWithOtherUrl(rpc, onlySecond, second.urlIndex, expected, unconfirmed);
        matching.push(...onlySecond);
      }
      const transfers = [];
      for (const log of matching) {
        const amount = Number(ethers.formatUnits(BigInt(log.data), t.decimals));
        if (!(amount > 0)) continue; // zero-value Transfers are used for address poisoning, they are not money
        transfers.push({
          txHash: log.transactionHash,
          logIndex: log.index,
          blockNumber: log.blockNumber,
          amount,
          blockTimeMs: await blockTime(network, log.blockNumber),
        });
      }
      return transfers.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    },
  };
}

module.exports = { createEvmChain };
