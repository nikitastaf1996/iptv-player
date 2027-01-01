/**
 * IPTV Player — React Native Android app
 *
 * Features:
 *  - Load .m3u / .m3u8 playlist from URL (30s timeout, size-capped read)
 *  - Saved playlists library (AsyncStorage) — tap to reload, long-press to delete
 *  - Auto-reopens the last playlist you used, with cached reachability dots
 *  - Channel list with logos + search, virtualized for 10k+ entries
 *  - Click to play (HLS via ExoPlayer — no CORS issues)
 *  - Random channel — strict priority: alive > unknown, never dead
 *  - Scan & Clean: runs as an Android foreground service (notification with
 *    live progress), probes channels through a small worker pool, and the UI
 *    only reports "done" when the scan has actually finished
 *  - Picture-in-Picture: Home while playing slides the stream into a floating
 *    window; the channel list collapses so the window shows only video
 *  - Export: writes a real .m3u file and shares it via FileProvider
 *
 * Architecture notes (why some things look indirect):
 *  - Reachability lives in a URL-keyed `statusMap`, not inside the channel
 *    array. Patching the array per channel made a scan O(n^2) and froze the
 *    app on big playlists.
 *  - `BackgroundActions.start()` resolves as soon as the service starts — it
 *    does NOT await the task — so all scan bookkeeping happens inside the task
 *    and is closed out by `finishScan()`, guarded by a generation counter.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  PermissionsAndroid,
  Platform,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Video, { ResizeMode } from 'react-native-video';
import BackgroundActions from 'react-native-background-actions';

import {
  ChannelStatusRecord,
  SavedPlaylist,
  clearChannelStatuses,
  defaultPlaylistName,
  loadChannelStatuses,
  loadSavedPlaylists,
  mergeChannelStatuses,
  removePlaylist,
  upsertPlaylist,
} from './src/storage/Storage';
import { parseM3U, serializeM3U } from './src/m3u';
import {
  StatusMap,
  applyStatusMap,
  buildStatusMap,
  countByStatus,
  filterChannels,
  keepPlayable,
  mergeIntoStatusMap,
  pickRandomChannel,
} from './src/channels';
import { DEFAULT_SCAN_TIMEOUT_MS, scanChannels } from './src/scan';
import { estimateRemaining, formatRelative, truncate } from './src/format';
import { fetchWithTimeout, readTextCapped } from './src/net';
import {
  enterPiP,
  pipSupported,
  queryPiPMode,
  setVideoActive,
  subscribePiPMode,
} from './src/native/pip';
import { sharePlaylist } from './src/native/share';
import type { Channel } from './src/types';

// ---------- Tuning ----------
const SCAN_TIMEOUT_MS = DEFAULT_SCAN_TIMEOUT_MS;
const SCAN_CONCURRENCY = 6;
const PLAYLIST_TIMEOUT_MS = 30000;
/** How often buffered scan results are pushed into React state. */
const UI_FLUSH_MS = 300;
/** How often buffered results are written to AsyncStorage. */
const PERSIST_EVERY = 25;

export default function App() {
  const [playlistUrl, setPlaylistUrl] = useState('');
  const [activePlaylistUrl, setActivePlaylistUrl] = useState('');
  /** Raw parsed channels — statuses are NOT stored here. */
  const [channels, setChannels] = useState<Channel[]>([]);
  const [statusMap, setStatusMap] = useState<StatusMap>(() => new Map());
  const [currentChannel, setCurrentChannel] = useState<Channel | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanTotal, setScanTotal] = useState(0);
  const [scanEta, setScanEta] = useState('');
  const [deadHidden, setDeadHidden] = useState(false);
  const [statusMsg, setStatusMsg] = useState('Load a playlist to begin.');
  const [videoError, setVideoError] = useState<string | null>(null);
  const [isLoadingVideo, setIsLoadingVideo] = useState(false);
  const [savedPlaylists, setSavedPlaylists] = useState<SavedPlaylist[]>([]);
  const [inPiP, setInPiP] = useState(false);

  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const videoHeight = useMemo(
    () => Math.round((screenWidth * 9) / 16),
    [screenWidth],
  );

  // Refs mirror state for use inside long-running callbacks / native tasks.
  const channelsRef = useRef<Channel[]>([]);
  channelsRef.current = channels;
  const mergedRef = useRef<Channel[]>([]);
  const activePlaylistUrlRef = useRef('');
  activePlaylistUrlRef.current = activePlaylistUrl;
  const statusMapRef = useRef<StatusMap>(statusMap);
  statusMapRef.current = statusMap;
  const scanningRef = useRef(false);
  const scanAbortRef = useRef(false);
  const scanGenRef = useRef(0);
  const scanClosedRef = useRef(true);
  const scanStartTsRef = useRef(0);
  const pendingPatchesRef = useRef<ChannelStatusRecord[]>([]);
  const updatesRef = useRef<ChannelStatusRecord[]>([]);
  const countersRef = useRef({ alive: 0, dead: 0 });
  /** How many scan results have already been written to AsyncStorage. */
  const persistedCountRef = useRef(0);
  const flushTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastNotifRef = useRef(0);
  const autoLoadedRef = useRef(false);
  /**
   * Playlist the *current* scan belongs to. Persistence uses this rather than
   * activePlaylistUrl, so switching playlists mid-scan cannot write results
   * into the wrong record set.
   */
  const scanKeyRef = useRef('');

  // ---------- Derived state ----------
  const mergedChannels = useMemo(
    () => applyStatusMap(channels, statusMap),
    [channels, statusMap],
  );
  mergedRef.current = mergedChannels;

  const stats = useMemo(() => countByStatus(mergedChannels), [mergedChannels]);

  const visibleChannels = useMemo(() => {
    const base = deadHidden ? keepPlayable(mergedChannels) : mergedChannels;
    return filterChannels(base, search);
  }, [mergedChannels, deadHidden, search]);

  // ---------- Mount: restore library, auto-open the last playlist ----------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const lists = await loadSavedPlaylists();
      if (cancelled) return;
      setSavedPlaylists(lists);
      if (lists.length === 0) return;
      const mostRecent = lists.reduce((best, p) =>
        (p.lastLoadedAt ?? '') > (best.lastLoadedAt ?? '') ? p : best,
      );
      if (mostRecent?.url && !autoLoadedRef.current) {
        autoLoadedRef.current = true;
        setPlaylistUrl(mostRecent.url);
        await handleLoad(mostRecent.url, { silent: true });
      } else {
        setStatusMsg(
          `${lists.length} saved playlist${lists.length === 1 ? '' : 's'}. Tap one to load.`,
        );
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- PiP mode -> collapse the UI to just the video ----------
  useEffect(() => {
    const unsubscribe = subscribePiPMode(setInPiP);
    return unsubscribe;
  }, []);

  // ---------- Return from background: resync with a service scan ----------
  useEffect(() => {
    const sub = AppState.addEventListener('change', async state => {
      if (state !== 'active') return;

      // Re-read persisted statuses: a scan running in the service writes them
      // while the UI is paused.
      const key = activePlaylistUrlRef.current;
      if (key && channelsRef.current.length > 0) {
        const stored = await loadChannelStatuses(key);
        if (stored.length > 0) setStatusMap(buildStatusMap(stored));
      }

      // If the service ended while we were away, close out the scan UI.
      if (scanningRef.current) {
        let running = false;
        try {
          running = BackgroundActions.isRunning();
        } catch {
          running = false;
        }
        if (!running) await finishScan(scanGenRef.current, scanAbortRef.current);
      }

      setInPiP(await queryPiPMode());
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- Load playlist from URL ----------
  const handleLoad = useCallback(
    async (urlOverride?: string, opts?: { silent?: boolean }) => {
      const raw =
        typeof urlOverride === 'string' && urlOverride.trim()
          ? urlOverride.trim()
          : playlistUrl.trim();
      if (!raw) {
        if (!opts?.silent) {
          Alert.alert('Enter URL', 'Please paste a playlist URL first.');
        }
        return;
      }
      if (scanningRef.current) {
        setStatusMsg('Finish or stop the scan first.');
        return;
      }
      setLoading(true);
      setStatusMsg('Loading playlist...');
      try {
        const res = await fetchWithTimeout(raw, {
          timeoutMs: PLAYLIST_TIMEOUT_MS,
          headers: { 'User-Agent': 'IPTVPlayer/1.3 Android' },
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const text = await readTextCapped(res);
        const parsed = parseM3U(text, raw);
        if (parsed.length === 0) {
          throw new Error('No channels found — is this an M3U playlist?');
        }

        const stored = await loadChannelStatuses(raw);
        setStatusMap(buildStatusMap(stored));
        setChannels(parsed);
        setCurrentChannel(null);
        setVideoError(null);
        setDeadHidden(false);
        setActivePlaylistUrl(raw);
        setPlaylistUrl(raw);
        const okCount = stored.filter(r => r.status === 'ok').length;
        setStatusMsg(
          `Loaded ${parsed.length} channels` +
            (okCount ? ` (${okCount} previously alive)` : '') +
            '.',
        );

        const updated = await upsertPlaylist({
          url: raw,
          name: defaultPlaylistName(raw),
          lastLoadedAt: new Date().toISOString(),
          channelCount: parsed.length,
        });
        setSavedPlaylists(updated);
      } catch (e: any) {
        const message = e?.message || String(e);
        setStatusMsg('Load failed: ' + message);
        if (!opts?.silent) Alert.alert('Load failed', message);
      } finally {
        setLoading(false);
      }
    },
    [playlistUrl],
  );

  // ---------- Delete a saved playlist ----------
  const handleDeletePlaylist = useCallback((url: string) => {
    Alert.alert(
      'Remove playlist',
      'Delete this saved playlist and its cached reachability data?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            const updated = await removePlaylist(url);
            setSavedPlaylists(updated);
            if (activePlaylistUrlRef.current === url) {
              setActivePlaylistUrl('');
              setChannels([]);
              setStatusMap(new Map());
              setCurrentChannel(null);
              setStatusMsg('Saved playlist removed.');
            }
          },
        },
      ],
    );
  }, []);

  // ---------- Play a channel ----------
  const playChannel = useCallback((ch: Channel) => {
    setCurrentChannel(ch);
    setVideoError(null);
    setIsLoadingVideo(true);
    setStatusMsg('Playing: ' + truncate(ch.name, 48));
  }, []);

  // ---------- Random ----------
  const handleRandom = useCallback(() => {
    const all = mergedRef.current;
    if (all.length === 0) return;
    const pick = pickRandomChannel(all, currentChannel?.url ?? null);
    if (!pick) {
      setStatusMsg(
        'Nothing to pick — every channel is marked dead. Run Reset or rescan.',
      );
      return;
    }
    playChannel(pick);
    const alive = all.filter(c => c.status === 'ok').length;
    setStatusMsg(
      `Random: ${truncate(pick.name, 32)} ` +
        (alive > 0 ? `(from ${alive} alive)` : `(from ${stats.unknown} unchecked)`),
    );
  }, [currentChannel, playChannel, stats.unknown]);

  // ---------- Android 13+ notification permission ----------
  // Declared before handleScan on purpose: useCallback evaluates its deps array
  // during render, so referencing a later const there would hit a TDZ crash.
  const ensureNotificationPermission = useCallback(async (): Promise<boolean> => {
    if (Platform.OS !== 'android') return true;
    if (Number(Platform.Version) < 33) return true;
    try {
      const granted = await PermissionsAndroid.check(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      if (granted) return true;
      const result = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
        {
          title: 'Scan progress notifications',
          message:
            'IPTV Player shows a notification with live progress while scanning channels in the background.',
          buttonPositive: 'Allow',
          buttonNegative: 'Deny',
          buttonNeutral: 'Ask me later',
        },
      );
      return result === PermissionsAndroid.RESULTS.GRANTED;
    } catch {
      return false;
    }
  }, []);

  // ---------- Scan bookkeeping ----------

  /** Push buffered status patches into React state (throttled, O(n) once). */
  const flushPatches = useCallback(() => {
    const pending = pendingPatchesRef.current;
    if (pending.length === 0) return;
    pendingPatchesRef.current = [];
    setStatusMap(prev => mergeIntoStatusMap(prev, pending));
  }, []);

  const stopFlushTimer = useCallback(() => {
    if (flushTimerRef.current !== null) {
      clearInterval(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  /**
   * Buffers results into React state on a timer so the list updates ~3x/sec
   * instead of once per channel, and persists a chunk each tick.
   */
  const startFlushTimer = useCallback((key: string) => {
    stopFlushTimer();
    flushTimerRef.current = setInterval(() => {
      flushPatches();
      // Persist only the not-yet-saved tail so a process kill can't lose much,
      // without rewriting the whole record set every tick.
      const updates = updatesRef.current;
      if (!key || updates.length - persistedCountRef.current < PERSIST_EVERY) {
        return;
      }
      const chunk = updates.slice(persistedCountRef.current);
      persistedCountRef.current = updates.length;
      mergeChannelStatuses(key, chunk).catch(() => {});
    }, UI_FLUSH_MS);
  }, [flushPatches, stopFlushTimer]);

  /**
   * Close out a scan exactly once. Idempotent and generation-guarded so it is
   * safe to call from the task, from Stop, and from the resume handler.
   */
  const finishScan = useCallback(
    async (gen: number, aborted: boolean) => {
      if (gen !== scanGenRef.current || scanClosedRef.current) return;
      scanClosedRef.current = true;

      stopFlushTimer();
      flushPatches();

      const key = scanKeyRef.current;
      const updates = updatesRef.current;
      const unsaved = updates.slice(persistedCountRef.current);
      if (key && unsaved.length > 0) {
        try {
          await mergeChannelStatuses(key, unsaved);
          persistedCountRef.current = updates.length;
        } catch {
          /* best-effort */
        }
      }

      const { alive, dead } = countersRef.current;
      if (!aborted) {
        setDeadHidden(true);
        setStatusMsg(
          dead > 0
            ? `Scan done: ${alive} alive, ${dead} dead hidden. Reload the playlist to bring them back.`
            : `Scan done: all ${alive} channels alive.`,
        );
      } else {
        setStatusMsg(`Scan stopped: ${alive} alive, ${dead} dead so far.`);
      }

      try {
        if (BackgroundActions.isRunning()) await BackgroundActions.stop();
      } catch {
        /* ignore */
      }

      scanningRef.current = false;
      setScanning(false);
      setScanProgress(0);
      setScanTotal(0);
      setScanEta('');
      updatesRef.current = [];
    },
    [flushPatches, stopFlushTimer],
  );

  /** The scan body. Runs either inside the foreground service or inline. */
  const runScanPass = useCallback(
    async (gen: number, snapshot: Channel[]) => {
      const targets = snapshot.map(c => ({ url: c.url, name: c.name }));
      try {
        await scanChannels(targets, {
          concurrency: SCAN_CONCURRENCY,
          timeoutMs: SCAN_TIMEOUT_MS,
          isAborted: () => scanAbortRef.current,
          onResult: r => {
            if (r.ok) countersRef.current.alive++;
            else countersRef.current.dead++;
            const record: ChannelStatusRecord = {
              url: r.url,
              status: r.ok ? 'ok' : 'bad',
              lastCheckedAt: r.at,
            };
            pendingPatchesRef.current.push(record);
            updatesRef.current.push(record);
          },
          onProgress: p => {
            if (gen !== scanGenRef.current) return;
            setScanProgress(p.done);
            setScanEta(
              estimateRemaining(p.done, p.total, Date.now() - scanStartTsRef.current),
            );
            setStatusMsg(
              `Scanning ${p.done}/${p.total}: ${truncate(p.current, 34)}`,
            );
            // The notification is a native call — keep it well below every-result.
            const now = Date.now();
            if (now - lastNotifRef.current > 700) {
              lastNotifRef.current = now;
              BackgroundActions.updateNotification({
                taskTitle: 'IPTV scan running',
                taskDesc: `${p.done}/${p.total} — ${truncate(p.current, 32)}`,
                progressBar: { max: p.total, value: p.done },
              }).catch(() => {});
            }
          },
        });
      } catch (e: any) {
        setStatusMsg('Scan error: ' + (e?.message || String(e)));
      }
      await finishScan(gen, scanAbortRef.current);
    },
    [finishScan],
  );

  const handleScan = useCallback(async () => {
    if (channelsRef.current.length === 0) return;
    if (scanningRef.current) return;

    const gen = ++scanGenRef.current;
    scanClosedRef.current = false;
    scanAbortRef.current = false;
    countersRef.current = { alive: 0, dead: 0 };
    updatesRef.current = [];
    pendingPatchesRef.current = [];
    persistedCountRef.current = 0;
    lastNotifRef.current = 0;
    scanStartTsRef.current = Date.now();

    const snapshot = channelsRef.current.slice();
    const key = activePlaylistUrlRef.current;
    scanKeyRef.current = key;
    const total = snapshot.length;

    scanningRef.current = true;
    setScanning(true);
    setDeadHidden(false);
    setScanTotal(total);
    setScanProgress(0);
    setScanEta('');
    setStatusMsg(`Scanning ${total} channels (${SCAN_CONCURRENCY} at a time)...`);
    startFlushTimer(key);

    await ensureNotificationPermission();

    let startedInBackground = false;
    try {
      await BackgroundActions.start(
        () => runScanPass(gen, snapshot),
        {
          taskName: 'IPTVScan',
          taskTitle: 'Scanning channels...',
          taskDesc: `0/${total}`,
          taskIcon: { name: 'ic_launcher', type: 'mipmap' },
          color: '#4f8cff',
          linkingURI: 'iptvplayer://',
          progressBar: { max: total, value: 0 },
          // Required on Android 14+ (API 34+) — the manifest declares the
          // service type as dataSync; startForeground() throws
          // ForegroundServiceTypeNotAllowed if this mismatches.
          foregroundServiceType: ['dataSync'] as Array<'dataSync'>,
        },
      );
      startedInBackground = true;
      setStatusMsg(
        `Scanning ${total} channels in the background — you can leave the app.`,
      );
    } catch (e: any) {
      // Permission denied, OEM restrictions,
      // ForegroundServiceStartNotAllowedException, ... — stay usable.
      console.warn('BackgroundActions.start failed, falling back to inline:', e);
      setStatusMsg(
        'Background service unavailable, scanning while the app is open (' +
          (e?.message || String(e)) +
          ').',
      );
    }

    // NOTE: start() resolves immediately. In background mode the task owns the
    // rest of the lifecycle; only the inline fallback runs the pass here.
    if (!startedInBackground) {
      await runScanPass(gen, snapshot);
    }
  }, [ensureNotificationPermission, runScanPass, startFlushTimer]);

  const handleStopScan = useCallback(async () => {
    scanAbortRef.current = true;
    setStatusMsg('Stopping scan...');
    try {
      if (BackgroundActions.isRunning()) await BackgroundActions.stop();
    } catch {
      /* ignore */
    }
    await finishScan(scanGenRef.current, true);
  }, [finishScan]);

  // ---------- Reset reachability ----------
  const handleResetStatuses = useCallback(async () => {
    const key = activePlaylistUrlRef.current;
    if (!key) {
      Alert.alert('No playlist', 'Load a playlist first.');
      return;
    }
    Alert.alert(
      'Reset reachability',
      'Clear all saved ok/bad markers for this playlist? Channels go back to "unknown".',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reset',
          style: 'destructive',
          onPress: async () => {
            await clearChannelStatuses(key);
            setStatusMap(new Map());
            setDeadHidden(false);
            setStatusMsg('Reachability data cleared.');
          },
        },
      ],
    );
  }, []);

  // ---------- Export .m3u ----------
  const handleExport = useCallback(async () => {
    const playable = keepPlayable(mergedRef.current);
    if (playable.length === 0) {
      Alert.alert('Nothing to export', 'All channels are marked dead.');
      return;
    }
    const content = serializeM3U(playable);
    const base = defaultPlaylistName(activePlaylistUrlRef.current || 'iptv')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    const filename = `${base || 'iptv'}-cleaned.m3u`;
    const skipped = mergedRef.current.length - playable.length;
    try {
      const mode = await sharePlaylist(filename, content);
      setStatusMsg(
        `Exported ${playable.length} channels as ${filename}` +
          (skipped ? `, ${skipped} dead skipped` : '') +
          (mode === 'file' ? '.' : ' (as text).'),
      );
    } catch (e: any) {
      Alert.alert('Export failed', e?.message || String(e));
    }
  }, []);

  // ---------- Video callbacks ----------
  const onVideoLoad = useCallback(() => {
    setIsLoadingVideo(false);
    setVideoError(null);
    setVideoActive(true);
    const url = currentChannel?.url;
    if (url && activePlaylistUrlRef.current) {
      // Watching it works — upgrade its record so Random prioritises it.
      const record: ChannelStatusRecord = {
        url,
        status: 'ok',
        lastCheckedAt: new Date().toISOString(),
      };
      setStatusMap(prev => mergeIntoStatusMap(prev, [record]));
      mergeChannelStatuses(activePlaylistUrlRef.current, [record]).catch(
        () => {},
      );
    }
  }, [currentChannel]);

  const onVideoError = useCallback((e: any) => {
    setIsLoadingVideo(false);
    setVideoActive(false);
    const err = e?.error;
    const msg = err?.errorString || err?.message || 'Unknown playback error';
    setVideoError(msg);
    const url = currentChannel?.url;
    if (url) {
      const record: ChannelStatusRecord = {
        url,
        status: 'bad',
        lastCheckedAt: new Date().toISOString(),
      };
      setStatusMap(prev => mergeIntoStatusMap(prev, [record]));
    }
  }, [currentChannel]);

  // Keep native in sync with playback state (drives auto-PiP on Home press).
  useEffect(() => {
    setVideoActive(!!currentChannel && !videoError);
  }, [currentChannel, videoError]);

  // Unmount cleanup: never leave a timer or the service orphaned.
  useEffect(
    () => () => {
      scanAbortRef.current = true;
      if (flushTimerRef.current !== null) {
        clearInterval(flushTimerRef.current);
      }
    },
    [],
  );

  // ---------- Render ----------
  const renderSavedPlaylist = ({ item }: { item: SavedPlaylist }) => {
    const isActive = activePlaylistUrl === item.url;
    return (
      <TouchableOpacity
        style={[styles.savedChip, isActive && styles.savedChipActive]}
        onPress={() => handleLoad(item.url)}
        onLongPress={() => handleDeletePlaylist(item.url)}
        disabled={loading || scanning}
      >
        <Text
          style={[styles.savedChipText, isActive && styles.savedChipTextActive]}
          numberOfLines={1}
        >
          {item.name}
        </Text>
        <Text style={styles.savedChipMeta}>{item.channelCount} ch</Text>
      </TouchableOpacity>
    );
  };

  const renderChannel = ({ item }: { item: Channel }) => {
    const isActive = currentChannel?.url === item.url;
    const initial = (item.name || '?').charAt(0).toUpperCase();
    return (
      <TouchableOpacity
        style={[styles.channelItem, isActive && styles.channelItemActive]}
        onPress={() => playChannel(item)}
        disabled={item.status === 'bad'}
      >
        {item.logo ? (
          <Image
            source={{ uri: item.logo }}
            style={styles.channelLogo}
            resizeMode="contain"
          />
        ) : (
          <View style={[styles.channelLogo, styles.channelLogoPlaceholder]}>
            <Text style={styles.channelLogoText}>{initial}</Text>
          </View>
        )}
        <View style={styles.channelInfo}>
          <Text
            style={[
              styles.channelName,
              item.status === 'bad' && styles.channelNameDead,
            ]}
            numberOfLines={1}
          >
            {item.name}
          </Text>
          {item.group ? (
            <Text style={styles.channelGroup} numberOfLines={1}>
              {item.group}
            </Text>
          ) : null}
          {item.lastCheckedAt ? (
            <Text style={styles.channelLastChecked} numberOfLines={1}>
              checked {formatRelative(item.lastCheckedAt)}
            </Text>
          ) : null}
        </View>
        <View
          style={[
            styles.statusDot,
            item.status === 'ok' && styles.statusOk,
            item.status === 'bad' && styles.statusBad,
            item.status === 'unknown' && styles.statusUnknown,
          ]}
        />
      </TouchableOpacity>
    );
  };

  const player = currentChannel ? (
    <>
      <Video
        source={{ uri: currentChannel.url }}
        style={[styles.video, { width: screenWidth, height: inPiP ? screenHeight : videoHeight }]}
        resizeMode={ResizeMode.CONTAIN}
        controls
        paused={false}
        // TextureView (not SurfaceView) is what actually renders inside the
        // PiP window on many devices; without it the floating window is black.
        useTextureView
        playWhenInactive
        onLoad={onVideoLoad}
        onError={onVideoError}
        bufferConfig={{
          minBufferMs: 15000,
          maxBufferMs: 50000,
          bufferForPlaybackMs: 2500,
          bufferForPlaybackAfterRebufferMs: 5000,
        }}
      />
      {isLoadingVideo && !videoError ? (
        <View style={styles.videoOverlay}>
          <ActivityIndicator size="large" color="#4f8cff" />
          <Text style={styles.videoOverlayText}>Loading stream...</Text>
        </View>
      ) : null}
      {videoError ? (
        <View style={styles.videoOverlay}>
          <Text style={styles.videoOverlayText}>Stream error</Text>
          <Text style={[styles.videoOverlayText, { marginTop: 4 }]} numberOfLines={3}>
            {videoError}
          </Text>
        </View>
      ) : null}
      {pipSupported && !inPiP ? (
        <TouchableOpacity
          style={styles.pipBadge}
          onPress={enterPiP}
          disabled={!!videoError}
        >
          <Text style={styles.pipBadgeText}>⧉ PiP</Text>
        </TouchableOpacity>
      ) : null}
    </>
  ) : (
    <View style={[styles.videoOverlay, { width: screenWidth, height: videoHeight }]}>
      <Text style={styles.videoOverlayText}>No channel selected</Text>
    </View>
  );

  // In PiP the floating window is tiny — show nothing but the video.
  if (inPiP) {
    return (
      <View style={[styles.container, { backgroundColor: '#000' }]}>
        {player}
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <StatusBar barStyle="light-content" backgroundColor="#0f1115" />

      <View style={styles.header}>
        <Text style={styles.headerTitle}>
          <Text style={styles.headerDot}>● </Text>IPTV Player
        </Text>
      </View>

      {savedPlaylists.length > 0 ? (
        <View style={styles.savedWrap}>
          <FlatList
            horizontal
            data={savedPlaylists}
            keyExtractor={item => item.url}
            renderItem={renderSavedPlaylist}
            showsHorizontalScrollIndicator={false}
            ItemSeparatorComponent={() => <View style={{ width: 8 }} />}
          />
        </View>
      ) : null}

      <View style={styles.toolbar}>
        <TextInput
          style={styles.urlInput}
          value={playlistUrl}
          onChangeText={setPlaylistUrl}
          placeholder="Paste M3U / M3U8 playlist URL..."
          placeholderTextColor="#6b7280"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="go"
          editable={!scanning}
          onSubmitEditing={() => handleLoad()}
        />
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, (loading || scanning) && styles.btnDisabled]}
          onPress={() => handleLoad()}
          disabled={loading || scanning}
        >
          <Text style={styles.btnPrimaryText}>
            {loading ? 'Loading...' : 'Load'}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.actionRow}>
        <TouchableOpacity
          style={[styles.btn, channels.length === 0 && styles.btnDisabled]}
          onPress={handleRandom}
          disabled={channels.length === 0 || scanning}
        >
          <Text style={styles.btnText}>🔀 Random</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[
            styles.btn,
            styles.btnDanger,
            (channels.length === 0 || scanning) && styles.btnDisabled,
          ]}
          onPress={handleScan}
          disabled={channels.length === 0 || scanning}
        >
          <Text style={styles.btnDangerText}>🩺 Scan &amp; Clean</Text>
        </TouchableOpacity>
        {scanning ? (
          <TouchableOpacity style={[styles.btn, styles.btnWarn]} onPress={handleStopScan}>
            <Text style={styles.btnText}>⏹ Stop</Text>
          </TouchableOpacity>
        ) : null}
        {stats.bad > 0 ? (
          <TouchableOpacity
            style={styles.btn}
            onPress={() => setDeadHidden(v => !v)}
          >
            <Text style={styles.btnText}>
              {deadHidden ? `👁 Show ${stats.bad} dead` : '🚫 Hide dead'}
            </Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity
          style={[styles.btn, (!activePlaylistUrl || scanning) && styles.btnDisabled]}
          onPress={handleResetStatuses}
          disabled={!activePlaylistUrl || scanning}
        >
          <Text style={styles.btnText}>♻️ Reset</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.btn, channels.length === 0 && styles.btnDisabled]}
          onPress={handleExport}
          disabled={channels.length === 0 || scanning}
        >
          <Text style={styles.btnText}>💾 Export</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.statusBar}>
        <Text style={styles.statItem}>
          Total: <Text style={styles.statVal}>{stats.total}</Text>
        </Text>
        <Text style={styles.statItem}>
          Alive: <Text style={[styles.statVal, { color: '#22c55e' }]}>{stats.ok}</Text>
        </Text>
        <Text style={styles.statItem}>
          Dead: <Text style={[styles.statVal, { color: '#ef4444' }]}>{stats.bad}</Text>
        </Text>
        <Text style={styles.statusMsg} numberOfLines={1}>
          {statusMsg}
        </Text>
      </View>

      {scanning && scanTotal > 0 ? (
        <View style={styles.progressWrap}>
          <View style={styles.progressBar}>
            <View
              style={[
                styles.progressFill,
                { width: `${Math.min(100, (scanProgress / scanTotal) * 100)}%` },
              ]}
            />
          </View>
          <Text style={styles.progressText} numberOfLines={1}>
            {scanProgress}/{scanTotal}
            {scanEta ? ` · ${scanEta}` : ''}
          </Text>
        </View>
      ) : null}

      <View style={[styles.videoWrap, { width: screenWidth, height: videoHeight }]}>
        {player}
      </View>

      <View style={styles.nowPlaying}>
        <Text style={styles.npLabel}>NOW PLAYING</Text>
        <Text style={styles.npTitle} numberOfLines={1}>
          {currentChannel?.name || '—'}
        </Text>
        {currentChannel?.group ? (
          <Text style={styles.npGroup} numberOfLines={1}>
            {currentChannel.group}
          </Text>
        ) : null}
      </View>

      <View style={styles.searchWrap}>
        <TextInput
          style={styles.searchInput}
          value={search}
          onChangeText={setSearch}
          placeholder={`Filter ${visibleChannels.length} of ${channels.length} channels...`}
          placeholderTextColor="#6b7280"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
      </View>

      <FlatList
        style={styles.channelList}
        data={visibleChannels}
        keyExtractor={(item, idx) => item.url + idx}
        renderItem={renderChannel}
        initialNumToRender={14}
        maxToRenderPerBatch={18}
        windowSize={9}
        removeClippedSubviews
        updateCellsBatchingPeriod={80}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Text style={styles.emptyStateText}>
              {channels.length === 0
                ? 'No channels loaded yet.\nEnter a playlist URL above and tap Load.'
                : 'No channels match your filter.'}
            </Text>
          </View>
        }
        ItemSeparatorComponent={() => <View style={styles.separator} />}
      />
    </SafeAreaView>
  );
}

// ---------- Styles ----------
const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0f1115',
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#e6e8ec',
    letterSpacing: -0.3,
  },
  headerDot: {
    color: '#4f8cff',
  },
  savedWrap: {
    paddingBottom: 8,
    paddingHorizontal: 12,
  },
  savedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1e222b',
    borderWidth: 1,
    borderColor: '#2a2f3a',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    gap: 6,
  },
  savedChipActive: {
    backgroundColor: 'rgba(79, 140, 255, 0.18)',
    borderColor: '#4f8cff',
  },
  savedChipText: {
    color: '#e6e8ec',
    fontSize: 12,
    fontWeight: '500',
    maxWidth: 140,
  },
  savedChipTextActive: {
    color: '#4f8cff',
  },
  savedChipMeta: {
    color: '#8b94a7',
    fontSize: 10,
  },
  toolbar: {
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingBottom: 8,
    gap: 8,
  },
  urlInput: {
    flex: 1,
    backgroundColor: '#171a21',
    borderWidth: 1,
    borderColor: '#2a2f3a',
    color: '#e6e8ec',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    fontSize: 14,
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 12,
    paddingBottom: 8,
    gap: 8,
  },
  btn: {
    backgroundColor: '#1e222b',
    borderWidth: 1,
    borderColor: '#2a2f3a',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 8,
  },
  btnPrimary: {
    backgroundColor: '#4f8cff',
    borderColor: '#4f8cff',
  },
  btnDanger: {
    borderColor: '#4a2a2a',
  },
  btnWarn: {
    borderColor: '#6b4a1a',
    backgroundColor: '#2a1f0f',
  },
  btnDisabled: {
    opacity: 0.4,
  },
  btnText: {
    color: '#e6e8ec',
    fontSize: 13,
    fontWeight: '500',
  },
  btnPrimaryText: {
    color: 'white',
    fontSize: 13,
    fontWeight: '600',
  },
  btnDangerText: {
    color: '#ffb4b4',
    fontSize: 13,
    fontWeight: '500',
  },
  statusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: '#171a21',
    marginHorizontal: 12,
    marginBottom: 8,
    borderRadius: 8,
    gap: 12,
  },
  statItem: {
    color: '#8b94a7',
    fontSize: 12,
  },
  statVal: {
    color: '#e6e8ec',
    fontWeight: '700',
  },
  statusMsg: {
    color: '#8b94a7',
    fontSize: 12,
    flex: 1,
    minWidth: 100,
  },
  progressWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingBottom: 8,
    gap: 10,
  },
  progressText: {
    color: '#8b94a7',
    fontSize: 11,
    width: 110,
    textAlign: 'right',
  },
  progressBar: {
    flex: 1,
    height: 3,
    backgroundColor: '#1e222b',
    borderRadius: 1.5,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#4f8cff',
  },
  videoWrap: {
    backgroundColor: '#000',
    justifyContent: 'center',
    alignItems: 'center',
  },
  video: {
    backgroundColor: '#000',
  },
  videoOverlay: {
    position: 'absolute',
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.6)',
    padding: 16,
  },
  videoOverlayText: {
    color: '#e6e8ec',
    fontSize: 13,
    textAlign: 'center',
  },
  pipBadge: {
    position: 'absolute',
    top: 8,
    right: 8,
    backgroundColor: 'rgba(0,0,0,0.65)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
  },
  pipBadgeText: {
    color: '#e6e8ec',
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  nowPlaying: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: '#171a21',
    borderBottomWidth: 1,
    borderBottomColor: '#2a2f3a',
  },
  npLabel: {
    color: '#6b7280',
    fontSize: 10,
    letterSpacing: 0.6,
    fontWeight: '600',
    marginBottom: 2,
  },
  npTitle: {
    color: '#e6e8ec',
    fontSize: 15,
    fontWeight: '600',
  },
  npGroup: {
    color: '#8b94a7',
    fontSize: 12,
    marginTop: 2,
  },
  searchWrap: {
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  searchInput: {
    backgroundColor: '#171a21',
    borderWidth: 1,
    borderColor: '#2a2f3a',
    color: '#e6e8ec',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
    fontSize: 13,
  },
  channelList: {
    flex: 1,
    backgroundColor: '#171a21',
  },
  channelItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 10,
    backgroundColor: '#171a21',
  },
  channelItemActive: {
    backgroundColor: 'rgba(79, 140, 255, 0.15)',
  },
  channelLogo: {
    width: 36,
    height: 36,
    borderRadius: 6,
    backgroundColor: '#1e222b',
  },
  channelLogoPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  channelLogoText: {
    color: '#8b94a7',
    fontSize: 14,
    fontWeight: '700',
  },
  channelInfo: {
    flex: 1,
    minWidth: 0,
  },
  channelName: {
    color: '#e6e8ec',
    fontSize: 13,
    fontWeight: '500',
  },
  channelNameDead: {
    opacity: 0.35,
  },
  channelGroup: {
    color: '#8b94a7',
    fontSize: 11,
    marginTop: 2,
  },
  channelLastChecked: {
    color: '#5b6478',
    fontSize: 10,
    marginTop: 1,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#4a4f5a',
  },
  statusOk: { backgroundColor: '#22c55e' },
  statusBad: { backgroundColor: '#ef4444' },
  statusUnknown: { backgroundColor: '#4a4f5a' },
  separator: {
    height: 1,
    backgroundColor: '#1d2129',
    marginLeft: 58,
  },
  emptyState: {
    padding: 40,
    alignItems: 'center',
  },
  emptyStateText: {
    color: '#8b94a7',
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 20,
  },
});
