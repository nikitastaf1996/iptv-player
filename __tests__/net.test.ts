/**
 * Network helpers: hard timeouts (a hung playlist URL used to wedge the Load
 * button forever) and the response size cap.
 */

import { TimeoutError, fetchWithTimeout, readTextCapped } from '../src/net';

describe('fetchWithTimeout', () => {
  const g = globalThis as any;
  const originalFetch = g.fetch;
  afterEach(() => {
    g.fetch = originalFetch;
  });

  it('returns the response and passes headers through', async () => {
    const response = { status: 200, ok: true } as unknown as Response;
    g.fetch = jest.fn(async () => response) as unknown as typeof fetch;
    const res = await fetchWithTimeout('http://a/pl.m3u', {
      headers: { 'User-Agent': 'IPTVPlayer/1.3 Android' },
    });
    expect(res).toBe(response);
    const [, init] = (g.fetch as jest.Mock).mock.calls[0];
    expect(init.headers['User-Agent']).toBe('IPTVPlayer/1.3 Android');
    expect(init.signal).toBeDefined();
  });

  it('aborts with a TimeoutError when the server never answers', async () => {
    g.fetch = jest.fn(
      () => new Promise(() => {}), // hangs
    ) as unknown as typeof fetch;
    await expect(
      fetchWithTimeout('http://slow/pl.m3u', { timeoutMs: 50 }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it('propagates other network errors unchanged', async () => {
    const err = new Error('Unable to resolve host');
    g.fetch = jest.fn(async () => {
      throw err;
    }) as unknown as typeof fetch;
    await expect(fetchWithTimeout('http://x/1')).rejects.toBe(err);
  });

  it('honours an externally aborted signal', async () => {
    g.fetch = jest.fn((url: string, init: any) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const promise = fetchWithTimeout('http://x/2', {
      signal: controller.signal,
      timeoutMs: 5000,
    });
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe('readTextCapped', () => {
  const res = (body: string, contentLength?: number) =>
    ({
      text: async () => body,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' && contentLength !== undefined
            ? String(contentLength)
            : null,
      },
    } as unknown as Response);

  it('returns small payloads', async () => {
    await expect(readTextCapped(res('#EXTM3U\n'))).resolves.toBe('#EXTM3U\n');
  });

  it('refuses to read an oversized body advertised by the server', async () => {
    await expect(
      readTextCapped(res('x', 100 * 1024 * 1024), 25 * 1024 * 1024),
    ).rejects.toThrow(/too large/);
  });

  it('catches bodies that lie about their length', async () => {
    const big = 'a'.repeat(1000);
    await expect(readTextCapped(res(big, 10), 500)).rejects.toThrow(/too large/);
  });
});
