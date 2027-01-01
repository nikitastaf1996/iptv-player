package com.iptvplayer.app

import android.app.PictureInPictureParams
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.util.Rational
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

    companion object {
        /**
         * Flag toggled from JS via [PiPModule.setVideoActive]. While true,
         * leaving the activity (Home button, app switch) auto-enters
         * Picture-in-Picture so the stream keeps playing in a floating window.
         */
        @JvmStatic
        var videoActive: Boolean = false

        /** Installed by [PiPModule] so it can forward PiP transitions to JS. */
        @JvmStatic
        var pipListener: ((Boolean) -> Unit)? = null
    }

    override fun getMainComponentName(): String = "iptvplayer"

    override fun createReactActivityDelegate(): ReactActivityDelegate =
        DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // The device may not support PiP at all (some TV boxes / cheap OEMs).
        if (!pipSupported()) {
            videoActive = false
        }
    }

    private fun pipSupported(): Boolean =
        packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)

    /**
     * Called when the user chooses to leave this activity (e.g. presses Home).
     * If a stream is currently playing we slide into PiP instead of going to
     * the recents list.
     */
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (videoActive && pipSupported()) {
            enterPiPIfNeeded()
        }
    }

    fun enterPiPIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        if (!pipSupported()) return
        if (isInPictureInPictureMode) return
        try {
            val params = PictureInPictureParams.Builder()
                .setAspectRatio(Rational(16, 9))
                .apply {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        setAutoEnterEnabled(true)
                        setSeamlessResizeEnabled(true)
                    }
                }
                .build()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                enterPictureInPictureMode(params)
            } else {
                @Suppress("DEPRECATION")
                enterPictureInPictureMode()
            }
        } catch (e: Exception) {
            // Some OEMs throw if PiP isn't allowed in the current state — ignore.
        }
    }

    /** API 26+ callback. Reports the real transition, not our request. */
    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        pipListener?.invoke(isInPictureInPictureMode)
    }

    /** API 24/25 callback (deprecated from 31, still delivered there). */
    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            pipListener?.invoke(isInPictureInPictureMode)
        }
    }

    /**
     * Leaving the app entirely without PiP (e.g. PiP disabled in settings)
     * should not leave the "auto-enter" flag stuck on.
     */
    override fun onStop() {
        super.onStop()
        if (!isInPictureInPictureMode) {
            videoActive = false
        }
    }
}
