package top.liusolo.assistant

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import java.io.ByteArrayOutputStream
import java.util.ArrayDeque
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.min
import kotlin.math.sqrt

class VoiceAudioEngine(
    private val context: Context,
    private val emitEvent: (Map<String, Any?>) -> Unit,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val audioManager =
        context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private val running = AtomicBoolean(false)
    private val muted = AtomicBoolean(false)
    private val assistantSpeaking = AtomicBoolean(false)
    private val speakerphoneEnabled = AtomicBoolean(true)
    private val playbackGeneration = AtomicInteger(0)

    private val playbackQueue = LinkedBlockingQueue<Pair<Int, ByteArray>>(MAX_PLAYBACK_CHUNKS)
    private val stateLock = Any()

    private var audioRecord: AudioRecord? = null
    private var audioTrack: AudioTrack? = null
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null
    private var focusRequest: AudioFocusRequest? = null

    private var previousAudioMode: Int = AudioManager.MODE_NORMAL
    private var previousSpeakerphone: Boolean = false
    private var hasSavedAudioState = false

    private var captureThread: Thread? = null
    private var playbackThread: Thread? = null

    private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (!running.get()) return@OnAudioFocusChangeListener
        if (change == AudioManager.AUDIOFOCUS_LOSS ||
            change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
        ) {
            postEvent(mapOf("type" to "audio_focus_lost"))
        }
    }

    @SuppressLint("MissingPermission")
    fun start(speakerphone: Boolean): Boolean {
        synchronized(stateLock) {
            if (running.get()) {
                setSpeakerphone(speakerphone)
                return true
            }

            muted.set(false)
            assistantSpeaking.set(false)
            speakerphoneEnabled.set(speakerphone)
            playbackQueue.clear()
            playbackGeneration.incrementAndGet()

            saveAndConfigureAudioMode(speakerphone)

            val minRecBytes = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minRecBytes <= 0) {
                restoreAudioState()
                throw IllegalStateException("设备不支持 16kHz 录音。")
            }
            val recBufferBytes = maxOf(minRecBytes * 2, FRAME_BYTES * 16)
            val record = AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                recBufferBytes,
            )
            if (record.state != AudioRecord.STATE_INITIALIZED) {
                record.release()
                restoreAudioState()
                throw IllegalStateException("录音器初始化失败。")
            }

            if (AcousticEchoCanceler.isAvailable()) {
                echoCanceler = runCatching {
                    AcousticEchoCanceler.create(record.audioSessionId)?.apply {
                        enabled = true
                    }
                }.getOrNull()
            }
            if (NoiseSuppressor.isAvailable()) {
                noiseSuppressor = runCatching {
                    NoiseSuppressor.create(record.audioSessionId)?.apply {
                        enabled = true
                    }
                }.getOrNull()
            }

            val minPlayBytes = AudioTrack.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minPlayBytes <= 0) {
                releaseRecordResources(record)
                restoreAudioState()
                throw IllegalStateException("设备不支持 16kHz 语音播放。")
            }
            val playBufferBytes = maxOf(minPlayBytes * 2, UPLOAD_CHUNK_BYTES * 2)
            val playAttributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val playFormat = AudioFormat.Builder()
                .setSampleRate(SAMPLE_RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()
            val track = AudioTrack.Builder()
                .setAudioAttributes(playAttributes)
                .setAudioFormat(playFormat)
                .setBufferSizeInBytes(playBufferBytes)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setSessionId(record.audioSessionId)
                .build()
            if (track.state != AudioTrack.STATE_INITIALIZED) {
                track.release()
                releaseRecordResources(record)
                restoreAudioState()
                throw IllegalStateException("语音播放器初始化失败。")
            }

            audioRecord = record
            audioTrack = track
            running.set(true)

            record.startRecording()
            track.play()

            captureThread = Thread({ runCaptureLoop(record) }, "ClioVoiceCapture").apply {
                start()
            }
            playbackThread = Thread({ runPlaybackLoop(track) }, "ClioVoicePlayback").apply {
                start()
            }
            return true
        }
    }

    fun stop() {
        val capThread: Thread?
        val playThread: Thread?
        val record: AudioRecord?
        val track: AudioTrack?

        synchronized(stateLock) {
            if (!running.getAndSet(false) && !hasSavedAudioState) {
                return
            }
            playbackGeneration.incrementAndGet()
            playbackQueue.clear()
            capThread = captureThread
            playThread = playbackThread
            captureThread = null
            playbackThread = null
            record = audioRecord
            track = audioTrack
            audioRecord = null
            audioTrack = null
        }

        capThread?.interrupt()
        playThread?.interrupt()
        runCatching { record?.stop() }
        runCatching {
            track?.pause()
            track?.flush()
            track?.stop()
        }
        runCatching { capThread?.join(500) }
        runCatching { playThread?.join(500) }

        synchronized(stateLock) {
            releaseRecordResources(record)
            runCatching { track?.release() }
            restoreAudioState()
        }
    }

    fun setMuted(value: Boolean) {
        muted.set(value)
    }

    fun setAssistantSpeaking(speaking: Boolean) {
        assistantSpeaking.set(speaking)
    }

    fun setSpeakerphone(enabled: Boolean) {
        speakerphoneEnabled.set(enabled)
        synchronized(stateLock) {
            if (!running.get()) return
            applySpeakerRouting(enabled)
        }
    }

    fun flushPlayback() {
        playbackGeneration.incrementAndGet()
        playbackQueue.clear()
        val track = audioTrack ?: return
        runCatching {
            if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                track.pause()
            }
            track.flush()
            if (running.get()) {
                track.play()
            }
        }
    }

    fun feedPlaybackAudio(pcm: ByteArray) {
        if (!running.get() || pcm.isEmpty()) return
        val gen = playbackGeneration.get()
        if (!playbackQueue.offer(gen to pcm)) {
            playbackQueue.poll()
            playbackQueue.offer(gen to pcm)
        }
    }

    private fun saveAndConfigureAudioMode(speakerphone: Boolean) {
        if (!hasSavedAudioState) {
            previousAudioMode = audioManager.mode
            @Suppress("DEPRECATION")
            previousSpeakerphone = audioManager.isSpeakerphoneOn
            hasSavedAudioState = true
        }

        val focusAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(focusAttrs)
            .setOnAudioFocusChangeListener(focusChangeListener)
            .build()
        focusRequest = req
        audioManager.requestAudioFocus(req)

        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        applyInitialAudioRouting(speakerphone)
    }

    private fun applyInitialAudioRouting(defaultSpeakerphone: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val external = findExternalHeadsetDevice()
            if (external != null) {
                audioManager.setCommunicationDevice(external.first)
                speakerphoneEnabled.set(false)
                postEvent(
                    mapOf(
                        "type" to "route_changed",
                        "route" to external.second,
                        "externalAvailable" to true,
                    ),
                )
                return
            }
        }
        applySpeakerRouting(defaultSpeakerphone)
    }

    private fun applySpeakerRouting(enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val external = findExternalHeadsetDevice()
            if (!enabled && external != null) {
                audioManager.setCommunicationDevice(external.first)
                postEvent(
                    mapOf(
                        "type" to "route_changed",
                        "route" to external.second,
                        "externalAvailable" to true,
                    ),
                )
                return
            }
            val targetType = if (enabled) {
                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
            } else {
                AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
            }
            val targetDevice = audioManager.availableCommunicationDevices
                .firstOrNull { it.type == targetType }
            if (targetDevice != null) {
                audioManager.setCommunicationDevice(targetDevice)
                postEvent(
                    mapOf(
                        "type" to "route_changed",
                        "route" to if (enabled) "speaker" else "earpiece",
                        "externalAvailable" to (external != null),
                    ),
                )
                return
            }
        }
        @Suppress("DEPRECATION")
        audioManager.isSpeakerphoneOn = enabled
        postEvent(
            mapOf(
                "type" to "route_changed",
                "route" to if (enabled) "speaker" else "earpiece",
                "externalAvailable" to false,
            ),
        )
    }

    private fun findExternalHeadsetDevice(): Pair<AudioDeviceInfo, String>? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null
        val devices = audioManager.availableCommunicationDevices
        val ble = devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLE_HEADSET }
        if (ble != null) return ble to "bluetooth"
        val sco = devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
        if (sco != null) return sco to "bluetooth"
        val usb = devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
        if (usb != null) return usb to "wired"
        val wired = devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET }
        if (wired != null) return wired to "wired"
        return null
    }

    private fun restoreAudioState() {
        if (!hasSavedAudioState) return
        hasSavedAudioState = false
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = previousSpeakerphone
            }
        }
        runCatching {
            audioManager.mode = previousAudioMode
        }
        focusRequest?.let { req ->
            runCatching { audioManager.abandonAudioFocusRequest(req) }
        }
        focusRequest = null
    }

    private fun releaseRecordResources(record: AudioRecord?) {
        runCatching { echoCanceler?.release() }
        echoCanceler = null
        runCatching { noiseSuppressor?.release() }
        noiseSuppressor = null
        runCatching { record?.release() }
    }

    private fun runCaptureLoop(record: AudioRecord) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        val frameBuffer = ByteArray(FRAME_BYTES)
        val preBuffer = ArrayDeque<ByteArray>(PRE_BUFFER_FRAMES + 1)
        val uploadBuffer = ByteArrayOutputStream(UPLOAD_CHUNK_BYTES * 2)

        var inSpeech = false
        var speechTriggerCount = 0
        var silenceFrameCount = 0
        var levelTick = 0

        try {
            while (running.get() && !Thread.currentThread().isInterrupted) {
                val read = record.read(frameBuffer, 0, frameBuffer.size)
                if (read <= 0) {
                    if (read == AudioRecord.ERROR_INVALID_OPERATION ||
                        read == AudioRecord.ERROR_BAD_VALUE
                    ) {
                        break
                    }
                    continue
                }

                if (muted.get()) {
                    if (inSpeech) {
                        flushUploadBuffer(uploadBuffer)
                        inSpeech = false
                        speechTriggerCount = 0
                        silenceFrameCount = 0
                        postEvent(mapOf("type" to "speech_end"))
                    }
                    preBuffer.clear()
                    levelTick++
                    if (levelTick >= LEVEL_EMIT_INTERVAL_FRAMES) {
                        levelTick = 0
                        postEvent(mapOf("type" to "level", "value" to 0.0))
                    }
                    continue
                }

                val frame = if (read == frameBuffer.size) {
                    frameBuffer.copyOf()
                } else {
                    frameBuffer.copyOf(read)
                }
                val rms = computeNormalizedRms(frame, read)

                levelTick++
                if (levelTick >= LEVEL_EMIT_INTERVAL_FRAMES) {
                    levelTick = 0
                    val visualLevel = min(1.0, rms * 6.0)
                    postEvent(mapOf("type" to "level", "value" to visualLevel))
                }

                if (!inSpeech) {
                    val isSpeakingNow = assistantSpeaking.get()
                    val threshold = if (isSpeakingNow) {
                        BARGE_IN_RMS_THRESHOLD
                    } else {
                        SPEECH_START_RMS_THRESHOLD
                    }
                    val requiredFrames = if (isSpeakingNow) {
                        BARGE_IN_TRIGGER_FRAMES
                    } else {
                        SPEECH_START_TRIGGER_FRAMES
                    }

                    preBuffer.addLast(frame)
                    while (preBuffer.size > PRE_BUFFER_FRAMES) {
                        preBuffer.removeFirst()
                    }

                    if (rms >= threshold) {
                        speechTriggerCount++
                        if (speechTriggerCount >= requiredFrames) {
                            inSpeech = true
                            speechTriggerCount = 0
                            silenceFrameCount = 0

                            if (isSpeakingNow) {
                                flushPlayback()
                            }
                            postEvent(
                                mapOf(
                                    "type" to "speech_start",
                                    "bargeIn" to isSpeakingNow,
                                ),
                            )
                            while (preBuffer.isNotEmpty()) {
                                appendAndFlushIfReady(uploadBuffer, preBuffer.removeFirst())
                            }
                            flushUploadBuffer(uploadBuffer)
                        }
                    } else {
                        speechTriggerCount = 0
                    }
                } else {
                    appendAndFlushIfReady(uploadBuffer, frame)
                    if (rms < SILENCE_RMS_THRESHOLD) {
                        silenceFrameCount++
                        if (silenceFrameCount >= SILENCE_END_FRAMES) {
                            flushUploadBuffer(uploadBuffer)
                            inSpeech = false
                            silenceFrameCount = 0
                            postEvent(mapOf("type" to "speech_end"))
                        }
                    } else {
                        silenceFrameCount = 0
                    }
                }
            }
        } catch (e: Exception) {
            if (running.get()) {
                postEvent(
                    mapOf(
                        "type" to "error",
                        "message" to (e.message ?: "录音采集异常。"),
                    ),
                )
            }
        }
    }

    private fun appendAndFlushIfReady(buffer: ByteArrayOutputStream, frame: ByteArray) {
        buffer.write(frame)
        if (buffer.size() >= UPLOAD_CHUNK_BYTES) {
            val bytes = buffer.toByteArray()
            buffer.reset()
            postEvent(mapOf("type" to "audio_frame", "pcm" to bytes))
        }
    }

    private fun flushUploadBuffer(buffer: ByteArrayOutputStream) {
        if (buffer.size() <= 0) return
        val bytes = buffer.toByteArray()
        buffer.reset()
        postEvent(mapOf("type" to "audio_frame", "pcm" to bytes))
    }

    private fun runPlaybackLoop(track: AudioTrack) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        try {
            while (running.get() && !Thread.currentThread().isInterrupted) {
                val item = playbackQueue.poll(50, TimeUnit.MILLISECONDS) ?: continue
                val (gen, pcm) = item
                if (gen != playbackGeneration.get()) continue
                var offset = 0
                while (offset < pcm.size && running.get() && gen == playbackGeneration.get()) {
                    val written = track.write(
                        pcm,
                        offset,
                        pcm.size - offset,
                        AudioTrack.WRITE_BLOCKING,
                    )
                    if (written <= 0) break
                    offset += written
                }
            }
        } catch (_: InterruptedException) {
            // Normal shutdown.
        } catch (e: Exception) {
            if (running.get()) {
                postEvent(
                    mapOf(
                        "type" to "error",
                        "message" to (e.message ?: "语音播放异常。"),
                    ),
                )
            }
        }
    }

    private fun computeNormalizedRms(pcm: ByteArray, length: Int): Double {
        val sampleCount = length / 2
        if (sampleCount <= 0) return 0.0
        var sumSq = 0.0
        var i = 0
        while (i + 1 < length) {
            val lo = pcm[i].toInt() and 0xFF
            val hi = pcm[i + 1].toInt()
            val sample = ((hi shl 8) or lo).toShort().toDouble()
            sumSq += sample * sample
            i += 2
        }
        return sqrt(sumSq / sampleCount) / 32768.0
    }

    private fun postEvent(payload: Map<String, Any?>) {
        mainHandler.post {
            emitEvent(payload)
        }
    }

    companion object {
        const val SAMPLE_RATE = 16_000
        private const val FRAME_MS = 20
        private const val SAMPLES_PER_FRAME = SAMPLE_RATE * FRAME_MS / 1000 // 320
        private const val FRAME_BYTES = SAMPLES_PER_FRAME * 2 // 640 bytes (20ms)
        private const val PRE_BUFFER_FRAMES = 10 // 200ms ring pre-buffer
        private const val UPLOAD_CHUNK_BYTES = FRAME_BYTES * 5 // 3200 bytes (100ms)
        private const val LEVEL_EMIT_INTERVAL_FRAMES = 3 // ~60ms UI level updates

        private const val SPEECH_START_RMS_THRESHOLD = 0.022
        private const val BARGE_IN_RMS_THRESHOLD = 0.055
        private const val SILENCE_RMS_THRESHOLD = 0.015

        private const val SPEECH_START_TRIGGER_FRAMES = 2 // 40ms
        private const val BARGE_IN_TRIGGER_FRAMES = 4 // 80ms
        private const val SILENCE_END_FRAMES = 33 // 660ms (~650ms)

        private const val MAX_PLAYBACK_CHUNKS = 200
    }
}
