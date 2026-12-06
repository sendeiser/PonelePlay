package app.poneleplay.local.license

import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64

data class LicenseLimits(
    val maxTvs: Int,
    val maxGuests: Int
)

data class LicenseTokenPayload(
    val version: Int,
    val licenseId: String?,
    val machineId: String,
    val plan: String,
    val issuedAtMs: Long?,
    val expiresAtMs: Long?,
    val limits: LicenseLimits
)

sealed class LicenseVerifyResult {
    data class Valid(val payload: LicenseTokenPayload) : LicenseVerifyResult()
    data class Expired(val payload: LicenseTokenPayload, val message: String) : LicenseVerifyResult()
    data class Invalid(val code: String, val message: String) : LicenseVerifyResult()
}

/**
 * Offline Ed25519 verification for `PPL1.<payload_b64url>.<sig_b64url>` keys using BouncyCastle
 * lightweight crypto APIs (compatible across Android API 24+ and JVM tests).
 */
object Ed25519LicenseVerifier {
    const val LICENSE_KEY_PREFIX = "PPL1"
    const val CLOCK_ROLLBACK_TOLERANCE_MS = 300_000L
    const val TRIAL_DURATION_MS = 7L * 24L * 60L * 60L * 1000L
    val TRIAL_LIMITS = LicenseLimits(maxTvs = 1, maxGuests = 15)

    // Matches EMBEDDED_PUBLIC_KEY_PEM in src/lib/local/license/constants.ts
    const val EMBEDDED_PUBLIC_KEY_PEM =
        "-----BEGIN PUBLIC KEY-----\n" +
            "MCowBQYDK2VwAyEAwfFVbfmtzbt3HUWiFZesJWokwmCil1SKKGgJCM+HODE=\n" +
            "-----END PUBLIC KEY-----"

    private val SPKI_ED25519_PREFIX = byteArrayOf(
        0x30, 0x2A, 0x30, 0x05, 0x06, 0x03, 0x2B, 0x65, 0x70, 0x03, 0x21, 0x00
    )
    private val B64URL_RE = Regex("^[A-Za-z0-9_-]+$")
    private val MACHINE_ID_RE = Regex("^[0-9a-f]{64}$")

    private val urlDecoder = Base64.getUrlDecoder()
    private val urlEncoderNoPad = Base64.getUrlEncoder().withoutPadding()
    private val mimeDecoder = Base64.getMimeDecoder()

    fun parsePublicKeyRaw32(pem: String = EMBEDDED_PUBLIC_KEY_PEM): ByteArray? {
        val body = pem.lines()
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("-----") }
            .joinToString("")
        if (body.isEmpty()) return null
        val der = try {
            mimeDecoder.decode(body)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (der.size != SPKI_ED25519_PREFIX.size + 32) return null
        for (i in SPKI_ED25519_PREFIX.indices) {
            if (der[i] != SPKI_ED25519_PREFIX[i]) return null
        }
        return der.copyOfRange(SPKI_ED25519_PREFIX.size, der.size)
    }

    fun verify(
        key: String?,
        expectedMachineId: String,
        publicKeyPem: String = EMBEDDED_PUBLIC_KEY_PEM,
        nowMs: Long = System.currentTimeMillis()
    ): LicenseVerifyResult {
        if (key.isNullOrBlank()) {
            return LicenseVerifyResult.Invalid("INVALID_FORMAT", "Formato de clave de licencia inválido.")
        }
        val parts = key.trim().split(".")
        if (parts.size != 3 || parts[0] != LICENSE_KEY_PREFIX || parts[1].isEmpty() || parts[2].isEmpty()) {
            return LicenseVerifyResult.Invalid("INVALID_FORMAT", "Formato de clave de licencia inválido.")
        }

        val payloadB64Url = parts[1]
        val sigB64Url = parts[2]
        if (!B64URL_RE.matches(payloadB64Url) || !B64URL_RE.matches(sigB64Url)) {
            return LicenseVerifyResult.Invalid("INVALID_SIGNATURE", "Firma criptográfica de licencia inválida.")
        }

        val sigBytes = try {
            urlDecoder.decode(sigB64Url)
        } catch (_: IllegalArgumentException) {
            return LicenseVerifyResult.Invalid("INVALID_SIGNATURE", "Firma criptográfica de licencia inválida.")
        }

        if (sigBytes.size != 64 || urlEncoderNoPad.encodeToString(sigBytes) != sigB64Url) {
            return LicenseVerifyResult.Invalid("INVALID_SIGNATURE", "Firma criptográfica de licencia inválida.")
        }

        val pubRaw = parsePublicKeyRaw32(publicKeyPem)
            ?: return LicenseVerifyResult.Invalid("INVALID_SIGNATURE", "Clave pública de licencia inválida.")

        val signingInput = "$LICENSE_KEY_PREFIX.$payloadB64Url".toByteArray(Charsets.UTF_8)
        val sigOk = try {
            val signer = Ed25519Signer()
            signer.init(false, Ed25519PublicKeyParameters(pubRaw, 0))
            signer.update(signingInput, 0, signingInput.size)
            signer.verifySignature(sigBytes)
        } catch (_: Exception) {
            false
        }

        if (!sigOk) {
            return LicenseVerifyResult.Invalid("INVALID_SIGNATURE", "Firma criptográfica de licencia inválida.")
        }

        val payloadJson = try {
            val decodedBytes = urlDecoder.decode(payloadB64Url)
            JSONObject(String(decodedBytes, Charsets.UTF_8))
        } catch (_: Exception) {
            return LicenseVerifyResult.Invalid("INVALID_PAYLOAD", "Contenido de licencia inválido.")
        }

        val machineId = payloadJson.optString("machineId", "").trim()
        val plan = payloadJson.optString("plan", "").trim()
        val limitsObj = payloadJson.optJSONObject("limits")
        if (!MACHINE_ID_RE.matches(machineId) || plan.isEmpty() || limitsObj == null) {
            return LicenseVerifyResult.Invalid("INVALID_PAYLOAD", "Contenido de licencia incompleto.")
        }

        val maxTvs = limitsObj.optInt("maxTvs", -1)
        val maxGuests = limitsObj.optInt("maxGuests", -1)
        if (maxTvs < 1 || maxGuests < 1) {
            return LicenseVerifyResult.Invalid("INVALID_PAYLOAD", "Límites de licencia inválidos.")
        }

        val issuedAtMs = if (payloadJson.has("issuedAt") && !payloadJson.isNull("issuedAt")) {
            payloadJson.optLong("issuedAt", 0L).takeIf { it > 0L }
        } else null
        val expiresAtMs = if (payloadJson.has("expiresAt") && !payloadJson.isNull("expiresAt")) {
            payloadJson.optLong("expiresAt", -1L).takeIf { it >= 0L }
                ?: return LicenseVerifyResult.Invalid("INVALID_PAYLOAD", "Fecha de expiración inválida.")
        } else null

        val normExpected = expectedMachineId.trim().lowercase()
        val normActual = machineId.lowercase()
        if (!MessageDigest.isEqual(normExpected.toByteArray(), normActual.toByteArray())) {
            return LicenseVerifyResult.Invalid(
                "MACHINE_MISMATCH",
                "Esta licencia pertenece a otro equipo (machineId distinto)."
            )
        }

        val payload = LicenseTokenPayload(
            version = payloadJson.optInt("v", 1),
            licenseId = payloadJson.optString("licenseId", "").takeIf { it.isNotBlank() },
            machineId = normActual,
            plan = plan,
            issuedAtMs = issuedAtMs,
            expiresAtMs = expiresAtMs,
            limits = LicenseLimits(maxTvs = maxTvs, maxGuests = maxGuests)
        )

        if (expiresAtMs != null && nowMs > expiresAtMs) {
            return LicenseVerifyResult.Expired(payload, "La licencia ha expirado.")
        }

        return LicenseVerifyResult.Valid(payload)
    }
}
