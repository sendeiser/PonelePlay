package app.poneleplay.tv

import android.content.Context
import android.content.SharedPreferences
import android.os.Bundle
import android.view.KeyEvent
import android.view.SoundEffectConstants
import android.view.View
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.poneleplay.local.network.LanNetworkHelper
import app.poneleplay.tv.data.TvFeed
import app.poneleplay.tv.data.TvFeedParser
import app.poneleplay.tv.data.TvLiveDedication
import app.poneleplay.tv.data.TvTrack
import app.poneleplay.tv.sync.DiscoveredLanHub
import app.poneleplay.tv.sync.LanDiscoveryManager
import app.poneleplay.tv.sync.buildSubnetFallbackPorts
import app.poneleplay.tv.sync.SyncAnchorData
import app.poneleplay.tv.sync.SyncClockEstimator
import app.poneleplay.tv.sync.SyncGoData
import app.poneleplay.tv.sync.SyncPreloadData
import app.poneleplay.tv.sync.SyncStatusState
import app.poneleplay.tv.sync.TvSyncListener
import app.poneleplay.tv.sync.TvSyncSocketClient
import app.poneleplay.tv.sync.resolveEffectiveCloudWsBaseUrl
import app.poneleplay.tv.sync.resolveEffectiveServerUrl
import app.poneleplay.local.service.LocalServerForegroundService
import app.poneleplay.local.service.LocalServerStatus
import app.poneleplay.tv.ui.TvLocalClientWaitingScreen
import app.poneleplay.tv.ui.TvModeSelectionScreen
import app.poneleplay.tv.ui.TvOperationMode
import app.poneleplay.tv.ui.TvPairingScreen
import app.poneleplay.tv.ui.TvScreen
import app.poneleplay.tv.ui.TvScreenMode
import app.poneleplay.tv.ui.TvSettingsDialog
import app.poneleplay.tv.ui.TvStandaloneSetupScreen
import app.poneleplay.tv.ui.TvUpdateDialog
import app.poneleplay.tv.ui.UpdateDialogState
import app.poneleplay.tv.ui.VideoPlayerController
import app.poneleplay.tv.ui.normalizeTvScreenMode
import app.poneleplay.tv.ui.theme.PonelePlayTVTheme
import app.poneleplay.tv.updater.AppUpdateInfo
import app.poneleplay.tv.updater.TvAppUpdater
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : ComponentActivity() {

    private lateinit var prefs: SharedPreferences
    private val videoController = VideoPlayerController()
    private var showSettingsState = mutableStateOf(false)
    private var screenModeState = mutableStateOf(TvScreenMode.SALON)
    private var showQueueState = mutableStateOf(true)
    private var showProposalsState = mutableStateOf(true)
    private var themeState = mutableStateOf("neon")
    private var scaleState = mutableStateOf("normal")
    private var isMutedState = mutableStateOf(false)
    private var lastDisplayConfigUpdatedAt: Long = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 1. Keep TV screen on constantly
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        // 2. Immersive sticky fullscreen for TV displays
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE

        prefs = getSharedPreferences("poneleplay_tv_prefs", Context.MODE_PRIVATE)

        val savedMode = prefs.getString("tv_screen_mode", "SALON")
        screenModeState.value = normalizeTvScreenMode(savedMode)
        showQueueState.value = prefs.getBoolean("tv_show_queue", true)
        showProposalsState.value = prefs.getBoolean("tv_show_proposals", true)
        themeState.value = prefs.getString("tv_theme", "neon") ?: "neon"
        scaleState.value = prefs.getString("tv_scale", "normal") ?: "normal"
        // Always start with local emergency mute OFF; Cabina controls tvMuted via feed/anchor
        isMutedState.value = false
        prefs.edit().putBoolean("tv_is_muted", false).apply()

        setContent {
            PonelePlayTVTheme {
                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = Color(0xFF070A13)
                ) {
                    NativeTvApp(
                        prefs = prefs,
                        screenMode = screenModeState.value,
                        showQueue = showQueueState.value,
                        showProposals = showProposalsState.value,
                        themeName = themeState.value,
                        scaleName = scaleState.value,
                        isMuted = isMutedState.value,
                        showSettings = showSettingsState.value,
                        videoController = videoController,
                        onDismissSettings = { showSettingsState.value = false },
                        onOpenSettings = { showSettingsState.value = true },
                        onToggleMode = { toggleMode() },
                        onToggleMute = { toggleMute() },
                        onDisplayConfig = { applyDisplayConfig(it) },
                        onExitApp = { finish() }
                    )
                }
            }
        }
    }

    private fun applyDisplayConfig(jsonStr: String) {
        try {
            val obj = org.json.JSONObject(jsonStr)
            val incomingUpdatedAt = obj.optLong("updatedAt", 0L)
            // Ignore stale/repeated displayConfig payloads from periodic polls or progress ticks
            if (lastDisplayConfigUpdatedAt > 0L && incomingUpdatedAt <= lastDisplayConfigUpdatedAt) {
                // Still allow remote unmute from Cabina if explicitly sent as tvMuted=false
                if (obj.has("tvMuted") && !obj.optBoolean("tvMuted", true) && isMutedState.value) {
                    isMutedState.value = false
                    prefs.edit().putBoolean("tv_is_muted", false).apply()
                    videoController.unMute()
                }
                return
            }
            lastDisplayConfigUpdatedAt = if (incomingUpdatedAt > 0L) incomingUpdatedAt else System.currentTimeMillis()

            if (obj.has("mode")) {
                val modeStr = obj.optString("mode", "")
                if (modeStr.isNotBlank()) {
                    val nextMode = normalizeTvScreenMode(modeStr)
                    if (nextMode != screenModeState.value) {
                        screenModeState.value = nextMode
                        prefs.edit().putString("tv_screen_mode", nextMode.name).apply()
                    }
                }
            }
            if (obj.has("showQueue")) {
                val sq = obj.optBoolean("showQueue", true)
                showQueueState.value = sq
                prefs.edit().putBoolean("tv_show_queue", sq).apply()
            }
            if (obj.has("showProposals")) {
                val sp = obj.optBoolean("showProposals", true)
                showProposalsState.value = sp
                prefs.edit().putBoolean("tv_show_proposals", sp).apply()
            }
            if (obj.has("theme")) {
                val th = obj.optString("theme", "")
                if (th.isNotBlank()) {
                    themeState.value = th.lowercase()
                    prefs.edit().putString("tv_theme", th.lowercase()).apply()
                }
            }
            if (obj.has("scale")) {
                val sc = obj.optString("scale", "")
                if (sc.isNotBlank()) {
                    scaleState.value = sc.lowercase()
                    prefs.edit().putString("tv_scale", sc.lowercase()).apply()
                }
            }
            // NEVER lock local emergency mute (isMutedState) to true when Cabina sets tvMuted=true;
            // only clear local mute when Cabina explicitly activates TV audio (tvMuted=false).
            if (obj.has("tvMuted") && !obj.optBoolean("tvMuted", true) && isMutedState.value) {
                isMutedState.value = false
                prefs.edit().putBoolean("tv_is_muted", false).apply()
                videoController.unMute()
            }
        } catch (e: Exception) {
            android.util.Log.e("PonelePlayTV", "Error parsing displayConfig: ${e.message}")
        }
    }

    private fun toggleMode() {
        lastDisplayConfigUpdatedAt = System.currentTimeMillis()
        val next = if (screenModeState.value == TvScreenMode.SALON) {
            TvScreenMode.PORTADA
        } else {
            TvScreenMode.SALON
        }
        screenModeState.value = next
        prefs.edit().putString("tv_screen_mode", next.name).apply()
    }

    private fun toggleMute() {
        val next = !isMutedState.value
        isMutedState.value = next
        prefs.edit().putBoolean("tv_is_muted", next).apply()
        if (next) videoController.mute() else videoController.unMute()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        // TV Remote Menu key opens Settings
        if (keyCode == KeyEvent.KEYCODE_MENU) {
            showSettingsState.value = !showSettingsState.value
            return true
        }

        // TV Remote Color / Mode / Info keys toggle between Video & Playlist mode
        if (keyCode == KeyEvent.KEYCODE_PROG_GREEN ||
            keyCode == KeyEvent.KEYCODE_BUTTON_Y ||
            keyCode == KeyEvent.KEYCODE_INFO ||
            keyCode == KeyEvent.KEYCODE_MEDIA_AUDIO_TRACK ||
            keyCode == KeyEvent.KEYCODE_V ||
            keyCode == KeyEvent.KEYCODE_P
        ) {
            toggleMode()
            return true
        }

        // TV Remote Mute key
        if (keyCode == KeyEvent.KEYCODE_M) {
            toggleMute()
            return true
        }

        // TV Remote Space / Play-Pause / Play / Pause keys
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || keyCode == KeyEvent.KEYCODE_SPACE) {
            videoController.togglePlayPause()
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY) {
            videoController.play()
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PAUSE) {
            videoController.pause()
            return true
        }

        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        videoController.release()
        super.onDestroy()
    }
}

/**
 * TV D-Pad Focusable Button with prominent visual feedback.
 */
@Composable
fun TVButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    isPrimary: Boolean = false,
    focusRequester: FocusRequester? = null
) {
    val view = LocalView.current
    var isFocused by remember { mutableStateOf(false) }
    val scale by animateFloatAsState(targetValue = if (isFocused) 1.06f else 1.0f, label = "button_scale")

    val backgroundColor = when {
        isFocused -> Color(0xFF22D3EE)
        isPrimary -> Color(0xFF4F46E5)
        else -> Color(0xFF141824)
    }

    val textColor = when {
        isFocused -> Color(0xFF070A13)
        else -> Color.White
    }

    val borderColor = when {
        isFocused -> Color.White
        else -> Color(0xFF232B42)
    }

    Box(
        modifier = modifier
            .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
            .scale(scale)
            .onFocusChanged { focusState ->
                if (focusState.isFocused && !isFocused) {
                    view.playSoundEffect(SoundEffectConstants.NAVIGATION_RIGHT)
                }
                isFocused = focusState.isFocused
            }
            .focusable()
            .onKeyEvent { keyEvent ->
                if (keyEvent.type == KeyEventType.KeyUp &&
                    (keyEvent.key == Key.DirectionCenter || keyEvent.key == Key.Enter || keyEvent.key == Key.NumPadEnter)
                ) {
                    view.playSoundEffect(SoundEffectConstants.CLICK)
                    onClick()
                    true
                } else {
                    false
                }
            }
            .clickable {
                view.playSoundEffect(SoundEffectConstants.CLICK)
                onClick()
            }
            .background(backgroundColor, RoundedCornerShape(12.dp))
            .border(if (isFocused) 3.5.dp else 1.5.dp, borderColor, RoundedCornerShape(12.dp))
            .padding(horizontal = 18.dp, vertical = 11.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = text,
            color = textColor,
            fontSize = 13.sp,
            fontWeight = if (isFocused) FontWeight.ExtraBold else FontWeight.SemiBold,
            textAlign = TextAlign.Center
        )
    }
}

@Composable
fun NativeTvApp(
    prefs: SharedPreferences,
    screenMode: TvScreenMode,
    showQueue: Boolean,
    showProposals: Boolean,
    themeName: String,
    scaleName: String,
    isMuted: Boolean,
    showSettings: Boolean,
    videoController: VideoPlayerController,
    onDismissSettings: () -> Unit,
    onOpenSettings: () -> Unit,
    onToggleMode: () -> Unit,
    onToggleMute: () -> Unit,
    onDisplayConfig: (String) -> Unit,
    onExitApp: () -> Unit
) {
    var operationMode by remember {
        mutableStateOf(TvOperationMode.fromStored(prefs.getString("tv_operation_mode", null)))
    }
    var showStandaloneQrOverlay by remember { mutableStateOf(false) }
    val localServerStatus by LocalServerForegroundService.status.collectAsState()

    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()

    LaunchedEffect(operationMode) {
        if (operationMode == TvOperationMode.STANDALONE_SERVER) {
            LocalServerForegroundService.start(context)
        } else if (operationMode == TvOperationMode.LOCAL_CLIENT) {
            LocalServerForegroundService.stop(context)
        }
    }

    var discoveredLanHub by remember { mutableStateOf<DiscoveredLanHub?>(null) }
    val serverUrl = remember(operationMode, localServerStatus.running, localServerStatus.port, discoveredLanHub) {
        when (operationMode) {
            TvOperationMode.STANDALONE_SERVER -> "http://127.0.0.1:${localServerStatus.port}"
            TvOperationMode.LOCAL_CLIENT -> discoveredLanHub?.toHttpBaseUrl() ?: ""
            TvOperationMode.UNSELECTED -> ""
        }
    }

    val currentVersionCode = remember {
        try {
            val pInfo = context.packageManager.getPackageInfo(context.packageName, 0)
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                pInfo.longVersionCode.toInt()
            } else {
                @Suppress("DEPRECATION")
                pInfo.versionCode
            }
        } catch (_: Exception) {
            5
        }
    }

    val currentVersionName = remember {
        try {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "3.0.0"
        } catch (_: Exception) {
            "3.0.0"
        }
    }

    var updateDialogState by remember { mutableStateOf<UpdateDialogState?>(null) }
    var downloadedApkFile by remember { mutableStateOf<File?>(null) }

    fun performCheckUpdates(manual: Boolean) {
        coroutineScope.launch {
            if (manual) {
                updateDialogState = UpdateDialogState.Checking
            }
            val res = TvAppUpdater.checkForUpdate(serverUrl, currentVersionCode)
            res.onSuccess { updateInfo ->
                if (updateInfo != null) {
                    updateDialogState = UpdateDialogState.Available(updateInfo)
                } else if (manual) {
                    updateDialogState = UpdateDialogState.UpToDate(currentVersionName)
                }
            }.onFailure { err ->
                if (manual) {
                    updateDialogState = UpdateDialogState.Error(err.message ?: "Error al comprobar actualizaciones")
                }
            }
        }
    }

    fun startDownload(updateInfo: AppUpdateInfo) {
        coroutineScope.launch {
            updateDialogState = UpdateDialogState.Downloading(progress = 0f, downloadedBytes = 0, totalBytes = 0)
            val res = TvAppUpdater.downloadApk(context, updateInfo.apkUrl) { progress, dl, total ->
                updateDialogState = UpdateDialogState.Downloading(progress, dl, total)
            }
            res.onSuccess { apkFile ->
                downloadedApkFile = apkFile
                updateDialogState = UpdateDialogState.ReadyToInstall(updateInfo)
                // Automatically launch system package installer
                val installRes = TvAppUpdater.installApk(context, apkFile)
                if (installRes.isFailure) {
                    val errMsg = installRes.exceptionOrNull()?.message ?: "Error al abrir el instalador."
                    updateDialogState = UpdateDialogState.Error(errMsg)
                }
            }.onFailure { err ->
                updateDialogState = UpdateDialogState.Error(err.message ?: "Error al descargar el archivo de actualización.")
            }
        }
    }

    // Auto-check for updates only in LOCAL_CLIENT when connected to an external LAN server (never hits cloud or localhost standalone)
    LaunchedEffect(operationMode, serverUrl) {
        if (operationMode == TvOperationMode.LOCAL_CLIENT && serverUrl.isNotBlank()) {
            delay(4000)
            performCheckUpdates(manual = false)
        }
    }

    var venueSlug by remember {
        val rawSaved = prefs.getString("venue_slug", "") ?: ""
        val pairedFlag = prefs.getBoolean("is_tv_paired", false)
        // Start at zero (unlinked) if not explicitly paired via PIN
        val initialSlug = if (!pairedFlag || rawSaved == "billar-aurora" || rawSaved == "billar-pool") {
            if (!pairedFlag) "" else rawSaved
        } else {
            rawSaved
        }
        mutableStateOf(initialSlug)
    }

    var isPaired by remember {
        val pairedFlag = prefs.getBoolean("is_tv_paired", false)
        val savedSlug = prefs.getString("venue_slug", "") ?: ""
        mutableStateOf(pairedFlag && savedSlug.isNotBlank())
    }

    var feed by remember { mutableStateOf<TvFeed?>(null) }
    var isLoading by remember { mutableStateOf(true) }
    var hasError by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    var manualLanHost by remember { mutableStateOf(prefs.getString("lan_hub_host", "") ?: "") }
    var savedAutoLanHost by remember { mutableStateOf(prefs.getString("last_auto_lan_host", "") ?: "") }
    var cachedCloudWsUrl by remember { mutableStateOf("") }
    var cachedLanPort by remember { mutableStateOf(prefs.getInt("lan_hub_port", 3000).takeIf { it > 0 } ?: 3000) }
    var syncStatus by remember { mutableStateOf(SyncStatusState()) }
    var liveAnchor by remember { mutableStateOf<SyncAnchorData?>(null) }
    var isScanningLan by remember { mutableStateOf(false) }
    var lanScanStatusText by remember { mutableStateOf<String?>(null) }
    var manualRefreshTick by remember { mutableStateOf(0) }
    var karaokeOffsetSec by remember { mutableStateOf(0f) }
    var karaokeOverrideMode by remember { mutableStateOf("auto") }

    var lastAutoSkipAtMs by remember { mutableStateOf(0L) }
    var lastAutoSkippedVideoKey by remember { mutableStateOf("") }

    LaunchedEffect(feed?.nowPlaying?.id, feed?.nowPlaying?.youtubeVideoId) {
        karaokeOffsetSec = 0f
        karaokeOverrideMode = "auto"
        lastAutoSkippedVideoKey = ""
    }

    var lastAnchorSeq by remember { mutableStateOf(0L) }
    var lastAnchorSeekSeq by remember { mutableStateOf(0L) }
    var activeBarrierTimeoutJob by remember { mutableStateOf<Job?>(null) }
    var activeScheduledPlayJob by remember { mutableStateOf<Job?>(null) }

    val currentIsMuted by rememberUpdatedState(isMuted)
    val currentSyncConnected by rememberUpdatedState(syncStatus.connected)
    val currentSyncStatus by rememberUpdatedState(syncStatus)

    fun persistSyncConfig(cloudWsUrl: String?, lanPort: Int) {
        val cleanCloud = cloudWsUrl?.trim()?.trimEnd('/').orEmpty()
        val validPort = lanPort.takeIf { it > 0 } ?: 4321
        if (cleanCloud.isNotEmpty() && cleanCloud != cachedCloudWsUrl) {
            cachedCloudWsUrl = cleanCloud
            prefs.edit().putString("cloud_sync_ws_url", cleanCloud).apply()
        }
        if (validPort != cachedLanPort) {
            cachedLanPort = validPort
            prefs.edit().putInt("lan_hub_port", validPort).apply()
        }
    }

    val lanDiscovery = remember(context) { LanDiscoveryManager(context) }
    val syncClient = remember {
        var clientRef: TvSyncSocketClient? = null
        val client = TvSyncSocketClient(object : TvSyncListener {
            override fun onStatusChanged(status: SyncStatusState) {
                syncStatus = status
            }

            override fun onTvFeedJson(tvFeedJson: String) {
                try {
                    val parsed = TvFeedParser.parse(tvFeedJson)
                    feed = parsed
                    hasError = false
                    errorMessage = null
                    isLoading = false
                    persistSyncConfig(parsed.syncConfig.cloudWsUrl, parsed.syncConfig.lanPort)
                    if (parsed.playback.displayConfigJson != null) {
                        onDisplayConfig(parsed.playback.displayConfigJson)
                    }
                } catch (_: Exception) {}
            }

            override fun onDisplayConfig(configJson: String) {
                onDisplayConfig(configJson)
            }

            override fun onAnchor(anchor: SyncAnchorData, forceSeek: Boolean) {
                if (anchor.seq > 0L && anchor.seq < lastAnchorSeq && !forceSeek) return
                if (anchor.seq > 0L) lastAnchorSeq = maxOf(lastAnchorSeq, anchor.seq)
                liveAnchor = anchor

                val effectiveMuted = currentIsMuted || anchor.tvMuted
                if (effectiveMuted) {
                    videoController.mute()
                } else {
                    videoController.unMute()
                    videoController.setVolume(anchor.volume)
                }

                val anchorTrackKey = anchor.track?.let {
                    it.storagePath?.takeIf { s -> s.isNotBlank() } ?: it.youtubeVideoId?.takeIf { y -> y.isNotBlank() }
                }
                val isSameTrackAlreadyPlaying = !anchorTrackKey.isNullOrBlank() &&
                    anchorTrackKey == videoController.currentVideoId &&
                    videoController.currentPlayerState == 1

                if (
                    SyncClockEstimator.shouldSeekOnAnchorUpdate(
                        forceSeek = forceSeek,
                        incomingSeekSeq = anchor.seekSeq,
                        lastExecutedSeekSeq = videoController.lastExecutedSeekSeq,
                        isSameTrackAlreadyPlaying = isSameTrackAlreadyPlaying
                    )
                ) {
                    val targetSec = if (forceSeek && anchor.isPaused) {
                        anchor.anchorPositionSec.toFloat().coerceAtLeast(0f)
                    } else {
                        val estMs = clientRef?.estimatedServerMs() ?: System.currentTimeMillis()
                        SyncClockEstimator.computeExpectedPositionSec(anchor, estMs).toFloat().coerceAtLeast(0f)
                    }
                    videoController.seekTo(targetSec)
                }
                if (anchor.seekSeq > 0L) {
                    videoController.lastExecutedSeekSeq = maxOf(videoController.lastExecutedSeekSeq, anchor.seekSeq)
                    lastAnchorSeekSeq = videoController.lastExecutedSeekSeq
                }

                if (videoController.activeBarrierVideoId == null ||
                    videoController.activeBarrierVideoId != anchor.track?.youtubeVideoId
                ) {
                    if (anchor.isPaused) {
                        videoController.pause()
                    } else {
                        videoController.play()
                    }
                }

                val existingFeed = feed
                if (existingFeed != null) {
                    val updatedTrack = anchor.track?.takeIf {
                        !it.youtubeVideoId.isNullOrBlank() || !it.storagePath.isNullOrBlank()
                    }?.let { t ->
                        if (existingFeed.nowPlaying?.id == t.itemId &&
                            existingFeed.nowPlaying.youtubeVideoId == t.youtubeVideoId &&
                            existingFeed.nowPlaying.storagePath == t.storagePath
                        ) {
                            existingFeed.nowPlaying
                        } else {
                            TvTrack(
                                id = t.itemId,
                                title = t.title.ifBlank { existingFeed.nowPlaying?.title ?: "Reproduciendo" },
                                artist = t.artist.ifBlank { existingFeed.nowPlaying?.artist ?: "" },
                                source = t.source,
                                youtubeVideoId = t.youtubeVideoId,
                                storagePath = t.storagePath,
                                thumbnailUrl = existingFeed.nowPlaying?.thumbnailUrl,
                                durationSeconds = existingFeed.nowPlaying?.durationSeconds ?: 210,
                                voteCount = existingFeed.nowPlaying?.voteCount ?: 0,
                                isKaraoke = t.isKaraoke
                            )
                        }
                    } ?: existingFeed.nowPlaying

                    feed = existingFeed.copy(
                        nowPlaying = updatedTrack,
                        playback = existingFeed.playback.copy(
                            isPaused = anchor.isPaused,
                            volume = anchor.volume,
                            tvMuted = anchor.tvMuted,
                            cabinaMuted = anchor.cabinaMuted,
                            karaokeMode = anchor.karaokeMode,
                            lastCommand = anchor.lastCommand,
                            commandSeq = maxOf(existingFeed.playback.commandSeq, anchor.seq),
                            seekSeq = maxOf(existingFeed.playback.seekSeq, anchor.seekSeq),
                            positionSeconds = anchor.anchorPositionSec.toFloat().coerceAtLeast(0f),
                            anchorTimestampMs = anchor.anchorServerMs
                        )
                    )
                }
            }

            override fun onPreload(preload: SyncPreloadData) {
                val isUpload = preload.track.source.equals("upload", ignoreCase = true) ||
                    !preload.track.storagePath.isNullOrBlank()
                val preloadKey = if (isUpload) {
                    preload.track.storagePath ?: preload.track.itemId
                } else {
                    preload.track.youtubeVideoId?.takeIf { it.isNotBlank() } ?: return
                }
                activeBarrierTimeoutJob?.cancel()
                activeScheduledPlayJob?.cancel()

                feed?.let { existingFeed ->
                    feed = existingFeed.copy(
                        nowPlaying = TvTrack(
                            id = preload.track.itemId,
                            title = preload.track.title.ifBlank { "Cargando..." },
                            artist = preload.track.artist,
                            source = preload.track.source,
                            youtubeVideoId = preload.track.youtubeVideoId,
                            storagePath = preload.track.storagePath,
                            thumbnailUrl = null,
                            durationSeconds = 210,
                            voteCount = 0,
                            isKaraoke = preload.track.isKaraoke
                        )
                    )
                }

                // Only hold Ready-Barrier when TV is actively playing audio in BOTH mode
                val tvMutedNow = currentIsMuted || (liveAnchor?.tvMuted ?: feed?.playback?.tvMuted ?: true)
                val cabinaMutedNow = liveAnchor?.cabinaMuted ?: feed?.playback?.cabinaMuted ?: false
                if (tvMutedNow || cabinaMutedNow) {
                    clientRef?.sendReady(preload.barrierId)
                    return
                }

                var readySent = false
                fun sendReadyOnce() {
                    if (readySent) return
                    readySent = true
                    clientRef?.sendReady(preload.barrierId)
                }

                videoController.onVideoCuedCallback = { cuedId ->
                    if (cuedId == preloadKey) {
                        sendReadyOnce()
                    }
                }
                videoController.cueVideo(preloadKey, preload.startPositionSec.toFloat())

                activeBarrierTimeoutJob = coroutineScope.launch {
                    val msLeft = clientRef?.msUntilServerTime(preload.deadlineServerMs) ?: 1400L
                    delay(msLeft.coerceIn(700L, 1750L))
                    sendReadyOnce()
                }
            }

            override fun onGo(go: SyncGoData) {
                activeBarrierTimeoutJob?.cancel()
                activeScheduledPlayJob?.cancel()

                liveAnchor = go.anchor
                if (go.anchor.seq > 0L) lastAnchorSeq = maxOf(lastAnchorSeq, go.anchor.seq)
                if (go.anchor.seekSeq > 0L) lastAnchorSeekSeq = maxOf(lastAnchorSeekSeq, go.anchor.seekSeq)

                val isUpload = go.track.source.equals("upload", ignoreCase = true) ||
                    !go.track.storagePath.isNullOrBlank()
                val goKey = if (isUpload) {
                    go.track.storagePath ?: go.track.itemId
                } else {
                    go.track.youtubeVideoId?.takeIf { it.isNotBlank() } ?: return
                }
                val waitMs = (clientRef?.msUntilServerTime(go.startAtServerMs) ?: 0L).coerceIn(0L, 1200L)

                activeScheduledPlayJob = coroutineScope.launch {
                    if (waitMs > 0L) delay(waitMs)
                    val effectiveMuted = currentIsMuted || go.anchor.tvMuted
                    val effectiveVol = if (effectiveMuted) 0 else go.anchor.volume
                    if (!effectiveMuted) {
                        videoController.startScheduledPlay(
                            videoId = goKey,
                            startSeconds = go.startPositionSec.toFloat(),
                            volume = effectiveVol,
                            isMuted = false
                        )
                    }
                    feed?.let { existingFeed ->
                        feed = existingFeed.copy(
                            nowPlaying = TvTrack(
                                id = go.track.itemId,
                                title = go.track.title.ifBlank { existingFeed.nowPlaying?.title ?: "" },
                                artist = go.track.artist.ifBlank { existingFeed.nowPlaying?.artist ?: "" },
                                source = go.track.source,
                                youtubeVideoId = go.track.youtubeVideoId,
                                storagePath = go.track.storagePath,
                                thumbnailUrl = existingFeed.nowPlaying?.thumbnailUrl,
                                durationSeconds = existingFeed.nowPlaying?.durationSeconds ?: 210,
                                voteCount = existingFeed.nowPlaying?.voteCount ?: 0,
                                isKaraoke = go.track.isKaraoke
                            ),
                            playback = existingFeed.playback.copy(
                                isPaused = go.anchor.isPaused,
                                volume = go.anchor.volume,
                                tvMuted = go.anchor.tvMuted,
                                cabinaMuted = go.anchor.cabinaMuted,
                                karaokeMode = go.anchor.karaokeMode,
                                commandSeq = maxOf(existingFeed.playback.commandSeq, go.anchor.seq),
                                seekSeq = maxOf(existingFeed.playback.seekSeq, go.anchor.seekSeq),
                                positionSeconds = go.startPositionSec.toFloat()
                            )
                        )
                    }
                }
            }

            override fun onPartyEvent(payloadJson: String) {
                try {
                    val p = org.json.JSONObject(payloadJson)
                    val evType = p.optString("type", "")
                    if (evType == "live_dedication") {
                        val msg = p.optString("dedication", "").trim()
                        if (msg.isNotEmpty()) {
                            val guest = if (p.isNull("guestName")) null else p.optString("guestName", "").trim().takeIf { it.isNotEmpty() }
                            feed = feed?.copy(
                                liveDedication = TvLiveDedication(
                                    guestName = guest,
                                    message = msg,
                                    style = p.optString("style", "neon"),
                                    repeats = p.optInt("repeats", 2),
                                    timestamp = System.currentTimeMillis()
                                )
                            )
                        }
                    } else if (evType == "party_skip_vote_passed") {
                        feed = feed?.copy(activeSkipVote = null)
                    } else if (evType == "karaoke_offset") {
                        val nextOffset = p.optDouble("offsetSec", 0.0).toFloat().coerceIn(-15f, 15f)
                        karaokeOffsetSec = nextOffset
                    } else if (evType == "karaoke_override") {
                        val rawMode = p.optString("mode", "auto").trim()
                        karaokeOverrideMode = when (rawMode) {
                            "force_video", "force_lyrics", "off", "auto" -> rawMode
                            else -> "auto"
                        }
                    }
                } catch (_: Exception) {}
            }

            override fun onWorkingLanHostDiscovered(hostLabel: String) {
                val clean = hostLabel.trim()
                if (clean.isNotEmpty() && clean != savedAutoLanHost) {
                    savedAutoLanHost = clean
                    prefs.edit().putString("last_auto_lan_host", clean).apply()
                }
            }
        })
        clientRef = client
        client
    }

    LaunchedEffect(operationMode, localServerStatus.running, localServerStatus.setupCompleted, localServerStatus.venueSlug, localServerStatus.port) {
        if (operationMode == TvOperationMode.STANDALONE_SERVER &&
            localServerStatus.running &&
            localServerStatus.setupCompleted &&
            localServerStatus.venueSlug.isNotBlank()
        ) {
            discoveredLanHub = DiscoveredLanHub(
                host = "127.0.0.1",
                port = localServerStatus.port,
                serviceName = "PonelePlay Local TV",
                mode = "local",
                version = "3.5.0"
            )
            if (venueSlug != localServerStatus.venueSlug || !isPaired) {
                venueSlug = localServerStatus.venueSlug
                isPaired = true
                prefs.edit()
                    .putBoolean("is_tv_paired", true)
                    .putString("venue_slug", localServerStatus.venueSlug)
                    .apply()
            }
        }
    }

    LaunchedEffect(operationMode, lanDiscovery) {
        if (operationMode != TvOperationMode.LOCAL_CLIENT) return@LaunchedEffect
        lanDiscovery.start()
        // Immediately probe saved/manual LAN hosts first, then fall back to full /24 subnet scan
        val autoScanJob = launch {
            val startupPriority = buildList {
                if (manualLanHost.isNotBlank()) add(manualLanHost)
                if (savedAutoLanHost.isNotBlank()) add(savedAutoLanHost)
            }
            if (discoveredLanHub == null && startupPriority.isNotEmpty()) {
                val quickFound = withContext(Dispatchers.IO) {
                    val ports = buildSubnetFallbackPorts(cachedLanPort, listOf(3000, 3001, 3002, 4321))
                    var match: DiscoveredLanHub? = null
                    for (rawHost in startupPriority) {
                        val parsed = SyncClockEstimator.normalizeLanHostAndPort(rawHost, 3000) ?: continue
                        val candidatePorts = buildList {
                            add(parsed.second)
                            ports.forEach { if (it != parsed.second) add(it) }
                        }
                        for (p in candidatePorts) {
                            match = lanDiscovery.probeLanHost(parsed.first, p, 600)
                            if (match != null) break
                        }
                        if (match != null) break
                    }
                    match
                }
                if (quickFound != null) {
                    discoveredLanHub = quickFound
                    val label = "${quickFound.host}:${quickFound.port}"
                    savedAutoLanHost = label
                    prefs.edit().putString("last_auto_lan_host", label).apply()
                }
            }

            delay(1200L)
            if (discoveredLanHub == null) {
                val priority = buildList {
                    if (manualLanHost.isNotBlank()) add(manualLanHost)
                    if (savedAutoLanHost.isNotBlank()) add(savedAutoLanHost)
                    addAll(syncStatus.cloudDiscoveredLanHosts)
                }
                val found = lanDiscovery.scanLocalSubnetForLanHub(
                    priorityHosts = priority,
                    port = 3000,
                    fallbackPorts = buildSubnetFallbackPorts(cachedLanPort, listOf(3000, 3001, 3002, 4321))
                )
                if (found != null) {
                    discoveredLanHub = found
                    val label = "${found.host}:${found.port}"
                    savedAutoLanHost = label
                    prefs.edit().putString("last_auto_lan_host", label).apply()
                }
            }
        }
        try {
            lanDiscovery.discoveredHub.collect { hub ->
                discoveredLanHub = hub
            }
        } finally {
            autoScanJob.cancel()
            lanDiscovery.stop()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            activeBarrierTimeoutJob?.cancel()
            activeScheduledPlayJob?.cancel()
            lanDiscovery.stop()
            syncClient.stop()
        }
    }

    LaunchedEffect(operationMode, isPaired, venueSlug, manualLanHost, discoveredLanHub, cachedLanPort, savedAutoLanHost, localServerStatus.running, localServerStatus.port) {
        if (operationMode == TvOperationMode.UNSELECTED || !isPaired || venueSlug.isBlank()) {
            syncClient.stop()
            return@LaunchedEffect
        }
        if (operationMode == TvOperationMode.STANDALONE_SERVER) {
            if (!localServerStatus.running) {
                syncClient.stop()
                return@LaunchedEffect
            }
            syncClient.configure(
                slug = venueSlug,
                deviceId = "standalone-tv",
                manualLanHost = "127.0.0.1:${localServerStatus.port}",
                discoveredLanHost = "127.0.0.1",
                discoveredLanPort = localServerStatus.port,
                defaultLanPort = localServerStatus.port,
                cloudWsBaseUrl = "",
                savedAutoLanHost = null
            )
            return@LaunchedEffect
        }
        if (discoveredLanHub == null && manualLanHost.isBlank() && savedAutoLanHost.isBlank()) {
            syncClient.stop()
            return@LaunchedEffect
        }
        syncClient.configure(
            slug = venueSlug,
            deviceId = prefs.getString("tv_device_id", "") ?: "",
            manualLanHost = manualLanHost.ifBlank { null },
            discoveredLanHost = discoveredLanHub?.host,
            discoveredLanPort = discoveredLanHub?.port ?: cachedLanPort,
            defaultLanPort = cachedLanPort,
            cloudWsBaseUrl = "",
            savedAutoLanHost = savedAutoLanHost.ifBlank { null }
        )
    }

    val useLegacySupabaseWs = false

    // Intercept Back button
    BackHandler(enabled = true) {
        if (showSettings) {
            onDismissSettings()
        } else {
            onOpenSettings()
        }
    }

    // Background Telemetry Poller: fast only during bootstrap/fallback; slows to 60s when WS Sync is live
    LaunchedEffect(operationMode, serverUrl, venueSlug, isPaired, manualRefreshTick) {
        if (operationMode == TvOperationMode.UNSELECTED || serverUrl.isBlank() || !isPaired || venueSlug.isBlank()) {
            return@LaunchedEffect
        }

        isLoading = feed == null
        while (isActive) {
            withContext(Dispatchers.IO) {
                try {
                    val devId = prefs.getString("tv_device_id", "") ?: ""
                    val query = if (devId.isNotBlank()) "?device_id=${java.net.URLEncoder.encode(devId, "UTF-8")}" else ""
                    val endpoint = "${serverUrl.trimEnd('/')}/api/tv/${venueSlug.trim()}$query"
                    val url = URL(endpoint)
                    val conn = url.openConnection() as HttpURLConnection
                    conn.connectTimeout = 4000
                    conn.readTimeout = 4000
                    conn.requestMethod = "GET"
                    conn.setRequestProperty("Accept", "application/json")

                    if (conn.responseCode in 200..299) {
                        val responseText = conn.inputStream.bufferedReader().use { it.readText() }
                        val parsed = TvFeedParser.parse(responseText)
                        withContext(Dispatchers.Main) {
                            feed = parsed
                            hasError = false
                            errorMessage = null
                            isLoading = false
                            persistSyncConfig(parsed.syncConfig.cloudWsUrl, parsed.syncConfig.lanPort)
                            if (parsed.playback.displayConfigJson != null) {
                                onDisplayConfig(parsed.playback.displayConfigJson)
                            }
                        }
                    } else {
                        withContext(Dispatchers.Main) {
                            if (feed == null) {
                                hasError = true
                                errorMessage = "HTTP ${conn.responseCode}: No se pudo conectar al local"
                            }
                        }
                    }
                    conn.disconnect()
                } catch (e: Exception) {
                    withContext(Dispatchers.Main) {
                        if (feed == null) {
                            hasError = true
                            errorMessage = e.message ?: "Error de red al conectar"
                        }
                    }
                }
            }
            val nextDelayMs = when {
                currentSyncConnected -> 60_000L
                feed == null -> 3_000L
                else -> 8_000L
            }
            delay(nextDelayMs)
        }
    }

    Box(modifier = Modifier.fillMaxSize()) {
        if (operationMode == TvOperationMode.UNSELECTED) {
            TvModeSelectionScreen(
                onSelectMode = { chosen ->
                    operationMode = chosen
                    prefs.edit().putString("tv_operation_mode", chosen.name).apply()
                    feed = null
                    liveAnchor = null
                    showStandaloneQrOverlay = false
                    if (chosen == TvOperationMode.LOCAL_CLIENT) {
                        discoveredLanHub = null
                    }
                },
                modifier = Modifier.fillMaxSize()
            )
        } else if (operationMode == TvOperationMode.STANDALONE_SERVER && (!localServerStatus.setupCompleted || showStandaloneQrOverlay)) {
            TvStandaloneSetupScreen(
                serverStatus = localServerStatus,
                isOverlayAfterSetup = localServerStatus.setupCompleted && showStandaloneQrOverlay,
                onContinueToPlayer = { showStandaloneQrOverlay = false },
                onOpenSettings = onOpenSettings,
                modifier = Modifier.fillMaxSize()
            )
        } else if (operationMode == TvOperationMode.LOCAL_CLIENT && serverUrl.isBlank()) {
            TvLocalClientWaitingScreen(
                manualLanHost = manualLanHost,
                isScanningLan = isScanningLan,
                lanScanStatusText = lanScanStatusText,
                onAutoScanLan = {
                    if (!isScanningLan) {
                        coroutineScope.launch {
                            isScanningLan = true
                            lanScanStatusText = "Buscando servidor local en tu Wi-Fi..."
                            val priority = buildList {
                                if (manualLanHost.isNotBlank()) add(manualLanHost)
                                if (savedAutoLanHost.isNotBlank()) add(savedAutoLanHost)
                            }
                            val found = lanDiscovery.scanLocalSubnetForLanHub(
                                priorityHosts = priority,
                                port = 3000,
                                fallbackPorts = buildSubnetFallbackPorts(cachedLanPort, listOf(3000, 3001, 3002, 4321))
                            )
                            isScanningLan = false
                            if (found != null) {
                                val label = "${found.host}:${found.port}"
                                savedAutoLanHost = label
                                prefs.edit().putString("last_auto_lan_host", label).apply()
                                discoveredLanHub = found
                                lanScanStatusText = "✅ Servidor encontrado en $label"
                            } else {
                                lanScanStatusText = "No se detectó PonelePlay en el Wi-Fi. Ingresá la IP manualmente."
                            }
                        }
                    }
                },
                onSaveManualLanHost = { rawIp ->
                    val cleanIp = rawIp.trim()
                    manualLanHost = cleanIp
                    prefs.edit().putString("lan_hub_host", cleanIp).apply()
                    if (cleanIp.isNotBlank()) {
                        lanScanStatusText = "Probando $cleanIp..."
                        coroutineScope.launch {
                            val found = withContext(Dispatchers.IO) {
                                val parsed = SyncClockEstimator.normalizeLanHostAndPort(cleanIp, 3000) ?: return@withContext null
                                var match: DiscoveredLanHub? = null
                                for (p in listOf(parsed.second, 3000, 3001, 4321).distinct()) {
                                    match = lanDiscovery.probeLanHost(parsed.first, p, 800)
                                    if (match != null) break
                                }
                                match
                            }
                            if (found != null) {
                                val label = "${found.host}:${found.port}"
                                savedAutoLanHost = label
                                prefs.edit().putString("last_auto_lan_host", label).apply()
                                discoveredLanHub = found
                                lanScanStatusText = "✅ Conectado a $label"
                            } else {
                                lanScanStatusText = "⚠️ No respondió PonelePlay en $cleanIp"
                            }
                        }
                    }
                },
                onSwitchToStandalone = {
                    operationMode = TvOperationMode.STANDALONE_SERVER
                    prefs.edit().putString("tv_operation_mode", TvOperationMode.STANDALONE_SERVER.name).apply()
                },
                onOpenSettings = onOpenSettings,
                modifier = Modifier.fillMaxSize()
            )
        } else if (!isPaired || venueSlug.isBlank()) {
            TvPairingScreen(
                serverUrl = serverUrl,
                venueSlug = venueSlug,
                onPaired = { token, deviceId, pairedSlug ->
                    val targetSlug = pairedSlug.ifBlank { venueSlug }
                    if (targetSlug.isNotBlank()) {
                        venueSlug = targetSlug
                        prefs.edit()
                            .putBoolean("is_tv_paired", true)
                            .putString("venue_slug", targetSlug)
                            .putString("tv_player_token", token)
                            .putString("tv_device_id", deviceId)
                            .apply()
                        isPaired = true
                    }
                },
                onOpenSettings = onOpenSettings,
                modifier = Modifier.fillMaxSize()
            )
        } else {
            val rawFeed = feed
            if (rawFeed != null) {
                val effectiveClientUrl = if (
                    operationMode == TvOperationMode.STANDALONE_SERVER &&
                    (rawFeed.clientUrl.contains("127.0.0.1") || rawFeed.clientUrl.contains("localhost")) &&
                    !LanNetworkHelper.isLoopbackHost(localServerStatus.lanIp)
                ) {
                    "${localServerStatus.lanUrl.trimEnd('/')}/p/${rawFeed.venue.slug.ifBlank { venueSlug }}"
                } else {
                    rawFeed.clientUrl
                }
                val currentFeed = if (effectiveClientUrl != rawFeed.clientUrl) {
                    rawFeed.copy(clientUrl = effectiveClientUrl)
                } else {
                    rawFeed
                }
                TvScreen(
                    feed = currentFeed,
                    mode = screenMode,
                    serverUrl = serverUrl,
                    deviceId = prefs.getString("tv_device_id", "") ?: "",
                    showQueue = showQueue,
                    showProposals = showProposals,
                    themeName = themeName,
                    scaleName = scaleName,
                    localIsMuted = isMuted,
                    useLegacySupabaseWs = useLegacySupabaseWs,
                    syncStatus = syncStatus,
                    liveAnchor = liveAnchor,
                    karaokeOffsetSec = karaokeOffsetSec,
                    karaokeOverrideMode = karaokeOverrideMode,
                    estimatedServerMs = { syncClient.estimatedServerMs() },
                    videoController = videoController,
                    onVideoEnded = {
                        // When a Cabina master is actively connected, Cabina owns onTrackEnded (prevents double skip)
                        if (currentSyncStatus.connected && currentSyncStatus.masterCount > 0) {
                            return@TvScreen
                        }
                        val nowElapsed = android.os.SystemClock.elapsedRealtime()
                        val endedKey = currentFeed.nowPlaying?.let {
                            it.youtubeVideoId ?: it.storagePath ?: it.id
                        }.orEmpty()
                        if (!SyncClockEstimator.shouldAllowAutoSkip(
                                nowElapsedMs = nowElapsed,
                                lastAutoSkipAtMs = lastAutoSkipAtMs,
                                endedKey = endedKey,
                                lastAutoSkippedKey = lastAutoSkippedVideoKey
                            )
                        ) {
                            return@TvScreen
                        }
                        lastAutoSkipAtMs = nowElapsed
                        lastAutoSkippedVideoKey = endedKey

                        val endedVideoId = currentFeed.nowPlaying?.youtubeVideoId
                        coroutineScope.launch(Dispatchers.IO) {
                            try {
                                val cmdUrl = URL("${serverUrl.trimEnd('/')}/api/playback/command")
                                val conn = cmdUrl.openConnection() as HttpURLConnection
                                conn.connectTimeout = 4000
                                conn.readTimeout = 4000
                                conn.requestMethod = "POST"
                                conn.doOutput = true
                                conn.setRequestProperty("Content-Type", "application/json")
                                val bodyObj = org.json.JSONObject().apply {
                                    put("slug", venueSlug.trim())
                                    put("command", "skip")
                                    put("payload", org.json.JSONObject().apply {
                                        if (!endedVideoId.isNullOrBlank()) {
                                            put("expectedVideoId", endedVideoId)
                                        }
                                    })
                                }
                                conn.outputStream.use { os ->
                                    os.write(bodyObj.toString().toByteArray(Charsets.UTF_8))
                                }
                                conn.responseCode
                                conn.disconnect()
                            } catch (_: Exception) {}
                        }
                    },
                    onDisplayConfig = onDisplayConfig,
                    modifier = Modifier.fillMaxSize()
                )
            } else if (hasError) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color(0xFF070A13)),
                    contentAlignment = Alignment.Center
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp)
                    ) {
                        Text(
                            text = "⚠️ NO SE PUDO CONECTAR AL LOCAL",
                            color = Color(0xFFF43F5E),
                            fontSize = 20.sp,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = errorMessage ?: "Verificá la conexión a Internet o el slug del local",
                            color = Color(0xFF94A3B8),
                            fontSize = 14.sp
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            TVButton(
                                text = "Abrir Ajustes",
                                onClick = onOpenSettings,
                                isPrimary = true
                            )
                        }
                    }
                }
            } else {
                // Initial loading
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color(0xFF070A13)),
                    contentAlignment = Alignment.Center
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        CircularProgressIndicator(color = Color(0xFF22D3EE))
                        Text(
                            text = "Cargando PonelePlay TV...",
                            color = Color(0xFF94A3B8),
                            fontSize = 14.sp
                        )
                    }
                }
            }
        }

        // Settings Dialog
        TvSettingsDialog(
            isOpen = showSettings,
            currentSlug = venueSlug,
            currentMode = screenMode,
            isMuted = isMuted,
            currentVersionName = currentVersionName,
            syncStatus = syncStatus,
            manualLanHost = manualLanHost,
            isScanningLan = isScanningLan,
            lanScanStatusText = lanScanStatusText,
            operationMode = operationMode,
            standalonePanelUrl = "${localServerStatus.lanUrl.trimEnd('/')}/panel",
            onToggleMode = onToggleMode,
            onToggleMute = onToggleMute,
            onShowStandalonePanelQr = {
                showStandaloneQrOverlay = true
                onDismissSettings()
            },
            onSwitchOperationMode = {
                operationMode = TvOperationMode.UNSELECTED
                prefs.edit().remove("tv_operation_mode").apply()
                showStandaloneQrOverlay = false
                feed = null
                liveAnchor = null
                isPaired = false
                venueSlug = ""
                onDismissSettings()
            },
            onAutoScanLan = {
                if (!isScanningLan) {
                    coroutineScope.launch {
                        isScanningLan = true
                        lanScanStatusText = "Buscando Cabina en tu red Wi-Fi / LAN..."
                        val priority = buildList {
                            if (manualLanHost.isNotBlank()) add(manualLanHost)
                            if (savedAutoLanHost.isNotBlank()) add(savedAutoLanHost)
                            addAll(syncStatus.cloudDiscoveredLanHosts)
                        }
                        val found = lanDiscovery.scanLocalSubnetForLanHub(
                            priorityHosts = priority,
                            port = 3000,
                            fallbackPorts = buildSubnetFallbackPorts(cachedLanPort, listOf(3000, 3001, 3002, 4321))
                        )
                        isScanningLan = false
                        if (found != null) {
                            val label = "${found.host}:${found.port}"
                            savedAutoLanHost = label
                            prefs.edit().putString("last_auto_lan_host", label).apply()
                            discoveredLanHub = found
                            syncClient.forceReconnect()
                            lanScanStatusText = "✅ ¡Cabina encontrada en $label!"
                        } else {
                            lanScanStatusText = "No se encontró PonelePlay Desktop en el Wi-Fi. Verificá que el Firewall de Windows permita PonelePlay y estén en la misma red."
                        }
                    }
                }
            },
            onSaveManualLanHost = { rawIp ->
                val cleanIp = rawIp.trim()
                manualLanHost = cleanIp
                prefs.edit().putString("lan_hub_host", cleanIp).apply()
                if (cleanIp.isBlank()) {
                    lanScanStatusText = null
                } else {
                    lanScanStatusText = "Probando conexión con $cleanIp..."
                    coroutineScope.launch {
                        val found = withContext(Dispatchers.IO) {
                            val parsed = SyncClockEstimator.normalizeLanHostAndPort(cleanIp, 3000) ?: return@withContext null
                            val ports = buildList {
                                add(parsed.second)
                                buildSubnetFallbackPorts(3000).forEach { if (it != parsed.second) add(it) }
                            }
                            var match: DiscoveredLanHub? = null
                            for (p in ports) {
                                match = lanDiscovery.probeLanHost(parsed.first, p, 700)
                                if (match != null) break
                            }
                            match
                        }
                        if (found != null) {
                            val label = "${found.host}:${found.port}"
                            discoveredLanHub = found
                            savedAutoLanHost = label
                            prefs.edit().putString("last_auto_lan_host", label).apply()
                            syncClient.forceReconnect()
                            lanScanStatusText = "✅ ¡Cabina conectada en $label!"
                        } else {
                            lanScanStatusText = "⚠️ No respondió PonelePlay en $cleanIp (verificá el Firewall de Windows y que estén en el mismo Wi-Fi)."
                        }
                    }
                }
            },
            onForceReconnectSync = {
                syncClient.forceReconnect()
            },
            onUnpair = {
                prefs.edit()
                    .putBoolean("is_tv_paired", false)
                    .putString("venue_slug", "")
                    .remove("tv_player_token")
                    .remove("tv_device_id")
                    .apply()
                venueSlug = ""
                isPaired = false
                feed = null
                liveAnchor = null
                onDismissSettings()
            },
            onCheckUpdates = {
                onDismissSettings()
                performCheckUpdates(manual = true)
            },
            onReload = {
                feed = null
                isLoading = true
                manualRefreshTick++
                syncClient.requestStateRefresh()
                onDismissSettings()
            },
            onDismiss = onDismissSettings,
            onExitApp = onExitApp
        )

        // In-App Updater Dialog
        TvUpdateDialog(
            isOpen = updateDialogState != null,
            state = updateDialogState ?: UpdateDialogState.Checking,
            currentVersionName = currentVersionName,
            onStartDownload = { info -> startDownload(info) },
            onInstall = {
                downloadedApkFile?.let { apk ->
                    val installRes = TvAppUpdater.installApk(context, apk)
                    if (installRes.isFailure) {
                        val errMsg = installRes.exceptionOrNull()?.message ?: "Error al abrir el instalador."
                        updateDialogState = UpdateDialogState.Error(errMsg)
                    }
                }
            },
            onRetry = {
                performCheckUpdates(manual = true)
            },
            onDismiss = {
                updateDialogState = null
            }
        )
    }
}
