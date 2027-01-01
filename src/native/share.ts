/**
 * Sharing a real .m3u file.
 *
 * `Share.share({ message })` sends the playlist as plain *text* in an Intent
 * extra. Android delivers Intent extras through a ~1 MB Binder buffer, so on a
 * large playlist this throws TransactionTooLargeException (export just fails,
 * or the receiving app gets a truncated file), and VLC can't open a text blob
 * as a playlist anyway.
 *
 * The native ShareModule writes the file to the app cache dir and shares it as
 * a content:// URI through a FileProvider. If that module is unavailable we
 * degrade to the old text share rather than failing outright.
 */

import { NativeModules, Share, Platform } from 'react-native';

interface ShareBridge {
  shareFile: (filename: string, content: string, mimeType: string) => Promise<boolean>;
}

const bridge = NativeModules.ShareModule as ShareBridge | undefined;

export type ShareMode = 'file' | 'text';

export const M3U_MIME = 'application/x-mpegurl';

/**
 * @returns which path was used, so the UI can tell the user honestly.
 */
export async function sharePlaylist(
  filename: string,
  content: string,
): Promise<ShareMode> {
  if (Platform.OS === 'android' && bridge && typeof bridge.shareFile === 'function') {
    try {
      const ok = await bridge.shareFile(filename, content, M3U_MIME);
      if (ok) return 'file';
    } catch {
      /* fall through to the text share */
    }
  }
  await Share.share({ message: content, title: filename });
  return 'text';
}
