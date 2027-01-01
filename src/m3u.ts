/**
 * M3U / M3U8 playlist parsing and serialization.
 *
 * Pure functions — no React Native imports — so they are unit-testable.
 */

import type { Channel } from './types';

/** Tags that carry no channel information and must never end up as a URL. */
const SKIP_LINE_PREFIXES = [
  '#EXTM3U',
  '#EXT-X-', // HLS media/master playlist tags (not channels)
  '#EXTVLCOPT',
  '#EXTHTTP',
  '#EXTKODLIBPROP',
  '#KODIPROP',
  '#EXTINF',
  '#EXTGRP',
];

function isSkipLine(line: string): boolean {
  return SKIP_LINE_PREFIXES.some(p => line.startsWith(p));
}

/**
 * Parse an M3U document into channels.
 *
 * Handles the real-world messiness of IPTV playlists:
 *  - `#EXTINF:-1 tvg-id="x" tvg-logo="y" group-title="z",Display Name`
 *  - `#EXTINF:-1` with no comma at all (falls back to tvg-name, then the URL)
 *  - `#EXTGRP:Some Group` standing on its own line
 *  - CRLF line endings, blank lines, trailing spaces, BOM
 *
 * @param text   raw playlist file contents
 * @param sourceUrl optional URL the playlist came from — used to name the
 *        single-channel fallback when the user pastes a stream manifest
 *        instead of a playlist.
 */
export function parseM3U(text: string, sourceUrl?: string): Channel[] {
  if (!text) return [];
  // Gate on the format instead of "some line exists": an HTML error page or a
  // random text file used to produce one bogus channel per line.
  const looksLikePlaylist =
    text.includes('#EXTM3U') ||
    text.includes('#EXTINF') ||
    text.includes('#EXTGRP');
  if (!looksLikePlaylist) return [];

  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const result: Channel[] = [];

  let pending: Partial<Channel> | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF')) {
      pending = parseExtInf(line);
      continue;
    }

    if (line.startsWith('#EXTGRP:')) {
      const group = line.substring('#EXTGRP:'.length).trim();
      if (pending) {
        pending.group = pending.group || group;
      } else {
        pending = { name: '', group };
      }
      continue;
    }

    if (line.startsWith('#')) {
      // Any other comment/tag line — ignore, but keep any pending EXTINF.
      continue;
    }

    if (isSkipLine(line)) continue;

    // A bare URL: close out the current entry.
    const name = pending?.name && pending.name.length > 0 ? pending.name : '';
    const fallbackName =
      name || nameFromUrl(line) || `Channel ${result.length + 1}`;
    result.push({
      name: fallbackName,
      // Some providers ship relative paths; resolving them against the
      // playlist URL is the difference between playing and a dead entry.
      url: absolutizeUrl(line, sourceUrl),
      logo: pending?.logo ?? '',
      group: pending?.group ?? '',
      status: 'unknown',
      lastCheckedAt: null,
    });
    pending = null;
  }

  // The user pasted a single HLS stream manifest rather than a playlist:
  // there were no bare-URL lines because every line started with '#'.
  if (result.length === 0 && sourceUrl && looksLikeHlsManifest(text)) {
    result.push({
      name: nameFromUrl(sourceUrl) || 'Stream',
      url: sourceUrl,
      logo: '',
      group: '',
      status: 'unknown',
      lastCheckedAt: null,
    });
  }

  return result;
}

/** Parse one `#EXTINF` line into name / logo / group. */
export function parseExtInf(line: string): Partial<Channel> {
  const colon = line.indexOf(':');
  const rest = colon >= 0 ? line.substring(colon + 1) : line;

  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  // Attributes live before the separating comma; scanning only that part stops
  // a name like `tvg-logo="x",Quote "Inc", USA` from poisoning the parse.
  const attrZone = rest.substring(0, Math.max(0, splitFirstUnquotedComma(rest)));
  while ((m = attrRegex.exec(attrZone)) !== null) {
    attrs[m[1].toLowerCase()] = m[2];
  }

  // Per the EXTM3U spec the display name is everything after the FIRST comma
  // that sits outside a quoted attribute value — so "ESPN, NFL" survives and
  // commas inside tvg-name="A, B" do not cut the name in half.
  const comma = splitFirstUnquotedComma(rest);
  const head = comma >= 0 ? rest.substring(0, comma) : rest;
  const afterComma = comma >= 0 ? rest.substring(comma + 1).trim() : '';
  let name = afterComma;

  if (!name) {
    // No usable display name — prefer tvg-name, then strip the duration and
    // attribute blob and use whatever text is left, else nothing.
    name = attrs['tvg-name'] || stripLeadingDuration(head);
  }

  return {
    name,
    logo: attrs['tvg-logo'] || '',
    group: attrs['group-title'] || '',
  };
}

/** Index of the first comma that is not inside a quoted attribute value. */
export function splitFirstUnquotedComma(s: string): number {
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      inQuotes = !inQuotes;
    } else if (c === ',' && !inQuotes) {
      return i;
    }
  }
  return -1;
}

/** Remove `tvg-...="..."` pairs and the leading duration from an EXTINF body. */
function stripLeadingDuration(body: string): string {
  return body
    .replace(/[a-zA-Z0-9_-]+="[^"]*"/g, ' ')
    .replace(/^\s*-?\d+(\.\d+)?\s*/, ' ')
    .trim();
}

/**
 * Resolve a possibly-relative stream URL against the playlist it came from.
 * Many providers ship `/live/ch01.m3u8` or `ch01.ts` instead of an absolute
 * URL; without resolution those entries can never play.
 */
export function absolutizeUrl(url: string, baseUrl?: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  // Any scheme (http://, https://, rtmp://, udp://,) wins as-is.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed;
  }
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

/** Human-friendly label for a URL: last path segment, no extension/query. */
export function nameFromUrl(url: string): string {
  try {
    // Use the URL parser so the host never leaks in as a "path segment"
    // (new URL('http://h/').pathname is '/', giving an honest empty name).
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    return decodeURIComponent(stripExtension(last));
  } catch {
    const segments = url.split(/[?#]/)[0].split('/').filter(Boolean);
    return decodeURIComponent(stripExtension(segments[segments.length - 1] || ''));
  }
}

/** Drop a media/container extension — it is noise in a channel name. */
function stripExtension(value: string): string {
  return value.replace(
    /\.(m3u8?|ts|m2ts|mp4|mkv|flv|mpd|php|html?|aspx?|aac|mp3|avi|mov|webm)$/i,
    '',
  );
}

function looksLikeHlsManifest(text: string): boolean {
  return (
    text.includes('#EXTM3U') &&
    (text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-TARGETDURATION'))
  );
}

/** Escape a value for use inside a `key="value"` attribute. */
function escapeAttr(value: string): string {
  return value.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
}

/**
 * Serialize channels back into an M3U document.
 * Used by Export — round-trips parse output for the channels we know about.
 */
export function serializeM3U(channels: Channel[]): string {
  const lines: string[] = ['#EXTM3U'];
  for (const ch of channels) {
    const attrs: string[] = [];
    if (ch.group) attrs.push(`group-title="${escapeAttr(ch.group)}"`);
    if (ch.logo) attrs.push(`tvg-logo="${escapeAttr(ch.logo)}"`);
    const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
    const safeName = (ch.name || nameFromUrl(ch.url) || 'Channel').replace(
      /[\r\n]+/g,
      ' ',
    );
    lines.push(`#EXTINF:-1${attrStr},${safeName}`);
    lines.push(ch.url);
  }
  return lines.join('\n') + '\n';
}
