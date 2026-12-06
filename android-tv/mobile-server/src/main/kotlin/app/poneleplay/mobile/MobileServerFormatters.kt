package app.poneleplay.mobile

object MobileServerFormatters {

    fun buildPanelUrl(lanUrl: String): String {
        val base = lanUrl.trim().trimEnd('/')
        return "$base/panel"
    }

    fun buildGuestUrl(lanUrl: String, venueSlug: String): String? {
        val slug = venueSlug.trim()
        if (slug.isBlank()) return null
        val base = lanUrl.trim().trimEnd('/')
        return "$base/p/$slug"
    }

    fun buildLocalWebViewPanelUrl(port: Int): String {
        val safePort = port.coerceIn(1, 65535)
        return "http://127.0.0.1:$safePort/panel"
    }

    fun formatLicenseBadge(status: String, remainingDays: Int): String {
        return when (status.trim().lowercase()) {
            "active" -> "Activa"
            "trial" -> "Demo ${remainingDays.coerceAtLeast(0)}d"
            else -> "Expirada"
        }
    }

    fun isLoopbackOnlyIp(lanIp: String): Boolean {
        val clean = lanIp.trim()
        return clean.isBlank() || clean == "127.0.0.1" || clean == "0.0.0.0"
    }
}
