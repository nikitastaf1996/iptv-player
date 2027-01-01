/**
 * Shared domain types for IPTV Player.
 *
 * Kept in its own module so the pure logic (parser, scan, channel helpers)
 * can be imported by unit tests without dragging in React Native.
 */

/** Reachability state of a single stream. */
export type ChannelStatus = 'unknown' | 'ok' | 'bad' | 'scanning';

/** One entry of an M3U playlist. */
export interface Channel {
  name: string;
  url: string;
  logo?: string;
  group?: string;
  /**
   * Derived value: always computed from the status map, never mutated in
   * place during a scan (that used to be an O(n^2) state update per channel).
   */
  status: ChannelStatus;
  /** ISO timestamp of the last reachability check, if any. */
  lastCheckedAt?: string | null;
}

/** Outcome of testing one stream. */
export interface ScanResult {
  url: string;
  ok: boolean;
  /** ISO timestamp of the check. */
  at: string;
}
