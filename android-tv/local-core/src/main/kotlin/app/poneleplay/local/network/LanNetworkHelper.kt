package app.poneleplay.local.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.wifi.WifiManager
import android.os.Build
import java.net.Inet4Address
import java.net.NetworkInterface

object LanNetworkHelper {

    fun isLoopbackHost(host: String?): Boolean {
        val clean = host?.trim()?.lowercase().orEmpty()
        return clean.isBlank() ||
            clean == "0.0.0.0" ||
            clean == "127.0.0.1" ||
            clean == "localhost" ||
            clean == "::1" ||
            clean == "0:0:0:0:0:0:0:1"
    }

    fun detectPreferredLanIp(context: Context? = null): String {
        val candidates = mutableListOf<Pair<Int, String>>()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
            for (iface in ifaces) {
                if (!iface.isUp || iface.isLoopback || iface.isVirtual) continue
                val name = iface.name.lowercase()
                val baseScore = when {
                    name.startsWith("eth") || name.startsWith("wlan") || name.startsWith("en") -> 20
                    name.startsWith("ap") || name.startsWith("swlan") || name.contains("softap") || name.startsWith("rndis") -> 15
                    name.contains("tun") || name.contains("rmnet") || name.contains("p2p") -> -10
                    else -> 5
                }
                for (addr in iface.inetAddresses.toList()) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (isLoopbackHost(ip)) continue
                        val score = baseScore + when {
                            ip.startsWith("192.168.") -> 30
                            ip.startsWith("10.") -> 20
                            ip.startsWith("172.") -> 15
                            ip.startsWith("169.254.") -> -50
                            else -> 0
                        }
                        candidates.add(score to ip)
                    }
                }
            }
        } catch (_: Exception) {}

        val best = candidates.maxByOrNull { it.first }?.second
        if (!best.isNullOrBlank() && !isLoopbackHost(best)) {
            return best
        }

        if (context != null) {
            detectViaAndroidApis(context)?.let { return it }
        }
        return "127.0.0.1"
    }

    private fun detectViaAndroidApis(context: Context): String? {
        try {
            val appCtx = context.applicationContext
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val cm = appCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                val active = cm?.activeNetwork
                val linkProps = cm?.getLinkProperties(active)
                val ipFromLink = linkProps?.linkAddresses
                    ?.mapNotNull { it.address as? Inet4Address }
                    ?.firstOrNull { !it.isLoopbackAddress && !isLoopbackHost(it.hostAddress) }
                    ?.hostAddress
                if (!ipFromLink.isNullOrBlank()) return ipFromLink
            }
        } catch (_: Throwable) {}

        try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            @Suppress("DEPRECATION")
            val ipInt = wm?.connectionInfo?.ipAddress ?: 0
            if (ipInt != 0) {
                val formatted = String.format(
                    "%d.%d.%d.%d",
                    ipInt and 0xff,
                    ipInt shr 8 and 0xff,
                    ipInt shr 16 and 0xff,
                    ipInt shr 24 and 0xff
                )
                if (!isLoopbackHost(formatted)) return formatted
            }
        } catch (_: Throwable) {}

        return null
    }
}
