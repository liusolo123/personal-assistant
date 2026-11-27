package top.liusolo.assistant

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Build
import androidx.core.app.NotificationCompat
import java.util.Calendar
import kotlin.math.abs

object NotificationHelper {
    const val CHANNEL_FG_SERVICE = "assistant_fg_service"
    const val CHANNEL_ALERTS_HIGH = "assistant_alerts_high"
    const val CHANNEL_ALERTS_SILENT = "assistant_alerts_silent"
    const val FG_NOTIFICATION_ID = 1001
    const val EXTRA_THREAD_ID = "extra_thread_id"

    private const val PREFS_NAME = "assistant_push_prefs"
    private const val KEY_PUSH_ENABLED = "push_enabled"
    private const val KEY_SERVER_URL = "server_url"
    private const val KEY_TOKEN = "auth_token"
    private const val KEY_LAST_SEQ = "last_notification_seq"
    private const val KEY_DND_ENABLED = "dnd_enabled"
    private const val KEY_DND_START_MIN = "dnd_start_min"
    private const val KEY_DND_END_MIN = "dnd_end_min"
    private const val KEY_ALARMS_JSON = "mirrored_alarms_json"
    private const val KEY_DEDUP_PREFIX = "dedup_job_"

    // 3-minute tolerance window so local exact alarm and server SSE notification
    // for the same jobId + scheduledAt never double-pop.
    private const val DEDUP_WINDOW_MS = 3 * 60 * 1000L

    fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val fgChannel = NotificationChannel(
            CHANNEL_FG_SERVICE,
            "后台实时连接",
            NotificationManager.IMPORTANCE_MIN,
        ).apply {
            description = "保持与 Clio 服务端的低功耗长连接"
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
            setSound(null, null)
        }

        val highChannel = NotificationChannel(
            CHANNEL_ALERTS_HIGH,
            "主动提醒与汇报",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "定时提醒、后台任务汇报与长回复完成通知"
            enableVibration(true)
            setShowBadge(true)
        }

        val silentChannel = NotificationChannel(
            CHANNEL_ALERTS_SILENT,
            "免打扰静默通知",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "免打扰时段内静默入栏，不响铃不弹窗"
            enableLights(false)
            enableVibration(false)
            setSound(null, null)
            setShowBadge(true)
        }

        manager.createNotificationChannel(fgChannel)
        manager.createNotificationChannel(highChannel)
        manager.createNotificationChannel(silentChannel)
    }

    fun savePushCredentials(
        context: Context,
        enabled: Boolean,
        serverUrl: String?,
        token: String?,
    ) {
        prefs(context).edit().apply {
            putBoolean(KEY_PUSH_ENABLED, enabled)
            if (serverUrl != null) putString(KEY_SERVER_URL, serverUrl)
            if (token != null) putString(KEY_TOKEN, token)
            if (!enabled && token == null) {
                remove(KEY_TOKEN)
            }
            apply()
        }
    }

    fun clearPushCredentials(context: Context) {
        prefs(context).edit()
            .putBoolean(KEY_PUSH_ENABLED, false)
            .remove(KEY_TOKEN)
            .remove(KEY_LAST_SEQ)
            .remove(KEY_ALARMS_JSON)
            .apply()
    }

    fun isPushEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_PUSH_ENABLED, false)

    fun getServerUrl(context: Context): String? =
        prefs(context).getString(KEY_SERVER_URL, null)

    fun getToken(context: Context): String? =
        prefs(context).getString(KEY_TOKEN, null)

    fun getLastNotificationSeq(context: Context): Long =
        prefs(context).getLong(KEY_LAST_SEQ, 0L)

    fun setLastNotificationSeq(context: Context, seq: Long) {
        val current = getLastNotificationSeq(context)
        if (seq > current) {
            prefs(context).edit().putLong(KEY_LAST_SEQ, seq).apply()
        }
    }

    fun saveDndConfig(
        context: Context,
        enabled: Boolean,
        startMinutes: Int,
        endMinutes: Int,
    ) {
        prefs(context).edit()
            .putBoolean(KEY_DND_ENABLED, enabled)
            .putInt(KEY_DND_START_MIN, startMinutes)
            .putInt(KEY_DND_END_MIN, endMinutes)
            .apply()
    }

    fun saveAlarmsJson(context: Context, json: String) {
        prefs(context).edit().putString(KEY_ALARMS_JSON, json).apply()
    }

    fun getAlarmsJson(context: Context): String? =
        prefs(context).getString(KEY_ALARMS_JSON, null)

    fun isInDndWindow(context: Context, nowMillis: Long = System.currentTimeMillis()): Boolean {
        val p = prefs(context)
        if (!p.getBoolean(KEY_DND_ENABLED, false)) return false
        val start = p.getInt(KEY_DND_START_MIN, 23 * 60)
        val end = p.getInt(KEY_DND_END_MIN, 7 * 60)
        val cal = Calendar.getInstance().apply { timeInMillis = nowMillis }
        val nowMinutes = cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)
        return if (start == end) {
            false
        } else if (start < end) {
            nowMinutes in start until end
        } else {
            nowMinutes >= start || nowMinutes < end
        }
    }

    /**
     * Checks and atomically records `(jobId, timestampMs)` for deduplication
     * between local AlarmManager triggers and server SSE notifications.
     * Returns true if this notification should be suppressed as a duplicate.
     */
    @Synchronized
    fun isDuplicateAndRecord(
        context: Context,
        jobId: String?,
        timestampMs: Long,
    ): Boolean {
        if (jobId.isNullOrBlank()) return false
        val p = prefs(context)
        val key = "$KEY_DEDUP_PREFIX$jobId"
        val lastTs = p.getLong(key, -1L)
        if (lastTs > 0L && abs(timestampMs - lastTs) <= DEDUP_WINDOW_MS) {
            return true
        }
        p.edit().putLong(key, timestampMs).apply()
        return false
    }

    fun postProactiveNotification(
        context: Context,
        title: String,
        body: String,
        threadId: String,
        jobId: String? = null,
        timestampMs: Long = System.currentTimeMillis(),
        dedupKeySeed: String? = null,
    ) {
        if (isDuplicateAndRecord(context, jobId, timestampMs)) {
            return
        }
        ensureChannels(context)
        val silent = isInDndWindow(context, timestampMs)
        val channelId = if (silent) CHANNEL_ALERTS_SILENT else CHANNEL_ALERTS_HIGH

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            putExtra(EXTRA_THREAD_ID, threadId.ifBlank { "main" })
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val notifId = ((dedupKeySeed ?: jobId ?: "$threadId:$timestampMs").hashCode() and 0x7FFFFFFF)
            .let { if (it <= FG_NOTIFICATION_ID) it + 2000 else it }

        val pendingIntent = PendingIntent.getActivity(
            context,
            notifId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_stat_clio)
            .setContentTitle(title.ifBlank { "Clio" })
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setSilent(silent)
            .setPriority(
                if (silent) NotificationCompat.PRIORITY_LOW else NotificationCompat.PRIORITY_HIGH,
            )

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(notifId, builder.build())
    }
}
