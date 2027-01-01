import { describe, it, expect, vi } from 'vitest';
import { failoverFetch } from '../../sdk/rpc.js';

describe('failoverFetch', () => {
  it('moves to the next endpoint on a 5xx response', async () => {
    const baseFetch = vi.fn(async (url) => new Response(url === 'a' ? 'error' : '{"ok":1}', { status: url === 'a' ? 503 : 200 }));
    const res = await failoverFetch(['a', 'b'], { baseFetch })('x', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: 1 });
  });

  it('moves to the next endpoint on a network error', async () => {
    const baseFetch = vi.fn(async (url) => {
      if (url === 'a') throw new Error('connect failed');
      return new Response('{"ok":2}', { status: 200 });
    });
    expect(await (await failoverFetch(['a', 'b'], { baseFetch })('x', {})).json()).toEqual({ ok: 2 });
  });

  it('returns the last bad response when every endpoint fails', async () => {
    const baseFetch = vi.fn(async () => new Response('busy', { status: 429 }));
    const res = await failoverFetch(['a', 'b'], { baseFetch })('x', {});
    expect(res.status).toBe(429);
  });

  it('throws when every endpoint has a network error', async () => {
    const baseFetch = vi.fn(async () => { throw new Error('offline'); });
    await expect(failoverFetch(['a', 'b'], { baseFetch })('x', {})).rejects.toThrow('offline');
  });

  it('rejects an empty endpoint list', () => {
    expect(() => failoverFetch([])).toThrow(/At least one/);
  });
});
