/**
 * Scan engine tests: the worker pool, aborting, and the probe itself.
 */

import {
  DEFAULT_SCAN_CONCURRENCY,
  scanChannels,
  testStream,
} from '../src/scan';

const targets = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ url: `http://h/${i}`, name: `Ch ${i}` }));

describe('scanChannels', () => {
  it('returns one result per target with the ok flag', async () => {
    const results = await scanChannels(targets(5), {
      probe: async url => !url.endsWith('3'),
    });
    expect(results).toHaveLength(5);
    expect(results.filter(r => r.ok)).toHaveLength(4);
    expect(results.find(r => r.url.endsWith('/3'))?.ok).toBe(false);
    expect(results.every(r => !Number.isNaN(Date.parse(r.at)))).toBe(true);
  });

  it('resolves immediately for an empty playlist', async () => {
    expect(await scanChannels([])).toEqual([]);
  });

  it('reports running progress counts', async () => {
    const seen: number[] = [];
    await scanChannels(targets(10), {
      concurrency: 2,
      probe: async () => true,
      onProgress: p => seen.push(p.done),
    });
    expect(seen).toHaveLength(10);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen[seen.length - 1]).toBe(10);
  });

  it('never exceeds the configured concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    await scanChannels(targets(40), {
      concurrency: 4,
      probe: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise<void>(resolve => {
          setTimeout(() => resolve(), 1);
        });
        inFlight--;
        return true;
      },
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1); // actually parallel
  });

  it('defaults to a sane pool size', async () => {
    let peak = 0;
    let inFlight = 0;
    await scanChannels(targets(30), {
      probe: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise<void>(resolve => {
          setTimeout(() => resolve(), 1);
        });
        inFlight--;
        return true;
      },
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(DEFAULT_SCAN_CONCURRENCY);
  });

  it('stops pulling new work once aborted', async () => {
    let started = 0;
    let abort = false;
    await scanChannels(targets(100), {
      concurrency: 3,
      isAborted: () => abort,
      probe: async () => {
        started++;
        if (started >= 5) abort = true;
        return true;
      },
    });
    expect(started).toBeLessThan(100);
  });

  it('drops results that land after an abort', async () => {
    let abort = false;
    const results = await scanChannels(targets(6), {
      concurrency: 1,
      isAborted: () => abort,
      probe: async () => {
        abort = true;
        return true;
      },
    });
    expect(results).toHaveLength(0);
  });

  it('isolates a throwing probe so one bad channel cannot kill the scan', async () => {
    const results = await scanChannels(targets(4), {
      concurrency: 2,
      probe: async url => {
        if (url.endsWith('/1')) throw new Error('boom');
        return true;
      },
    });
    expect(results).toHaveLength(4);
    expect(results.filter(r => !r.ok)).toHaveLength(1);
  });
});

describe('testStream', () => {
  const g = globalThis as any;
  const originalFetch = g.fetch;
  afterEach(() => {
    g.fetch = originalFetch;
  });

  const mockFetch = (impl: (url: string, init?: any) => any) => {
    g.fetch = jest.fn(impl) as unknown as typeof fetch;
  };

  it('accepts 2xx and 3xx as alive', async () => {
    mockFetch(async () => ({ status: 200, ok: true }));
    await expect(testStream('http://a/1', 1000)).resolves.toBe(true);
    mockFetch(async () => ({ status: 302, ok: false }));
    await expect(testStream('http://a/2', 1000)).resolves.toBe(true);
  });

  it('treats 4xx/5xx as dead', async () => {
    mockFetch(async () => ({ status: 404, ok: false }));
    await expect(testStream('http://a/3', 1000)).resolves.toBe(false);
    mockFetch(async () => ({ status: 500, ok: false }));
    await expect(testStream('http://a/4', 1000)).resolves.toBe(false);
  });

  it('treats a rejected fetch as dead instead of throwing', async () => {
    mockFetch(async () => {
      throw new Error('network down');
    });
    await expect(testStream('http://a/5', 1000)).resolves.toBe(false);
  });

  it('gives up after the timeout', async () => {
    mockFetch(
      () => new Promise(() => {}), // never resolves
    );
    const start = Date.now();
    await expect(testStream('http://a/6', 60)).resolves.toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('uses GET with a signal and releases the connection afterwards', async () => {
    let capturedInit: any;
    const cancel = jest.fn();
    mockFetch((url, init) => {
      capturedInit = init;
      return Promise.resolve({ status: 200, ok: true, body: { cancel } });
    });
    await expect(testStream('http://a/7', 1000)).resolves.toBe(true);
    expect(capturedInit.method).toBe('GET');
    expect(capturedInit.signal).toBeDefined();
    expect(cancel).toHaveBeenCalled();
    expect(capturedInit.signal.aborted).toBe(true);
  });

  it('tolerates a response without a body object', async () => {
    mockFetch(async () => ({ status: 200, ok: true }));
    await expect(testStream('http://a/8', 1000)).resolves.toBe(true);
  });
});
