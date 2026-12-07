package app.poneleplay.tv.updater

import junit.framework.TestCase.assertEquals
import org.junit.Test

class TvAppUpdaterTest {

    @Test
    fun buildCandidateBaseUrls_fallsBackToCloudWhenServerUrlIsBlankOrMalformed() {
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("")
        )
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("   ")
        )
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("not-a-valid-url")
        )
    }

    @Test
    fun buildCandidateBaseUrls_ignoresLoopbackUrlsInStandaloneTvMode() {
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("http://127.0.0.1:3000")
        )
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("http://localhost:3000/")
        )
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("http://0.0.0.0:3000")
        )
    }

    @Test
    fun buildCandidateBaseUrls_keepsValidLanHubFirstAndDeduplicatesCloud() {
        assertEquals(
            listOf("http://192.168.1.50:3000", TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("http://192.168.1.50:3000/")
        )
        assertEquals(
            listOf(TvAppUpdater.CLOUD_UPDATE_BASE_URL),
            TvAppUpdater.buildCandidateBaseUrls("${TvAppUpdater.CLOUD_UPDATE_BASE_URL}/")
        )
    }
}
