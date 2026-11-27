package top.liusolo.assistant

import android.Manifest
import android.app.AlarmManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.WindowManager
import android.webkit.MimeTypeMap
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

class MainActivity : FlutterActivity() {
    private var shareEventSink: EventChannel.EventSink? = null
    private var pendingSharePayload: Map<String, Any?>? = null

    private var notificationEventSink: EventChannel.EventSink? = null
    private var pendingNotificationThreadId: String? = null

    private var voiceAudioEventSink: EventChannel.EventSink? = null
    private var voiceAudioEngine: VoiceAudioEngine? = null
    private var pendingRecordPermissionResult: MethodChannel.Result? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        NotificationHelper.ensureChannels(this)
        captureShareIntent(intent)
        captureNotificationIntent(intent)
    }

    override fun onDestroy() {
        runOnUiThread {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        voiceAudioEngine?.stop()
        voiceAudioEngine = null
        pendingRecordPermissionResult?.success(false)
        pendingRecordPermissionResult = null
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        if (requestCode == REQ_RECORD_AUDIO) {
            val granted = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
            pendingRecordPermissionResult?.success(granted)
            pendingRecordPermissionResult = null
            return
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureShareIntent(intent)
        captureNotificationIntent(intent)
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val messenger = flutterEngine.dartExecutor.binaryMessenger

        MethodChannel(messenger, DEVICE_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "getDeviceName" -> result.success(resolveDeviceName())
                    else -> result.notImplemented()
                }
            }

        MethodChannel(messenger, NATIVE_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "openFile" -> {
                        val path = call.argument<String>("path")
                        val mimeType = call.argument<String>("mimeType") ?: "*/*"
                        if (path.isNullOrBlank()) {
                            result.error("INVALID_ARGS", "文件路径为空", null)
                        } else {
                            openLocalFile(path, mimeType, result)
                        }
                    }
                    "shareFile" -> {
                        val path = call.argument<String>("path")
                        val mimeType = call.argument<String>("mimeType") ?: "*/*"
                        val title = call.argument<String>("title") ?: "分享文件"
                        if (path.isNullOrBlank()) {
                            result.error("INVALID_ARGS", "文件路径为空", null)
                        } else {
                            shareLocalFile(path, mimeType, title, result)
                        }
                    }
                    "consumeInitialShare" -> {
                        val payload = pendingSharePayload
                        pendingSharePayload = null
                        result.success(payload)
                    }
                    "consumeInitialNotificationThread" -> {
                        val threadId = pendingNotificationThreadId
                        pendingNotificationThreadId = null
                        result.success(threadId)
                    }
                    "startPushService" -> {
                        val serverUrl = call.argument<String>("serverUrl")
                        val token = call.argument<String>("token")
                        if (serverUrl.isNullOrBlank() || token.isNullOrBlank()) {
                            result.error("INVALID_ARGS", "缺少服务地址或设备令牌", null)
                        } else {
                            NotificationHelper.savePushCredentials(this, true, serverUrl, token)
                            PushForegroundService.start(this)
                            result.success(true)
                        }
                    }
                    "stopPushService" -> {
                        val clearCredentials = call.argument<Boolean>("clearCredentials") ?: false
                        if (clearCredentials) {
                            NotificationHelper.clearPushCredentials(this)
                        } else {
                            NotificationHelper.savePushCredentials(this, false, null, null)
                        }
                        PushForegroundService.stop(this)
                        result.success(true)
                    }
                    "syncAlarms" -> {
                        val json = call.argument<String>("alarmsJson") ?: "[]"
                        ReminderReceiver.syncAlarmsFromJson(this, json)
                        result.success(true)
                    }
                    "cancelAllAlarms" -> {
                        ReminderReceiver.cancelAllAlarms(this)
                        NotificationHelper.saveAlarmsJson(this, "[]")
                        result.success(true)
                    }
                    "updateDndConfig" -> {
                        val enabled = call.argument<Boolean>("enabled") ?: false
                        val startMinutes = call.argument<Int>("startMinutes") ?: (23 * 60)
                        val endMinutes = call.argument<Int>("endMinutes") ?: (7 * 60)
                        NotificationHelper.saveDndConfig(this, enabled, startMinutes, endMinutes)
                        result.success(true)
                    }
                    "getPermissionStatus" -> {
                        result.success(readPermissionStatus())
                    }
                    "requestNotificationPermission" -> {
                        requestNotificationPermissionIfNeeded()
                        result.success(true)
                    }
                    "openBatterySettings" -> {
                        openXiaomiOrSystemBatterySettings()
                        result.success(true)
                    }
                    "openAutoStartSettings" -> {
                        openXiaomiAutoStartSettings()
                        result.success(true)
                    }
                    "openExactAlarmSettings" -> {
                        openExactAlarmSettings()
                        result.success(true)
                    }
                    "openNotificationSettings" -> {
                        openNotificationSettings()
                        result.success(true)
                    }
                    else -> result.notImplemented()
                }
            }

        EventChannel(messenger, SHARE_EVENTS_CHANNEL).setStreamHandler(
            object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    shareEventSink = events
                    val pending = pendingSharePayload
                    if (pending != null && events != null) {
                        pendingSharePayload = null
                        events.success(pending)
                    }
                }

                override fun onCancel(arguments: Any?) {
                    shareEventSink = null
                }
            }
        )

        EventChannel(messenger, NOTIFICATION_EVENTS_CHANNEL).setStreamHandler(
            object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    notificationEventSink = events
                    val pending = pendingNotificationThreadId
                    if (pending != null && events != null) {
                        pendingNotificationThreadId = null
                        events.success(pending)
                    }
                }

                override fun onCancel(arguments: Any?) {
                    notificationEventSink = null
                }
            }
        )

        val audioEngine = VoiceAudioEngine(this) { payload ->
            voiceAudioEventSink?.success(payload)
        }
        voiceAudioEngine = audioEngine

        MethodChannel(messenger, VOICE_AUDIO_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "hasRecordPermission" -> {
                        val granted = ContextCompat.checkSelfPermission(
                            this,
                            Manifest.permission.RECORD_AUDIO,
                        ) == PackageManager.PERMISSION_GRANTED
                        result.success(granted)
                    }
                    "requestRecordPermission" -> {
                        val granted = ContextCompat.checkSelfPermission(
                            this,
                            Manifest.permission.RECORD_AUDIO,
                        ) == PackageManager.PERMISSION_GRANTED
                        if (granted) {
                            result.success(true)
                        } else {
                            pendingRecordPermissionResult?.success(false)
                            pendingRecordPermissionResult = result
                            ActivityCompat.requestPermissions(
                                this,
                                arrayOf(Manifest.permission.RECORD_AUDIO),
                                REQ_RECORD_AUDIO,
                            )
                        }
                    }
                    "start" -> {
                        val speakerphone = call.argument<Boolean>("speakerphone") ?: true
                        try {
                            audioEngine.start(speakerphone)
                            result.success(true)
                        } catch (e: Exception) {
                            result.error("AUDIO_START_FAILED", e.message ?: "无法启动语音音频引擎", null)
                        }
                    }
                    "stop" -> {
                        audioEngine.stop()
                        result.success(true)
                    }
                    "setMuted" -> {
                        val muted = call.argument<Boolean>("muted") ?: false
                        audioEngine.setMuted(muted)
                        result.success(true)
                    }
                    "setSpeakerphone" -> {
                        val enabled = call.argument<Boolean>("enabled") ?: true
                        audioEngine.setSpeakerphone(enabled)
                        result.success(true)
                    }
                    "setAssistantSpeaking" -> {
                        val speaking = call.argument<Boolean>("speaking") ?: false
                        audioEngine.setAssistantSpeaking(speaking)
                        result.success(true)
                    }
                    "flushPlayback" -> {
                        audioEngine.flushPlayback()
                        result.success(true)
                    }
                    "feedPlaybackAudio" -> {
                        val pcm = call.argument<ByteArray>("pcm")
                        if (pcm != null && pcm.isNotEmpty()) {
                            audioEngine.feedPlaybackAudio(pcm)
                        }
                        result.success(true)
                    }
                    "setKeepScreenOn" -> {
                        val enabled = call.argument<Boolean>("enabled") ?: false
                        runOnUiThread {
                            if (enabled) {
                                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                            } else {
                                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                            }
                        }
                        result.success(true)
                    }
                    else -> result.notImplemented()
                }
            }

        EventChannel(messenger, VOICE_AUDIO_EVENTS_CHANNEL).setStreamHandler(
            object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    voiceAudioEventSink = events
                }

                override fun onCancel(arguments: Any?) {
                    voiceAudioEventSink = null
                }
            }
        )
    }

    private fun readPermissionStatus(): Map<String, Boolean> {
        val notificationsGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED &&
                NotificationManagerCompat.from(this).areNotificationsEnabled()
        } else {
            NotificationManagerCompat.from(this).areNotificationsEnabled()
        }

        val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val exactAlarmGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            alarmManager.canScheduleExactAlarms()
        } else {
            true
        }

        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        val ignoringBattery = powerManager.isIgnoringBatteryOptimizations(packageName)

        return mapOf(
            "notificationsGranted" to notificationsGranted,
            "exactAlarmGranted" to exactAlarmGranted,
            "ignoringBatteryOptimizations" to ignoringBattery,
        )
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    REQ_POST_NOTIFICATIONS,
                )
                return
            }
        }
        openNotificationSettings()
    }

    private fun openXiaomiOrSystemBatterySettings() {
        val candidates = listOf(
            // Xiaomi HyperOS / MIUI PowerKeeper per-app battery policy
            Intent().apply {
                component = ComponentName(
                    "com.miui.powerkeeper",
                    "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
                )
                putExtra("package_name", packageName)
                putExtra("package_label", "Clio")
            },
            // Standard Android request ignore battery optimizations
            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            },
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
        )
        launchFirstAvailable(candidates)
    }

    private fun openXiaomiAutoStartSettings() {
        val candidates = listOf(
            Intent().apply {
                component = ComponentName(
                    "com.miui.securitycenter",
                    "com.miui.permcenter.autostart.AutoStartManagementActivity",
                )
            },
            Intent("miui.intent.action.OP_AUTO_START").apply {
                addCategory(Intent.CATEGORY_DEFAULT)
            },
        )
        launchFirstAvailable(candidates)
    }

    private fun openExactAlarmSettings() {
        val candidates = mutableListOf<Intent>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            candidates.add(
                Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                    data = Uri.parse("package:$packageName")
                }
            )
        }
        launchFirstAvailable(candidates)
    }

    private fun openNotificationSettings() {
        val candidates = listOf(
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            },
        )
        launchFirstAvailable(candidates)
    }

    private fun launchFirstAvailable(candidates: List<Intent>) {
        for (intent in candidates) {
            try {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
                return
            } catch (_: Exception) {
                // Try next fallback intent.
            }
        }
        try {
            startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.parse("package:$packageName")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            )
        } catch (_: Exception) {
            // Ignore if settings cannot be opened.
        }
    }

    private fun captureNotificationIntent(intent: Intent?) {
        val threadId = intent?.getStringExtra(NotificationHelper.EXTRA_THREAD_ID)?.trim()
        if (threadId.isNullOrEmpty()) return
        intent.removeExtra(NotificationHelper.EXTRA_THREAD_ID)

        val sink = notificationEventSink
        if (sink != null) {
            sink.success(threadId)
        } else {
            pendingNotificationThreadId = threadId
        }
    }

    private fun openLocalFile(path: String, mimeType: String, result: MethodChannel.Result) {
        val file = File(path)
        if (!file.exists()) {
            result.error("FILE_NOT_FOUND", "文件不存在", null)
            return
        }
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mimeType)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(Intent.createChooser(viewIntent, "打开文件"))
            result.success(true)
        } catch (e: ActivityNotFoundException) {
            result.error("NO_APP", "系统未找到可打开此类型文件的应用", null)
        } catch (e: Exception) {
            result.error("OPEN_FAILED", e.message ?: "无法打开文件", null)
        }
    }

    private fun shareLocalFile(
        path: String,
        mimeType: String,
        title: String,
        result: MethodChannel.Result,
    ) {
        val file = File(path)
        if (!file.exists()) {
            result.error("FILE_NOT_FOUND", "文件不存在", null)
            return
        }
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(Intent.createChooser(sendIntent, title))
            result.success(true)
        } catch (e: Exception) {
            result.error("SHARE_FAILED", e.message ?: "无法分享文件", null)
        }
    }

    private fun captureShareIntent(intent: Intent?) {
        if (intent == null) return
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) {
            return
        }

        val sharedText = buildString {
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
            if (subject.isNotEmpty() && !text.contains(subject)) {
                append(subject)
                if (text.isNotEmpty()) append("\n")
            }
            if (text.isNotEmpty()) append(text)
        }.ifEmpty { null }

        val uris = mutableListOf<Uri>()
        if (action == Intent.ACTION_SEND) {
            getParcelableExtraCompat(intent, Intent.EXTRA_STREAM)?.let { uris.add(it) }
        } else {
            getParcelableArrayListExtraCompat(intent, Intent.EXTRA_STREAM)?.let { uris.addAll(it) }
        }

        val copiedFiles = uris.mapNotNull { copySharedUriToCache(it) }
        if (sharedText == null && copiedFiles.isEmpty()) return

        val payload = mapOf<String, Any?>(
            "text" to sharedText,
            "files" to copiedFiles,
        )

        val sink = shareEventSink
        if (sink != null) {
            sink.success(payload)
        } else {
            pendingSharePayload = payload
        }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableExtraCompat(intent: Intent, name: String): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(name, Uri::class.java)
        } else {
            intent.getParcelableExtra(name)
        }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableArrayListExtraCompat(intent: Intent, name: String): ArrayList<Uri>? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(name, Uri::class.java)
        } else {
            intent.getParcelableArrayListExtra(name)
        }
    }

    private fun copySharedUriToCache(uri: Uri): Map<String, Any>? {
        return runCatching {
            val mimeType = contentResolver.getType(uri)
            val originalName = queryDisplayName(uri, mimeType)
            val shareDir = File(cacheDir, "incoming_shares").apply { mkdirs() }
            val safeName = originalName.replace(Regex("[\\\\/:*?\"<>|]"), "_")
            val dest = File(shareDir, "${UUID.randomUUID()}_$safeName")
            contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(dest).use { output ->
                    input.copyTo(output)
                }
            } ?: return null
            mapOf(
                "path" to dest.absolutePath,
                "name" to safeName,
                "size" to dest.length(),
                "mimeType" to (mimeType ?: ""),
            )
        }.getOrNull()
    }

    private fun queryDisplayName(uri: Uri, mimeType: String?): String {
        var name: String? = null
        if (uri.scheme == "content") {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (idx >= 0) name = cursor.getString(idx)
                    }
                }
        }
        if (name.isNullOrBlank()) {
            name = uri.lastPathSegment?.substringAfterLast('/')
        }
        val base = name?.trim().takeUnless { it.isNullOrEmpty() } ?: "shared_file"
        if (base.contains('.')) return base
        val ext = mimeType?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
        return if (!ext.isNullOrBlank()) "$base.$ext" else base
    }

    private fun resolveDeviceName(): String {
        val globalName = runCatching {
            Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)?.trim()
        }.getOrNull()
        if (!globalName.isNullOrEmpty()) {
            return globalName.take(64)
        }
        val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        val combined = when {
            model.isEmpty() -> manufacturer
            manufacturer.isEmpty() -> model
            model.startsWith(manufacturer, ignoreCase = true) -> model
            else -> "$manufacturer $model"
        }
        return combined.ifEmpty { "Android 设备" }.take(64)
    }

    companion object {
        private const val DEVICE_CHANNEL = "top.liusolo.assistant/device"
        private const val NATIVE_CHANNEL = "top.liusolo.assistant/native"
        private const val SHARE_EVENTS_CHANNEL = "top.liusolo.assistant/share_events"
        private const val NOTIFICATION_EVENTS_CHANNEL = "top.liusolo.assistant/notification_events"
        private const val VOICE_AUDIO_CHANNEL = "top.liusolo.assistant/voice_audio"
        private const val VOICE_AUDIO_EVENTS_CHANNEL = "top.liusolo.assistant/voice_audio_events"
        private const val REQ_POST_NOTIFICATIONS = 2001
        private const val REQ_RECORD_AUDIO = 2002
    }
}
