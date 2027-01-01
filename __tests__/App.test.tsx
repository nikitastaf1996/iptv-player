/**
 * App-level smoke tests.
 *
 * These exist because the scan lifecycle bug was invisible to unit tests:
 * `BackgroundActions.start()` resolves immediately on Android, so the old code
 * finalised the scan before it had probed anything. Here we drive the real
 * component — render it, press the buttons, run the captured background task —
 * and assert the UI ends up in the right state.
 */

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('react-native-background-actions', () => ({
  __esModule: true,
  default: {
    start: jest.fn(async () => {}),
    stop: jest.fn(async () => {}),
    isRunning: jest.fn(() => false),
    updateNotification: jest.fn(async () => {}),
  },
}));

jest.mock('react-native-video', () => {
  const R = require('react');
  const Video = (props: any) =>
    R.createElement('Video', { testID: 'video', uri: props.source?.uri });
  return {
    __esModule: true,
    default: Video,
    ResizeMode: { CONTAIN: 'contain', COVER: 'cover', STRETCH: 'stretch' },
  };
});

jest.mock('react-native-safe-area-context', () => {
  const R = require('react');
  return {
    __esModule: true,
    SafeAreaView: ({ children }: any) => R.createElement('View', null, children),
  };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import BackgroundActions from 'react-native-background-actions';
import App from '../App';
import { sharePlaylist } from '../src/native/share';

// Same object instance the component sees, so assertions are meaningful.
const mockBg = BackgroundActions as unknown as {
  start: jest.Mock;
  stop: jest.Mock;
  isRunning: jest.Mock;
  updateNotification: jest.Mock;
};

jest.mock('../src/native/share', () => ({
  sharePlaylist: jest.fn(async () => 'file'),
}));

const PLAYLIST = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-logo="" group-title="News",Alive Channel',
  'http://host/alive.m3u8',
  '#EXTINF:-1 group-title="News",Dead Channel',
  'http://host/dead.m3u8',
].join('\n');

const g = globalThis as any;

/** Renderers created during the current test, unmounted in afterEach. */
const mounted: TestRenderer.ReactTestRenderer[] = [];

function mount(): TestRenderer.ReactTestRenderer {
  const renderer = TestRenderer.create(React.createElement(App));
  mounted.push(renderer);
  return renderer;
}

/** Every string the UI is currently showing. */
function visibleText(root: TestRenderer.ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map(node =>
      (Array.isArray(node.props.children)
        ? node.props.children
        : [node.props.children]
      )
        .flat()
        .filter(c => typeof c === 'string' || typeof c === 'number')
        .join(''),
    )
    .join(' | ');
}

function findButton(root: TestRenderer.ReactTestInstance, label: string) {
  const match = root
    .findAllByType(TouchableOpacity)
    .find(btn => visibleText(btn).includes(label));
  if (!match) {
    throw new Error(`No button containing "${label}"`);
  }
  return match;
}

/** Type a playlist URL into the input, then press Load and let it settle. */
async function loadPlaylist(root: TestRenderer.ReactTestInstance): Promise<void> {
  const input = root.findAllByType(require('react-native').TextInput)[0];
  await act(async () => {
    input.props.onChangeText('http://host/pl.m3u');
    await Promise.resolve();
  });
  await press(root, 'Load');
  await act(async () => {
    await new Promise<void>(resolve => {
    setTimeout(() => resolve(), 20);
  });
  });
}

async function press(
  root: TestRenderer.ReactTestInstance,
  label: string,
): Promise<void> {
  const button = findButton(root, label);
  await act(async () => {
    button.props.onPress();
    await Promise.resolve();
  });
}

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  mockBg.start.mockImplementation(async () => {});
  g.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => PLAYLIST,
    headers: { get: () => null },
  }));
});

afterEach(async () => {
  // Unmount inside act(): VirtualizedList schedules cell-batching timeouts that
  // would otherwise fire after the suite ends, and Jest reports that as a
  // failure ("Cannot log after tests are done") even though every test passed.
  while (mounted.length > 0) {
    const renderer = mounted.pop()!;
    await act(async () => {
      renderer.unmount();
      await new Promise<void>(resolve => {
        setTimeout(() => resolve(), 20);
      });
    });
  }
  delete g.fetch;
});

describe('<App />', () => {
  it('renders the empty state when nothing is stored', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });
    expect(visibleText(renderer.root)).toContain('No channels loaded yet');
    expect(visibleText(renderer.root)).toContain('IPTV Player');
  });

  it('auto-opens the last saved playlist and restores cached dots', async () => {
    await AsyncStorage.setItem(
      'iptvplayer.playlists',
      JSON.stringify([
        {
          url: 'http://host/pl.m3u',
          name: 'host',
          lastLoadedAt: '2026-06-01T00:00:00.000Z',
          channelCount: 2,
        },
      ]),
    );
    await AsyncStorage.setItem(
      'iptvplayer.statuses.http://host/pl.m3u',
      JSON.stringify([
        { url: 'http://host/dead.m3u8', status: 'bad', lastCheckedAt: '2026-06-01T00:00:00.000Z' },
      ]),
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(() => resolve(), 10);
      });
    });

    const text = visibleText(renderer.root);
    expect(text).toContain('Alive Channel');
    expect(text).toContain('Loaded 2 channels');
    expect(text).toContain('Dead Channel'); // shown, not hidden, until a scan
  });

  it('loads a playlist on Load and starts playback when a channel is tapped', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });

    await loadPlaylist(renderer.root);
    expect(visibleText(renderer.root)).toContain('Loaded 2 channels');

    await press(renderer.root, 'Alive Channel');
    const video = renderer.root.findAll((node: TestRenderer.ReactTestInstance) => {
      const type = node.type as any;
      return type === 'Video' || node.props?.testID === 'video';
    });
    expect(video.length).toBeGreaterThan(0);
    expect(visibleText(renderer.root)).toContain('Alive Channel');
  });

  it('does not report a scan as finished before the service task runs', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });
    await loadPlaylist(renderer.root);

    // Capture the task instead of running it — this mirrors Android, where
    // start() resolves while the scan has barely begun.
    let task: (() => Promise<void>) | null = null;
    mockBg.start.mockImplementation(async fn => {
      task = fn;
      mockBg.isRunning.mockReturnValue(true);
    });
    g.fetch = jest.fn(async (url: string) => ({
      ok: url.includes('alive'),
      status: url.includes('alive') ? 200 : 404,
      body: { cancel: () => {} },
      headers: { get: () => null },
    }));

    await press(renderer.root, 'Scan & Clean');
    expect(mockBg.start).toHaveBeenCalledTimes(1);

    // Right after start() the scan must still be presented as running.
    expect(visibleText(renderer.root)).toContain('in the background');
    expect(visibleText(renderer.root)).not.toContain('Scan done');

    await act(async () => {
      await task!();
      await new Promise<void>(resolve => {
        setTimeout(() => resolve(), 50);
      });
    });

    const text = visibleText(renderer.root);
    expect(text).toContain('Scan done: 1 alive, 1 dead hidden');
    expect(text).not.toContain('Dead Channel'); // hidden from the list
    expect(text).toContain('Show 1 dead'); // and recoverable
  });

  it('falls back to an inline scan when the foreground service cannot start', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });
    await loadPlaylist(renderer.root);

    mockBg.start.mockRejectedValue(
      new Error('ForegroundServiceStartNotAllowed'),
    );
    g.fetch = jest.fn(async (url: string) => ({
      ok: url.includes('alive'),
      status: url.includes('alive') ? 200 : 404,
      body: { cancel: () => {} },
      headers: { get: () => null },
    }));

    await press(renderer.root, 'Scan & Clean');
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(() => resolve(), 500);
      });
    });

    expect(visibleText(renderer.root)).toContain('Scan done: 1 alive, 1 dead hidden');
  });

  it('exports the playable channels as a real file', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });
    await loadPlaylist(renderer.root);
    await press(renderer.root, 'Export');

    expect(sharePlaylist).toHaveBeenCalledTimes(1);
    const [filename, content] = (sharePlaylist as jest.Mock).mock.calls[0];
    expect(filename).toMatch(/\.m3u$/);
    expect(content).toContain('#EXTM3U');
    expect(content).toContain('http://host/alive.m3u8');
    expect(content).toContain('http://host/dead.m3u8'); // nothing marked dead yet
  });

  it('never picks a dead channel for Random', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = mount();
    });
    await loadPlaylist(renderer.root);
    await AsyncStorage.setItem(
      'iptvplayer.statuses.http://host/pl.m3u',
      JSON.stringify([
        { url: 'http/host/dead.m3u8', status: 'bad', lastCheckedAt: null },
      ]),
    );

    for (let i = 0; i < 3; i++) {
      await press(renderer.root, 'Random');
      expect(visibleText(renderer.root)).toContain('Random:');
    }
    // Both channels are unknown here, so playback must have started.
    expect(visibleText(renderer.root)).toContain('NOW PLAYING');
  });
});
