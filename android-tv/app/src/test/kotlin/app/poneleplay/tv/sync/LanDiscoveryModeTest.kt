package app.poneleplay.tv.sync

import junit.framework.TestCase.assertEquals
import junit.framework.TestCase.assertFalse
import junit.framework.TestCase.assertNull
import junit.framework.TestCase.assertTrue
import org.junit.Test

class LanDiscoveryModeTest {
    @Test
    fun parseDiscoveredLanHubAttributes_parsesLocalModeVersionAndPortSafely() {
        val parsed = parseDiscoveredLanHubAttributes(
            mapOf(
                "mode" to "  LOCAL ".toByteArray(Charsets.UTF_8),
                "version" to " 2.1.0 ".toByteArray(Charsets.UTF_8),
                "port" to "3000".toByteArray(Charsets.UTF_8)
            )
        )

        assertEquals("local", parsed.mode)
        assertEquals("2.1.0", parsed.version)
        assertEquals(3000, parsed.txtPort)
    }

    @Test
    fun parseDiscoveredLanHubAttributes_defaultsToHybridWhenMissingOrNull() {
        val fromNull = parseDiscoveredLanHubAttributes(null)
        assertEquals("hybrid", fromNull.mode)
        assertEquals("", fromNull.version)
        assertNull(fromNull.txtPort)

        val fromMissingKeys = parseDiscoveredLanHubAttributes(
            mapOf(
                "mode" to null,
                "version" to null,
                "port" to "invalid".toByteArray(Charsets.UTF_8)
            )
        )
        assertEquals("hybrid", fromMissingKeys.mode)
        assertEquals("", fromMissingKeys.version)
        assertNull(fromMissingKeys.txtPort)

        val fromExplicitHybrid = parseDiscoveredLanHubAttributes(
            mapOf(
                "mode" to "hybrid".toByteArray(Charsets.UTF_8),
                "version" to "1.0.0".toByteArray(Charsets.UTF_8)
            )
        )
        assertEquals("hybrid", fromExplicitHybrid.mode)
        assertEquals("1.0.0", fromExplicitHybrid.version)
    }

    @Test
    fun discoveredLanHub_defaultsAndUrlBuildersMatchLocalAndHybridModes() {
        val hybridHub = DiscoveredLanHub(
            host = "192.168.1.50",
            port = 4321,
            serviceName = "Cabina LAN"
        )
        assertEquals("hybrid", hybridHub.mode)
        assertEquals("", hybridHub.version)
        assertFalse(hybridHub.isLocalMode)
        assertEquals("http://192.168.1.50:4321", hybridHub.toHttpBaseUrl())
        assertEquals("ws://192.168.1.50:4321/ws/sync", hybridHub.toWsBaseUrl())

        val localHub = DiscoveredLanHub(
            host = "192.168.1.42",
            port = 3000,
            serviceName = "PonelePlay Local",
            mode = "local",
            version = "1.5.0"
        )
        assertTrue(localHub.isLocalMode)
        assertEquals("http://192.168.1.42:3000", localHub.toHttpBaseUrl())
        assertEquals("ws://192.168.1.42:3000/ws/sync", localHub.toWsBaseUrl())
    }

    @Test
    fun effectiveEndpoints_autoSwitchToLocalWithoutCloudWhilePreservingHybrid() {
        val localHub = DiscoveredLanHub(
            host = "192.168.1.42",
            port = 3000,
            serviceName = "PonelePlay Local",
            mode = "local",
            version = "1.5.0"
        )

        val localServerUrl = resolveEffectiveServerUrl(localHub)
        val localCloudWsUrl = resolveEffectiveCloudWsBaseUrl(localHub)
        assertEquals("http://192.168.1.42:3000", localServerUrl)
        assertEquals("", localCloudWsUrl)

        val localCandidates = SyncClockEstimator.buildCandidates(
            slug = "mi-bar",
            clientId = "tv-1",
            deviceId = "dev-1",
            manualLanHost = null,
            discoveredLanHost = localHub.host,
            discoveredLanPort = localHub.port,
            defaultLanPort = 4321,
            cloudWsBaseUrl = localCloudWsUrl
        )
        assertEquals(1, localCandidates.size)
        assertEquals(SyncTransportMode.LAN, localCandidates[0].transport)
        assertEquals(
            "ws://192.168.1.42:3000/ws/mi-bar?role=tv&clientId=tv-1&deviceId=dev-1",
            localCandidates[0].url
        )

        // Hybrid hub keeps cloud serverUrl & cloud WS failover intact
        val hybridHub = DiscoveredLanHub(
            host = "192.168.1.50",
            port = 4321,
            serviceName = "Cabina LAN",
            mode = "hybrid"
        )
        assertEquals("https://poneleplay.netlify.app", resolveEffectiveServerUrl(hybridHub))
        assertEquals(
            "wss://poneleplay-sync.martinsgons709.workers.dev",
            resolveEffectiveCloudWsBaseUrl(hybridHub)
        )
        assertEquals("https://poneleplay.netlify.app", resolveEffectiveServerUrl(null))
    }

    @Test
    fun buildSubnetFallbackPorts_returnsUniqueOrderedPortsIncludingCachedAndLocalRange() {
        assertEquals(
            listOf(3004, 3000, 3001, 3002, 4321),
            buildSubnetFallbackPorts(3004)
        )
        assertEquals(
            listOf(3000, 3001, 3002, 4321),
            buildSubnetFallbackPorts(3000)
        )
        assertEquals(
            listOf(4321, 3000, 3001, 3002),
            buildSubnetFallbackPorts(4321)
        )
        assertEquals(
            listOf(3000, 3001, 3002, 4321),
            buildSubnetFallbackPorts(-1)
        )
    }
}
