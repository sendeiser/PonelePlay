package app.poneleplay.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileServerFormattersTest {

    @Test
    fun buildsPanelGuestAndLocalWebViewUrls() {
        assertEquals(
            "http://192.168.1.44:3000/panel",
            MobileServerFormatters.buildPanelUrl("http://192.168.1.44:3000/")
        )
        assertEquals(
            "http://192.168.1.44:3000/p/bar-norte",
            MobileServerFormatters.buildGuestUrl("http://192.168.1.44:3000/", " bar-norte ")
        )
        assertNull(MobileServerFormatters.buildGuestUrl("http://192.168.1.44:3000", "   "))
        assertEquals(
            "http://127.0.0.1:3001/panel",
            MobileServerFormatters.buildLocalWebViewPanelUrl(3001)
        )
    }

    @Test
    fun formatsLicenseBadgesAndDetectsLoopbackIp() {
        assertEquals("Activa", MobileServerFormatters.formatLicenseBadge("active", 365))
        assertEquals("Demo 7d", MobileServerFormatters.formatLicenseBadge("trial", 7))
        assertEquals("Expirada", MobileServerFormatters.formatLicenseBadge("expired", 0))

        assertTrue(MobileServerFormatters.isLoopbackOnlyIp("127.0.0.1"))
        assertTrue(MobileServerFormatters.isLoopbackOnlyIp("0.0.0.0"))
        assertTrue(MobileServerFormatters.isLoopbackOnlyIp(""))
        assertFalse(MobileServerFormatters.isLoopbackOnlyIp("192.168.43.1"))
    }
}
