package app.poneleplay.local

import app.poneleplay.local.license.Ed25519LicenseVerifier
import app.poneleplay.local.license.LicensePolicyException
import app.poneleplay.local.license.LicenseVerifyResult
import app.poneleplay.local.license.LocalLicenseService
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.SecureRandom
import java.util.Base64

class Ed25519LicenseVerifierTest {
    private val b64 = Base64.getUrlEncoder().withoutPadding()
    private val machineA = "a".repeat(64)
    private val machineB = "b".repeat(64)

    private fun generateTestKeyPair(): Pair<Ed25519PrivateKeyParameters, String> {
        val gen = Ed25519KeyPairGenerator()
        gen.init(Ed25519KeyGenerationParameters(SecureRandom()))
        val pair = gen.generateKeyPair()
        val priv = pair.private as Ed25519PrivateKeyParameters
        val pub = pair.public as Ed25519PublicKeyParameters
        val prefix = byteArrayOf(0x30, 0x2A, 0x30, 0x05, 0x06, 0x03, 0x2B, 0x65, 0x70, 0x03, 0x21, 0x00)
        val der = prefix + pub.encoded
        val pem = "-----BEGIN PUBLIC KEY-----\n${Base64.getEncoder().encodeToString(der)}\n-----END PUBLIC KEY-----"
        return priv to pem
    }

    private fun signLicense(
        priv: Ed25519PrivateKeyParameters,
        machineId: String,
        plan: String = "monthly",
        expiresAt: Long? = System.currentTimeMillis() + 86_400_000L,
        maxTvs: Int = 5,
        maxGuests: Int = 500
    ): String {
        val payload = JSONObject().apply {
            put("v", 1)
            put("licenseId", "lic-test-1")
            put("machineId", machineId)
            put("plan", plan)
            put("issuedAt", System.currentTimeMillis())
            if (expiresAt != null) put("expiresAt", expiresAt) else put("expiresAt", JSONObject.NULL)
            put("limits", JSONObject().apply {
                put("maxTvs", maxTvs)
                put("maxGuests", maxGuests)
            })
        }
        val payloadB64 = b64.encodeToString(payload.toString().toByteArray(Charsets.UTF_8))
        val signingInput = "PPL1.$payloadB64".toByteArray(Charsets.UTF_8)
        val signer = Ed25519Signer()
        signer.init(true, priv)
        signer.update(signingInput, 0, signingInput.size)
        val sigB64 = b64.encodeToString(signer.generateSignature())
        return "PPL1.$payloadB64.$sigB64"
    }

    @Test
    fun parsesProductionSpkiPublicKeyAndVerifiesEd25519Signatures() {
        val prodRaw = Ed25519LicenseVerifier.parsePublicKeyRaw32()
        assertEquals(32, prodRaw?.size)

        val (priv, pem) = generateTestKeyPair()
        val now = 1_800_000_000_000L
        val validKey = signLicense(priv, machineA, expiresAt = now + 86_400_000L)

        val res = Ed25519LicenseVerifier.verify(validKey, machineA, pem, now)
        assertTrue(res is LicenseVerifyResult.Valid)
        val v = res as LicenseVerifyResult.Valid
        assertEquals("monthly", v.payload.plan)
        assertEquals(5, v.payload.limits.maxTvs)

        // Wrong machineId
        val wrongMachine = Ed25519LicenseVerifier.verify(validKey, machineB, pem, now)
        assertTrue(wrongMachine is LicenseVerifyResult.Invalid)
        assertEquals("MACHINE_MISMATCH", (wrongMachine as LicenseVerifyResult.Invalid).code)

        // Tampered payload fails signature check
        val parts = validKey.split(".")
        val tampered = "${parts[0]}.${parts[1].reversed()}.${parts[2]}"
        val invalidSig = Ed25519LicenseVerifier.verify(tampered, machineA, pem, now)
        assertTrue(invalidSig is LicenseVerifyResult.Invalid)
        assertEquals("INVALID_SIGNATURE", (invalidSig as LicenseVerifyResult.Invalid).code)

        // Expired key
        val expiredKey = signLicense(priv, machineA, expiresAt = now - 1000L)
        val expRes = Ed25519LicenseVerifier.verify(expiredKey, machineA, pem, now)
        assertTrue(expRes is LicenseVerifyResult.Expired)
    }

    @Test
    fun enforcesTrialLimitsClockRollbackAndActivationUpgrade() {
        val (priv, pem) = generateTestKeyPair()
        val t0 = 1_800_000_000_000L

        JdbcSqliteDriver().use { driver ->
            val svc = LocalLicenseService(driver, machineA, pem)
            val st0 = svc.getStatus(t0)
            assertEquals("trial", st0.status)
            assertEquals(1, st0.maxTvs)
            assertEquals(15, st0.maxGuests)
            assertTrue(st0.trialActive)

            // 1 TV blocks adding 2nd TV in trial_7d
            try {
                svc.assertCanAddTv(1, t0 + 1000L)
                fail("Expected LICENSE_LIMIT_TV")
            } catch (ex: LicensePolicyException) {
                assertEquals("LICENSE_LIMIT_TV", ex.code)
            }

            // Activate valid PPL1 key -> lifts TV cap to 5
            val key = signLicense(priv, machineA, plan = "lifetime", expiresAt = null, maxTvs = 5, maxGuests = 1000)
            val st1 = svc.activateKey(key, t0 + 2000L)
            assertEquals("active", st1.status)
            assertFalse(st1.trialActive)
            assertEquals(5, st1.maxTvs)
            svc.assertCanAddTv(2, t0 + 3000L)

            // Rollback > 300s triggers CLOCK_ROLLBACK_DETECTED permanently
            val rolledBack = svc.getStatus(t0 + 3000L - 600_000L)
            assertTrue(rolledBack.clockRollbackDetected)
            assertEquals("rollback", rolledBack.status)
            try {
                svc.assertCanAddTv(0, t0 + 4000L)
                fail("Expected CLOCK_ROLLBACK_DETECTED")
            } catch (ex: LicensePolicyException) {
                assertEquals("CLOCK_ROLLBACK_DETECTED", ex.code)
            }
        }
    }
}
