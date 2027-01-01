package com.iptvplayer.app

import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * Tiny bridge between JS and native for Picture-in-Picture control.
 *
 * - JS calls [setVideoActive] whenever playback starts or stops so that
 *   [MainActivity.onUserLeaveHint] knows whether auto-entering PiP is wanted.
 * - Native calls the listener installed in `init` when the system actually
 *   enters/leaves PiP, and forwards it to JS as "IPTVPiPModeChanged" so the
 *   UI can collapse to just the video (otherwise the whole channel list gets
 *   squashed into the floating window).
 */
class PiPModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "PiPModule"

    init {
        MainActivity.pipListener = { inPiP ->
            emitPiPChange(inPiP)
        }
    }

    private fun emitPiPChange(inPiP: Boolean) {
        val params: WritableMap = Arguments.createMap().apply {
            putBoolean("inPictureInPicture", inPiP)
        }
        emit(PIP_EVENT, params)
    }

    private fun emit(eventName: String, params: WritableMap?) {
        try {
            if (!reactApplicationContext.hasActiveReactInstance()) return
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit(eventName, params)
        } catch (e: Exception) {
            // The instance may be tearing down; the UI resyncs on resume anyway.
        }
    }

    @ReactMethod
    fun setVideoActive(active: Boolean) {
        MainActivity.videoActive = active
    }

    @ReactMethod
    fun enterPiP() {
        val activity = getCurrentActivity() as? MainActivity ?: return
        activity.enterPiPIfNeeded()
    }

    @ReactMethod
    fun isInPictureInPictureMode(promise: Promise) {
        val activity = getCurrentActivity() as? MainActivity
        val inPiP = activity != null &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
            activity.isInPictureInPictureMode
        promise.resolve(inPiP)
    }

    // ---------- addListener / removeListeners are required by RN event emitters
    @ReactMethod
    fun addListener(eventName: String?) {}

    @ReactMethod
    fun removeListeners(count: Int) {}

    companion object {
        const val PIP_EVENT = "IPTVPiPModeChanged"
    }
}
