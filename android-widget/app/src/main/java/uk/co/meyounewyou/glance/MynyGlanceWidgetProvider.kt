package uk.co.meyounewyou.glance

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.RemoteViews

class MynyGlanceWidgetProvider : AppWidgetProvider() {

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        WidgetRefreshWorker.schedulePeriodic(context)
        WidgetRefreshWorker.enqueueImmediate(context)
    }

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        WidgetRefreshWorker.schedulePeriodic(context)
        for (appWidgetId in appWidgetIds) {
            appWidgetManager.updateAppWidget(appWidgetId, buildRemoteViews(context, appWidgetId))
        }
        WidgetRefreshWorker.enqueueImmediate(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH) {
            val store = PrefsStore(context)
            store.saveSyncError("Refreshing...")
            updateAllWidgets(context)
            WidgetRefreshWorker.enqueueImmediate(context)
        }
    }

    companion object {
        const val ACTION_REFRESH = "uk.co.meyounewyou.glance.ACTION_REFRESH"

        fun updateAllWidgets(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val component = ComponentName(context, MynyGlanceWidgetProvider::class.java)
            val ids = manager.getAppWidgetIds(component)
            for (id in ids) {
                manager.updateAppWidget(id, buildRemoteViews(context, id))
            }
        }

        private fun buildActivityPendingIntent(
            context: Context,
            requestCode: Int,
            intent: Intent,
        ): PendingIntent {
            return PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        private fun buildRefreshPendingIntent(context: Context, widgetId: Int): PendingIntent {
            val refreshIntent = Intent(context, MynyGlanceWidgetProvider::class.java).apply {
                action = ACTION_REFRESH
            }
            return PendingIntent.getBroadcast(
                context,
                1000 + widgetId,
                refreshIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        private fun buildMapsIntent(context: Context, event: WidgetEvent): Intent? {
            if (!event.destination.isNullOrBlank()) {
                val navIntent = Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse("google.navigation:q=${Uri.encode(event.destination)}")
                ).apply {
                    setPackage("com.google.android.apps.maps")
                }
                if (navIntent.resolveActivity(context.packageManager) != null) {
                    return navIntent
                }
            }
            return event.mapsUrl?.let { url ->
                Intent(Intent.ACTION_VIEW, Uri.parse(url))
            }
        }

        private fun buildRemoteViews(context: Context, widgetId: Int): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_myny_glance)
            val store = PrefsStore(context)

            views.setOnClickPendingIntent(R.id.btn_refresh, buildRefreshPendingIntent(context, widgetId))

            val setupIntent = Intent(context, MainActivity::class.java)
            val setupPi = buildActivityPendingIntent(context, 100 + widgetId, setupIntent)

            if (!store.isConfigured()) {
                views.setTextViewText(R.id.txt_countdown, "Setup Required")
                views.setInt(R.id.txt_countdown, "setBackgroundResource", R.drawable.pill_amber)
                views.setViewVisibility(R.id.txt_badge_1, View.GONE)
                views.setViewVisibility(R.id.txt_badge_2, View.GONE)
                views.setTextViewText(R.id.txt_title, "MYNY Glance")
                views.setTextViewText(R.id.txt_time, "Tap to connect MYNY Business Hub")
                views.setViewVisibility(R.id.txt_time, View.VISIBLE)
                views.setViewVisibility(R.id.txt_location, View.GONE)
                views.setViewVisibility(R.id.txt_status_message, View.GONE)
                views.setViewVisibility(R.id.row_actions, View.VISIBLE)
                views.setTextViewText(R.id.btn_primary_action, "Configure Widget")
                views.setOnClickPendingIntent(R.id.btn_primary_action, setupPi)
                views.setViewVisibility(R.id.btn_secondary_1, View.GONE)
                views.setViewVisibility(R.id.btn_secondary_2, View.GONE)
                views.setTextViewText(R.id.txt_footer, "Open Live Sync settings in MYNY Hub for your token")
                views.setOnClickPendingIntent(R.id.widget_root, setupPi)
                return views
            }

            val cached = store.getCachedJson()
            val lastError = store.getLastError()
            if (cached.isNullOrBlank()) {
                views.setTextViewText(R.id.txt_countdown, "Connecting...")
                views.setInt(R.id.txt_countdown, "setBackgroundResource", R.drawable.pill_cyan)
                views.setViewVisibility(R.id.txt_badge_1, View.GONE)
                views.setViewVisibility(R.id.txt_badge_2, View.GONE)
                views.setTextViewText(R.id.txt_title, "MYNY Glance")
                views.setTextViewText(R.id.txt_time, lastError ?: "Fetching your next session...")
                views.setViewVisibility(R.id.txt_time, View.VISIBLE)
                views.setViewVisibility(R.id.txt_location, View.GONE)
                views.setViewVisibility(R.id.row_actions, View.GONE)
                views.setTextViewText(R.id.txt_footer, "Tap card to open widget settings")
                views.setOnClickPendingIntent(R.id.widget_root, setupPi)
                return views
            }

            val snapshot = try {
                WidgetJsonParser.parse(cached)
            } catch (_: Exception) {
                null
            }

            if (snapshot == null) {
                views.setTextViewText(R.id.txt_countdown, "Sync Error")
                views.setTextViewText(R.id.txt_title, "Could not read schedule")
                views.setTextViewText(R.id.txt_time, "Tap to reconfigure")
                views.setViewVisibility(R.id.row_actions, View.GONE)
                views.setOnClickPendingIntent(R.id.widget_root, setupPi)
                return views
            }

            val next = snapshot.next
            val following = snapshot.following
            val summary = snapshot.todaySummary

            val hubIntent = Intent(
                Intent.ACTION_VIEW,
                Uri.parse(next?.appDeepLink?.takeIf { it.isNotBlank() } ?: store.getBaseUrl())
            )
            val hubPi = buildActivityPendingIntent(context, 200 + widgetId, hubIntent)
            views.setOnClickPendingIntent(R.id.widget_root, hubPi)

            if (next == null) {
                views.setTextViewText(R.id.txt_countdown, "All Clear")
                views.setInt(R.id.txt_countdown, "setBackgroundResource", R.drawable.pill_emerald)
                views.setViewVisibility(R.id.txt_badge_1, View.GONE)
                views.setViewVisibility(R.id.txt_badge_2, View.GONE)
                views.setTextViewText(R.id.txt_title, "No upcoming sessions")
                views.setTextViewText(
                    R.id.txt_time,
                    "Today: ${summary.completedToday}/${summary.totalToday} done"
                )
                views.setViewVisibility(R.id.txt_time, View.VISIBLE)
                views.setViewVisibility(R.id.txt_location, View.GONE)
                views.setViewVisibility(R.id.row_actions, View.VISIBLE)
                views.setTextViewText(R.id.btn_primary_action, "Open MYNY Hub")
                views.setOnClickPendingIntent(R.id.btn_primary_action, hubPi)
                views.setViewVisibility(R.id.btn_secondary_1, View.GONE)
                views.setViewVisibility(R.id.btn_secondary_2, View.GONE)
                views.setTextViewText(
                    R.id.txt_footer,
                    buildFooterText(following, summary, lastError)
                )
                return views
            }

            // Countdown pill
            views.setTextViewText(R.id.txt_countdown, next.countdownLabel)
            views.setInt(
                R.id.txt_countdown,
                "setBackgroundResource",
                if (next.isInProgress) R.drawable.pill_emerald
                else if (next.ukDateLabel == "Today") R.drawable.pill_cyan
                else R.drawable.pill_slate
            )

            // Status pills
            var badge1Text: String? = null
            var badge1Bg = R.drawable.pill_emerald
            var badge2Text: String? = null
            var badge2Bg = R.drawable.pill_amber

            if (next.type == "GROUP_CLASS") {
                val count = next.headcount ?: 0
                badge1Text = "$count booked"
                badge1Bg = R.drawable.pill_emerald
                if (!next.priceLabel.isNullOrBlank()) {
                    badge2Text = next.priceLabel
                    badge2Bg = R.drawable.pill_slate
                }
            } else {
                if (!next.medicalPartner.isNullOrBlank() && next.medicalPartner != "NONE") {
                    badge1Text = next.medicalPartner
                    badge1Bg = R.drawable.pill_emerald
                }
                if (!next.balanceLabel.isNullOrBlank() && (next.balancePence ?: 0) < 0) {
                    badge2Text = next.balanceLabel
                    badge2Bg = R.drawable.pill_amber
                } else if (next.parqStatus == "NEEDS_REVIEW") {
                    badge2Text = "PAR-Q"
                    badge2Bg = R.drawable.pill_amber
                }
            }

            if (badge1Text != null) {
                views.setTextViewText(R.id.txt_badge_1, badge1Text)
                views.setInt(R.id.txt_badge_1, "setBackgroundResource", badge1Bg)
                views.setViewVisibility(R.id.txt_badge_1, View.VISIBLE)
            } else {
                views.setViewVisibility(R.id.txt_badge_1, View.GONE)
            }

            if (badge2Text != null) {
                views.setTextViewText(R.id.txt_badge_2, badge2Text)
                views.setInt(R.id.txt_badge_2, "setBackgroundResource", badge2Bg)
                views.setViewVisibility(R.id.txt_badge_2, View.VISIBLE)
            } else {
                views.setViewVisibility(R.id.txt_badge_2, View.GONE)
            }

            // Core info
            views.setTextViewText(R.id.txt_title, next.title)
            views.setTextViewText(
                R.id.txt_time,
                "${next.ukDateLabel} · ${next.ukTimeRange}"
            )
            views.setViewVisibility(R.id.txt_time, View.VISIBLE)

            val locText = next.destination ?: next.location
            if (!locText.isNullOrBlank()) {
                views.setTextViewText(R.id.txt_location, locText)
                views.setViewVisibility(R.id.txt_location, View.VISIBLE)
            } else {
                views.setViewVisibility(R.id.txt_location, View.GONE)
            }

            // Action row
            views.setViewVisibility(R.id.row_actions, View.VISIBLE)

            if (next.isVirtual && !next.zoomUrl.isNullOrBlank()) {
                val zoomIntent = Intent(Intent.ACTION_VIEW, Uri.parse(next.zoomUrl))
                views.setTextViewText(R.id.btn_primary_action, "Join Zoom")
                views.setOnClickPendingIntent(
                    R.id.btn_primary_action,
                    buildActivityPendingIntent(context, 300 + widgetId, zoomIntent)
                )
            } else {
                val mapsIntent = buildMapsIntent(context, next)
                if (mapsIntent != null) {
                    views.setTextViewText(R.id.btn_primary_action, "Directions")
                    views.setOnClickPendingIntent(
                        R.id.btn_primary_action,
                        buildActivityPendingIntent(context, 300 + widgetId, mapsIntent)
                    )
                } else {
                    views.setTextViewText(R.id.btn_primary_action, "Open MYNY")
                    views.setOnClickPendingIntent(R.id.btn_primary_action, hubPi)
                }
            }

            if (next.type == "GROUP_CLASS") {
                views.setTextViewText(R.id.btn_secondary_1, "Register")
                views.setViewVisibility(R.id.btn_secondary_1, View.VISIBLE)
                views.setOnClickPendingIntent(R.id.btn_secondary_1, hubPi)
                views.setViewVisibility(R.id.btn_secondary_2, View.GONE)
            } else {
                if (!next.whatsappUrl.isNullOrBlank()) {
                    val waIntent = Intent(Intent.ACTION_VIEW, Uri.parse(next.whatsappUrl))
                    views.setTextViewText(R.id.btn_secondary_1, "WhatsApp")
                    views.setViewVisibility(R.id.btn_secondary_1, View.VISIBLE)
                    views.setOnClickPendingIntent(
                        R.id.btn_secondary_1,
                        buildActivityPendingIntent(context, 400 + widgetId, waIntent)
                    )
                } else {
                    views.setViewVisibility(R.id.btn_secondary_1, View.GONE)
                }
                views.setTextViewText(R.id.btn_secondary_2, "Client")
                views.setViewVisibility(R.id.btn_secondary_2, View.VISIBLE)
                views.setOnClickPendingIntent(R.id.btn_secondary_2, hubPi)
            }

            views.setTextViewText(
                R.id.txt_footer,
                buildFooterText(following, summary, lastError)
            )
            return views
        }

        private fun buildFooterText(
            following: WidgetEvent?,
            summary: TodaySummary,
            lastError: String?,
        ): String {
            if (lastError == "Refreshing...") return "Refreshing schedule..."
            val parts = mutableListOf<String>()
            if (following != null) {
                val startOnly = following.ukTimeRange.substringBefore(" –")
                val prefix = if (following.ukDateLabel == "Today") startOnly else "${following.ukDateLabel} $startOnly"
                parts.add("Next: $prefix ${following.title}")
            } else if (summary.totalToday > 0) {
                parts.add("Today: ${summary.completedToday}/${summary.totalToday} done")
            }
            if (summary.unassignedMonzoCount > 0) {
                parts.add("Monzo: ${summary.unassignedMonzoCount}")
            }
            if (!lastError.isNullOrBlank()) {
                parts.add("Cached")
            }
            return parts.joinToString(" · ")
        }
    }
}
