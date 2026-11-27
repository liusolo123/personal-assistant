package top.liusolo.assistant

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject

class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val jobId = intent.getStringExtra(EXTRA_JOB_ID) ?: return
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "定时提醒"
        val body = intent.getStringExtra(EXTRA_BODY) ?: "到时间了，打开 Clio 查看。"
        val threadId = intent.getStringExtra(EXTRA_THREAD_ID) ?: "main"
        val scheduledAt = intent.getLongExtra(EXTRA_SCHEDULED_AT, System.currentTimeMillis())

        NotificationHelper.postProactiveNotification(
            context = context,
            title = title,
            body = body,
            threadId = threadId,
            jobId = jobId,
            timestampMs = scheduledAt,
            dedupKeySeed = "alarm:$jobId:$scheduledAt",
        )
    }

    companion object {
        const val EXTRA_JOB_ID = "alarm_job_id"
        const val EXTRA_TITLE = "alarm_title"
        const val EXTRA_BODY = "alarm_body"
        const val EXTRA_THREAD_ID = "alarm_thread_id"
        const val EXTRA_SCHEDULED_AT = "alarm_scheduled_at"

        fun syncAlarmsFromJson(context: Context, json: String) {
            cancelAllAlarms(context)
            NotificationHelper.saveAlarmsJson(context, json)
            schedulePersistedAlarms(context)
        }

        fun schedulePersistedAlarms(context: Context) {
            val raw = NotificationHelper.getAlarmsJson(context) ?: return
            val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val now = System.currentTimeMillis()
            val array = runCatching { JSONArray(raw) }.getOrNull() ?: return

            for (i in 0 until array.length()) {
                val item = array.optJSONObject(i) ?: continue
                val jobId = item.optString("jobId", "")
                val scheduledAt = item.optLong("scheduledAt", 0L)
                if (jobId.isBlank() || scheduledAt <= now + 1_000L) continue

                val pi = buildPendingIntent(
                    context = context,
                    jobId = jobId,
                    title = item.optString("title", "定时提醒"),
                    body = item.optString("body", "定时任务到点提醒"),
                    threadId = item.optString("threadId", "main"),
                    scheduledAt = scheduledAt,
                )

                val canExact = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    alarmManager.canScheduleExactAlarms()
                } else {
                    true
                }

                if (canExact) {
                    alarmManager.setExactAndAllowWhileIdle(
                        AlarmManager.RTC_WAKEUP,
                        scheduledAt,
                        pi,
                    )
                } else {
                    alarmManager.setAndAllowWhileIdle(
                        AlarmManager.RTC_WAKEUP,
                        scheduledAt,
                        pi,
                    )
                }
            }
        }

        fun cancelAllAlarms(context: Context) {
            val raw = NotificationHelper.getAlarmsJson(context) ?: return
            val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val array = runCatching { JSONArray(raw) }.getOrNull() ?: return

            for (i in 0 until array.length()) {
                val item = array.optJSONObject(i) ?: continue
                val jobId = item.optString("jobId", "")
                val scheduledAt = item.optLong("scheduledAt", 0L)
                if (jobId.isBlank()) continue
                val pi = buildPendingIntent(
                    context = context,
                    jobId = jobId,
                    title = item.optString("title", ""),
                    body = item.optString("body", ""),
                    threadId = item.optString("threadId", "main"),
                    scheduledAt = scheduledAt,
                )
                alarmManager.cancel(pi)
            }
        }

        private fun buildPendingIntent(
            context: Context,
            jobId: String,
            title: String,
            body: String,
            threadId: String,
            scheduledAt: Long,
        ): PendingIntent {
            val intent = Intent(context, ReminderReceiver::class.java).apply {
                putExtra(EXTRA_JOB_ID, jobId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_BODY, body)
                putExtra(EXTRA_THREAD_ID, threadId)
                putExtra(EXTRA_SCHEDULED_AT, scheduledAt)
            }
            val requestCode = (jobId.hashCode() and 0x7FFFFFFF)
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        ReminderReceiver.schedulePersistedAlarms(context)
        if (NotificationHelper.isPushEnabled(context) &&
            !NotificationHelper.getToken(context).isNullOrBlank()
        ) {
            PushForegroundService.start(context)
        }
    }
}
