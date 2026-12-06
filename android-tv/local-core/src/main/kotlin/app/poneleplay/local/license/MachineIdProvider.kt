package app.poneleplay.local.license

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.provider.Settings
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID

object MachineIdProvider {
    private const val PREFS_NAME = "poneleplay_local_identity"
    private const val KEY_DEVICE_SALT = "device_salt_hex"

    @SuppressLint("HardwareIds")
    fun getOrCreateMachineId(context: Context): String {
        val appCtx = context.applicationContext
        val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        var salt = prefs.getString(KEY_DEVICE_SALT, null)
        if (salt.isNullOrBlank()) {
            val bytes = ByteArray(16)
            SecureRandom().nextBytes(bytes)
            salt = bytes.joinToString("") { "%02x".format(it) }
            prefs.edit().putString(KEY_DEVICE_SALT, salt).apply()
        }
        val androidId = try {
            Settings.Secure.getString(appCtx.contentResolver, Settings.Secure.ANDROID_ID)
        } catch (_: Exception) {
            null
        } ?: "no-aid"
        val raw = "poneleplay-android|${Build.BRAND}|${Build.MODEL}|$androidId|$salt"
        val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun randomTokenHex(byteLen: Int = 24): String {
        val bytes = ByteArray(byteLen)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    fun newUuid(): String = UUID.randomUUID().toString()
}
