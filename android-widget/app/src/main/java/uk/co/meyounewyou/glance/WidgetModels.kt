package uk.co.meyounewyou.glance

import org.json.JSONObject

data class WidgetEvent(
    val id: String,
    val type: String,
    val title: String,
    val ukDateLabel: String,
    val ukTimeRange: String,
    val isInProgress: Boolean,
    val minutesUntilStart: Int,
    val countdownLabel: String,
    val location: String?,
    val destination: String?,
    val isVirtual: Boolean,
    val mapsUrl: String?,
    val zoomUrl: String?,
    val appDeepLink: String,
    val clientId: String?,
    val clientName: String?,
    val whatsappUrl: String?,
    val telUrl: String?,
    val medicalPartner: String?,
    val parqStatus: String?,
    val balancePence: Int?,
    val balanceLabel: String?,
    val headcount: Int?,
    val priceLabel: String?,
)

data class TodaySummary(
    val totalToday: Int,
    val completedToday: Int,
    val remainingToday: Int,
    val unassignedMonzoCount: Int,
)

data class WidgetSnapshot(
    val generatedAt: String,
    val next: WidgetEvent?,
    val following: WidgetEvent?,
    val todaySummary: TodaySummary,
)

object WidgetJsonParser {
    private fun optNullableString(obj: JSONObject, key: String): String? {
        if (!obj.has(key) || obj.isNull(key)) return null
        return obj.optString(key, "").takeIf { it.isNotBlank() }
    }

    private fun optNullableInt(obj: JSONObject, key: String): Int? {
        if (!obj.has(key) || obj.isNull(key)) return null
        return obj.optInt(key)
    }

    private fun parseEvent(obj: JSONObject?): WidgetEvent? {
        if (obj == null) return null
        return WidgetEvent(
            id = obj.optString("id", ""),
            type = obj.optString("type", "PT_SESSION"),
            title = obj.optString("title", "Scheduled Activity"),
            ukDateLabel = obj.optString("ukDateLabel", "Today"),
            ukTimeRange = obj.optString("ukTimeRange", ""),
            isInProgress = obj.optBoolean("isInProgress", false),
            minutesUntilStart = obj.optInt("minutesUntilStart", 0),
            countdownLabel = obj.optString("countdownLabel", ""),
            location = optNullableString(obj, "location"),
            destination = optNullableString(obj, "destination"),
            isVirtual = obj.optBoolean("isVirtual", false),
            mapsUrl = optNullableString(obj, "mapsUrl"),
            zoomUrl = optNullableString(obj, "zoomUrl"),
            appDeepLink = obj.optString("appDeepLink", ""),
            clientId = optNullableString(obj, "clientId"),
            clientName = optNullableString(obj, "clientName"),
            whatsappUrl = optNullableString(obj, "whatsappUrl"),
            telUrl = optNullableString(obj, "telUrl"),
            medicalPartner = optNullableString(obj, "medicalPartner"),
            parqStatus = optNullableString(obj, "parqStatus"),
            balancePence = optNullableInt(obj, "balancePence"),
            balanceLabel = optNullableString(obj, "balanceLabel"),
            headcount = optNullableInt(obj, "headcount"),
            priceLabel = optNullableString(obj, "priceLabel"),
        )
    }

    fun parse(rawJson: String): WidgetSnapshot {
        val root = JSONObject(rawJson)
        val summaryObj = root.optJSONObject("todaySummary") ?: JSONObject()
        val summary = TodaySummary(
            totalToday = summaryObj.optInt("totalToday", 0),
            completedToday = summaryObj.optInt("completedToday", 0),
            remainingToday = summaryObj.optInt("remainingToday", 0),
            unassignedMonzoCount = summaryObj.optInt("unassignedMonzoCount", 0),
        )
        return WidgetSnapshot(
            generatedAt = root.optString("generatedAt", ""),
            next = parseEvent(root.optJSONObject("next")),
            following = parseEvent(root.optJSONObject("following")),
            todaySummary = summary,
        )
    }
}
