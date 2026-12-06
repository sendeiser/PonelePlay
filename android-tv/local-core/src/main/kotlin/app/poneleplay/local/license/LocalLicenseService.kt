package app.poneleplay.local.license

import app.poneleplay.local.db.SqlDriver
import app.poneleplay.local.db.boolVal
import app.poneleplay.local.db.longVal
import app.poneleplay.local.db.queryOne
import app.poneleplay.local.db.str
import org.json.JSONObject
import java.time.Instant

class LicensePolicyException(
    val code: String,
    override val message: String
) : RuntimeException(message)

data class LocalLicenseStatus(
    val status: String, // active | trial | expired | rollback
    val plan: String,
    val machineId: String,
    val maxTvs: Int,
    val maxGuests: Int,
    val expiresAtMs: Long?,
    val remainingDays: Int,
    val trialActive: Boolean,
    val clockRollbackDetected: Boolean,
    val errorCode: String? = null,
    val message: String? = null
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("ok", true)
        put("status", status)
        put("plan", plan)
        put("machineId", machineId)
        put("limits", JSONObject().apply {
            put("maxTvs", maxTvs)
            put("maxGuests", maxGuests)
        })
        if (expiresAtMs != null) put("expiresAt", expiresAtMs) else put("expiresAt", JSONObject.NULL)
        put("remainingDays", remainingDays)
        put("trialActive", trialActive)
        put("clockRollbackDetected", clockRollbackDetected)
        if (errorCode != null) put("errorCode", errorCode)
        if (message != null) put("message", message)
    }
}

class LocalLicenseService(
    private val driver: SqlDriver,
    val machineId: String,
    private val publicKeyPem: String = Ed25519LicenseVerifier.EMBEDDED_PUBLIC_KEY_PEM
) {
    fun ensureInitialized(nowMs: Long = System.currentTimeMillis()) {
        val existing = driver.queryOne("SELECT id FROM local_license_state WHERE id = 1")
        if (existing != null) return
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        driver.exec(
            """
            INSERT INTO local_license_state (
              id, machine_id, trial_started_at_ms, last_seen_at_ms, license_key, clock_rollback_detected, updated_at
            ) VALUES (1, ?, ?, ?, NULL, 0, ?)
            """.trimIndent(),
            listOf(machineId, nowMs, nowMs, nowIso)
        )
    }

    private fun checkAndTouchClock(nowMs: Long): Boolean {
        ensureInitialized(nowMs)
        val row = driver.queryOne("SELECT * FROM local_license_state WHERE id = 1") ?: return false
        val alreadyFlagged = row.boolVal("clock_rollback_detected", false)
        val lastSeen = row.longVal("last_seen_at_ms", nowMs)
        val nowIso = Instant.ofEpochMilli(nowMs).toString()

        if (nowMs + Ed25519LicenseVerifier.CLOCK_ROLLBACK_TOLERANCE_MS < lastSeen) {
            driver.exec(
                "UPDATE local_license_state SET clock_rollback_detected = 1, updated_at = ? WHERE id = 1",
                listOf(nowIso)
            )
            return true
        }
        if (nowMs > lastSeen) {
            driver.exec(
                "UPDATE local_license_state SET last_seen_at_ms = ?, updated_at = ? WHERE id = 1",
                listOf(nowMs, nowIso)
            )
        }
        return alreadyFlagged
    }

    fun getStatus(nowMs: Long = System.currentTimeMillis()): LocalLicenseStatus {
        val rollback = checkAndTouchClock(nowMs)
        val row = driver.queryOne("SELECT * FROM local_license_state WHERE id = 1")!!
        val trialStart = row.longVal("trial_started_at_ms", nowMs)
        val licenseKey = row.str("license_key")?.trim()?.takeIf { it.isNotEmpty() }

        if (rollback) {
            return LocalLicenseStatus(
                status = "rollback",
                plan = if (licenseKey != null) "licensed" else "trial_7d",
                machineId = machineId,
                maxTvs = 0,
                maxGuests = 0,
                expiresAtMs = null,
                remainingDays = 0,
                trialActive = false,
                clockRollbackDetected = true,
                errorCode = "CLOCK_ROLLBACK_DETECTED",
                message = "Se detectó un retroceso en el reloj del sistema. Corregí la fecha y hora."
            )
        }

        if (licenseKey != null) {
            return when (val verified = Ed25519LicenseVerifier.verify(licenseKey, machineId, publicKeyPem, nowMs)) {
                is LicenseVerifyResult.Valid -> {
                    val exp = verified.payload.expiresAtMs
                    val days = if (exp == null) 9999 else (((exp - nowMs).coerceAtLeast(0L) + 86_399_999L) / 86_400_000L).toInt()
                    LocalLicenseStatus(
                        status = "active",
                        plan = verified.payload.plan,
                        machineId = machineId,
                        maxTvs = verified.payload.limits.maxTvs,
                        maxGuests = verified.payload.limits.maxGuests,
                        expiresAtMs = exp,
                        remainingDays = days,
                        trialActive = false,
                        clockRollbackDetected = false
                    )
                }
                is LicenseVerifyResult.Expired -> LocalLicenseStatus(
                    status = "expired",
                    plan = verified.payload.plan,
                    machineId = machineId,
                    maxTvs = 0,
                    maxGuests = 0,
                    expiresAtMs = verified.payload.expiresAtMs,
                    remainingDays = 0,
                    trialActive = false,
                    clockRollbackDetected = false,
                    errorCode = "LICENSE_EXPIRED",
                    message = "Tu licencia ha expirado."
                )
                is LicenseVerifyResult.Invalid -> LocalLicenseStatus(
                    status = "expired",
                    plan = "invalid",
                    machineId = machineId,
                    maxTvs = 0,
                    maxGuests = 0,
                    expiresAtMs = null,
                    remainingDays = 0,
                    trialActive = false,
                    clockRollbackDetected = false,
                    errorCode = "LICENSE_INVALID",
                    message = verified.message
                )
            }
        }

        val trialExpiresAt = trialStart + Ed25519LicenseVerifier.TRIAL_DURATION_MS
        if (nowMs <= trialExpiresAt) {
            val remainingMs = (trialExpiresAt - nowMs).coerceAtLeast(0L)
            val days = ((remainingMs + 86_399_999L) / 86_400_000L).toInt().coerceAtLeast(1)
            return LocalLicenseStatus(
                status = "trial",
                plan = "trial_7d",
                machineId = machineId,
                maxTvs = Ed25519LicenseVerifier.TRIAL_LIMITS.maxTvs,
                maxGuests = Ed25519LicenseVerifier.TRIAL_LIMITS.maxGuests,
                expiresAtMs = trialExpiresAt,
                remainingDays = days,
                trialActive = true,
                clockRollbackDetected = false
            )
        }

        return LocalLicenseStatus(
            status = "expired",
            plan = "trial_7d",
            machineId = machineId,
            maxTvs = 0,
            maxGuests = 0,
            expiresAtMs = trialExpiresAt,
            remainingDays = 0,
            trialActive = false,
            clockRollbackDetected = false,
            errorCode = "LICENSE_EXPIRED",
            message = "Tu período de prueba de 7 días expiró. Activá una licencia PPL1."
        )
    }

    fun activateKey(rawKey: String, nowMs: Long = System.currentTimeMillis()): LocalLicenseStatus {
        val rollback = checkAndTouchClock(nowMs)
        if (rollback) {
            throw LicensePolicyException(
                "CLOCK_ROLLBACK_DETECTED",
                "Se detectó un retroceso en el reloj del sistema. No se puede activar la licencia."
            )
        }
        val trimmed = rawKey.trim()
        when (val verified = Ed25519LicenseVerifier.verify(trimmed, machineId, publicKeyPem, nowMs)) {
            is LicenseVerifyResult.Valid -> {
                val nowIso = Instant.ofEpochMilli(nowMs).toString()
                driver.exec(
                    "UPDATE local_license_state SET license_key = ?, updated_at = ? WHERE id = 1",
                    listOf(trimmed, nowIso)
                )
                return getStatus(nowMs)
            }
            is LicenseVerifyResult.Expired -> {
                throw LicensePolicyException("LICENSE_EXPIRED", verified.message)
            }
            is LicenseVerifyResult.Invalid -> {
                throw LicensePolicyException(verified.code, verified.message)
            }
        }
    }

    fun assertCanAddTv(activeTvCount: Int, nowMs: Long = System.currentTimeMillis()) {
        val st = getStatus(nowMs)
        if (st.clockRollbackDetected) {
            throw LicensePolicyException("CLOCK_ROLLBACK_DETECTED", st.message ?: "CLOCK_ROLLBACK_DETECTED")
        }
        if (st.status == "expired") {
            throw LicensePolicyException(st.errorCode ?: "LICENSE_EXPIRED", st.message ?: "LICENSE_EXPIRED")
        }
        if (activeTvCount >= st.maxTvs) {
            throw LicensePolicyException(
                "LICENSE_LIMIT_TV",
                "Tu plan actual (${st.plan}) alcanzó el límite de ${st.maxTvs} TV(s) vinculadas (LICENSE_LIMIT_TV)."
            )
        }
    }

    fun assertCanAddGuest(activeGuestCount: Int, nowMs: Long = System.currentTimeMillis()) {
        val st = getStatus(nowMs)
        if (st.clockRollbackDetected) {
            throw LicensePolicyException("CLOCK_ROLLBACK_DETECTED", st.message ?: "CLOCK_ROLLBACK_DETECTED")
        }
        if (st.status == "expired") {
            throw LicensePolicyException(st.errorCode ?: "LICENSE_EXPIRED", st.message ?: "LICENSE_EXPIRED")
        }
        if (activeGuestCount >= st.maxGuests) {
            throw LicensePolicyException(
                "LICENSE_LIMIT_GUESTS",
                "Se alcanzó el límite de ${st.maxGuests} invitados de tu plan actual (${st.plan})."
            )
        }
    }
}
