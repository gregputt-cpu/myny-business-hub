package uk.co.meyounewyou.glance

import android.content.Context

class PrefsStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun getBaseUrl(): String =
        prefs.getString(KEY_BASE_URL, DEFAULT_BASE_URL)?.trim()?.trimEnd('/') ?: DEFAULT_BASE_URL

    fun getToken(): String =
        prefs.getString(KEY_TOKEN, "")?.trim() ?: ""

    fun isConfigured(): Boolean =
        getBaseUrl().isNotBlank() && getToken().isNotBlank()

    fun saveCredentials(baseUrl: String, token: String) {
        val cleanUrl = baseUrl.trim().trimEnd('/')
        prefs.edit()
            .putString(KEY_BASE_URL, cleanUrl)
            .putString(KEY_TOKEN, token.trim())
            .apply()
    }

    fun getCachedJson(): String? = prefs.getString(KEY_CACHED_JSON, null)

    fun getLastSyncMs(): Long = prefs.getLong(KEY_LAST_SYNC_MS, 0L)

    fun getLastError(): String? = prefs.getString(KEY_LAST_ERROR, null)

    fun saveSnapshotSuccess(rawJson: String, timestampMs: Long = System.currentTimeMillis()) {
        prefs.edit()
            .putString(KEY_CACHED_JSON, rawJson)
            .putLong(KEY_LAST_SYNC_MS, timestampMs)
            .remove(KEY_LAST_ERROR)
            .apply()
    }

    fun saveSyncError(message: String) {
        prefs.edit()
            .putString(KEY_LAST_ERROR, message.take(240))
            .apply()
    }

    companion object {
        private const val PREFS_NAME = "myny_glance_prefs"
        private const val KEY_BASE_URL = "base_url"
        private const val KEY_TOKEN = "widget_token"
        private const val KEY_CACHED_JSON = "cached_json"
        private const val KEY_LAST_SYNC_MS = "last_sync_ms"
        private const val KEY_LAST_ERROR = "last_error"
        const val DEFAULT_BASE_URL = "https://myny-hub-production.up.railway.app"
    }
}
