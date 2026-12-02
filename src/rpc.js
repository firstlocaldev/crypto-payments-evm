const { ethers } = require('ethers');
const { withTimeout } = require('./timeout');
const { createLogger, describeError } = require('./logger');
const { SCAN_FAILURE } = require('./errors');

const DEFAULT_MAX_HEAD_LAG_BLOCKS = 100; // an answer this far below the highest one is not a normal difference between nodes
const MIN_TRUSTED_ANSWERS = 2; // a lone answer is trusted only if the network has one url

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// batchMaxCount: 1 - one public endpoint returned broken answers for batched requests.
const defaultProviderFactory = (url, chainId) => new ethers.JsonRpcProvider(url, chainId, { batchMaxCount: 1 });

// Several RPC urls of one network behind one interface.
//  - every request has a timeout and `attempts` tries (with a pause), then the next url is used;
//  - the head (and the finalized block) is the LOWEST answer of the urls that answer, after the urls more than
//    `maxHeadLagBlocks` behind the highest answer are dropped (a broken url must not stop everything). If fewer than two
//    answers are left on a network with 2+ urls, nothing is trusted: the highest answer may be the glitched one;
//  - getLogs skips a url that is behind the requested range (it would answer "no logs" for blocks it does not know);
//  - getLogsNext reads the same range from another url (the logs of one url are never believed alone, see chain.js);
//  - getReceiptElsewhere asks the urls other than the one that gave the logs (second opinion, see chain.js).
// Urls come only from the config, never from callers; logs name a url by its position, never by the url (it may hold a key).
function createRpcPool({ urls, chainId, network, timeoutMs, attempts, retryDelayMs, maxHeadLagBlocks = DEFAULT_MAX_HEAD_LAG_BLOCKS, createProvider = defaultProviderFactory, logger }) {
  const providers = urls.map((url) => createProvider(url, chainId));
  const log = createLogger(logger);

  async function callOne(urlIndex, fn) {
    const provider = providers[urlIndex];
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(retryDelayMs);
      try {
        return await withTimeout(Promise.resolve().then(() => fn(provider)), timeoutMs, `RPC timeout after ${timeoutMs} ms`);
      } catch (err) {
        lastError = err;
      }
    }
    log.warn('rpc.endpoint_failed', { network, urlIndex, reason: describeError(lastError) });
    throw lastError;
  }

  const allIndexes = providers.map((_, i) => i);

  // The first of the given urls that answers wins; says which one it was.
  async function failoverAmong(indexes, fn) {
    let lastError = new Error('no RPC configured');
    let failedBefore = false;
    for (const index of indexes) {
      try {
        const value = await callOne(index, fn);
        if (failedBefore) log.warn('rpc.failover', { network, urlIndex: index });
        return { value, index };
      } catch (err) {
        lastError = err;
        failedBefore = true;
      }
    }
    log.error('rpc.all_failed', { network, reason: describeError(lastError) });
    throw new Error(`all RPC endpoints failed: ${lastError.message}`);
  }
  const failover = async (fn) => (await failoverAmong(allIndexes, fn)).value;

  const logsFn = (filter) => async (p) => {
    if ((await p.getBlockNumber()) < filter.toBlock) throw new Error('RPC is behind the requested range');
    return p.getLogs(filter);
  };

  // Asks every url and returns the lowest number among the answers that are close to the highest one.
  async function lowestOfAll(fn) {
    const answers = await Promise.allSettled(allIndexes.map((index) => callOne(index, fn)));
    const numbers = answers.map((a, urlIndex) => ({ urlIndex, value: a.status === 'fulfilled' ? a.value : null })).filter((a) => Number.isSafeInteger(a.value));
    if (numbers.length === 0) {
      const failure = answers.find((a) => a.status === 'rejected');
      log.error('rpc.all_failed', { network, reason: describeError(failure ? failure.reason : 'bad answers') });
      throw new Error(`all RPC endpoints failed: ${failure ? failure.reason.message : 'bad answers'}`);
    }
    const highest = Math.max(...numbers.map((a) => a.value));
    const close = numbers.filter((a) => highest - a.value <= maxHeadLagBlocks);
    for (const far of numbers.filter((a) => !close.includes(a))) log.warn('rpc.lagging', { network, urlIndex: far.urlIndex, behindBlocks: highest - far.value });
    if (close.length < MIN_TRUSTED_ANSWERS && providers.length >= MIN_TRUSTED_ANSWERS && close.length < numbers.length) {
      throw Object.assign(
        new Error(`RPC urls are lagging or far apart (more than ${maxHeadLagBlocks} blocks); fewer than ${MIN_TRUSTED_ANSWERS} good ones are left, so none is trusted: fix or replace the lagging url`),
        { code: SCAN_FAILURE.RPC_LAGGING }
      );
    }
    return Math.min(...close.map((a) => a.value));
  }

  return {
    getHeadBlock: () => lowestOfAll((p) => p.getBlockNumber()),
    getFinalizedBlock: () => lowestOfAll(async (p) => (await p.getBlock('finalized')).number),
    size: providers.length,
    getLogs: (filter) => failover(logsFn(filter)),
    // the logs and the index of the url that gave them
    getLogsFrom: async (filter) => {
      const { value, index } = await failoverAmong(allIndexes, logsFn(filter));
      return { logs: value, urlIndex: index };
    },
    // the same range from the first url AFTER `urlIndex` that answers (a url behind the range does not; the urls
    // before it were already tried by getLogsFrom, a dead url is not asked twice)
    getLogsNext: async (filter, urlIndex) => {
      const { value, index } = await failoverAmong(allIndexes.filter((i) => i > urlIndex), logsFn(filter));
      return { logs: value, urlIndex: index };
    },
    // the receipt of a transaction from any url except `urlIndex`; a url that does not know it counts as a failure
    getReceiptElsewhere: (txHash, urlIndex) =>
      failoverAmong(allIndexes.filter((i) => i !== urlIndex), async (p) => {
        const receipt = await p.getTransactionReceipt(txHash);
        if (!receipt) throw new Error(`transaction ${txHash} is unknown to this RPC`);
        return receipt;
      }).then((answer) => answer.value),
    getBlockTimeMs: (blockNumber) =>
      failover(async (p) => {
        const block = await p.getBlock(blockNumber);
        if (!block) throw new Error(`block ${blockNumber} not found`);
        return block.timestamp * 1000;
      }),
  };
}

module.exports = { createRpcPool, DEFAULT_MAX_HEAD_LAG_BLOCKS };
