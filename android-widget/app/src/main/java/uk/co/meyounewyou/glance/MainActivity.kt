package uk.co.meyounewyou.glance

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.TextView

class MainActivity : Activity() {
    private lateinit var store: PrefsStore
    private lateinit var edtBaseUrl: EditText
    private lateinit var edtToken: EditText
    private lateinit var btnSaveRefresh: Button
    private lateinit var txtStatus: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        store = PrefsStore(this)
        edtBaseUrl = findViewById(R.id.edt_base_url)
        edtToken = findViewById(R.id.edt_token)
        btnSaveRefresh = findViewById(R.id.btn_save_refresh)
        txtStatus = findViewById(R.id.txt_setup_status)

        edtBaseUrl.setText(store.getBaseUrl())
        edtToken.setText(store.getToken())

        btnSaveRefresh.setOnClickListener {
            saveAndTestConnection(
                edtBaseUrl.text.toString(),
                edtToken.text.toString()
            )
        }

        if (!handleConfigureDeepLink(intent) && store.isConfigured()) {
            refreshStatusPreview()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleConfigureDeepLink(intent)
    }

    private fun handleConfigureDeepLink(intent: Intent?): Boolean {
        val data = intent?.data ?: return false
        if (data.scheme != "mynyglance" || data.host != "configure") return false
        val urlParam = data.getQueryParameter("url")?.trim()
        val tokenParam = data.getQueryParameter("token")?.trim()
        if (urlParam.isNullOrBlank() || tokenParam.isNullOrBlank()) return false

        edtBaseUrl.setText(urlParam)
        edtToken.setText(tokenParam)
        saveAndTestConnection(urlParam, tokenParam)
        return true
    }

    private fun saveAndTestConnection(baseUrl: String, token: String) {
        store.saveCredentials(baseUrl, token)
        WidgetRefreshWorker.schedulePeriodic(this)
        txtStatus.text = "Connecting to MYNY Hub..."
        btnSaveRefresh.isEnabled = false

        Thread {
            val res = WidgetApiClient.fetchNextUp(baseUrl, token)
            if (res.ok && res.rawJson != null) {
                store.saveSnapshotSuccess(res.rawJson)
            } else {
                store.saveSyncError(res.error ?: "Connection failed")
            }

            runOnUiThread {
                btnSaveRefresh.isEnabled = true
                MynyGlanceWidgetProvider.updateAllWidgets(this)
                if (res.ok && res.snapshot != null) {
                    val next = res.snapshot.next
                    txtStatus.text = if (next != null) {
                        "Connected! Next up: ${next.title} (${next.ukDateLabel} ${next.ukTimeRange}).\nYou can now add the MYNY Glance widget on Niagara Home Screen."
                    } else {
                        "Connected! No upcoming activities in the next 14 days.\nYou can now add the MYNY Glance widget on Niagara Home Screen."
                    }
                } else {
                    txtStatus.text = "Could not connect: ${res.error ?: "Unknown error"}"
                }
            }
        }.start()
    }

    private fun refreshStatusPreview() {
        val cached = store.getCachedJson()
        if (!cached.isNullOrBlank()) {
            try {
                val parsed = WidgetJsonParser.parse(cached)
                val next = parsed.next
                txtStatus.text = if (next != null) {
                    "Connected. Next up: ${next.title} (${next.ukDateLabel} ${next.ukTimeRange})."
                } else {
                    "Connected. No upcoming activities in the next 14 days."
                }
                return
            } catch (_: Exception) {
                // fall through
            }
        }
        txtStatus.text = store.getLastError() ?: "Saved credentials. Tap Save & Refresh Widget to test."
    }
}
