package app.poneleplay.local.auth

import app.poneleplay.local.db.SqlDriver
import app.poneleplay.local.db.longVal
import app.poneleplay.local.db.queryOne
import app.poneleplay.local.db.reqStr
import app.poneleplay.local.db.str
import app.poneleplay.local.license.MachineIdProvider
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

data class LocalSession(
    val userId: String,
    val venueId: String,
    val venueSlug: String,
    val role: String, // owner | staff
    val displayName: String,
    val expiresAtMs: Long
)

class LocalAuthException(
    val statusCode: Int,
    val code: String,
    override val message: String
) : RuntimeException(message)

class LocalAuthService(
    private val driver: SqlDriver
) {
    companion object {
        const val SESSION_COOKIE_NAME = "poneleplay_local_session"
        private const val PBKDF2_ITERATIONS = 120_000
        private const val SESSION_TTL_MS = 30L * 24L * 60L * 60L * 1000L
        private const val RATE_LIMIT_MAX_ATTEMPTS = 5
        private const val RATE_LIMIT_WINDOW_MS = 15L * 60L * 1000L
    }

    private data class FailRecord(var count: Int, var windowStartMs: Long)
    private val failedAttempts = ConcurrentHashMap<String, FailRecord>()
    private val b64Encoder = Base64.getUrlEncoder().withoutPadding()
    private val b64Decoder = Base64.getUrlDecoder()

    fun isSetupCompleted(): Boolean {
        val row = driver.queryOne("SELECT id FROM local_users WHERE role = 'owner' LIMIT 1")
        return row != null
    }

    fun getPrimaryVenueInfo(): Pair<String, String>? {
        val row = driver.queryOne("SELECT slug, name FROM venues ORDER BY created_at ASC LIMIT 1") ?: return null
        val slug = row.str("slug") ?: return null
        val name = row.reqStr("name", slug)
        return slug to name
    }

    fun setupOwnerAndVenue(
        venueNameRaw: String,
        ownerEmailRaw: String,
        password: String,
        staffPinRaw: String? = null,
        venueTypeRaw: String = "bar",
        nowMs: Long = System.currentTimeMillis()
    ): Pair<LocalSession, String> {
        if (isSetupCompleted()) {
            throw LocalAuthException(409, "SETUP_ALREADY_COMPLETED", "La cabina local ya fue configurada.")
        }
        val venueName = venueNameRaw.trim()
        val email = ownerEmailRaw.trim().lowercase()
        if (venueName.length < 2) {
            throw LocalAuthException(400, "INVALID_VENUE", "Ingresá un nombre de bar/local válido.")
        }
        if (!email.contains("@")) {
            throw LocalAuthException(400, "INVALID_EMAIL", "Ingresá un correo electrónico válido.")
        }
        if (password.length < 4) {
            throw LocalAuthException(400, "WEAK_PASSWORD", "La contraseña debe tener al menos 4 caracteres.")
        }

        val slug = slugifyVenue(venueName)
        val venueId = MachineIdProvider.newUuid()
        val ownerId = MachineIdProvider.newUuid()
        val nightId = MachineIdProvider.newUuid()
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        val passHash = hashSecret(password)
        val staffPin = staffPinRaw?.trim()?.takeIf { it.length >= 4 } ?: "1234"
        val pinHash = hashSecret(staffPin)
        val vType = if (venueTypeRaw == "party") "party" else "bar"

        driver.withTransaction {
            driver.exec(
                """
                INSERT INTO venues (id, owner_id, slug, name, venue_type, party_config, created_at)
                VALUES (?, ?, ?, ?, ?, NULL, ?)
                """.trimIndent(),
                listOf(venueId, ownerId, slug, venueName, vType, nowIso)
            )
            driver.exec(
                """
                INSERT INTO local_users (id, venue_id, role, email, display_name, password_hash, pin_hash, created_at)
                VALUES (?, ?, 'owner', ?, 'Dueño / Cabina', ?, NULL, ?)
                """.trimIndent(),
                listOf(ownerId, venueId, email, passHash, nowIso)
            )
            driver.exec(
                """
                INSERT INTO local_users (id, venue_id, role, email, display_name, password_hash, pin_hash, created_at)
                VALUES (?, ?, 'staff', NULL, 'Staff Cabina', NULL, ?, ?)
                """.trimIndent(),
                listOf(MachineIdProvider.newUuid(), venueId, pinHash, nowIso)
            )
            driver.exec(
                """
                INSERT INTO venue_playback_state (
                  venue_id, is_paused, volume, is_muted, tv_muted, cabina_muted, karaoke_mode, updated_at
                ) VALUES (?, 0, 85, 0, 0, 1, 0, ?)
                """.trimIndent(),
                listOf(venueId, nowIso)
            )
            driver.exec(
                """
                INSERT INTO night_sessions (id, venue_id, status, opened_at, closed_at)
                VALUES (?, ?, 'open', ?, NULL)
                """.trimIndent(),
                listOf(nightId, venueId, nowIso)
            )
        }

        val session = LocalSession(
            userId = ownerId,
            venueId = venueId,
            venueSlug = slug,
            role = "owner",
            displayName = "Dueño / Cabina",
            expiresAtMs = nowMs + SESSION_TTL_MS
        )
        return session to signSession(session)
    }

    fun loginOwner(
        emailRaw: String,
        password: String,
        clientIp: String = "local",
        nowMs: Long = System.currentTimeMillis()
    ): Pair<LocalSession, String> {
        val key = "owner:$clientIp"
        assertNotRateLimited(key, nowMs)

        val email = emailRaw.trim().lowercase()
        val row = driver.queryOne(
            """
            SELECT u.*, v.slug AS venue_slug
            FROM local_users u
            JOIN venues v ON v.id = u.venue_id
            WHERE u.role = 'owner' AND LOWER(u.email) = ?
            LIMIT 1
            """.trimIndent(),
            listOf(email)
        )
        val hash = row?.str("password_hash")
        if (row == null || hash == null || !verifySecret(password, hash)) {
            recordFailure(key, nowMs)
            throw LocalAuthException(401, "INVALID_CREDENTIALS", "Email o contraseña incorrectos.")
        }
        failedAttempts.remove(key)

        val session = LocalSession(
            userId = row.reqStr("id"),
            venueId = row.reqStr("venue_id"),
            venueSlug = row.reqStr("venue_slug"),
            role = "owner",
            displayName = row.reqStr("display_name", "Dueño / Cabina"),
            expiresAtMs = nowMs + SESSION_TTL_MS
        )
        return session to signSession(session)
    }

    fun loginStaff(
        pin: String,
        clientIp: String = "local",
        nowMs: Long = System.currentTimeMillis()
    ): Pair<LocalSession, String> {
        val key = "staff:$clientIp"
        assertNotRateLimited(key, nowMs)

        val staffRows = driver.query(
            """
            SELECT u.*, v.slug AS venue_slug
            FROM local_users u
            JOIN venues v ON v.id = u.venue_id
            WHERE u.role = 'staff'
            """.trimIndent()
        )
        val matched = staffRows.firstOrNull { row ->
            val ph = row.str("pin_hash")
            ph != null && verifySecret(pin.trim(), ph)
        }
        if (matched == null) {
            recordFailure(key, nowMs)
            throw LocalAuthException(401, "INVALID_PIN", "PIN de staff inválido.")
        }
        failedAttempts.remove(key)

        val session = LocalSession(
            userId = matched.reqStr("id"),
            venueId = matched.reqStr("venue_id"),
            venueSlug = matched.reqStr("venue_slug"),
            role = "staff",
            displayName = matched.reqStr("display_name", "Staff Cabina"),
            expiresAtMs = nowMs + SESSION_TTL_MS
        )
        return session to signSession(session)
    }

    fun verifySessionToken(token: String?, nowMs: Long = System.currentTimeMillis()): LocalSession? {
        if (token.isNullOrBlank()) return null
        val parts = token.trim().split(".")
        if (parts.size != 2) return null
        val payloadB64 = parts[0]
        val sigB64 = parts[1]
        val expectedSig = computeHmac(payloadB64)
        if (!MessageDigest.isEqual(sigB64.toByteArray(Charsets.UTF_8), expectedSig.toByteArray(Charsets.UTF_8))) {
            return null
        }
        return try {
            val json = JSONObject(String(b64Decoder.decode(payloadB64), Charsets.UTF_8))
            val exp = json.optLong("exp", 0L)
            if (exp <= nowMs) return null
            LocalSession(
                userId = json.getString("uid"),
                venueId = json.getString("vid"),
                venueSlug = json.getString("slug"),
                role = json.getString("role"),
                displayName = json.optString("name", "Cabina"),
                expiresAtMs = exp
            )
        } catch (_: Exception) {
            null
        }
    }

    fun updateStaffPin(venueId: String, newPin: String) {
        val clean = newPin.trim()
        if (clean.length < 4) {
            throw LocalAuthException(400, "INVALID_PIN", "El PIN debe tener al menos 4 dígitos.")
        }
        val hash = hashSecret(clean)
        driver.exec(
            "UPDATE local_users SET pin_hash = ? WHERE venue_id = ? AND role = 'staff'",
            listOf(hash, venueId)
        )
    }

    private fun signSession(session: LocalSession): String {
        val payload = JSONObject().apply {
            put("uid", session.userId)
            put("vid", session.venueId)
            put("slug", session.venueSlug)
            put("role", session.role)
            put("name", session.displayName)
            put("exp", session.expiresAtMs)
        }.toString()
        val payloadB64 = b64Encoder.encodeToString(payload.toByteArray(Charsets.UTF_8))
        val sig = computeHmac(payloadB64)
        return "$payloadB64.$sig"
    }

    private fun computeHmac(data: String): String {
        val secretBytes = getOrCreateSessionSecret()
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secretBytes, "HmacSHA256"))
        return b64Encoder.encodeToString(mac.doFinal(data.toByteArray(Charsets.UTF_8)))
    }

    private fun getOrCreateSessionSecret(): ByteArray {
        val existing = driver.queryOne("SELECT value FROM local_app_kv WHERE key = 'session_secret'")?.str("value")
        if (!existing.isNullOrBlank()) {
            return b64Decoder.decode(existing)
        }
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        val encoded = b64Encoder.encodeToString(bytes)
        driver.exec(
            "INSERT OR IGNORE INTO local_app_kv (key, value, updated_at) VALUES ('session_secret', ?, ?)",
            listOf(encoded, Instant.now().toString())
        )
        val reread = driver.queryOne("SELECT value FROM local_app_kv WHERE key = 'session_secret'")?.str("value")
        return b64Decoder.decode(reread ?: encoded)
    }

    private fun hashSecret(secret: String): String {
        val salt = ByteArray(16)
        SecureRandom().nextBytes(salt)
        val derived = pbkdf2(secret, salt)
        return "pbkdf2$${b64Encoder.encodeToString(salt)}$${b64Encoder.encodeToString(derived)}"
    }

    private fun verifySecret(secret: String, stored: String): Boolean {
        val parts = stored.split("$")
        if (parts.size != 3 || parts[0] != "pbkdf2") return false
        return try {
            val salt = b64Decoder.decode(parts[1])
            val expected = b64Decoder.decode(parts[2])
            val actual = pbkdf2(secret, salt)
            MessageDigest.isEqual(expected, actual)
        } catch (_: Exception) {
            false
        }
    }

    private fun pbkdf2(password: String, salt: ByteArray): ByteArray {
        val spec = PBEKeySpec(password.toCharArray(), salt, PBKDF2_ITERATIONS, 256)
        return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
    }

    private fun assertNotRateLimited(key: String, nowMs: Long) {
        val rec = failedAttempts[key] ?: return
        if (nowMs - rec.windowStartMs > RATE_LIMIT_WINDOW_MS) {
            failedAttempts.remove(key)
            return
        }
        if (rec.count >= RATE_LIMIT_MAX_ATTEMPTS) {
            throw LocalAuthException(
                429,
                "RATE_LIMITED",
                "Demasiados intentos fallidos. Esperá unos minutos antes de reintentar."
            )
        }
    }

    private fun recordFailure(key: String, nowMs: Long) {
        failedAttempts.compute(key) { _, existing ->
            if (existing == null || nowMs - existing.windowStartMs > RATE_LIMIT_WINDOW_MS) {
                FailRecord(1, nowMs)
            } else {
                existing.count += 1
                existing
            }
        }
    }

    private fun slugifyVenue(name: String): String {
        val normalized = name.lowercase()
            .replace(Regex("[áàäâ]"), "a")
            .replace(Regex("[éèëê]"), "e")
            .replace(Regex("[íìïî]"), "i")
            .replace(Regex("[óòöô]"), "o")
            .replace(Regex("[úùüû]"), "u")
            .replace("ñ", "n")
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
        return if (normalized.isNotBlank()) normalized.take(36) else "bar-${MachineIdProvider.randomTokenHex(3)}"
    }
}
