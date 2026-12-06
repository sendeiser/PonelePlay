package app.poneleplay.local.network

import java.net.Inet4Address
import java.net.NetworkInterface

object LanNetworkHelper {
    fun detectPreferredLanIp(): String {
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
        return candidates.maxByOrNull { it.first }?.second ?: "127.0.0.1"
    }
}
