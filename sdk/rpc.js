// Free public devnet RPCs rate-limit hard. This fetch() sends each JSON-RPC call to one
// endpoint and fails over to the next on a 429, a 5xx, a network error or an empty or
// rate-limit body. After a failure it prefers the next endpoint for a while.
// Use it with: new Connection(endpoints[0], { fetch: failoverFetch(endpoints), disableRetryOnRateLimit: true })
export const DEVNET_ENDPOINTS = [
  'https://api.devnet.solana.com',
  'https://solana-devnet.g.alchemy.com/v2/demo',
  'https://solana-devnet.api.onfinality.io/public',
];

const bad = (status, text) => status === 429 || status >= 500 || !text || /Too Many Requests|-32029|Unauthorized/.test(text.slice(0, 300));

export function failoverFetch(endpoints = DEVNET_ENDPOINTS, { baseFetch = (...a) => globalThis.fetch(...a), coolMs = 30_000, timeoutMs = 8000 } = {}) {
  if (!endpoints.length) throw new Error('At least one RPC endpoint is required');
  let preferred = 0;
  let until = 0;
  return async (_url, init) => {
    const start = Date.now() < until ? preferred : 0;
    let last = null;
    for (let round = 0; round < 2; round++) {
      for (let k = 0; k < endpoints.length; k++) {
        const i = (start + k) % endpoints.length;
        try {
          const res = await baseFetch(endpoints[i], {
            ...init, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(init?.signal ? [init.signal] : [])]),
          });
          const text = await res.text();
          if (!bad(res.status, text)) {
            if (i !== 0) { preferred = i; until = Date.now() + coolMs; }
            return new Response(text, { status: res.status, headers: { 'content-type': 'application/json' } });
          }
          last = new Response(text || '{}', { status: res.status === 200 ? 429 : res.status });
        } catch (e) {
          init?.signal?.throwIfAborted();
          last = e;
        }
      }
      if (!round) await new Promise((r) => setTimeout(r, 800));
    }
    if (last instanceof Response) return last;
    throw last;
  };
}
