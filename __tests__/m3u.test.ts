/**
 * M3U parsing / serialization.
 *
 * These cases come from the shapes real IPTV playlists actually have.
 */

import {
  absolutizeUrl,
  nameFromUrl,
  parseExtInf,
  parseM3U,
  serializeM3U,
} from '../src/m3u';

describe('parseM3U', () => {
  it('parses the canonical EXTINF form with attributes', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="c1" tvg-logo="http://x/logo.png" group-title="News",BBC News',
      'http://stream.example/bbc.m3u8',
    ].join('\n');

    const channels = parseM3U(text);
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({
      name: 'BBC News',
      url: 'http://stream.example/bbc.m3u8',
      logo: 'http://x/logo.png',
      group: 'News',
      status: 'unknown',
    });
  });

  it('handles CRLF, blank lines, BOM and trailing whitespace', () => {
    const text =
      '\uFEFF#EXTM3U\r\n\r\n#EXTINF:0 ,  One  \r\n   http://a/1.ts   \r\n\r\n#EXTINF:0,Two\r\nhttp://a/2.ts\r\n';
    const channels = parseM3U(text);
    expect(channels.map(c => c.name)).toEqual(['One', 'Two']);
    expect(channels.map(c => c.url)).toEqual(['http://a/1.ts', 'http://a/2.ts']);
  });

  it('falls back to tvg-name when there is no display name after the comma', () => {
    const channels = parseM3U(
      '#EXTINF:-1 tvg-name="From Attr" tvg-logo="l",',
    );
    // No URL line at all -> nothing is emitted (an entry needs a URL).
    expect(channels).toEqual([]);

    const withUrl = parseM3U(
      ['#EXTINF:-1 tvg-name="From Attr",', 'http://a/x.ts'].join('\n'),
    );
    expect(withUrl[0].name).toBe('From Attr');
  });

  it('does not name a channel "-1" when EXTINF has no comma', () => {
    const channels = parseM3U(
      ['#EXTINF:-1', 'http://a/only.ts'].join('\n'),
    );
    expect(channels).toHaveLength(1);
    expect(channels[0].name).not.toBe('-1');
    // No name anywhere in the tag -> derive it from the URL.
    expect(channels[0].name).toBe('only');
  });

  it('keeps entries that have no EXTINF at all', () => {
    const channels = parseM3U('#EXTM3U\nhttp://a/bare.ts\nhttp://a/bare2.ts\n');
    expect(channels).toHaveLength(2);
    expect(channels[0].name).toBe('bare');
    expect(channels[1].name).toBe('bare2');
  });

  it('reads a standalone #EXTGRP line', () => {
    const channels = parseM3U(
      ['#EXTINF:-1,Ch', '#EXTGRP:Sports', 'http://a/s.ts'].join('\n'),
    );
    expect(channels[0].group).toBe('Sports');
  });

  it('never treats HLS media-playlist tags as channels', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-VERSION:3',
      '#EXTINF:9.0,',
      'seg1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const channels = parseM3U(text);
    expect(channels.map(c => c.url)).toEqual(['seg1.ts']);
  });

  it('turns a pasted stream manifest into one playable channel', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720',
    ].join('\n');
    const channels = parseM3U(text, 'http://host/live/master.m3u8');
    expect(channels).toHaveLength(1);
    expect(channels[0].url).toBe('http://host/live/master.m3u8');
    expect(channels[0].name).toBe('master');
  });

  it('ignores vlcodec/kodi option lines without dropping the pending entry', () => {
    const channels = parseM3U(
      [
        '#EXTINF:-1 group-title="G",Ch',
        '#EXTVLCOPT:network-caching=1000',
        '#KODIPROP:inputstream=inputstream.adaptive',
        'http://a/1.ts',
      ].join('\n'),
    );
    expect(channels).toHaveLength(1);
    expect(channels[0].group).toBe('G');
  });

  it('rejects input that is not an M3U document at all', () => {
    expect(parseM3U('')).toEqual([]);
    expect(parseM3U('   \n\n')).toEqual([]);
    // An HTML error page used to come back as "channels".
    expect(parseM3U('<html><body>Not found</body></html>')).toEqual([]);
  });

  it('resolves relative stream URLs against the playlist URL', () => {
    const channels = parseM3U(
      ['#EXTM3U', '#EXTINF:-1,Local', '/live/ch01.m3u8', '#EXTINF:-1,Rel', 'a/b.ts'].join('\n'),
      'https://host/play/main.m3u8',
    );
    expect(channels.map(c => c.url)).toEqual([
      'https://host/live/ch01.m3u8',
      'https://host/play/a/b.ts',
    ]);
  });

  it('leaves absolute URLs untouched when resolving', () => {
    const channels = parseM3U(
      ['#EXTM3U', '#EXTINF:-1,X', 'rtmp://other/app/stream'].join('\n'),
      'https://host/play/main.m3u8',
    );
    expect(channels[0].url).toBe('rtmp://other/app/stream');
  });
});

describe('parseExtInf', () => {
  it('extracts attributes case-insensitively', () => {
    const parsed = parseExtInf(
      '#EXTINF:-1 TVG-LOGO="a.png" Group-Title="Kids",Cartoon',
    );
    expect(parsed).toMatchObject({ name: 'Cartoon', logo: 'a.png', group: 'Kids' });
  });

  it('uses the last comma so names containing commas survive', () => {
    const parsed = parseExtInf('#EXTINF:-1 tvg-logo="x",ESPN, NFL');
    expect(parsed.name).toBe('ESPN, NFL');
  });
});

describe('nameFromUrl', () => {
  it('strips query, extension and decodes escapes', () => {
    expect(nameFromUrl('http://h/a/b/Channel%20One.m3u8?token=1')).toBe(
      'Channel One',
    );
    expect(nameFromUrl('http://h/')).toBe('');
    expect(nameFromUrl('http://h/path/index.php')).toBe('index');
  });
});

describe('absolutizeUrl', () => {
  it('keeps schemes and falls back gracefully on garbage', () => {
    expect(absolutizeUrl('https://a/b', 'https://c/d')).toBe('https://a/b');
    expect(absolutizeUrl('udp://a:1234', 'https://c/d')).toBe('udp://a:1234');
    expect(absolutizeUrl('/x.m3u8')).toBe('/x.m3u8'); // no base -> unchanged
    expect(absolutizeUrl('   ', 'https://c/d')).toBe('');
  });
});

describe('serializeM3U', () => {
  it('round-trips channels through a parse', () => {
    const channels = parseM3U(
      [
        '#EXTM3U',
        '#EXTINF:-1 tvg-logo="l.png" group-title="G",Name',
        'http://a/1.ts',
      ].join('\n'),
    );
    const text = serializeM3U(channels);
    expect(text.startsWith('#EXTM3U\n')).toBe(true);
    expect(text.endsWith('\n')).toBe(true);
    expect(parseM3U(text)).toEqual(channels);
  });

  it('escapes embedded quotes instead of corrupting the attribute list', () => {
    const text = serializeM3U([
      {
        name: 'He said "hi"',
        url: 'http://a/1.ts',
        logo: 'x"y',
        group: 'g"1',
        status: 'unknown',
      },
    ]);
    expect(text).toContain('group-title="g\'1"');
    expect(text).toContain(',He said "hi"');
    const reparsed = parseM3U(text);
    expect(reparsed[0].name).toBe('He said "hi"');
  });

  it('produces a file a player can read even for nameless entries', () => {
    const text = serializeM3U([
      { name: '', url: 'http://a/lastseg.ts', status: 'unknown' },
    ]);
    expect(text).toContain('#EXTINF:-1,lastseg');
  });
});
