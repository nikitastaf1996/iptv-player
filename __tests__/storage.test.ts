/**
 * Persistence layer behaviour, against the official AsyncStorage mock.
 *
 * The important guarantees: nothing ever throws at the UI, corrupt data
 * degrades to empty, and reachability records merge per channel URL.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  clearChannelStatuses,
  defaultPlaylistName,
  loadChannelStatuses,
  loadSavedPlaylists,
  mergeChannelStatuses,
  removePlaylist,
  saveChannelStatuses,
  upsertPlaylist,
} from '../src/storage/Storage';

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('saved playlists', () => {
  it('starts empty', async () => {
    expect(await loadSavedPlaylists()).toEqual([]);
  });

  it('inserts newest first and upserts by url', async () => {
    await upsertPlaylist({
      url: 'http://a/pl.m3u',
      name: 'a',
      lastLoadedAt: null,
      channelCount: 10,
    });
    await upsertPlaylist({
      url: 'http://b/pl.m3u',
      name: 'b',
      lastLoadedAt: '2026-01-01T00:00:00.000Z',
      channelCount: 5,
    });
    let list = await loadSavedPlaylists();
    expect(list.map(p => p.url)).toEqual([
      'http://b/pl.m3u',
      'http://a/pl.m3u',
    ]);

    await upsertPlaylist({
      url: 'http://a/pl.m3u',
      name: 'a-renamed',
      lastLoadedAt: '2026-02-02T00:00:00.000Z',
      channelCount: 99,
    });
    list = await loadSavedPlaylists();
    expect(list).toHaveLength(2);
    const a = list.find(p => p.url === 'http://a/pl.m3u')!;
    expect(a).toMatchObject({ name: 'a-renamed', channelCount: 99 });
  });

  it('removes the playlist and its cached statuses', async () => {
    await upsertPlaylist({
      url: 'http://a/pl.m3u',
      name: 'a',
      lastLoadedAt: null,
      channelCount: 1,
    });
    await saveChannelStatuses('http://a/pl.m3u', [
      { url: 's1', status: 'ok', lastCheckedAt: null },
    ]);
    expect(await loadChannelStatuses('http://a/pl.m3u')).toHaveLength(1);

    const rest = await removePlaylist('http://a/pl.m3u');
    expect(rest).toEqual([]);
    expect(await loadChannelStatuses('http://a/pl.m3u')).toEqual([]);
  });

  it('degrades to [] instead of throwing on corrupt data', async () => {
    await AsyncStorage.setItem('iptvplayer.playlists', '{not json');
    expect(await loadSavedPlaylists()).toEqual([]);

    await AsyncStorage.setItem('iptvplayer.playlists', JSON.stringify({a: 1}));
    expect(await loadSavedPlaylists()).toEqual([]);

    await AsyncStorage.setItem(
      'iptvplayer.playlists',
      JSON.stringify([{ url: 'ok' }, null, 42, { url: 1, name: 2 }]),
    );
    expect(await loadSavedPlaylists()).toEqual([]);
  });
});

describe('channel statuses', () => {
  const key = 'http://host/pl.m3u';

  it('returns [] for an unknown playlist', async () => {
    expect(await loadChannelStatuses('nope')).toEqual([]);
  });

  it('merges by channel url and stamps missing timestamps', async () => {
    await mergeChannelStatuses(key, [
      { url: 'a', status: 'ok', lastCheckedAt: '2026-03-03T00:00:00.000Z' },
      { url: 'b', status: 'bad', lastCheckedAt: null },
    ]);
    const merged = await mergeChannelStatuses(key, [
      { url: 'a', status: 'bad', lastCheckedAt: '2026-04-04T00:00:00.000Z' },
      { url: 'c', status: 'ok', lastCheckedAt: null },
    ]);
    expect(merged.map(r => r.url).sort()).toEqual(['a', 'b', 'c']);
    expect(merged.find(r => r.url === 'a')?.status).toBe('bad');
    expect(merged.find(r => r.url === 'c')?.lastCheckedAt).toBeTruthy();
  });

  it('is a no-op for an empty update list', async () => {
    await saveChannelStatuses(key, [{ url: 'a', status: 'ok', lastCheckedAt: null }]);
    const same = await mergeChannelStatuses(key, []);
    expect(same).toHaveLength(1);
    expect(same[0].url).toBe('a');
  });

  it('can be cleared', async () => {
    await saveChannelStatuses(key, [{ url: 'a', status: 'ok', lastCheckedAt: null }]);
    await clearChannelStatuses(key);
    expect(await loadChannelStatuses(key)).toEqual([]);
  });

  it('ignores malformed stored records', async () => {
    await AsyncStorage.setItem(
      `iptvplayer.statuses.${key}`,
      JSON.stringify([{ url: 'good', status: 'ok', lastCheckedAt: null }, { status: 'weird' }]),
    );
    const rows = await loadChannelStatuses(key);
    expect(rows).toHaveLength(1);
    expect(rows[0].url).toBe('good');
  });
});

describe('defaultPlaylistName', () => {
  it('uses the hostname for real urls', () => {
    expect(defaultPlaylistName('https://tv.example.org:8443/pl.m3u?x=1')).toBe(
      'tv.example.org',
    );
  });

  it('shortens junk input instead of throwing', () => {
    expect(defaultPlaylistName('not a url')).toBe('not a url');
    expect(defaultPlaylistName('x'.repeat(60)).length).toBeLessThanOrEqual(40);
  });
});
