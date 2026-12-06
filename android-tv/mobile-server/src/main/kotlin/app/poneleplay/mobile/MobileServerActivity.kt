package app.poneleplay.mobile

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.poneleplay.local.service.LocalServerForegroundService
import app.poneleplay.mobile.ui.EmbeddedPanelScreen
import app.poneleplay.mobile.ui.MobileTvGuideScreen
import app.poneleplay.mobile.ui.ServerDashboardScreen
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

class MobileServerActivity : ComponentActivity() {

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* Best-effort notification permission */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        if (!LocalServerForegroundService.status.value.running) {
            LocalServerForegroundService.start(
                context = this,
                hostRole = "android-mobile",
                serviceName = "PonelePlay Mobile Server"
            )
        }

        setContent {
            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = Color(0xFF22D3EE),
                    background = Color(0xFF070A13),
                    surface = Color(0xFF0F1526),
                    onBackground = Color(0xFFEEF2FF),
                    onSurface = Color(0xFFEEF2FF)
                )
            ) {
                val context = LocalContext.current
                val lifecycleOwner = LocalLifecycleOwner.current
                val coroutineScope = rememberCoroutineScope()
                val serverStatus by LocalServerForegroundService.status.collectAsState()
                var activeTab by remember { mutableIntStateOf(0) }
                var rememberedWebView by remember { mutableStateOf<WebView?>(null) }
                var ignoringBattery by remember { mutableStateOf(checkIgnoringBattery(context)) }
                var livePlayback by remember { mutableStateOf<MobileLivePlaybackState?>(null) }
                var openConfigRequested by remember { mutableStateOf(false) }

                LaunchedEffect(serverStatus.running, serverStatus.port) {
                    if (!serverStatus.running) {
                        livePlayback = null
                        return@LaunchedEffect
                    }
                    while (true) {
                        MobilePlaybackClient.fetchLivePlayback(serverStatus.port)?.let { latest ->
                            livePlayback = latest
                        }
                        delay(2000)
                    }
                }

                LaunchedEffect(livePlayback?.trackTitle, livePlayback?.isPaused, serverStatus.running) {
                    while (serverStatus.running && livePlayback?.trackTitle != null && livePlayback?.isPaused == false) {
                        delay(1000)
                        livePlayback?.let { cur ->
                            val nextPos = (cur.positionSeconds + 1.0).coerceAtMost(cur.durationSeconds.toDouble())
                            livePlayback = cur.copy(positionSeconds = nextPos)
                        }
                    }
                }

                LaunchedEffect(activeTab, openConfigRequested) {
                    if (activeTab == 1 && openConfigRequested) {
                        delay(250)
                        rememberedWebView?.evaluateJavascript("window.openConfigTab && window.openConfigTab();", null)
                        delay(900)
                        rememberedWebView?.evaluateJavascript("window.openConfigTab && window.openConfigTab();", null)
                        openConfigRequested = false
                    }
                }

                DisposableEffect(lifecycleOwner) {
                    val observer = LifecycleEventObserver { _, event ->
                        if (event == Lifecycle.Event.ON_RESUME) {
                            ignoringBattery = checkIgnoringBattery(context)
                            LocalServerForegroundService.refresh(context)
                        }
                    }
                    lifecycleOwner.lifecycle.addObserver(observer)
                    onDispose {
                        lifecycleOwner.lifecycle.removeObserver(observer)
                    }
                }

                DisposableEffect(Unit) {
                    onDispose {
                        rememberedWebView?.destroy()
                        rememberedWebView = null
                    }
                }

                BackHandler(enabled = activeTab == 1 && rememberedWebView?.canGoBack() == true) {
                    rememberedWebView?.goBack()
                }

                Scaffold(
                    containerColor = Color(0xFF070A13),
                    bottomBar = {
                        NavigationBar(
                            containerColor = Color(0xFF0F1526),
                            contentColor = Color(0xFFEEF2FF)
                        ) {
                            val tabs = listOf(
                                Triple(0, "📡", "Servidor"),
                                Triple(1, "🎛️", "Cabina"),
                                Triple(2, "📺", "TVs & Info")
                            )
                            tabs.forEach { (idx, icon, label) ->
                                NavigationBarItem(
                                    selected = activeTab == idx,
                                    onClick = { activeTab = idx },
                                    icon = { Text(text = icon, fontSize = 18.sp) },
                                    label = {
                                        Text(
                                            text = label,
                                            fontSize = 11.sp,
                                            fontWeight = if (activeTab == idx) FontWeight.Bold else FontWeight.Normal
                                        )
                                    },
                                    colors = NavigationBarItemDefaults.colors(
                                        selectedIconColor = Color(0xFF22D3EE),
                                        selectedTextColor = Color(0xFF22D3EE),
                                        unselectedIconColor = Color(0xFF94A3B8),
                                        unselectedTextColor = Color(0xFF94A3B8),
                                        indicatorColor = Color(0xFF22D3EE).copy(alpha = 0.16f)
                                    )
                                )
                            }
                        }
                    }
                ) { innerPadding ->
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(innerPadding)
                    ) {
                        when (activeTab) {
                            0 -> ServerDashboardScreen(
                                status = serverStatus,
                                isIgnoringBatteryOptimizations = ignoringBattery,
                                livePlayback = livePlayback,
                                onStartServer = {
                                    LocalServerForegroundService.start(
                                        context = context,
                                        hostRole = "android-mobile",
                                        serviceName = "PonelePlay Mobile Server"
                                    )
                                },
                                onStopServer = {
                                    LocalServerForegroundService.stop(context)
                                },
                                onRefreshNetwork = {
                                    LocalServerForegroundService.refresh(context)
                                },
                                onOpenPanelTab = { activeTab = 1 },
                                onPlaybackCommand = { cmd, payload ->
                                    val targetSlug = livePlayback?.venueSlug?.ifBlank { serverStatus.venueSlug } ?: serverStatus.venueSlug
                                    coroutineScope.launch {
                                        if (MobilePlaybackClient.sendCommand(serverStatus.port, targetSlug, cmd, payload)) {
                                            MobilePlaybackClient.fetchLivePlayback(serverStatus.port)?.let { livePlayback = it }
                                        }
                                    }
                                },
                                onOpenSettingsInPanel = {
                                    openConfigRequested = true
                                    activeTab = 1
                                }
                            )
                            1 -> EmbeddedPanelScreen(
                                status = serverStatus,
                                existingWebView = rememberedWebView,
                                onWebViewCreated = { wv -> rememberedWebView = wv },
                                onStartServer = {
                                    LocalServerForegroundService.start(
                                        context = context,
                                        hostRole = "android-mobile",
                                        serviceName = "PonelePlay Mobile Server"
                                    )
                                }
                            )
                            else -> MobileTvGuideScreen(status = serverStatus)
                        }
                    }
                }
            }
        }
    }

    private fun checkIgnoringBattery(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }
}
