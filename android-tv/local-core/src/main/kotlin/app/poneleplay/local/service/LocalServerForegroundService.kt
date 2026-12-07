package app.poneleplay.local.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import java.util.concurrent.atomic.AtomicBoolean
import app.poneleplay.local.audio.AndroidAudioFxController
import app.poneleplay.local.auth.LocalAuthService
import app.poneleplay.local.db.AndroidSqliteDriver
import app.poneleplay.local.db.LocalSchema
import app.poneleplay.local.license.LocalLicenseService
import app.poneleplay.local.license.MachineIdProvider
import app.poneleplay.local.network.LanNetworkHelper
import app.poneleplay.local.repo.LocalVenueRepository
import app.poneleplay.local.server.LocalHttpServer
import app.poneleplay.local.sync.LocalSyncRoomEngine
import app.poneleplay.local.youtube.YouTubeSearchService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class LocalServerStatus(
    val running: Boolean = false,
    val port: Int = 3000,
    val lanIp: String = "127.0.0.1",
    val lanUrl: String = "http://127.0.0.1:3000",
    val setupCompleted: Boolean = false,
    val venueSlug: String = "",
    val venueName: String = "",
    val machineId: String = "",
    val licenseStatus: String = "trial",
    val remainingDays: Int = 7,
    val error: String? = null,
    val connectedTvs: Int = 0,
    val connectedGuests: Int = 0,
    val hostRole: String = "android-tv"
)

class LocalServerForegroundService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var driver: AndroidSqliteDriver? = null
    private var httpServer: LocalHttpServer? = null
    private var authService: LocalAuthService? = null
    private var licenseService: LocalLicenseService? = null
    private var audioFx: AndroidAudioFxController? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var nsdManager: NsdManager? = null
    private var nsdRegistrationListener: NsdManager.RegistrationListener? = null
    private val booted = AtomicBoolean(false)
    private var syncEngineRef: LocalSyncRoomEngine? = null
    private var currentHostRole: String = "android-tv"
    private var currentServiceName: String = "PonelePlay Local TV"
    @Volatile private var lastNotificationText: String = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        startForeground(NOTIFICATION_ID, buildNotification("Iniciando servidor local PonelePlay..."))
        acquireLocks()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_REFRESH -> {
                serviceScope.launch {
                    refreshStatusSnapshot()
                }
                return START_STICKY
            }
        }
        if (booted.compareAndSet(false, true)) {
            currentHostRole = intent?.getStringExtra(EXTRA_HOST_ROLE)?.ifBlank { "android-tv" } ?: "android-tv"
            currentServiceName = intent?.getStringExtra(EXTRA_SERVICE_NAME)?.ifBlank { "PonelePlay Local TV" } ?: "PonelePlay Local TV"
            serviceScope.launch {
                bootLocalServer()
            }
        }
        return START_STICKY
    }

    private fun bootLocalServer() {
        try {
            val dbDriver = AndroidSqliteDriver(applicationContext)
            LocalSchema.ensureSchema(dbDriver)
            val machineId = MachineIdProvider.getOrCreateMachineId(applicationContext)
            val lic = LocalLicenseService(dbDriver, machineId).apply { ensureInitialized() }
            val auth = LocalAuthService(dbDriver)
            val syncEngine = LocalSyncRoomEngine(onPresenceChanged = { refreshStatusSnapshot() })
            val yt = YouTubeSearchService(dbDriver)
            val repo = LocalVenueRepository(dbDriver, lic)
            val fx = AndroidAudioFxController()

            val srv = LocalHttpServer(
                authService = auth,
                licenseService = lic,
                repo = repo,
                youtubeSearch = yt,
                syncEngine = syncEngine,
                assetLoader = { path ->
                    try {
                        applicationContext.assets.open(path).use { it.readBytes() }
                    } catch (_: Exception) {
                        null
                    }
                },
                onEqChanged = { eqCfg -> fx.apply(eqCfg) },
                onServerEvent = { refreshStatusSnapshot() },
                hostPlatform = currentHostRole,
                lanIpProvider = { LanNetworkHelper.detectPreferredLanIp(applicationContext) }
            )

            val port = srv.start()
            driver = dbDriver
            httpServer = srv
            authService = auth
            licenseService = lic
            audioFx = fx
            syncEngineRef = syncEngine

            fx.apply(repo.getEqConfig())
            registerMdnsService(port)
            refreshStatusSnapshot()
        } catch (ex: Exception) {
            Log.e(TAG, "Error booting local server", ex)
            _status.value = LocalServerStatus(
                running = false,
                hostRole = currentHostRole,
                error = ex.message ?: "Error al iniciar servidor local"
            )
        }
    }

    private fun refreshStatusSnapshot() {
        val srv = httpServer ?: return
        val auth = authService ?: return
        val lic = licenseService ?: return
        val lanIp = LanNetworkHelper.detectPreferredLanIp(applicationContext)
        val port = srv.boundPort
        val venue = auth.getPrimaryVenueInfo()
        val licInfo = lic.getStatus()
        val (tvs, guests) = syncEngineRef?.getTotalConnectedCounts() ?: (0 to 0)
        _status.value = LocalServerStatus(
            running = true,
            port = port,
            lanIp = lanIp,
            lanUrl = "http://$lanIp:$port",
            setupCompleted = auth.isSetupCompleted(),
            venueSlug = venue?.first.orEmpty(),
            venueName = venue?.second.orEmpty(),
            machineId = lic.machineId,
            licenseStatus = licInfo.status,
            remainingDays = licInfo.remainingDays,
            error = null,
            connectedTvs = tvs,
            connectedGuests = guests,
            hostRole = currentHostRole
        )
        val nextNotifText = "Activo en http://$lanIp:$port/panel"
        if (nextNotifText != lastNotificationText) {
            lastNotificationText = nextNotifText
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIFICATION_ID, buildNotification(nextNotifText))
            } catch (_: Throwable) {}
        }
    }

    private fun registerMdnsService(port: Int) {
        try {
            val mgr = applicationContext.getSystemService(Context.NSD_SERVICE) as NsdManager
            val info = NsdServiceInfo().apply {
                serviceName = currentServiceName
                serviceType = "_poneleplay._tcp."
                setPort(port)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    setAttribute("mode", "local")
                    setAttribute("version", "3.5.6")
                    setAttribute("port", port.toString())
                    setAttribute("host", currentHostRole)
                }
            }
            val listener = object : NsdManager.RegistrationListener {
                override fun onServiceRegistered(nsdServiceInfo: NsdServiceInfo) {}
                override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
                override fun onServiceUnregistered(arg0: NsdServiceInfo) {}
                override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
            }
            mgr.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
            nsdManager = mgr
            nsdRegistrationListener = listener
        } catch (_: Throwable) {
            // Non-blocking mDNS registration
        }
    }

    private fun acquireLocks() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PonelePlay::LocalServerWake")
                .apply { acquire() }
        } catch (_: Throwable) {}
        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm.createWifiLock(mode, "PonelePlay::LocalServerWifi").apply { acquire() }
        } catch (_: Throwable) {}
    }

    override fun onDestroy() {
        nsdRegistrationListener?.let { listener ->
            try { nsdManager?.unregisterService(listener) } catch (_: Throwable) {}
        }
        try { httpServer?.stop() } catch (_: Throwable) {}
        try { audioFx?.release() } catch (_: Throwable) {}
        try { wakeLock?.let { if (it.isHeld) it.release() } } catch (_: Throwable) {}
        try { wifiLock?.let { if (it.isHeld) it.release() } } catch (_: Throwable) {}
        _status.value = LocalServerStatus(running = false)
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Servidor Local PonelePlay",
                NotificationManager.IMPORTANCE_LOW
            )
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val contentIntent = launchIntent?.let {
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
            PendingIntent.getActivity(this, 0, it, flags)
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("PonelePlay Local")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .apply { if (contentIntent != null) setContentIntent(contentIntent) }
            .build()
    }

    companion object {
        private const val TAG = "PonelePlayLocalSvc"
        private const val CHANNEL_ID = "poneleplay_local_server"
        private const val NOTIFICATION_ID = 3501
        private const val ACTION_STOP = "app.poneleplay.local.STOP"
        const val ACTION_REFRESH = "app.poneleplay.local.REFRESH"
        const val EXTRA_HOST_ROLE = "app.poneleplay.local.HOST_ROLE"
        const val EXTRA_SERVICE_NAME = "app.poneleplay.local.SERVICE_NAME"

        private val _status = MutableStateFlow(LocalServerStatus())
        val status: StateFlow<LocalServerStatus> = _status.asStateFlow()

        fun start(
            context: Context,
            hostRole: String = "android-tv",
            serviceName: String = "PonelePlay Local TV"
        ) {
            val intent = Intent(context, LocalServerForegroundService::class.java).apply {
                putExtra(EXTRA_HOST_ROLE, hostRole)
                putExtra(EXTRA_SERVICE_NAME, serviceName)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun refresh(context: Context) {
            if (!status.value.running) return
            val intent = Intent(context, LocalServerForegroundService::class.java).apply {
                action = ACTION_REFRESH
            }
            context.startService(intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LocalServerForegroundService::class.java))
        }
    }
}
