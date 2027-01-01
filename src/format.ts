/** Small presentation helpers, kept pure so they can be tested. */

export function truncate(s: string, n: number): string {
  if (!s) return '';
  if (n <= 0) return '';
  if (s.length <= n) return s;
  if (n === 1) return '…';
  return s.slice(0, n - 1) + '…';
}

/** "just now" / "12m ago" / "3h ago" / "5d ago" / a date for anything older. */
export function formatRelative(
  iso: string | null | undefined,
  now: number = Date.now(),
): string {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diff = now - then;
  // Clock skew or a future timestamp — treat as "just now".
  if (diff < 0) return 'just now';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return new Date(iso).toLocaleDateString();
}

/** 9123 -> "9.1k" — for compact counters in a narrow status bar. */
export function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1000000).toFixed(1)}M`;
}

/** ETA text for a scan, e.g. "~14m left". Returns '' when unknown. */
export function estimateRemaining(
  done: number,
  total: number,
  elapsedMs: number,
): string {
  if (done <= 0 || total <= 0 || done >= total) return '';
  const perItem = elapsedMs / done;
  const remaining = perItem * (total - done);
  const sec = Math.round(remaining / 1000);
  // Under two minutes the second-level readout is more useful than "1m".
  if (sec < 120) return `~${sec}s left`;
  const min = Math.round(sec / 60);
  if (min < 60) return `~${min}m left`;
  const hr = Math.floor(min / 60);
  return `~${hr}h ${min % 60}m left`;
}
