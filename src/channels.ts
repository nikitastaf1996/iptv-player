/**
 * Channel status bookkeeping.
 *
 * The old code called `setChannels(prev => prev.map(...))` once per scanned
 * channel, which is O(n) per update — O(n^2) for the whole scan. On a
 * 10,000-channel playlist that is ~100M object copies and froze the UI
 * (Android ANR). Statuses now live in a separate URL-keyed map and the
 * visible list is derived with a single memoized pass.
 */

import type { Channel, ChannelStatus } from './types';
import type { ChannelStatusRecord } from './storage/Storage';

/** URL -> reachability record. */
export type StatusMap = Map<string, ChannelStatusRecord>;

const PERSISTABLE_STATUSES = ['ok', 'bad', 'unknown'] as const;

export function buildStatusMap(records: ChannelStatusRecord[]): StatusMap {
  const map: StatusMap = new Map();
  for (const r of records) {
    if (!r || typeof r.url !== 'string') continue;
    // Anything else (e.g. a legacy "scanning" row) is dropped so a stale value
    // can never render as a permanent amber dot.
    if (!PERSISTABLE_STATUSES.includes(r.status as any)) continue;
    map.set(r.url, r);
  }
  return map;
}

/** Immutably merge fresh records into an existing map and return the new map. */
export function mergeIntoStatusMap(
  base: StatusMap,
  updates: ChannelStatusRecord[],
): StatusMap {
  if (updates.length === 0) return base;
  const next: StatusMap = new Map(base);
  for (const u of updates) next.set(u.url, u);
  return next;
}

/** Attach persisted status info onto freshly parsed channels. */
export function applyStatusMap(channels: Channel[], map: StatusMap): Channel[] {
  if (map.size === 0) {
    return channels.map(c => ({ ...c, status: 'unknown', lastCheckedAt: null }));
  }
  return channels.map(c => {
    const rec = map.get(c.url);
    if (!rec) return { ...c, status: 'unknown', lastCheckedAt: null };
    // Stored records are only ever 'ok' | 'bad' | 'unknown' (Storage.ts
    // validates them), so nothing can persist as "scanning".
    return {
      ...c,
      status: rec.status,
      lastCheckedAt: rec.lastCheckedAt ?? null,
    };
  });
}

export interface ChannelStats {
  total: number;
  ok: number;
  bad: number;
  unknown: number;
}

export function countByStatus(channels: Channel[]): ChannelStats {
  let ok = 0;
  let bad = 0;
  let unknown = 0;
  for (const c of channels) {
    if (c.status === 'ok') ok++;
    else if (c.status === 'bad') bad++;
    // 'unknown' and 'scanning' both render as a grey dot, and keeping
    // ok + bad + unknown === total makes the header numbers trustworthy.
    else unknown++;
  }
  return { total: channels.length, ok, bad, unknown };
}

/**
 * Pick a channel for the Random button.
 *
 * Strict priority: alive (ok) > unknown. Dead (bad) is never selected.
 * `excludeUrl` stops the button from "randomly" picking what is already on.
 * Returns null when there is genuinely nothing playable to choose.
 */
export function pickRandomChannel(
  channels: Channel[],
  excludeUrl?: string | null,
  random: () => number = Math.random,
): Channel | null {
  if (channels.length === 0) return null;
  const alive = channels.filter(c => c.status === 'ok');
  const unknown = channels.filter(c => c.status === 'unknown');
  const pool = alive.length > 0 ? alive : unknown;
  if (pool.length === 0) return null;
  const candidates =
    pool.length > 1 && excludeUrl ? pool.filter(c => c.url !== excludeUrl) : pool;
  const list = candidates.length > 0 ? candidates : pool;
  return list[Math.floor(random() * list.length) % list.length] ?? list[0];
}

/** Filter by a search query against name and group (case-insensitive). */
export function filterChannels(channels: Channel[], query: string): Channel[] {
  const q = query.trim().toLowerCase();
  if (!q) return channels;
  return channels.filter(
    c =>
      c.name.toLowerCase().includes(q) ||
      (c.group ? c.group.toLowerCase().includes(q) : false),
  );
}

/** Channels that survive a "clean" — everything that is not known dead. */
export function keepPlayable(channels: Channel[]): Channel[] {
  return channels.filter(c => c.status !== 'bad');
}

/** Status of a channel, defaulting to unknown. */
export function statusOf(c: Channel): ChannelStatus {
  return c.status ?? 'unknown';
}
