package top.liusolo.assistant

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

class PushForegroundService : Service() {
    private val running = AtomicBoolean(false)
    @Volatile
    private var activeConnection: HttpURLConnection? = null
    private var workerThread: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        if (!NotificationHelper.isPushEnabled(this) ||
            NotificationHelper.getToken(this).isNullOrBlank() ||
            NotificationHelper.getServerUrl(this).isNullOrBlank()
        ) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        startForegroundNotification()

        if (running.compareAndSet(false, true)) {
            workerThread = Thread(::runEventLoop, "AssistantPushSse").apply {
                isDaemon = true
                start()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        activeConnection?.disconnect()
        activeConnection = null
        workerThread?.interrupt()
        workerThread = null
        super.onDestroy()
    }

    private fun stopSelfCleanly() {
        running.set(false)
        activeConnection?.disconnect()
        activeConnection = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun startForegroundNotification() {
        NotificationHelper.ensureChannels(this)
        val notification = NotificationCompat.Builder(this, NotificationHelper.CHANNEL_FG_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_clio)
            .setContentTitle("Clio")
            .setContentText("实时后台连接运行中")
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NotificationHelper.FG_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NotificationHelper.FG_NOTIFICATION_ID, notification)
        }
    }

    private fun runEventLoop() {
        var backoffMs = 2_000L
        val maxBackoffMs = 60_000L

        while (running.get()) {
            val serverUrl = NotificationHelper.getServerUrl(this)?.trimEnd('/')
            val token = NotificationHelper.getToken(this)
            if (!NotificationHelper.isPushEnabled(this) || serverUrl.isNullOrBlank() || token.isNullOrBlank()) {
                stopSelfCleanly()
                return
            }

            try {
                val lastSeq = NotificationHelper.getLastNotificationSeq(this)
                val query = if (lastSeq > 0L) "?afterNotificationSeq=$lastSeq" else ""
                val url = URL("$serverUrl/api/client/v1/events$query")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Cache-Control", "no-cache")
                    setRequestProperty("Authorization", "Bearer $token")
                    if (lastSeq > 0L) {
                        setRequestProperty("Last-Event-ID", lastSeq.toString())
                    }
                }
                activeConnection = conn

                val status = conn.responseCode
                if (status == HttpURLConnection.HTTP_UNAUTHORIZED) {
                    NotificationHelper.clearPushCredentials(this)
                    stopSelfCleanly()
                    return
                }
                if (status == HttpURLConnection.HTTP_OK) {
                    backoffMs = 2_000L
                    BufferedReader(
                        InputStreamReader(conn.inputStream, StandardCharsets.UTF_8),
                    ).use { reader ->
                        consumeSseStream(reader)
                    }
                }
            } catch (_: InterruptedException) {
                return
            } catch (_: Exception) {
                // Transient network / socket drop; retry with exponential backoff.
            } finally {
                activeConnection?.disconnect()
                activeConnection = null
            }

            if (!running.get()) return
            try {
                Thread.sleep(backoffMs)
            } catch (_: InterruptedException) {
                return
            }
            backoffMs = (backoffMs * 2).coerceAtMost(maxBackoffMs)
        }
    }

    private fun consumeSseStream(reader: BufferedReader) {
        var eventName = "message"
        var eventId: String? = null
        val dataLines = StringBuilder()

        while (running.get()) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) {
                if (dataLines.isNotEmpty()) {
                    handleEvent(eventName, eventId, dataLines.toString())
                    dataLines.setLength(0)
                }
                eventName = "message"
                eventId = null
                continue
            }
            if (line.startsWith(":")) continue

            val colon = line.indexOf(':')
            val field = if (colon == -1) line else line.substring(0, colon)
            val rawValue = if (colon == -1) "" else line.substring(colon + 1)
            val value = if (rawValue.startsWith(" ")) rawValue.substring(1) else rawValue

            when (field) {
                "event" -> eventName = value
                "id" -> eventId = value
                "data" -> {
                    if (dataLines.isNotEmpty()) dataLines.append('\n')
                    dataLines.append(value)
                }
            }
        }
    }

    private fun handleEvent(eventName: String, eventId: String?, data: String) {
        try {
            when (eventName) {
                "ready" -> {
                    val json = JSONObject(data)
                    val latestSeq = json.optLong("latestNotificationSeq", 0L)
                    if (latestSeq > 0L) {
                        NotificationHelper.setLastNotificationSeq(this, latestSeq)
                    }
                }
                "notification" -> {
                    val json = JSONObject(data)
                    val seq = json.optLong("seq", eventId?.toLongOrNull() ?: 0L)
                    val previousSeq = NotificationHelper.getLastNotificationSeq(this)
                    if (seq > 0L && seq <= previousSeq) return
                    if (seq > 0L) {
                        NotificationHelper.setLastNotificationSeq(this, seq)
                    }
                    val readAt = if (json.isNull("readAt")) 0L else json.optLong("readAt", 0L)
                    if (readAt > 0L) return

                    val title = json.optString("title", "Clio")
                    val body = json.optString("body", "")
                    val threadId = json.optString("threadId", "main")
                    val jobId = if (json.isNull("jobId")) null else json.optString("jobId", "")
                    val createdAt = json.optLong("createdAt", System.currentTimeMillis())

                    NotificationHelper.postProactiveNotification(
                        context = this,
                        title = title,
                        body = body,
                        threadId = threadId,
                        jobId = jobId?.ifBlank { null },
                        timestampMs = createdAt,
                        dedupKeySeed = "seq:$seq",
                    )
                }
            }
        } catch (_: Exception) {
            // Ignore malformed event JSON.
        }
    }

    companion object {
        const val ACTION_START = "top.liusolo.assistant.action.START_PUSH"
        const val ACTION_STOP = "top.liusolo.assistant.action.STOP_PUSH"

        fun start(context: Context) {
            val intent = Intent(context, PushForegroundService::class.java).apply {
                action = ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, PushForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            context.stopService(intent)
        }
    }
}
