const LEVELS = ['info', 'warn', 'error'];
const MAX_REASON_LENGTH = 200;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

// A short text for a log from an error: urls are removed (an RPC url may carry a key), the length is limited.
function describeError(err) {
  const text = String(err && err.message !== undefined ? err.message : err);
  return text.replace(URL_RE, '[url]').slice(0, MAX_REASON_LENGTH);
}

// Wraps the host's logger: `info(event, fields)`, `warn(...)`, `error(...)`. Without a logger, or without one
// of the levels, the calls do nothing; a logger that throws never breaks a payment. `console` fits as it is.
function createLogger(target) {
  if (target !== undefined && target !== null && typeof target !== 'object') throw new Error('Option logger must be an object with info/warn/error methods, for example console; leave it out for silence');
  const logger = {};
  for (const level of LEVELS) {
    logger[level] = (event, fields = {}) => {
      try {
        if (target && typeof target[level] === 'function') target[level](event, fields);
      } catch {
        // logging must not change the outcome of a payment
      }
    };
  }
  return logger;
}

module.exports = { createLogger, describeError, MAX_REASON_LENGTH };
