/**
 * JS side of the Picture-in-Picture native bridge.
 *
 * The module is Android-only and may be absent (e.g. if the native side failed
 * to register), so every call is optional-chained.
 */

import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

export interface PiPBridge {
  setVideoActive: (active: boolean) => void;
  enterPiP: () => void;
  isInPictureInPictureMode?: () => Promise<boolean>;
  addListener?: (eventName: string) => void;
  removeListeners?: (count: number) => void;
}

export const PiP_EVENT = 'IPTVPiPModeChanged';

const bridge = NativeModules.PiPModule as PiPBridge | undefined;

export const PiPModule: PiPBridge | undefined = bridge;

export const pipSupported = Platform.OS === 'android' && !!bridge;

/** Tell native whether a stream is active (drives auto-PiP on Home press). */
export function setVideoActive(active: boolean): void {
  try {
    bridge?.setVideoActive(active);
  } catch {
    /* native module unavailable — PiP simply won't auto-enter */
  }
}

export function enterPiP(): void {
  try {
    bridge?.enterPiP();
  } catch {
    /* ignore */
  }
}

/**
 * Subscribe to PiP enter/exit transitions.
 * Returns an unsubscribe function that is always safe to call.
 */
export function subscribePiPMode(
  onChange: (inPiP: boolean) => void,
): () => void {
  if (Platform.OS !== 'android' || !bridge) return () => {};
  try {
    const emitter = new NativeEventEmitter(bridge as any);
    const sub = emitter.addListener(
      PiP_EVENT,
      (payload: { inPictureInPicture?: boolean } | boolean) => {
        const value =
          typeof payload === 'boolean'
            ? payload
            : payload?.inPictureInPicture === true;
        onChange(value);
      },
    );
    return () => {
      try {
        sub.remove();
      } catch {
        /* already removed */
      }
    };
  } catch {
    return () => {};
  }
}

/** Ask native which mode we are in — used to resync the UI after resume. */
export async function queryPiPMode(): Promise<boolean> {
  try {
    if (typeof bridge?.isInPictureInPictureMode === 'function') {
      return (await bridge.isInPictureInPictureMode()) === true;
    }
  } catch {
    /* ignore */
  }
  return false;
}
