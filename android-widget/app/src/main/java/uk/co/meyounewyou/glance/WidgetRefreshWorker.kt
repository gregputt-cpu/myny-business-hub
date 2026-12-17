package uk.co.meyounewyou.glance

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

class WidgetRefreshWorker(
    appContext: Context,
    params: WorkerParameters,
) : Worker(appContext, params) {

    override fun doWork(): Result {
        val store = PrefsStore(applicationContext)
        if (!store.isConfigured()) {
            MynyGlanceWidgetProvider.updateAllWidgets(applicationContext)
            return Result.success()
        }

        val res = WidgetApiClient.fetchNextUp(store.getBaseUrl(), store.getToken())
        if (res.ok && res.rawJson != null) {
            store.saveSnapshotSuccess(res.rawJson)
        } else {
            store.saveSyncError(res.error ?: "Refresh failed")
        }

        MynyGlanceWidgetProvider.updateAllWidgets(applicationContext)
        return if (res.ok) Result.success() else Result.retry()
    }

    companion object {
        private const val PERIODIC_WORK_NAME = "myny_glance_periodic_refresh"
        private const val IMMEDIATE_WORK_NAME = "myny_glance_immediate_refresh"

        fun schedulePeriodic(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = PeriodicWorkRequestBuilder<WidgetRefreshWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
        }

        fun enqueueImmediate(context: Context) {
            val request = OneTimeWorkRequestBuilder<WidgetRefreshWorker>().build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                IMMEDIATE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }
    }
}
