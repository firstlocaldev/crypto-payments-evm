// Scripted fake RPC providers: no network.
// url -> scripted provider
function providersBy(map) {
  const calls = {};
  const createProvider = (url) => {
    calls[url] = calls[url] || [];
    return new Proxy({}, {
      get: (_, method) => (...args) => {
        calls[url].push(method);
        const impl = map[url]?.[method];
        if (!impl) throw new Error(`${url}: ${method} not scripted`);
        return impl(...args);
      },
    });
  };
  return { createProvider, calls };
}

module.exports = { providersBy };
