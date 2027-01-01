/**
 * Reachability scanning.
 *
 * Two problems fixed here versus the original implementation:
 *
 * 1. Socket leaks / hung scans. `fetch()` was resolved on the response but
 *    the body was never cancelled, so OkHttp kept the connection open. With
 *    thousands of channels the pool exhausted and later channels were
 *    wrongly marked dead. We now always abort after reading the status.
 *
 * 2. Seriality. One channel every 8 seconds meant a 10,000-channel playlist
 *    needed ~22 hours. Channels are now tested through a small worker pool.
 */

import type { ScanResult } from './types';

export interface ScanTarget {
  url: string;
  name?: string;
}

export interface ScanProgress {
  done: number;
  total: number;
  alive: number;
  dead: number;
  /** Name of the channel that just finished. */
  current: string;
}

export interface ScanOptions {
  /** Concurrent stream probes. Default 6. */
  concurrency?: number;
  /** Per-channel timeout in ms. Default 8000. */
  timeoutMs?: number;
  /** Checked before every new probe; return true to stop the scan. */
  isAborted?: () => boolean;
  onResult?: (result: ScanResult) => void;
  onProgress?: (progress: ScanProgress) => void;
  /** Injectable for tests. */
  probe?: (url: string, timeoutMs: number) => Promise<boolean>;
}

export const DEFAULT_SCAN_TIMEOUT_MS = 8000;
export const DEFAULT_SCAN_CONCURRENCY = 6;

/**
 * Probe one stream. Alive = the server answers with 2xx/3xx within timeout.
 *
 * GET rather than HEAD because many IPTV servers reject HEAD outright.
 */
export function testStream(
  url: string,
  timeoutMs: number = DEFAULT_SCAN_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    let settled = false;
    const controller = new AbortController();

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Aborting after the status is known releases the connection
      // immediately instead of streaming a live feed into nowhere.
      try {
        controller.abort();
      } catch {
        /* already aborted */
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'User-Agent': 'IPTVPlayer/1.3 Android' },
    })
      .then(res => {
        const ok = res.status >= 200 && res.status < 400;
        // Never read the body of a live stream.
        try {
          // `body` is missing from RN's Response typings but exists at runtime.
          (res as any)?.body?.cancel?.();
        } catch {
          /* body not supported / already consumed */
        }
        finish(ok);
      })
      .catch(() => finish(false));
  });
}

/**
 * Scan a list of channels with a bounded worker pool.
 * Resolves when every worker is done or the scan was aborted.
 */
export async function scanChannels(
  targets: ScanTarget[],
  options: ScanOptions = {},
): Promise<ScanResult[]> {
  const {
    concurrency = DEFAULT_SCAN_CONCURRENCY,
    timeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
    isAborted,
    onResult,
    onProgress,
    probe = testStream,
  } = options;

  const results: ScanResult[] = [];
  if (targets.length === 0) return results;

  const total = targets.length;
  const workers = Math.max(1, Math.min(concurrency, total));
  let cursor = 0;
  let done = 0;
  let alive = 0;
  let dead = 0;
  const aborted = () => !!isAborted?.();

  const runWorker = async (): Promise<void> => {
    while (cursor < total) {
      if (aborted()) return;
      const index = cursor++;
      const target = targets[index];
      let ok = false;
      try {
        ok = await probe(target.url, timeoutMs);
      } catch {
        // A probe that throws (malformed URL, engine quirk) counts as dead
        // rather than taking the whole scan down with it.
        ok = false;
      }
      // A result that lands after Stop is dropped on purpose: the user asked
      // us to stop writing to storage.
      if (aborted()) return;
      const at = new Date().toISOString();
      const result: ScanResult = { url: target.url, ok, at };
      results.push(result);
      done++;
      if (ok) alive++;
      else dead++;
      onResult?.(result);
      onProgress?.({ done, total, alive, dead, current: target.name ?? '' });
    }
  };

  await Promise.all(
    Array.from({ length: workers }, () => runWorker()),
  );
  return results;
}
