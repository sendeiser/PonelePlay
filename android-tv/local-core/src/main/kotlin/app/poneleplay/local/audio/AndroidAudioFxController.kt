package app.poneleplay.local.audio

import android.media.audiofx.Equalizer
import android.media.audiofx.LoudnessEnhancer
import org.json.JSONObject
import kotlin.math.roundToInt

data class AudioEqConfig(
    val enabled: Boolean = false,
    val preampDb: Double = 0.0,
    val bands: Map<String, Double> = DEFAULT_BANDS,
    val limiterEnabled: Boolean = true,
    val preset: String = "flat",
    val boostDisclaimerAccepted: Boolean = false,
    val boostDisclaimerAcceptedAt: String? = null
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("enabled", enabled)
        put("preampDb", preampDb)
        put("bands", JSONObject().apply {
            BAND_IDS.forEach { id -> put(id, bands[id] ?: 0.0) }
        })
        put("limiterEnabled", limiterEnabled)
        put("preset", preset)
        put("boostDisclaimerAccepted", boostDisclaimerAccepted)
        if (boostDisclaimerAcceptedAt != null) {
            put("boostDisclaimerAcceptedAt", boostDisclaimerAcceptedAt)
        } else {
            put("boostDisclaimerAcceptedAt", JSONObject.NULL)
        }
    }

    companion object {
        val BAND_IDS = listOf("60", "170", "400", "1000", "3500", "10000")
        val DEFAULT_BANDS = BAND_IDS.associateWith { 0.0 }
        const val SAFE_MAX_PREAMP_DB = 6.0
        const val EXTREME_MAX_PREAMP_DB = 18.0
    }
}

object EqConfigSanitizer {
    private val BAND_FREQS = mapOf(
        "60" to 60_000,
        "170" to 170_000,
        "400" to 400_000,
        "1000" to 1_000_000,
        "3500" to 3_500_000,
        "10000" to 10_000_000
    )

    private fun clamp(v: Double, min: Double, max: Double): Double {
        if (!v.isFinite()) return 0.0
        return v.coerceIn(min, max)
    }

    private fun roundHalf(v: Double): Double = (v * 2.0).roundToInt() / 2.0

    /**
     * Strictly clamps preamp to +6 dB unless `boostDisclaimerAccepted == true` (up to +18 dB).
     */
    fun sanitize(raw: JSONObject?): AudioEqConfig {
        if (raw == null) return AudioEqConfig()
        val accepted = raw.optBoolean("boostDisclaimerAccepted", false)
        val maxPreamp = if (accepted) AudioEqConfig.EXTREME_MAX_PREAMP_DB else AudioEqConfig.SAFE_MAX_PREAMP_DB
        val rawBands = raw.optJSONObject("bands")
        val bands = AudioEqConfig.BAND_IDS.associateWith { id ->
            roundHalf(clamp(rawBands?.optDouble(id, 0.0) ?: 0.0, -12.0, 12.0))
        }
        return AudioEqConfig(
            enabled = raw.optBoolean("enabled", false),
            preampDb = roundHalf(clamp(raw.optDouble("preampDb", 0.0), -12.0, maxPreamp)),
            bands = bands,
            limiterEnabled = raw.optBoolean("limiterEnabled", true),
            preset = raw.optString("preset", "flat"),
            boostDisclaimerAccepted = accepted,
            boostDisclaimerAcceptedAt = if (accepted && !raw.isNull("boostDisclaimerAcceptedAt")) {
                raw.optString("boostDisclaimerAcceptedAt").takeIf { it.isNotBlank() }
            } else null
        )
    }

    fun frequencyMilliHz(bandId: String): Int = BAND_FREQS[bandId] ?: 1_000_000
}

/**
 * Applies 6-band EQ + dB LoudnessEnhancer gain on Android audio session 0 (global output mix)
 * gracefully degrading if a TV Box omits hardware AudioFX.
 */
class AndroidAudioFxController {
    private var eq: Equalizer? = null
    private var loudness: LoudnessEnhancer? = null

    @Synchronized
    fun apply(config: AudioEqConfig) {
        try {
            if (!config.enabled) {
                eq?.enabled = false
                loudness?.enabled = false
                return
            }
            val activeEq = eq ?: Equalizer(0, 0).also { eq = it }
            activeEq.enabled = true
            val minLevel = activeEq.bandLevelRange[0].toInt()
            val maxLevel = activeEq.bandLevelRange[1].toInt()
            val bandCount = activeEq.numberOfBands.toInt()
            for (b in 0 until bandCount) {
                val freqMhz = activeEq.getCenterFreq(b.toShort())
                val nearestId = EqConfigSanitizer.run {
                    AudioEqConfig.BAND_IDS.minByOrNull { id ->
                        kotlin.math.abs(frequencyMilliHz(id) - freqMhz)
                    } ?: "1000"
                }
                val db = config.bands[nearestId] ?: 0.0
                val mb = (db * 100.0).roundToInt().coerceIn(minLevel, maxLevel)
                activeEq.setBandLevel(b.toShort(), mb.toShort())
            }

            val targetGainMb = (config.preampDb * 100.0).roundToInt()
            if (targetGainMb > 0) {
                val activeLoud = loudness ?: LoudnessEnhancer(0).also { loudness = it }
                activeLoud.setTargetGain(targetGainMb.coerceIn(0, 1800))
                activeLoud.enabled = true
            } else {
                loudness?.enabled = false
            }
        } catch (_: Throwable) {
            // Device may restrict session-0 AudioFX on some TV boxes; safely no-op
        }
    }

    @Synchronized
    fun release() {
        try { eq?.release() } catch (_: Throwable) {}
        try { loudness?.release() } catch (_: Throwable) {}
        eq = null
        loudness = null
    }
}
