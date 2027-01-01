/**
 * fetch() with a hard timeout.
 *
 * Playlist loading used to wait forever on a dead server — no spinner exit,
 * no error, the Load button stayed disabled. Every network read in the app
 * goes through here.
 */

export interface FetchWithTimeoutInit extends RequestInit {
  timeoutMs?: number;
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${Math.round(ms / 1000)}s`);
    this.name = 'TimeoutError';
  }
}

export async function fetchWithTimeout(
  url: string,
  init: FetchWithTimeoutInit = {},
): Promise<Response> {
  const { timeoutMs = 30000, signal: externalSignal, ...rest } = init;
  const controller = new AbortController();

  // Race instead of relying on AbortSignal alone: a fetch implementation (or a
  // native stack underneath it) that ignores the signal would otherwise wedge
  // the Load button forever, which is exactly the failure being fixed here.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        /* already aborted */
      }
      reject(new TimeoutError(timeoutMs));
    }, timeoutMs);
  });

  const onExternalAbort = () => {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener?.('abort', onExternalAbort);
  }

  try {
    return await Promise.race([
      fetch(url, { ...rest, signal: controller.signal }),
      timeout,
    ]);
  } catch (e: any) {
    if (e instanceof TimeoutError) throw e;
    if (e?.name === 'AbortError') throw new TimeoutError(timeoutMs);
    throw e;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener?.('abort', onExternalAbort);
  }
}

/**
 * Read a text response with a size guard.
 * IPTV "playlists" served by broken hosts occasionally return multi-hundred-MB
 * bodies; without a cap the JS thread dies allocating the string.
 */
export async function readTextCapped(
  res: Response,
  maxBytes: number = 25 * 1024 * 1024,
): Promise<string> {
  const lengthHeader = Number(res.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    throw new Error(
      `Playlist is too large (${Math.round(lengthHeader / 1048576)} MB).`,
    );
  }
  const text = await res.text();
  if (text.length > maxBytes) {
    throw new Error('Playlist is too large to load.');
  }
  return text;
}
