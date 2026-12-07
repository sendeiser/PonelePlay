package app.poneleplay.tv.ui

import android.graphics.Bitmap
import android.os.SystemClock
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.poneleplay.tv.data.TvDuel
import app.poneleplay.tv.data.TvFeed
import app.poneleplay.tv.data.TvProposal
import app.poneleplay.tv.data.TvRoulette
import app.poneleplay.tv.data.TvSkipVote
import app.poneleplay.tv.data.TvTrack
import app.poneleplay.tv.sync.SyncAnchorData
import app.poneleplay.tv.sync.SyncClockEstimator
import app.poneleplay.tv.sync.SyncStatusState
import app.poneleplay.tv.sync.SyncTransportMode
import app.poneleplay.tv.util.QrGenerator
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import kotlin.math.abs
import java.text.SimpleDateFormat
import java.util.*

enum class TvScreenMode {
    SALON,
    PORTADA
}

fun normalizeTvScreenMode(raw: String?): TvScreenMode {
    return if (SyncClockEstimator.normalizeScreenModeName(raw) == "PORTADA") {
        TvScreenMode.PORTADA
    } else {
        TvScreenMode.SALON
    }
}

private fun formatDurationMmSs(seconds: Int): String {
    val safe = seconds.coerceAtLeast(0)
    val mins = safe / 60
    val secs = safe % 60
    return String.format(Locale.US, "%d:%02d", mins, secs)
}

data class TvDesignTheme(
    val primaryColor: Color,
    val secondaryColor: Color,
    val accentColor: Color,
    val badgeColor: Color = Color(0xFFA5B4FC),
    val cardBackground: Color = Color(0xFF101524),
    val cardBorder: Color = Color(0xFF262F4A),
    val qrCardBorder: Color = Color(0xFF6366F1),
    val itemRowBackground: Color = Color(0xFF161C2E),
    val itemRowBorder: Color = Color(0xFF262F4A),
    val badgeBackground: Color = Color(0x334F46E5),
    val badgeText: Color = Color(0xFFA5B4FC)
)

fun getTvDesignTheme(themeName: String): TvDesignTheme {
    return when (themeName.lowercase()) {
        "minimal" -> TvDesignTheme(
            primaryColor = Color(0xFFF8FAFC),
            secondaryColor = Color(0xFF94A3B8),
            accentColor = Color(0xFFCBD5E1),
            badgeColor = Color(0xFFF8FAFC),
            cardBackground = Color(0xFF11141C),
            cardBorder = Color(0xFF2B3242),
            qrCardBorder = Color(0xFF64748B),
            itemRowBackground = Color(0xFF181C26),
            itemRowBorder = Color(0xFF2C3446),
            badgeBackground = Color(0x33F8FAFC),
            badgeText = Color(0xFFF8FAFC)
        )
        "gold" -> TvDesignTheme(
            primaryColor = Color(0xFFFBBF24),
            secondaryColor = Color(0xFFF59E0B),
            accentColor = Color(0xFFFDE68A),
            badgeColor = Color(0xFFFBBF24),
            cardBackground = Color(0xFF181308),
            cardBorder = Color(0xFF4A3716),
            qrCardBorder = Color(0xFFF59E0B),
            itemRowBackground = Color(0xFF241C0C),
            itemRowBorder = Color(0xFF4D3B16),
            badgeBackground = Color(0x33FBBF24),
            badgeText = Color(0xFFFBBF24)
        )
        "emerald" -> TvDesignTheme(
            primaryColor = Color(0xFF34D399),
            secondaryColor = Color(0xFF10B981),
            accentColor = Color(0xFF6EE7B7),
            badgeColor = Color(0xFF34D399),
            cardBackground = Color(0xFF081812),
            cardBorder = Color(0xFF14442F),
            qrCardBorder = Color(0xFF10B981),
            itemRowBackground = Color(0xFF0E271D),
            itemRowBorder = Color(0xFF1C573F),
            badgeBackground = Color(0x3334D399),
            badgeText = Color(0xFF34D399)
        )
        else -> TvDesignTheme( // "neon"
            primaryColor = Color(0xFF00F0FF),
            secondaryColor = Color(0xFF818CF8),
            accentColor = Color(0xFFA855F7),
            badgeColor = Color(0xFF00F0FF),
            cardBackground = Color(0xFF0D1222),
            cardBorder = Color(0xFF233054),
            qrCardBorder = Color(0xFF6366F1),
            itemRowBackground = Color(0xFF141A30),
            itemRowBorder = Color(0xFF233054),
            badgeBackground = Color(0x3300F0FF),
            badgeText = Color(0xFF00F0FF)
        )
    }
}

fun getTvScaleFactor(scaleName: String): Float {
    return when (scaleName.lowercase()) {
        "compact" -> 0.85f
        "large" -> 1.25f
        "xlarge" -> 1.50f
        else -> 1.0f
    }
}

private val KARAOKE_KEYWORD_REGEX = Regex(
    "\\b(?:karaoke|pista\\s+karaoke|con\\s+letra|sing\\s*along|sing\\s+king|karafun|versi[oó]n\\s+karaoke|karaoke\\s+version|instrumental\\s+con\\s+letra|pista\\s+musical)\\b",
    RegexOption.IGNORE_CASE
)

private fun isTrackKaraokeCandidate(track: TvTrack?): Boolean {
    if (track == null) return false
    if (track.isKaraoke) return true
    val combined = "${track.title} ${track.artist}".trim()
    return combined.isNotEmpty() && KARAOKE_KEYWORD_REGEX.containsMatchIn(combined)
}

private fun resolveKaraokePresentation(
    track: TvTrack?,
    boothKaraokeMode: Boolean,
    overrideMode: String = "auto",
    videoEmbedFailed: Boolean = false
): String {
    if (overrideMode == "off") return "none"
    val canShowYoutubeVideo = track != null &&
        !track.source.equals("upload", ignoreCase = true) &&
        !track.youtubeVideoId.isNullOrBlank() &&
        !videoEmbedFailed
    if (overrideMode == "force_video") {
        return if (canShowYoutubeVideo) "video" else "lyrics"
    }
    if (overrideMode == "force_lyrics") return "lyrics"
    if (isTrackKaraokeCandidate(track)) {
        return if (canShowYoutubeVideo) "video" else "lyrics"
    }
    return if (boothKaraokeMode) "lyrics" else "none"
}

@Composable
fun TvScreen(
    feed: TvFeed,
    mode: TvScreenMode,
    serverUrl: String = "https://poneleplay.netlify.app",
    deviceId: String = "",
    showQueue: Boolean = true,
    showProposals: Boolean = true,
    themeName: String = "neon",
    scaleName: String = "normal",
    localIsMuted: Boolean = false,
    useLegacySupabaseWs: Boolean = true,
    syncStatus: SyncStatusState? = null,
    liveAnchor: SyncAnchorData? = null,
    karaokeOffsetSec: Float = 0f,
    karaokeOverrideMode: String = "auto",
    estimatedServerMs: (() -> Long)? = null,
    videoController: VideoPlayerController,
    onVideoEnded: () -> Unit,
    onDisplayConfig: (String) -> Unit = {},
    modifier: Modifier = Modifier
) {
    val qrBitmap = remember(feed.clientUrl) {
        QrGenerator.generate(feed.clientUrl, 320)
    }

    val theme = remember(themeName) { getTvDesignTheme(themeName) }
    val scaleFactor = remember(scaleName) { getTvScaleFactor(scaleName) }

    var currentTimeString by remember { mutableStateOf("") }
    LaunchedEffect(Unit) {
        val sdf = SimpleDateFormat("HH:mm", Locale.getDefault())
        while (true) {
            currentTimeString = sdf.format(Date())
            kotlinx.coroutines.delay(1000)
        }
    }

    // Effective mute and volume state: TV local mute or Cabina tvMuted takes precedence
    // (cabinaMuted only mutes the DJ booth, never the TV)
    val effectiveMuted = localIsMuted || feed.playback.tvMuted
    val audioActive = !effectiveMuted
    val syncBothMode = audioActive && !feed.playback.cabinaMuted
    val effectiveVolume = if (effectiveMuted) 0 else feed.playback.volume
    val audioRoutingLabel = when {
        effectiveMuted -> "🎧 SOLO CABINA"
        feed.playback.cabinaMuted -> "📺 AUDIO EN TV"
        else -> "🔊 CABINA + TV"
    }

    val currentTrack = feed.nowPlaying
    val currentSource = currentTrack?.source ?: "youtube"
    val currentStoragePath = currentTrack?.storagePath
    val currentVideoId = currentTrack?.youtubeVideoId ?: ""
    val currentTrackKey = currentTrack?.let {
        "${it.source}:${it.storagePath ?: it.youtubeVideoId ?: it.id}"
    } ?: ""
    val trackDurationSec = (currentTrack?.durationSeconds ?: 210).coerceAtLeast(1)

    var karaokeVideoEmbedFailed by remember(currentTrackKey) { mutableStateOf(false) }
    LaunchedEffect(karaokeOverrideMode) {
        if (karaokeOverrideMode == "force_video" || karaokeOverrideMode == "auto") {
            karaokeVideoEmbedFailed = false
        }
    }
    val karaokePresentation = remember(
        currentTrack,
        feed.playback.karaokeMode,
        karaokeOverrideMode,
        karaokeVideoEmbedFailed
    ) {
        resolveKaraokePresentation(
            track = currentTrack,
            boothKaraokeMode = feed.playback.karaokeMode,
            overrideMode = karaokeOverrideMode,
            videoEmbedFailed = karaokeVideoEmbedFailed
        )
    }
    val isKaraokeVideoFullscreen = karaokePresentation == "video"
    val showKaraokeLyrics = karaokePresentation == "lyrics"
    val latestKaraokeVideo by rememberUpdatedState(isKaraokeVideoFullscreen)
    val mediaSurfaceActive = audioActive || isKaraokeVideoFullscreen

    // Reactive Control: React to master control commands & seekSeq from DJ booth (Cabina)
    var lastExecutedSeq by remember { mutableStateOf(feed.playback.commandSeq) }
    LaunchedEffect(feed.playback.commandSeq, feed.playback.seekSeq) {
        val trackKey = currentStoragePath?.takeIf { it.isNotBlank() } ?: currentVideoId.takeIf { it.isNotBlank() }
        val isSameTrackAlreadyPlaying = !trackKey.isNullOrBlank() &&
            trackKey == videoController.currentVideoId &&
            videoController.currentPlayerState == 1
        val shouldSeek = SyncClockEstimator.shouldSeekOnAnchorUpdate(
            forceSeek = false,
            incomingSeekSeq = feed.playback.seekSeq,
            lastExecutedSeekSeq = videoController.lastExecutedSeekSeq,
            isSameTrackAlreadyPlaying = isSameTrackAlreadyPlaying
        )
        if (feed.playback.seekSeq > 0L) {
            videoController.lastExecutedSeekSeq = maxOf(videoController.lastExecutedSeekSeq, feed.playback.seekSeq)
        }
        if (shouldSeek) {
            lastExecutedSeq = feed.playback.commandSeq
            if (mediaSurfaceActive) {
                videoController.seekTo(feed.playback.positionSeconds.coerceAtLeast(0f))
            }
            return@LaunchedEffect
        }
        if (feed.playback.commandSeq > lastExecutedSeq) {
            lastExecutedSeq = feed.playback.commandSeq
            // "skip" from server/anchor is state telemetry whose resolved track arrives via
            // feed.nowPlaying / anchor.track / sync:go; TV must never re-trigger onVideoEnded().
            when (SyncClockEstimator.resolveRemoteCommandAction(feed.playback.lastCommand)) {
                "pause" -> videoController.pause()
                "resume" -> if (mediaSurfaceActive) videoController.play()
                "toggle_pause" -> if (mediaSurfaceActive) videoController.togglePlayPause()
                "seek" -> {
                    if (mediaSurfaceActive) {
                        videoController.seekTo(feed.playback.positionSeconds.coerceAtLeast(0f))
                    }
                }
                "set_volume" -> {
                    if (audioActive) {
                        videoController.setVolume(feed.playback.volume)
                        videoController.unMute()
                    }
                }
                "set_tv_mute" -> {
                    if (effectiveMuted) {
                        videoController.mute()
                    } else {
                        videoController.unMute()
                    }
                }
                "mute" -> {
                    if (feed.playback.tvMuted) videoController.mute()
                }
                "unmute" -> {
                    if (audioActive) videoController.unMute()
                }
                "play_now" -> if (mediaSurfaceActive) videoController.play()
            }
        }
    }

    LaunchedEffect(effectiveMuted, effectiveVolume) {
        if (effectiveMuted) {
            videoController.mute()
        } else {
            videoController.unMute()
            videoController.setVolume(effectiveVolume)
        }
    }

    // Compute live initial position ONLY when track changes (never on feed queue/proposal updates)
    val computedInitialSec = remember(currentTrackKey) {
        val anchor = liveAnchor
        val matchesAnchor = anchor?.track != null && (
            (!currentStoragePath.isNullOrBlank() && anchor.track.storagePath == currentStoragePath) ||
            (currentVideoId.isNotBlank() && anchor.track.youtubeVideoId == currentVideoId)
        )
        if (anchor != null && estimatedServerMs != null && matchesAnchor) {
            SyncClockEstimator.computeExpectedPositionSec(anchor, estimatedServerMs()).toFloat()
        } else {
            feed.playback.positionSeconds.coerceAtLeast(0f)
        }
    }

    // Continuous clock-locked progress ticker (250ms) — drives TV progress bar in CABINA_ONLY, TV_ONLY, and BOTH!
    val latestAnchor by rememberUpdatedState(liveAnchor)
    val latestFeed by rememberUpdatedState(feed)
    val latestEstimatedServerMs by rememberUpdatedState(estimatedServerMs)
    val latestAudioActive by rememberUpdatedState(audioActive)
    val latestSyncBothMode by rememberUpdatedState(syncBothMode)

    var elapsedSec by remember(currentTrackKey) { mutableStateOf(computedInitialSec.toInt().coerceAtLeast(0)) }
    LaunchedEffect(currentTrackKey, feed.playback.isPaused) {
        var fallbackFloat = computedInitialSec.toDouble().coerceAtLeast(0.0)
        while (isActive) {
            val anchor = latestAnchor
            val estClock = latestEstimatedServerMs
            val curFeed = latestFeed
            val computedSec = when {
                anchor?.track != null && estClock != null -> {
                    SyncClockEstimator.computeExpectedPositionSec(anchor, estClock())
                }
                curFeed.playback.anchorTimestampMs > 0L -> {
                    if (curFeed.playback.isPaused) {
                        curFeed.playback.positionSeconds.toDouble().coerceAtLeast(0.0)
                    } else {
                        val delta = ((System.currentTimeMillis() - curFeed.playback.anchorTimestampMs) / 1000.0).coerceAtLeast(0.0)
                        (curFeed.playback.positionSeconds.toDouble() + delta).coerceAtLeast(0.0)
                    }
                }
                else -> {
                    if (!curFeed.playback.isPaused) {
                        fallbackFloat += 0.25
                    }
                    fallbackFloat
                }
            }
            fallbackFloat = computedSec
            val clamped = computedSec.toInt().coerceIn(0, (curFeed.nowPlaying?.durationSeconds ?: 210).coerceAtLeast(1))
            if (clamped != elapsedSec) {
                elapsedSec = clamped
            }
            delay(250L)
        }
    }

    // Continuous clock-locked drift guard — runs ONLY when TV audio is active (TV_ONLY or BOTH)
    var lastDriftCorrectionElapsedAt by remember { mutableStateOf(0L) }
    var lastDriftTrackStartElapsedAt by remember(currentTrackKey) { mutableStateOf(SystemClock.elapsedRealtime()) }
    var adaptiveSeekLeadSec by remember { mutableStateOf(0.20) }
    var pendingVerifyAtElapsedMs by remember(currentTrackKey) { mutableStateOf<Long?>(null) }
    var pendingVerifyBaselineLead by remember(currentTrackKey) { mutableStateOf(0.20) }
    var firstFrameTick by remember(currentTrackKey) { mutableStateOf(0) }

    DisposableEffect(videoController, currentTrackKey) {
        val cb: (String, Float) -> Unit = { playingId, _ ->
            if (playingId == currentVideoId || playingId == currentStoragePath || playingId == currentTrack?.id) {
                firstFrameTick += 1
            }
        }
        videoController.onFirstFramePlayingCallback = cb
        onDispose {
            if (videoController.onFirstFramePlayingCallback == cb) {
                videoController.onFirstFramePlayingCallback = null
            }
        }
    }

    LaunchedEffect(currentTrackKey, audioActive, isKaraokeVideoFullscreen, feed.playback.isPaused, syncStatus?.connected, firstFrameTick) {
        if ((!audioActive && !isKaraokeVideoFullscreen) || syncStatus?.connected != true) return@LaunchedEffect

        var skipInitialDelay = firstFrameTick > 0
        while (isActive) {
            if (!latestAudioActive && !latestKaraokeVideo) {
                delay(400L)
                continue
            }
            val anchor = latestAnchor
            val estClock = latestEstimatedServerMs
            val nowElapsed = SystemClock.elapsedRealtime()
            val expectedQuick = if (anchor != null && estClock != null) {
                SyncClockEstimator.computeExpectedPositionSec(anchor, estClock())
            } else {
                0.0
            }
            val earlyTick = expectedQuick < 10.0 || (nowElapsed - lastDriftTrackStartElapsedAt < 10_000L)
            if (skipInitialDelay) {
                skipInitialDelay = false
            } else {
                delay(if (earlyTick) 200L else 350L)
            }

            val curAnchor = latestAnchor ?: continue
            val curEstClock = latestEstimatedServerMs ?: continue
            val curFeed = latestFeed
            val curTrack = curFeed.nowPlaying ?: continue
            val isUpload = curTrack.source.equals("upload", ignoreCase = true) || !curTrack.storagePath.isNullOrBlank()
            val barrierKey = if (isUpload) (curTrack.storagePath ?: curTrack.id) else (curTrack.youtubeVideoId ?: "")
            if (videoController.activeBarrierVideoId != null && videoController.activeBarrierVideoId == barrierKey) continue
            if (curAnchor.isPaused || curFeed.playback.isPaused) {
                pendingVerifyAtElapsedMs = null
                videoController.setPlaybackRate(1.0f)
                continue
            }
            val anchorMatches = if (isUpload) {
                !curTrack.storagePath.isNullOrBlank() && curAnchor.track?.storagePath == curTrack.storagePath
            } else {
                !curTrack.youtubeVideoId.isNullOrBlank() && curAnchor.track?.youtubeVideoId == curTrack.youtubeVideoId
            }
            if (!anchorMatches) continue
            // Buffering suppression: never seek while buffering (state 3) or not playing (state != 1)
            if (videoController.currentPlayerState != 1) {
                pendingVerifyAtElapsedMs = null
                videoController.setPlaybackRate(1.0f)
                continue
            }

            val checkElapsedNow = SystemClock.elapsedRealtime()
            val expectedSec = SyncClockEstimator.computeExpectedPositionSec(curAnchor, curEstClock())
            val durationLimit = curTrack.durationSeconds.takeIf { it > 0 }?.toDouble()
            if (durationLimit != null && expectedSec > durationLimit - 1.5) continue

            val currentPos = videoController.getLivePositionSec()
            val driftSec = currentPos - expectedSec
            val isEarlyWindow = expectedSec < 10.0 || (checkElapsedNow - lastDriftTrackStartElapsedAt < 10_000L)

            val isMutedKaraokeVideo = !latestAudioActive && latestKaraokeVideo
            if (isMutedKaraokeVideo) {
                // CABINA_ONLY + Fullscreen Karaoke Video: keep muted video tightly aligned to Cabina clock
                videoController.setPlaybackRate(1.0f)
                if (abs(driftSec) > 0.35 && abs(driftSec) < 25.0 && checkElapsedNow - lastDriftCorrectionElapsedAt > 1200L) {
                    lastDriftCorrectionElapsedAt = checkElapsedNow
                    videoController.seekTo((expectedSec + 0.12).toFloat())
                }
                continue
            }

            if (!latestSyncBothMode) {
                // TV_ONLY: keep natural 1.0x playback without periodic drift-seeks that cut audio on buffer jitter
                videoController.setPlaybackRate(1.0f)
                continue
            }

            if (isUpload) {
                // BOTH mode + uploaded MP3: smooth continuous elastic playbackRate (0.95..1.05) on MediaPlayer
                val elasticRate = SyncClockEstimator.computeUploadElasticRate(driftSec, isEarlyWindow)
                if (elasticRate != null) {
                    videoController.setPlaybackRate(elasticRate.toFloat())
                } else {
                    videoController.setPlaybackRate(1.0f)
                    val cooldownMs = if (isEarlyWindow) 900L else 1800L
                    if (checkElapsedNow - lastDriftCorrectionElapsedAt >= cooldownMs && abs(driftSec) < 25.0) {
                        lastDriftCorrectionElapsedAt = checkElapsedNow
                        videoController.seekTo(expectedSec.toFloat())
                    }
                }
                continue
            }

            // BOTH mode + hidden YouTube audio: adaptive seek lead + verification
            val verifyAt = pendingVerifyAtElapsedMs
            if (verifyAt != null && checkElapsedNow >= verifyAt) {
                val postSeekDriftSec = expectedSec - currentPos
                adaptiveSeekLeadSec = SyncClockEstimator.updateAdaptiveSeekLeadSec(
                    prevLeadSec = pendingVerifyBaselineLead,
                    postSeekDriftSec = postSeekDriftSec
                )
                pendingVerifyAtElapsedMs = null
            }

            val cooldownMs = if (isEarlyWindow) 950L else 1800L
            if (checkElapsedNow - lastDriftCorrectionElapsedAt < cooldownMs) continue

            if (
                SyncClockEstimator.shouldCorrectDrift(
                    currentVideoSec = currentPos,
                    expectedSec = expectedSec,
                    isPaused = false,
                    isEarlyWindow = isEarlyWindow
                ) && abs(driftSec) < 25.0
            ) {
                lastDriftCorrectionElapsedAt = checkElapsedNow
                val leadSec = if (expectedSec > 0.25) adaptiveSeekLeadSec else 0.0
                videoController.seekTo((expectedSec + leadSec).toFloat())
                if (expectedSec > 0.25) {
                    pendingVerifyAtElapsedMs = checkElapsedNow + 780L
                    pendingVerifyBaselineLead = adaptiveSeekLeadSec
                } else {
                    pendingVerifyAtElapsedMs = null
                }
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color(0xFF070A13))
    ) {
        // 1. Single Media Engine (hidden 0%-video for normal music; promoted fullscreen ONLY for YouTube Karaoke)
        NativeVideoPlayer(
            videoId = currentVideoId,
            source = currentSource,
            storagePath = currentStoragePath,
            serverUrl = serverUrl,
            audioActive = audioActive,
            videoVisible = isKaraokeVideoFullscreen,
            venueSlug = feed.venue.slug,
            deviceId = deviceId,
            isPaused = feed.playback.isPaused,
            volume = effectiveVolume,
            isMuted = effectiveMuted,
            initialPositionSeconds = computedInitialSec,
            useLegacySupabaseWs = useLegacySupabaseWs,
            controller = videoController,
            onEnded = onVideoEnded,
            onDisplayConfig = onDisplayConfig,
            onEmbedError = { karaokeVideoEmbedFailed = true }
        )

        // 2. Fullscreen Karaoke Video Minimal Overlay OR Pure Music UI Views (Zero Video: SALON | PORTADA)
        if (isKaraokeVideoFullscreen) {
            TvModeKaraokeVideoOverlay(
                feed = feed,
                qrBitmap = qrBitmap,
                currentTimeString = currentTimeString,
                audioRoutingLabel = audioRoutingLabel
            )
        } else when (mode) {
            TvScreenMode.PORTADA -> {
                TvModePortadaOverlays(
                    feed = feed,
                    qrBitmap = qrBitmap,
                    currentTimeString = currentTimeString,
                    elapsedSec = elapsedSec,
                    durationSec = trackDurationSec,
                    audioRoutingLabel = audioRoutingLabel,
                    showKaraokeLyrics = showKaraokeLyrics,
                    karaokeOffsetSec = karaokeOffsetSec,
                    showQueue = showQueue,
                    showProposals = showProposals,
                    theme = theme,
                    scaleFactor = scaleFactor,
                    syncStatus = syncStatus,
                    serverUrl = serverUrl
                )
            }
            TvScreenMode.SALON -> {
                TvModeSalonOverlays(
                    feed = feed,
                    qrBitmap = qrBitmap,
                    currentTimeString = currentTimeString,
                    elapsedSec = elapsedSec,
                    durationSec = trackDurationSec,
                    audioRoutingLabel = audioRoutingLabel,
                    showKaraokeLyrics = showKaraokeLyrics,
                    karaokeOffsetSec = karaokeOffsetSec,
                    theme = theme,
                    scaleFactor = scaleFactor,
                    syncStatus = syncStatus,
                    serverUrl = serverUrl
                )
            }
        }

        // 3. Horizontal Marquee across the middle of the screen (Left to Right) for Dedications
        val liveDed = feed.liveDedication
        val dedicationText = liveDed?.message ?: feed.nowPlaying?.dedication
        val dedicationGuest = liveDed?.guestName ?: feed.nowPlaying?.guestName
        val dedicationStyle = liveDed?.style ?: "neon"
        val dedicationRepeats = liveDed?.repeats ?: 2
        val dedicationKey = "${liveDed?.timestamp ?: feed.nowPlaying?.id ?: "ded"}-$dedicationText"

        if (!dedicationText.isNullOrBlank()) {
            key(dedicationKey) {
                DedicationHorizontalMarquee(
                    dedication = dedicationText,
                    guestName = dedicationGuest,
                    style = dedicationStyle,
                    repeats = dedicationRepeats,
                    modifier = Modifier.align(Alignment.Center)
                )
            }
        }

        // 4. Vote-to-Skip Live Indicator Badge
        val skipVote = feed.activeSkipVote
        if (skipVote != null && skipVote.votes > 0) {
            TvSkipVoteBadge(
                skipVote = skipVote,
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 18.dp)
            )
        }

        // 5. Live 1vs1 Duel Overlay
        val activeDuel = feed.activeDuel
        if (activeDuel != null) {
            TvDuelOverlay(
                duel = activeDuel,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 36.dp, vertical = 28.dp)
            )
        }

        // 6. Live Roulette Overlay
        val activeRoulette = feed.activeRoulette
        if (activeRoulette != null) {
            TvRouletteOverlay(
                roulette = activeRoulette,
                modifier = Modifier.fillMaxSize()
            )
        }
    }
}

/**
 * FULLSCREEN KARAOKE VIDEO OVERLAY: Discreet top-left badge + bottom-right corner QR so lyrics stay 100% unobstructed.
 */
@Composable
private fun TvModeKaraokeVideoOverlay(
    feed: TvFeed,
    qrBitmap: Bitmap?,
    currentTimeString: String,
    audioRoutingLabel: String
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 24.dp, vertical = 20.dp)
    ) {
        Row(
            modifier = Modifier
                .align(Alignment.TopStart)
                .background(Color(0xB3070A13), RoundedCornerShape(24.dp))
                .border(1.dp, Color(0x99EC4899), RoundedCornerShape(24.dp))
                .padding(horizontal = 14.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                text = "🎤 KARAOKE",
                color = Color(0xFFF472B6),
                fontSize = 11.sp,
                fontWeight = FontWeight.Black,
                fontFamily = FontFamily.Monospace
            )
            Text(
                text = "•",
                color = Color(0xFF64748B),
                fontSize = 11.sp
            )
            Text(
                text = feed.nowPlaying?.title ?: "",
                color = Color.White,
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 360.dp)
            )
            Text(
                text = "• $audioRoutingLabel",
                color = Color(0xFF67E8F9),
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace
            )
        }

        if (qrBitmap != null) {
            Row(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .background(Color(0xB3070A13), RoundedCornerShape(16.dp))
                    .border(1.dp, Color(0x55FFFFFF), RoundedCornerShape(16.dp))
                    .padding(8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Box(
                    modifier = Modifier
                        .size(72.dp)
                        .background(Color.White, RoundedCornerShape(10.dp))
                        .padding(4.dp)
                ) {
                    Image(
                        bitmap = qrBitmap.asImageBitmap(),
                        contentDescription = "QR Mesas",
                        modifier = Modifier.fillMaxSize()
                    )
                }
                Column(
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                    modifier = Modifier.padding(end = 6.dp)
                ) {
                    Text(
                        text = "PEDÍ TU TEMA",
                        color = Color(0xFF67E8F9),
                        fontSize = 9.5.sp,
                        fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = currentTimeString,
                        color = Color.White,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }
    }
}

/**
 * MODE PORTADA: Musical showcase with Album Art + Progress + floating Queue & Proposals + QR (zero video).
 */
@Composable
private fun TvModePortadaOverlays(
    feed: TvFeed,
    qrBitmap: Bitmap?,
    currentTimeString: String,
    elapsedSec: Int,
    durationSec: Int,
    audioRoutingLabel: String,
    showKaraokeLyrics: Boolean = false,
    karaokeOffsetSec: Float = 0f,
    showQueue: Boolean = true,
    showProposals: Boolean = true,
    theme: TvDesignTheme = getTvDesignTheme("neon"),
    scaleFactor: Float = 1.0f,
    syncStatus: SyncStatusState? = null,
    serverUrl: String = "https://poneleplay.netlify.app"
) {
    val thumbUrl = feed.nowPlaying?.thumbnailUrl
        ?: feed.nowPlaying?.youtubeVideoId?.takeIf { it.isNotBlank() && !it.startsWith("http") }?.let {
            "https://img.youtube.com/vi/$it/hqdefault.jpg"
        }
    val progressFrac = (elapsedSec.toFloat() / durationSec.coerceAtLeast(1).toFloat()).coerceIn(0f, 1f)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(
                    colors = listOf(Color(0xFF0A1022), Color(0xFF060912), Color(0xFF0B1124))
                )
            )
            .padding(horizontal = 36.dp, vertical = 26.dp)
    ) {
        // Top Header: Venue + Audio Routing + Sync + Clock
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .align(Alignment.TopCenter),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "PONELEPLAY",
                    color = Color.White,
                    fontSize = (18f * scaleFactor).sp,
                    fontWeight = FontWeight.Black,
                    letterSpacing = 1.2.sp
                )
                Text(
                    text = "• ${feed.venue.name.uppercase()}",
                    color = theme.secondaryColor,
                    fontSize = (13f * scaleFactor).sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace
                )
            }

            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    modifier = Modifier
                        .background(theme.badgeBackground, RoundedCornerShape(18.dp))
                        .border(1.dp, theme.primaryColor.copy(alpha = 0.5f), RoundedCornerShape(18.dp))
                        .padding(horizontal = 12.dp, vertical = 4.dp)
                ) {
                    Text(
                        text = audioRoutingLabel,
                        color = theme.primaryColor,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.ExtraBold,
                        fontFamily = FontFamily.Monospace
                    )
                }
                if (syncStatus?.connected == true) {
                    val rttText = syncStatus.rttMs?.let { " ${it}ms" } ?: ""
                    val syncLabel = if (syncStatus.transport == SyncTransportMode.LAN) "⚡ LAN$rttText" else "☁ Sync$rttText"
                    Text(
                        text = syncLabel,
                        color = if (syncStatus.transport == SyncTransportMode.LAN) Color(0xFF22D3EE) else Color(0xFF818CF8),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                }
                Text(
                    text = currentTimeString,
                    color = Color.White,
                    fontSize = (17f * scaleFactor).sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace
                )
            }
        }

        // Center Area: Floating Left Queue + Center Cover/Progress + Floating Right Proposals
        Row(
            modifier = Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(top = 42.dp, bottom = 76.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            // Left Floating Queue List
            if (showQueue && feed.queue.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .width((240 * scaleFactor).dp)
                        .background(Color(0x990D1222), RoundedCornerShape(16.dp))
                        .border(1.dp, theme.cardBorder, RoundedCornerShape(16.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "📋 COLA EN VIVO",
                            color = theme.primaryColor,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.ExtraBold,
                            fontFamily = FontFamily.Monospace
                        )
                        Text(
                            text = "${feed.queue.size}",
                            color = theme.secondaryColor,
                            fontSize = 10.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                    feed.queue.take(6).forEachIndexed { idx, item ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(Color(0x66141A30), RoundedCornerShape(8.dp))
                                .padding(horizontal = 8.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = "#${idx + 1}",
                                color = theme.primaryColor,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Black,
                                fontFamily = FontFamily.Monospace,
                                modifier = Modifier.width(24.dp)
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = item.title,
                                    color = Color.White,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = if (!item.guestName.isNullOrBlank()) "${item.artist} • 🎉 ${item.guestName}" else item.artist,
                                    color = if (!item.guestName.isNullOrBlank()) Color(0xFFF472B6) else Color(0xFF94A3B8),
                                    fontSize = 9.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }
            }

            // Center Showcase: Karaoke Lyrics Stage when in lyrics mode, otherwise Album Art
            Column(
                modifier = Modifier.weight(1f),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (showKaraokeLyrics && feed.nowPlaying != null) {
                    Text(
                        text = feed.nowPlaying.title,
                        color = Color.White,
                        fontSize = (20f * scaleFactor).sp,
                        fontWeight = FontWeight.Black,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center
                    )
                    Text(
                        text = feed.nowPlaying.artist,
                        color = Color(0xFFCBD5E1),
                        fontSize = (13.5f * scaleFactor).sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    KaraokeLyricsPanel(
                        title = feed.nowPlaying.title,
                        artist = feed.nowPlaying.artist,
                        videoId = feed.nowPlaying.youtubeVideoId,
                        durationSec = durationSec,
                        elapsedSec = elapsedSec,
                        offsetSec = karaokeOffsetSec,
                        isPaused = feed.playback.isPaused,
                        compact = false,
                        serverUrl = serverUrl,
                        modifier = Modifier.fillMaxWidth(0.96f)
                    )
                } else {
                    Box(
                        modifier = Modifier
                            .size((195 * scaleFactor).dp)
                            .clip(RoundedCornerShape(22.dp))
                            .background(theme.cardBackground)
                            .border(2.dp, theme.primaryColor.copy(alpha = 0.55f), RoundedCornerShape(22.dp)),
                        contentAlignment = Alignment.Center
                    ) {
                        if (!thumbUrl.isNullOrBlank()) {
                            AsyncThumbnail(
                                url = thumbUrl,
                                modifier = Modifier.fillMaxSize(),
                                contentScale = ContentScale.Crop
                            )
                        } else {
                            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Text(text = "🎵", fontSize = 48.sp)
                                Spacer(modifier = Modifier.height(6.dp))
                                Text(
                                    text = if (feed.playback.isPaused) "EN PAUSA" else "EN VIVO",
                                    color = theme.primaryColor,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Black,
                                    fontFamily = FontFamily.Monospace
                                )
                            }
                        }
                    }

                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            text = if (feed.playback.isPaused) "⏸ PAUSADO" else if (feed.venue.venueType == "party") "🎉 SONANDO EN VIVO • FIESTA" else "▶ SONANDO EN VIVO",
                            color = theme.primaryColor,
                            fontSize = (11.5f * scaleFactor).sp,
                            fontWeight = FontWeight.ExtraBold,
                            fontFamily = FontFamily.Monospace
                        )
                    }

                    Text(
                        text = feed.nowPlaying?.title ?: "Esperando canciones...",
                        color = Color.White,
                        fontSize = (24f * scaleFactor).sp,
                        fontWeight = FontWeight.Black,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        lineHeight = (29f * scaleFactor).sp
                    )

                    Text(
                        text = feed.nowPlaying?.artist ?: feed.venue.name,
                        color = Color(0xFFCBD5E1),
                        fontSize = (16f * scaleFactor).sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )

                    val dedMsg = feed.liveDedication?.message ?: feed.nowPlaying?.dedication
                    val dedGuest = feed.liveDedication?.guestName ?: feed.nowPlaying?.guestName
                    if (!dedGuest.isNullOrBlank() || !dedMsg.isNullOrBlank()) {
                        Box(
                            modifier = Modifier
                                .background(Color(0x66831843), RoundedCornerShape(12.dp))
                                .border(1.dp, Color(0xFFEC4899), RoundedCornerShape(12.dp))
                                .padding(horizontal = 14.dp, vertical = 6.dp)
                        ) {
                            Text(
                                text = buildString {
                                    if (!dedGuest.isNullOrBlank()) append("🎉 $dedGuest")
                                    if (!dedGuest.isNullOrBlank() && !dedMsg.isNullOrBlank()) append(" • ")
                                    if (!dedMsg.isNullOrBlank()) append("“$dedMsg”")
                                },
                                color = Color(0xFFFDF2F8),
                                fontSize = (12f * scaleFactor).sp,
                                fontWeight = FontWeight.Bold,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }

                LinearProgressIndicator(
                    progress = { progressFrac },
                    modifier = Modifier
                        .fillMaxWidth(0.92f)
                        .height(7.dp)
                        .clip(RoundedCornerShape(4.dp)),
                    color = theme.primaryColor,
                    trackColor = Color(0xFF1E293B)
                )

                Row(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = formatDurationMmSs(elapsedSec),
                        color = theme.primaryColor,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = formatDurationMmSs(durationSec),
                        color = Color(0xFF94A3B8),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }

            // Right Floating Proposals List
            if (showProposals && feed.proposals.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .width((240 * scaleFactor).dp)
                        .background(Color(0x990D1222), RoundedCornerShape(16.dp))
                        .border(1.dp, theme.cardBorder, RoundedCornerShape(16.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "🔥 EN VOTACIÓN",
                            color = theme.accentColor,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.ExtraBold,
                            fontFamily = FontFamily.Monospace
                        )
                        Text(
                            text = "Pedí con QR",
                            color = theme.secondaryColor,
                            fontSize = 9.5.sp
                        )
                    }
                    feed.proposals.take(6).forEach { prop ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(Color(0x66141A30), RoundedCornerShape(8.dp))
                                .padding(horizontal = 8.dp, vertical = 5.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = prop.title,
                                    color = Color.White,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = if (!prop.guestName.isNullOrBlank()) "🎉 ${prop.guestName}" else prop.artist,
                                    color = if (!prop.guestName.isNullOrBlank()) Color(0xFFF472B6) else Color(0xFF94A3B8),
                                    fontSize = 9.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "${prop.voteCount}/${prop.neededVotes}v",
                                color = theme.accentColor,
                                fontSize = 10.5.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace
                            )
                        }
                    }
                }
            }
        }

        // Bottom Right QR Card
        if (qrBitmap != null) {
            Row(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .background(theme.cardBackground.copy(alpha = 0.92f), RoundedCornerShape(16.dp))
                    .border(1.5.dp, theme.qrCardBorder, RoundedCornerShape(16.dp))
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = "¡PEDÍ TU MÚSICA!",
                        color = theme.primaryColor,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = "Escaneá desde tu mesa",
                        color = Color(0xFFCBD5E1),
                        fontSize = 10.5.sp
                    )
                }
                Image(
                    bitmap = qrBitmap.asImageBitmap(),
                    contentDescription = "QR Mesas",
                    modifier = Modifier
                        .size(72.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(Color.White)
                        .padding(3.dp)
                )
            }
        }
    }
}

/**
 * MODE SALON (Default): 3-column audio-only dashboard (Hero Album Card + Clock Progress + Live Queue + Big QR & Proposals).
 */
@Composable
private fun TvModeSalonOverlays(
    feed: TvFeed,
    qrBitmap: Bitmap?,
    currentTimeString: String,
    elapsedSec: Int,
    durationSec: Int,
    audioRoutingLabel: String,
    showKaraokeLyrics: Boolean = false,
    karaokeOffsetSec: Float = 0f,
    theme: TvDesignTheme = getTvDesignTheme("neon"),
    scaleFactor: Float = 1.0f,
    syncStatus: SyncStatusState? = null,
    serverUrl: String = "https://poneleplay.netlify.app"
) {
    val thumbUrl = feed.nowPlaying?.thumbnailUrl
        ?: feed.nowPlaying?.youtubeVideoId?.takeIf { it.isNotBlank() && !it.startsWith("http") }?.let {
            "https://img.youtube.com/vi/$it/hqdefault.jpg"
        }
    val progressFrac = (elapsedSec.toFloat() / durationSec.coerceAtLeast(1).toFloat()).coerceIn(0f, 1f)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF070A13))
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 28.dp, vertical = 18.dp)
        ) {
            // ================= TOP HEADER BAR =================
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = "PONELEPLAY",
                        color = Color.White,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Black,
                        letterSpacing = 1.sp
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = "• ${feed.venue.name.uppercase()}",
                        color = theme.secondaryColor,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                }

                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    // Audio Routing Badge
                    Box(
                        modifier = Modifier
                            .background(Color(0xFF141A2E), RoundedCornerShape(20.dp))
                            .border(1.dp, theme.secondaryColor.copy(alpha = 0.5f), RoundedCornerShape(20.dp))
                            .padding(horizontal = 10.dp, vertical = 3.5.dp)
                    ) {
                        Text(
                            text = audioRoutingLabel,
                            color = Color.White,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            fontFamily = FontFamily.Monospace
                        )
                    }

                    // Live Sync Pill
                    if (syncStatus?.connected == true) {
                        val rttText = syncStatus.rttMs?.let { " ${it}ms" } ?: ""
                        val syncLabel = if (syncStatus.transport == SyncTransportMode.LAN) "⚡ LAN$rttText" else "☁ Sync$rttText"
                        Text(
                            text = syncLabel,
                            color = if (syncStatus.transport == SyncTransportMode.LAN) Color(0xFF22D3EE) else Color(0xFF818CF8),
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            fontFamily = FontFamily.Monospace
                        )
                    }

                    // Live Session Pill
                    Box(
                        modifier = Modifier
                            .background(theme.badgeBackground, RoundedCornerShape(20.dp))
                            .border(1.dp, theme.primaryColor.copy(alpha = 0.5f), RoundedCornerShape(20.dp))
                            .padding(horizontal = 10.dp, vertical = 3.5.dp)
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .background(theme.primaryColor, CircleShape)
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = if (feed.isOpen) {
                                    if (feed.venue.venueType == "party") "🎉 FIESTA EN VIVO" else "NOCHE ABIERTA"
                                } else {
                                    "CERRADO"
                                },
                                color = theme.primaryColor,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace
                            )
                        }
                    }

                    Text(
                        text = currentTimeString,
                        color = Color.White,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }

            Spacer(modifier = Modifier.height(14.dp))

            // ================= 3-COLUMN CENTRAL AREA =================
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                horizontalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                // ----- COLUMN 1: NOW PLAYING HERO CARD (36%) -----
                Box(
                    modifier = Modifier
                        .weight(0.36f)
                        .fillMaxHeight()
                        .background(theme.cardBackground, RoundedCornerShape(16.dp))
                        .border(1.5.dp, theme.cardBorder, RoundedCornerShape(16.dp))
                        .padding(16.dp)
                ) {
                    Column(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.SpaceBetween
                    ) {
                        Column {
                            // Badge
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = if (feed.playback.isPaused) "⏸ PAUSADO" else "🎵 EN AIRE • AHORA SUENA",
                                    color = theme.primaryColor,
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.ExtraBold,
                                    fontFamily = FontFamily.Monospace
                                )

                                if (feed.nowPlaying?.isKaraoke == true || feed.playback.karaokeMode) {
                                    Text(
                                        text = "🎤 KARAOKE",
                                        color = Color(0xFFF43F5E),
                                        fontSize = 9.5.sp,
                                        fontWeight = FontWeight.Bold,
                                        fontFamily = FontFamily.Monospace
                                    )
                                }
                            }

                            Spacer(modifier = Modifier.height(12.dp))

                            // Album Art / Live Music Visual Card (or Synchronized Karaoke Lyrics when in lyrics mode)
                            if (showKaraokeLyrics && feed.nowPlaying != null) {
                                KaraokeLyricsPanel(
                                    title = feed.nowPlaying.title,
                                    artist = feed.nowPlaying.artist,
                                    videoId = feed.nowPlaying.youtubeVideoId,
                                    durationSec = durationSec,
                                    elapsedSec = elapsedSec,
                                    offsetSec = karaokeOffsetSec,
                                    isPaused = feed.playback.isPaused,
                                    compact = true,
                                    serverUrl = serverUrl,
                                    modifier = Modifier.fillMaxWidth().height(175.dp)
                                )
                            } else Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(175.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(Color(0xFF0F1424))
                                    .border(1.dp, theme.cardBorder, RoundedCornerShape(12.dp)),
                                contentAlignment = Alignment.Center
                            ) {
                                if (!thumbUrl.isNullOrBlank()) {
                                    AsyncThumbnail(
                                        url = thumbUrl,
                                        modifier = Modifier.fillMaxSize(),
                                        contentScale = ContentScale.Crop
                                    )
                                    Box(
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .background(
                                                Brush.verticalGradient(
                                                    colors = listOf(Color.Transparent, Color(0xCC070A13))
                                                )
                                            )
                                    )
                                    Row(
                                        modifier = Modifier
                                            .align(Alignment.BottomStart)
                                            .padding(10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(7.dp)
                                                .background(theme.primaryColor, CircleShape)
                                        )
                                        Text(
                                            text = if (feed.nowPlaying?.source == "upload") "MP3 LOCAL • MÚSICA EN VIVO" else "MÚSICA EN VIVO",
                                            color = theme.primaryColor,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.ExtraBold,
                                            fontFamily = FontFamily.Monospace
                                        )
                                    }
                                } else {
                                    Column(
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.Center
                                    ) {
                                        Row(
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                            verticalAlignment = Alignment.Bottom,
                                            modifier = Modifier.height(42.dp)
                                        ) {
                                            val bars = listOf(28.dp, 16.dp, 36.dp, 22.dp, 40.dp, 18.dp, 32.dp, 14.dp)
                                            bars.forEach { h ->
                                                Box(
                                                    modifier = Modifier
                                                        .width(5.dp)
                                                        .height(h)
                                                        .background(theme.primaryColor, RoundedCornerShape(2.dp))
                                                )
                                            }
                                        }
                                        Spacer(modifier = Modifier.height(12.dp))
                                        Text(
                                            text = "MÚSICA EN VIVO • SOLO AUDIO",
                                            color = theme.primaryColor,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.Bold,
                                            fontFamily = FontFamily.Monospace,
                                            letterSpacing = 1.sp
                                        )
                                    }
                                }
                            }

                            Spacer(modifier = Modifier.height(12.dp))

                            Text(
                                text = feed.nowPlaying?.title ?: "Esperando temas...",
                                color = Color.White,
                                fontSize = (17f * scaleFactor).sp,
                                fontWeight = FontWeight.Bold,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                lineHeight = (22f * scaleFactor).sp
                            )
                            Spacer(modifier = Modifier.height(4.dp))
                            Text(
                                text = feed.nowPlaying?.artist ?: "PonelePlay",
                                color = Color(0xFF94A3B8),
                                fontSize = (13f * scaleFactor).sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )

                            Spacer(modifier = Modifier.height(10.dp))

                            // Live Clock-Driven Progress Bar
                            LinearProgressIndicator(
                                progress = { progressFrac },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(5.dp)
                                    .clip(RoundedCornerShape(3.dp)),
                                color = theme.primaryColor,
                                trackColor = Color(0xFF1E293B)
                            )
                            Spacer(modifier = Modifier.height(4.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    text = formatDurationMmSs(elapsedSec),
                                    color = theme.primaryColor,
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.Bold,
                                    fontFamily = FontFamily.Monospace
                                )
                                Text(
                                    text = formatDurationMmSs(durationSec),
                                    color = Color(0xFF94A3B8),
                                    fontSize = 10.5.sp,
                                    fontFamily = FontFamily.Monospace
                                )
                            }

                            val playlistDedication = feed.liveDedication?.message ?: feed.nowPlaying?.dedication
                            val playlistGuest = feed.liveDedication?.guestName ?: feed.nowPlaying?.guestName

                            if (!playlistGuest.isNullOrBlank() || !playlistDedication.isNullOrBlank()) {
                                Spacer(modifier = Modifier.height(8.dp))
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .background(Color(0x55831843), RoundedCornerShape(10.dp))
                                        .border(1.dp, Color(0xFFEC4899), RoundedCornerShape(10.dp))
                                        .padding(horizontal = 10.dp, vertical = 7.dp)
                                ) {
                                    if (!playlistGuest.isNullOrBlank()) {
                                        Text(
                                            text = "🎉 Pedido por $playlistGuest",
                                            color = Color(0xFFF472B6),
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.ExtraBold,
                                            fontFamily = FontFamily.Monospace
                                        )
                                    }
                                    if (!playlistDedication.isNullOrBlank()) {
                                        Spacer(modifier = Modifier.height(2.dp))
                                        Text(
                                            text = "💬 \"$playlistDedication\"",
                                            color = Color(0xFFFDF2F8),
                                            fontSize = 11.5.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                            }
                        }

                        // Bottom: Live Votes for Now Playing
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(theme.itemRowBackground, RoundedCornerShape(10.dp))
                                .border(1.dp, theme.itemRowBorder, RoundedCornerShape(10.dp))
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            val votes = feed.nowPlaying?.voteCount ?: 0
                            val isBarSelection = votes >= 9999 || votes <= 0
                            Text(
                                text = if (isBarSelection) "Selección del bar" else "Votado por el salón",
                                color = Color(0xFF94A3B8),
                                fontSize = 11.sp
                            )
                            Text(
                                text = if (isBarSelection) "⭐ BAR" else "$votes ${if (votes == 1) "voto" else "votos"}",
                                color = theme.primaryColor,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace
                            )
                        }
                    }
                }

            // ----- COLUMN 2: LIVE QUEUE (34%) -----
            Box(
                modifier = Modifier
                    .weight(0.34f)
                    .fillMaxHeight()
                    .background(theme.cardBackground, RoundedCornerShape(16.dp))
                    .border(1.5.dp, theme.cardBorder, RoundedCornerShape(16.dp))
                    .padding(16.dp)
            ) {
                Column(modifier = Modifier.fillMaxSize()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "COLA EN VIVO",
                            color = theme.primaryColor,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.ExtraBold,
                            fontFamily = FontFamily.Monospace
                        )
                        Text(
                            text = "${feed.queue.size} en espera",
                            color = theme.secondaryColor,
                            fontSize = 10.5.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }

                    Spacer(modifier = Modifier.height(10.dp))

                    if (feed.queue.isEmpty()) {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(16.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                text = "No hay canciones en cola.\n¡Escaneá el QR y proponé la tuya!",
                                color = Color(0xFF64748B),
                                fontSize = 12.sp,
                                textAlign = androidx.compose.ui.text.style.TextAlign.Center
                            )
                        }
                    } else {
                        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
                            val maxQueueFit = (maxHeight.value / 50f).toInt().coerceAtLeast(5)
                            LazyColumn(
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.fillMaxSize()
                            ) {
                                itemsIndexed(feed.queue.take(maxQueueFit)) { index, item ->
                                    QueueItemRow(item = item, index = index + 1, theme = theme)
                                }
                            }
                        }
                    }
                }
            }

            // ----- COLUMN 3: PROPOSALS & QR CODE (30%) -----
            Column(
                modifier = Modifier
                    .weight(0.30f)
                    .fillMaxHeight(),
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                // Table QR Call to Action Card
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(0.55f)
                        .background(
                            Brush.verticalGradient(
                                colors = listOf(theme.cardBackground, Color(0xFF070A13))
                            ),
                            RoundedCornerShape(16.dp)
                        )
                        .border(1.5.dp, theme.qrCardBorder, RoundedCornerShape(16.dp))
                        .padding(14.dp)
                ) {
                    Column(
                        modifier = Modifier.fillMaxSize(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        if (qrBitmap != null) {
                            Image(
                                bitmap = qrBitmap.asImageBitmap(),
                                contentDescription = "QR para Mesas",
                                modifier = Modifier
                                    .size(112.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Color.White)
                                    .padding(4.dp)
                            )
                            Spacer(modifier = Modifier.height(8.dp))
                        }
                        Text(
                            text = "¡PEDÍ TU MÚSICA!",
                            color = theme.primaryColor,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Black,
                            fontFamily = FontFamily.Monospace
                        )
                        Text(
                            text = "Escaneá el código desde tu mesa",
                            color = Color(0xFFCBD5E1),
                            fontSize = 10.sp,
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center
                        )
                    }
                }

                // Live Proposals Box
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(0.45f)
                        .background(theme.cardBackground, RoundedCornerShape(16.dp))
                        .border(1.5.dp, theme.cardBorder, RoundedCornerShape(16.dp))
                        .padding(13.dp)
                ) {
                    Column(modifier = Modifier.fillMaxSize()) {
                        Text(
                            text = "PROPUESTAS EN VOTACIÓN",
                            color = theme.primaryColor,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.ExtraBold,
                            fontFamily = FontFamily.Monospace
                        )
                        Spacer(modifier = Modifier.height(7.dp))

                        if (feed.proposals.isEmpty()) {
                            Box(
                                modifier = Modifier.fillMaxSize(),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = "Sin propuestas activas",
                                    color = Color(0xFF64748B),
                                    fontSize = 10.5.sp
                                )
                            }
                        } else {
                            BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
                                val maxPropFit = (maxHeight.value / 54f).toInt().coerceAtLeast(4)
                                LazyColumn(
                                    verticalArrangement = Arrangement.spacedBy(7.dp),
                                    modifier = Modifier.fillMaxSize()
                                ) {
                                    itemsIndexed(feed.proposals.take(maxPropFit)) { _, prop ->
                                        ProposalItemRow(proposal = prop, theme = theme)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
}

@Composable
private fun QueueItemRow(item: TvTrack, index: Int, theme: TvDesignTheme = getTvDesignTheme("neon")) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(theme.itemRowBackground, RoundedCornerShape(10.dp))
            .border(1.dp, theme.itemRowBorder, RoundedCornerShape(10.dp))
            .padding(horizontal = 10.dp, vertical = 7.5.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        // Position Number
        Text(
            text = "#$index",
            color = theme.primaryColor,
            fontSize = 12.sp,
            fontWeight = FontWeight.Black,
            fontFamily = FontFamily.Monospace,
            modifier = Modifier.width(26.dp)
        )

        // Title and Artist: Takes up maximum width without badge obstruction
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = if (item.isKaraoke) "🎤 ${item.title}" else item.title,
                color = Color.White,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            Spacer(modifier = Modifier.height(1.5.dp))
            val subText = if (!item.guestName.isNullOrBlank()) {
                "${item.artist} • 🎉 ${item.guestName}"
            } else {
                item.artist
            }
            Text(
                text = subText,
                color = if (!item.guestName.isNullOrBlank()) Color(0xFFF472B6) else Color(0xFF94A3B8),
                fontSize = 10.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }

        Spacer(modifier = Modifier.width(6.dp))

        // Votes Badge: Sleek & Compact so it NEVER covers or truncates the song title
        val isBar = (item.voteCount >= 9999 || item.voteCount <= 0) && item.guestName.isNullOrBlank()
        Box(
            modifier = Modifier
                .background(
                    theme.badgeBackground,
                    RoundedCornerShape(6.dp)
                )
                .border(
                    1.dp,
                    theme.primaryColor.copy(alpha = 0.4f),
                    RoundedCornerShape(6.dp)
                )
                .padding(horizontal = 6.dp, vertical = 2.5.dp)
        ) {
            Text(
                text = if (isBar) "⭐ DJ" else "${item.voteCount} ${if (item.voteCount == 1) "voto" else "votos"}",
                color = theme.badgeText,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace
            )
        }
    }
}

@Composable
private fun ProposalItemRow(proposal: TvProposal, theme: TvDesignTheme = getTvDesignTheme("neon")) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(theme.itemRowBackground, RoundedCornerShape(8.dp))
            .border(1.dp, theme.itemRowBorder, RoundedCornerShape(8.dp))
            .padding(horizontal = 9.dp, vertical = 6.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = if (proposal.isKaraoke) "🎤 ${proposal.title}" else proposal.title,
                color = Color.White,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Spacer(modifier = Modifier.width(6.dp))
            Text(
                text = "${proposal.voteCount}/${proposal.neededVotes}",
                color = theme.primaryColor,
                fontSize = 10.5.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace
            )
        }
        if (!proposal.guestName.isNullOrBlank()) {
            Spacer(modifier = Modifier.height(1.5.dp))
            Text(
                text = "🎉 Pedido por ${proposal.guestName}",
                color = Color(0xFFF472B6),
                fontSize = 9.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }

        Spacer(modifier = Modifier.height(3.5.dp))

        val progress = (proposal.voteCount.toFloat() / proposal.neededVotes.toFloat()).coerceIn(0f, 1f)
        LinearProgressIndicator(
            progress = { progress },
            modifier = Modifier
                .fillMaxWidth()
                .height(3.5.dp)
                .clip(RoundedCornerShape(2.dp)),
            color = theme.primaryColor,
            trackColor = Color(0xFF334155)
        )
    }
}

private data class DedicationThemeConfig(
    val bgBrush: Brush,
    val borderColor: Color,
    val leadEmoji: String,
    val tailEmoji: String,
    val badgeBg: Color,
    val badgeBorder: Color,
    val badgeTextColor: Color
)

/**
 * Horizontal Marquee across the vertical middle of the TV screen moving from Left to Right.
 */
@Composable
private fun DedicationHorizontalMarquee(
    dedication: String,
    guestName: String?,
    style: String = "neon",
    repeats: Int = 2,
    modifier: Modifier = Modifier
) {
    val configuration = LocalConfiguration.current
    val screenWidthDp = configuration.screenWidthDp.toFloat().coerceAtLeast(640f)
    var isFinished by remember { mutableStateOf(false) }

    if (isFinished) return

    val progress = remember { Animatable(-1.0f) }

    LaunchedEffect(dedication, repeats) {
        val animDuration = 14000
        if (repeats == 0) {
            while (true) {
                progress.snapTo(-1.0f)
                progress.animateTo(1.0f, animationSpec = tween(durationMillis = animDuration, easing = LinearEasing))
            }
        } else {
            for (i in 1..repeats) {
                progress.snapTo(-1.0f)
                progress.animateTo(1.0f, animationSpec = tween(durationMillis = animDuration, easing = LinearEasing))
            }
            isFinished = true
        }
    }

    val themeCfg = when (style.lowercase()) {
        "gold" -> DedicationThemeConfig(
            bgBrush = Brush.horizontalGradient(listOf(Color(0xF2D97706), Color(0xF2CA8A04), Color(0xF2B45309))),
            borderColor = Color(0xFFFDE047),
            leadEmoji = "👑",
            tailEmoji = "✨",
            badgeBg = Color(0x73000000),
            badgeBorder = Color(0xFFFDE047),
            badgeTextColor = Color(0xFFFEF08A)
        )
        "cyber" -> DedicationThemeConfig(
            bgBrush = Brush.horizontalGradient(listOf(Color(0xF206B6D4), Color(0xF22563EB), Color(0xF24338CA))),
            borderColor = Color(0xFF67E8F9),
            leadEmoji = "⚡",
            tailEmoji = "🛸",
            badgeBg = Color(0x73000000),
            badgeBorder = Color(0xFF67E8F9),
            badgeTextColor = Color(0xFFA5F3FC)
        )
        "minimal" -> DedicationThemeConfig(
            bgBrush = Brush.horizontalGradient(listOf(Color(0xF20A0D16), Color(0xF2161B26), Color(0xF20A0D16))),
            borderColor = Color(0xFF64748B),
            leadEmoji = "💬",
            tailEmoji = "🤍",
            badgeBg = Color(0x33FFFFFF),
            badgeBorder = Color(0x4DFFFFFF),
            badgeTextColor = Color(0xFFF1F5F9)
        )
        "love" -> DedicationThemeConfig(
            bgBrush = Brush.horizontalGradient(listOf(Color(0xF2E11D48), Color(0xF2DC2626), Color(0xF2DB2777))),
            borderColor = Color(0xFFFDA4AF),
            leadEmoji = "💌",
            tailEmoji = "💖",
            badgeBg = Color(0x73000000),
            badgeBorder = Color(0xFFFDA4AF),
            badgeTextColor = Color(0xFFFFE4E6)
        )
        else -> DedicationThemeConfig( // "neon"
            bgBrush = Brush.horizontalGradient(listOf(Color(0xF2C026D3), Color(0xF27C3AED), Color(0xF24F46E5))),
            borderColor = Color(0xFFF472B6),
            leadEmoji = "💌",
            tailEmoji = "🎉",
            badgeBg = Color(0x66000000),
            badgeBorder = Color(0xFFFDE68A),
            badgeTextColor = Color(0xFFFDE68A)
        )
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .offset(x = (progress.value * screenWidthDp).dp),
        contentAlignment = Alignment.Center
    ) {
        Row(
            modifier = Modifier
                .background(themeCfg.bgBrush, RoundedCornerShape(18.dp))
                .border(2.dp, themeCfg.borderColor, RoundedCornerShape(18.dp))
                .padding(horizontal = 24.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Text(text = themeCfg.leadEmoji, fontSize = 22.sp)
            if (!guestName.isNullOrBlank()) {
                Box(
                    modifier = Modifier
                        .background(themeCfg.badgeBg, RoundedCornerShape(8.dp))
                        .border(1.dp, themeCfg.badgeBorder, RoundedCornerShape(8.dp))
                        .padding(horizontal = 10.dp, vertical = 4.dp)
                ) {
                    Text(
                        text = guestName.uppercase(),
                        color = themeCfg.badgeTextColor,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
            Text(
                text = "“$dedication”",
                color = Color.White,
                fontSize = 20.sp,
                fontWeight = FontWeight.ExtraBold,
                maxLines = 1
            )
            Text(text = themeCfg.tailEmoji, fontSize = 22.sp)
        }
    }
}

@Composable
private fun TvSkipVoteBadge(
    skipVote: TvSkipVote,
    modifier: Modifier = Modifier
) {
    Row(
        modifier = modifier
            .background(Color(0xEB0D101B), RoundedCornerShape(16.dp))
            .border(1.5.dp, Color(0xFFF43F5E), RoundedCornerShape(16.dp))
            .padding(horizontal = 18.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Text(text = "⏭️", fontSize = 16.sp)
        Text(
            text = "VOTACIÓN CAMBIAR CANCIÓN: ${skipVote.votes}/${skipVote.threshold} VOTOS",
            color = Color(0xFFFDA4AF),
            fontSize = 12.sp,
            fontWeight = FontWeight.Black,
            fontFamily = FontFamily.Monospace
        )
    }
}

@Composable
private fun TvDuelOverlay(
    duel: TvDuel,
    modifier: Modifier = Modifier
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(Color(0xF2120E24), RoundedCornerShape(22.dp))
            .border(2.dp, Color(0xFFFBBF24), RoundedCornerShape(22.dp))
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                modifier = Modifier
                    .background(Color(0xFFFBBF24), RoundedCornerShape(12.dp))
                    .padding(horizontal = 12.dp, vertical = 4.dp)
            ) {
                Text(
                    text = "⚡ DUELO FIESTERO 1 vs 1 EN VIVO • ¡VOTÁ EN TU CELULAR!",
                    color = Color(0xFF090D16),
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            // Corner A
            Row(
                modifier = Modifier
                    .weight(1f)
                    .background(Color(0x3306B6D4), RoundedCornerShape(16.dp))
                    .border(1.5.dp, Color(0xFF22D3EE), RoundedCornerShape(16.dp))
                    .padding(14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "ESQUINA A",
                        color = Color(0xFF67E8F9),
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = duel.titleA,
                        color = Color.White,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Black,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = duel.artistA,
                        color = Color(0xFFCBD5E1),
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Spacer(modifier = Modifier.width(10.dp))
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = "${duel.votesA}",
                        color = Color(0xFF22D3EE),
                        fontSize = 22.sp,
                        fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = "VOTOS",
                        color = Color(0xFFA5F3FC),
                        fontSize = 9.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }

            // Corner B
            Row(
                modifier = Modifier
                    .weight(1f)
                    .background(Color(0x33D946EF), RoundedCornerShape(16.dp))
                    .border(1.5.dp, Color(0xFFE879F9), RoundedCornerShape(16.dp))
                    .padding(14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "ESQUINA B",
                        color = Color(0xFFF0ABFC),
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = duel.titleB,
                        color = Color.White,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Black,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = duel.artistB,
                        color = Color(0xFFCBD5E1),
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Spacer(modifier = Modifier.width(10.dp))
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = "${duel.votesB}",
                        color = Color(0xFFE879F9),
                        fontSize = 22.sp,
                        fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                    Text(
                        text = "VOTOS",
                        color = Color(0xFFF5D0FE),
                        fontSize = 9.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }
    }
}

@Composable
private fun TvRouletteOverlay(
    roulette: TvRoulette,
    modifier: Modifier = Modifier
) {
    var spinIndex by remember(roulette.spinId) { mutableStateOf(0) }
    var spinFinished by remember(roulette.spinId) { mutableStateOf(false) }

    LaunchedEffect(roulette.spinId) {
        spinFinished = false
        val count = roulette.candidates.size.coerceAtLeast(1)
        repeat(26) {
            spinIndex = (spinIndex + 1) % count
            kotlinx.coroutines.delay(110)
        }
        spinFinished = true
    }

    Box(
        modifier = modifier.background(Color(0xD9070A13)),
        contentAlignment = Alignment.Center
    ) {
        Column(
            modifier = Modifier
                .width(520.dp)
                .background(
                    Brush.verticalGradient(
                        colors = listOf(Color(0xFF231238), Color(0xFF0F1322))
                    ),
                    RoundedCornerShape(26.dp)
                )
                .border(2.5.dp, Color(0xFFE879F9), RoundedCornerShape(26.dp))
                .padding(28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            Text(text = "🎡", fontSize = 42.sp)
            Box(
                modifier = Modifier
                    .background(Color(0x33D946EF), RoundedCornerShape(20.dp))
                    .border(1.dp, Color(0xFFE879F9), RoundedCornerShape(20.dp))
                    .padding(horizontal = 14.dp, vertical = 4.dp)
            ) {
                Text(
                    text = if (spinFinished) "🎉 RESULTADO DE LA RULETA" else "🎰 GIRANDO RULETA FIESTERA EN VIVO...",
                    color = Color(0xFFF5D0FE),
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace
                )
            }
            Text(
                text = if (spinFinished) "¡Tema Ganador del Sorteo!" else "Sorteando entre las propuestas...",
                color = Color.White,
                fontSize = 22.sp,
                fontWeight = FontWeight.Black
            )

            val displayedTitle = if (!spinFinished && roulette.candidates.isNotEmpty()) {
                roulette.candidates[spinIndex % roulette.candidates.size].title
            } else {
                roulette.winnerTitle
            }
            val displayedArtist = if (!spinFinished && roulette.candidates.isNotEmpty()) {
                roulette.candidates[spinIndex % roulette.candidates.size].artist
            } else {
                roulette.winnerArtist
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(
                        if (spinFinished) Color(0x33F59E0B) else Color(0x33A855F7),
                        RoundedCornerShape(18.dp)
                    )
                    .border(
                        1.5.dp,
                        if (spinFinished) Color(0xFFFBBF24) else Color(0xFFC084FC),
                        RoundedCornerShape(18.dp)
                    )
                    .padding(18.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                if (spinFinished) {
                    Text(
                        text = "🏆 GANADORA • PASA AL TOPE DE LA COLA",
                        color = Color(0xFFFDE68A),
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                }
                Text(
                    text = displayedTitle,
                    color = Color(0xFFFDE68A),
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Black,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = displayedArtist,
                    color = Color(0xFFE2E8F0),
                    fontSize = 14.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (spinFinished && !roulette.winnerGuestName.isNullOrBlank()) {
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = "🎉 Propuesto por ${roulette.winnerGuestName}",
                        color = Color(0xFFF0ABFC),
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }
    }
}

private data class NativeLyricLine(val timeSec: Double, val text: String)

private data class NativeLyricsState(
    val loading: Boolean = false,
    val found: Boolean = false,
    val synced: Boolean = false,
    val source: String = "none",
    val lines: List<NativeLyricLine> = emptyList(),
    val plainLines: List<String> = emptyList()
)

private val nativeLyricsCache = mutableMapOf<String, NativeLyricsState>()

@Composable
private fun KaraokeLyricsPanel(
    title: String,
    artist: String,
    videoId: String? = null,
    durationSec: Int,
    elapsedSec: Int,
    offsetSec: Float = 0f,
    isPaused: Boolean,
    compact: Boolean = false,
    serverUrl: String = "https://poneleplay.netlify.app",
    modifier: Modifier = Modifier
) {
    val cleanVid = videoId?.trim().orEmpty()
    val cacheKey = "${serverUrl.trimEnd('/')}|$cleanVid|${title.trim().lowercase()}|${artist.trim().lowercase()}"
    var state by remember(cacheKey) {
        mutableStateOf(nativeLyricsCache[cacheKey] ?: NativeLyricsState(loading = true))
    }

    LaunchedEffect(cacheKey) {
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty() && cleanVid.isEmpty()) {
            state = NativeLyricsState(loading = false, found = false)
            return@LaunchedEffect
        }
        nativeLyricsCache[cacheKey]?.let {
            state = it
            return@LaunchedEffect
        }
        state = NativeLyricsState(loading = true)
        val fetched = withContext(Dispatchers.IO) {
            try {
                val encTitle = URLEncoder.encode(cleanTitle, "UTF-8")
                val encArtist = URLEncoder.encode(artist.trim(), "UTF-8")
                val vidParam = if (cleanVid.isNotEmpty()) "&videoId=${URLEncoder.encode(cleanVid, "UTF-8")}" else ""
                val urlStr = "${serverUrl.trimEnd('/')}/api/lyrics?title=$encTitle&artist=$encArtist&duration=${durationSec.coerceAtLeast(0)}$vidParam"
                val conn = URL(urlStr).openConnection() as HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 5000
                conn.requestMethod = "GET"
                conn.setRequestProperty("Accept", "application/json")
                if (conn.responseCode in 200..299) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    conn.disconnect()
                    val json = JSONObject(body)
                    val found = json.optBoolean("found", false)
                    val synced = json.optBoolean("synced", false)
                    val source = json.optString("source", "none")
                    val parsedLines = mutableListOf<NativeLyricLine>()
                    val linesArr = json.optJSONArray("lines")
                    if (linesArr != null) {
                        for (i in 0 until linesArr.length()) {
                            val item = linesArr.optJSONObject(i) ?: continue
                            val t = item.optDouble("timeSec", -1.0)
                            val txt = item.optString("text", "").trim()
                            if (t >= 0.0 && txt.isNotEmpty()) {
                                parsedLines.add(NativeLyricLine(t, txt))
                            }
                        }
                    }
                    val parsedPlain = mutableListOf<String>()
                    val plainArr = json.optJSONArray("plainLines")
                    if (plainArr != null) {
                        for (i in 0 until plainArr.length()) {
                            val txt = plainArr.optString(i, "").trim()
                            if (txt.isNotEmpty()) parsedPlain.add(txt)
                        }
                    }
                    NativeLyricsState(
                        loading = false,
                        found = found && (parsedLines.isNotEmpty() || parsedPlain.isNotEmpty()),
                        synced = synced && parsedLines.isNotEmpty(),
                        source = source,
                        lines = parsedLines,
                        plainLines = parsedPlain
                    )
                } else {
                    conn.disconnect()
                    NativeLyricsState(loading = false, found = false)
                }
            } catch (_: Exception) {
                NativeLyricsState(loading = false, found = false)
            }
        }
        if (fetched.found) {
            nativeLyricsCache[cacheKey] = fetched
        }
        state = fetched
    }

    val displayLines = remember(state) {
        if (state.lines.isNotEmpty()) state.lines.map { it.text } else state.plainLines
    }
    val activeIdx = remember(state, elapsedSec, durationSec, offsetSec) {
        val effectiveSec = (elapsedSec.toDouble() + offsetSec.toDouble().coerceIn(-15.0, 15.0)).coerceAtLeast(0.0)
        if (!state.found || displayLines.isEmpty()) {
            -1
        } else if (state.lines.isNotEmpty()) {
            val target = effectiveSec + 0.25
            var idx = 0
            for (i in state.lines.indices) {
                if (state.lines[i].timeSec <= target) idx = i else break
            }
            idx
        } else {
            val safeDur = durationSec.coerceAtLeast(15).toDouble()
            val ratio = ((effectiveSec - safeDur * 0.04) / (safeDur * 0.9)).coerceIn(0.0, 0.999)
            (ratio * displayLines.size).toInt().coerceIn(0, displayLines.size - 1)
        }
    }

    val offsetSuffix = if (kotlin.math.abs(offsetSec) >= 0.05f) {
        val sign = if (offsetSec > 0f) "+" else ""
        " • $sign${String.format(Locale.US, "%.1f", offsetSec)}s"
    } else ""

    Column(
        modifier = modifier
            .background(
                Brush.verticalGradient(
                    colors = listOf(Color(0xE61A0B2E), Color(0xEB100920), Color(0xF2090D1A))
                ),
                RoundedCornerShape(16.dp)
            )
            .border(1.5.dp, Color(0xFFEC4899), RoundedCornerShape(16.dp))
            .padding(horizontal = if (compact) 12.dp else 20.dp, vertical = if (compact) 10.dp else 16.dp),
        verticalArrangement = Arrangement.SpaceBetween,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "🎤 KARAOKE EN VIVO",
                color = Color(0xFFF472B6),
                fontSize = if (compact) 9.5.sp else 11.sp,
                fontWeight = FontWeight.Black,
                fontFamily = FontFamily.Monospace
            )
            Text(
                text = when {
                    state.loading -> "Buscando letra..."
                    state.found && state.source == "youtube_captions" -> "⚡ Subtítulos YT$offsetSuffix"
                    state.found && state.source == "youtube_asr" -> "⚡ Auto-Subs YT$offsetSuffix"
                    state.found && state.synced -> "⚡ Sincronizada$offsetSuffix"
                    state.found -> "📝 Letra estimada$offsetSuffix"
                    isPaused -> "⏸ En pausa"
                    else -> "🎤 Cantá en vivo"
                },
                color = Color(0xFF67E8F9),
                fontSize = if (compact) 9.sp else 10.5.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace
            )
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = !compact)
                .padding(vertical = if (compact) 6.dp else 14.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center
        ) {
            when {
                state.loading -> {
                    Text(
                        text = "Cargando letra de $title...",
                        color = Color(0xFFFBCFE8),
                        fontSize = if (compact) 11.sp else 15.sp,
                        fontFamily = FontFamily.Monospace,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center
                    )
                }
                state.found && activeIdx >= 0 && displayLines.isNotEmpty() -> {
                    Text(
                        text = if (activeIdx > 0) displayLines[activeIdx - 1] else "♪ ♪ ♪",
                        color = Color(0x9994A3B8),
                        fontSize = if (compact) 10.sp else 14.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(if (compact) 4.dp else 8.dp))
                    Text(
                        text = displayLines[activeIdx],
                        color = Color.White,
                        fontSize = if (compact) 13.5.sp else 24.sp,
                        fontWeight = FontWeight.Black,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        lineHeight = if (compact) 17.sp else 30.sp,
                        style = TextStyle(
                            shadow = Shadow(
                                color = Color(0xCCEC4899),
                                offset = Offset(0f, 0f),
                                blurRadius = 14f
                            )
                        )
                    )
                    if (activeIdx + 1 < displayLines.size) {
                        Spacer(modifier = Modifier.height(if (compact) 4.dp else 8.dp))
                        Text(
                            text = displayLines[activeIdx + 1],
                            color = Color(0xDDA5F3FC),
                            fontSize = if (compact) 11.sp else 16.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center
                        )
                    }
                    if (!compact && activeIdx + 2 < displayLines.size) {
                        Spacer(modifier = Modifier.height(4.dp))
                        Text(
                            text = displayLines[activeIdx + 2],
                            color = Color(0x99CBD5E1),
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center
                        )
                    }
                }
                else -> {
                    Text(
                        text = "🎤 Modo Karaoke Activo",
                        color = Color(0xFFFBCFE8),
                        fontSize = if (compact) 12.sp else 18.sp,
                        fontWeight = FontWeight.Black
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = "Letra no disponible para esta pista",
                        color = Color(0xFF94A3B8),
                        fontSize = if (compact) 10.sp else 12.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }
    }
}
