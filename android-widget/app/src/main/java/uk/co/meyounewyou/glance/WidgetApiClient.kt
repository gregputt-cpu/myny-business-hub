package uk.co.meyounewyou.glance

import java.net.HttpURLConnection
import java.net.URL

data class FetchWidgetResult(
    val ok: Boolean,
    val rawJson: String? = null,
    val snapshot: WidgetSnapshot? = null,
    val error: String? = null,
)

object WidgetApiClient {
    fun fetchNextUp(baseUrl: String, token: String): FetchWidgetResult {
        val cleanBase = baseUrl.trim().trimEnd('/')
        val cleanToken = token.trim()
        if (cleanBase.isBlank() || cleanToken.isBlank()) {
            return FetchWidgetResult(ok = false, error = "Server URL or widget token missing")
        }

        var conn: HttpURLConnection? = null
        return try {
            val endpoint = URL("$cleanBase/api/widget/next-up")
            conn = (endpoint.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 15_000
                readTimeout = 15_000
                setRequestProperty("Authorization", "Bearer $cleanToken")
                setRequestProperty("Accept", "application/json")
            }

            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader()?.use { it.readText() } ?: ""

            if (code !in 200..299) {
                val msg = if (code == 401) {
                    "Unauthorized (401) — check your widget token"
                } else {
                    "HTTP $code from MYNY Hub"
                }
                return FetchWidgetResult(ok = false, error = msg)
            }

            val parsed = WidgetJsonParser.parse(body)
            FetchWidgetResult(ok = true, rawJson = body, snapshot = parsed)
        } catch (err: Exception) {
            FetchWidgetResult(ok = false, error = err.message ?: "Connection failed")
        } finally {
            conn?.disconnect()
        }
    }
}
