package top.liusolo.assistant

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import android.webkit.MimeTypeMap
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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        captureShareIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureShareIntent(intent)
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
    }
}
