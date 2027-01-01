package com.iptvplayer.app

import android.content.Intent
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File

/**
 * Writes the cleaned playlist to a real file and shares it through a
 * FileProvider content:// URI.
 *
 * Why: Share.share({message}) puts the playlist in an Intent extra, which goes
 * through a ~1 MB Binder buffer. A big playlist therefore failed with
 * TransactionTooLargeException, and video players like VLC cannot open a raw
 * text blob as a playlist anyway.
 */
class ShareModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "ShareModule"

    @ReactMethod
    fun shareFile(filename: String, content: String, mimeType: String, promise: Promise) {
        try {
            if (content.isEmpty()) {
                promise.reject("EMPTY", "Nothing to export.")
                return
            }
            val dir = File(reactApplicationContext.cacheDir, EXPORT_DIR)
            if (!dir.exists() && !dir.mkdirs()) {
                promise.reject("IO", "Could not create the export directory.")
                return
            }
            pruneOldExports(dir)

            val safeName = filename
                .replace(Regex("[^A-Za-z0-9._-]"), "_")
                .ifBlank { "playlist.m3u" }
            val file = File(dir, safeName)
            file.writeText(content, Charsets.UTF_8)

            val authority = "${reactApplicationContext.packageName}.fileprovider"
            val uri = FileProvider.getUriForFile(reactApplicationContext, authority, file)

            val send = Intent(Intent.ACTION_SEND).apply {
                type = if (mimeType.isBlank()) "text/plain" else mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_SUBJECT, safeName)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(send, "Share playlist").apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            reactApplicationContext.startActivity(chooser)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("SHARE_FAILED", e.message, e)
        }
    }

    /** Keep the cache dir from filling up: at most MAX_KEPT files, newest first. */
    private fun pruneOldExports(dir: File) {
        try {
            val files = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
            files.drop(MAX_KEPT).forEach { it.delete() }
        } catch (e: Exception) {
            // Pruning is cosmetic — never fail the share because of it.
        }
    }

    // Required by the RN event-emitter contract for legacy modules.
    @ReactMethod
    fun addListener(eventName: String?) {}

    @ReactMethod
    fun removeListeners(count: Int) {}

    companion object {
        private const val EXPORT_DIR = "exports"
        private const val MAX_KEPT = 5
    }
}
