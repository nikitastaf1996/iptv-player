/**
 * Status-map + channel selection logic.
 *
 * This is where the old code was slowest (O(n^2) array patching) and where the
 * Random-button priority rules live, so it is worth locking down.
 */

import {
  applyStatusMap,
  buildStatusMap,
  countByStatus,
  filterChannels,
  keepPlayable,
  mergeIntoStatusMap,
  pickRandomChannel,
} from '../src/channels';
import type { Channel } from '../src/types';

function ch(name: string, status: Channel['status'] = 'unknown'): Channel {
  return { name, url: `http://h/${name}`, status, logo: '', group: '' };
}

describe('buildStatusMap / mergeIntoStatusMap', () => {
  it('keys records by url and ignores junk', () => {
    const map = buildStatusMap([
      { url: 'a', status: 'ok', lastCheckedAt: '2026-01-01T00:00:00.000Z' },
      null as any,
      { url: 1 } as any,
      { url: 'weird', status: 'maybe' as any, lastCheckedAt: null },
    ]);
    expect(map.size).toBe(1);
    expect(map.get('a')?.status).toBe('ok');
  });

  it('does not mutate the base map', () => {
    const base = buildStatusMap([
      { url: 'a', status: 'ok', lastCheckedAt: null },
    ]);
    const next = mergeIntoStatusMap(base, [
      { url: 'a', status: 'bad', lastCheckedAt: null },
      { url: 'b', status: 'ok', lastCheckedAt: null },
    ]);
    expect(next).not.toBe(base);
    expect(base.get('a')?.status).toBe('ok');
    expect(base.size).toBe(1);
    expect(next.get('a')?.status).toBe('bad');
    expect(next.size).toBe(2);
  });

  it('returns the same instance when there is nothing to merge', () => {
    const base = buildStatusMap([]);
    expect(mergeIntoStatusMap(base, [])).toBe(base);
  });
});

describe('applyStatusMap', () => {
  const channels: Channel[] = [
    { name: 'A', url: 'a', status: 'unknown' },
    { name: 'B', url: 'b', status: 'unknown' },
  ];

  it('attaches stored statuses and leaves the input untouched', () => {
    const map = buildStatusMap([
      { url: 'a', status: 'ok', lastCheckedAt: '2026-05-05T00:00:00.000Z' },
    ]);
    const out = applyStatusMap(channels, map);
    expect(out[0]).toMatchObject({ status: 'ok', lastCheckedAt: '2026-05-05T00:00:00.000Z' });
    expect(out[1].status).toBe('unknown');
    expect(channels[0].status).toBe('unknown');
  });

  it('drops records with a status that cannot be persisted', () => {
    const map = buildStatusMap([
      { url: 'a', status: 'scanning' as any, lastCheckedAt: null },
      { url: 'b', status: 'ok', lastCheckedAt: null },
    ]);
    expect(map.has('a')).toBe(false);
    expect(applyStatusMap(channels, map)[0].status).toBe('unknown');
    expect(applyStatusMap(channels, map)[1].status).toBe('ok');
  });

  it('defaults everything to unknown with an empty map', () => {
    const out = applyStatusMap(
      [{ name: 'Z', url: 'z', status: 'ok' }],
      buildStatusMap([]),
    );
    expect(out[0].status).toBe('unknown');
  });
});

describe('countByStatus', () => {
  it('counts each bucket', () => {
    const stats = countByStatus([
      ch('1', 'ok'),
      ch('2', 'bad'),
      ch('3', 'unknown'),
      ch('4', 'ok'),
      ch('5', 'scanning'),
    ]);
    expect(stats).toEqual({ total: 5, ok: 2, bad: 1, unknown: 2 });
  });

  it('handles the empty list', () => {
    expect(countByStatus([])).toEqual({ total: 0, ok: 0, bad: 0, unknown: 0 });
  });
});

describe('pickRandomChannel', () => {
  it('prefers alive over unknown, strictly', () => {
    const list = [ch('dead', 'bad'), ch('u1', 'unknown'), ch('a1', 'ok'), ch('a2', 'ok')];
    for (let i = 0; i < 20; i++) {
      const pick = pickRandomChannel(list, null, () => i / 20)!;
      expect(pick.status).toBe('ok');
    }
  });

  it('falls back to unknown only when nothing is alive', () => {
    const list = [ch('dead', 'bad'), ch('u1', 'unknown')];
    const pick = pickRandomChannel(list, null, () => 0)!;
    expect(pick.name).toBe('u1');
  });

  it('never picks a dead channel', () => {
    const list = [ch('d1', 'bad'), ch('d2', 'bad')];
    expect(pickRandomChannel(list)).toBeNull();
  });

  it('returns null for an empty list', () => {
    expect(pickRandomChannel([])).toBeNull();
  });

  it('avoids the channel that is already playing when alternatives exist', () => {
    const list = [ch('a1', 'ok'), ch('a2', 'ok')];
    const pick = pickRandomChannel(list, list[0].url, () => 0)!;
    expect(pick.name).toBe('a2');
  });

  it('still returns the only option even if it is playing', () => {
    const list = [ch('only', 'ok')];
    const pick = pickRandomChannel(list, list[0].url)!;
    expect(pick.name).toBe('only');
  });

  it('clamps a random source that can return exactly 1', () => {
    const list = [ch('a1', 'ok'), ch('a2', 'ok'), ch('a3', 'ok')];
    const pick = pickRandomChannel(list, null, () => 1)!;
    expect(list.some(c => c.url === pick.url)).toBe(true);
  });
});

describe('filterChannels / keepPlayable', () => {
  const list: Channel[] = [
    { name: 'ESPN News', url: '1', status: 'ok', group: 'Sports' },
    { name: 'CNN', url: '2', status: 'bad', group: 'News' },
    { name: 'HBO', url: '3', status: 'unknown', group: '' },
  ];

  it('matches name or group, case-insensitively', () => {
    expect(filterChannels(list, 'news').map(c => c.name)).toEqual(['ESPN News', 'CNN']);
    expect(filterChannels(list, '  hbo  ').map(c => c.name)).toEqual(['HBO']);
  });

  it('returns everything for a blank query', () => {
    expect(filterChannels(list, '   ')).toBe(list);
  });

  it('drops only known-dead entries', () => {
    expect(keepPlayable(list).map(c => c.url)).toEqual(['1', '3']);
  });
});
