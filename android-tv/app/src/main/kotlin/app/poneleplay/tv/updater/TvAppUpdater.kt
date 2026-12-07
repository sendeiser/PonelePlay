package app.poneleplay.tv.updater

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

data class AppUpdateInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val releaseNotes: String?,
    val mandatory: Boolean = false
)

object TvAppUpdater {

    const val CLOUD_UPDATE_BASE_URL = "https://poneleplay.netlify.app"

    private val LOOPBACK_HOSTS = setOf("127.0.0.1", "localhost", "::1", "0.0.0.0")

    internal fun buildCandidateBaseUrls(
        serverUrl: String,
        cloudFallbackUrl: String = CLOUD_UPDATE_BASE_URL
    ): List<String> {
        val candidates = linkedSetOf<String>()
        val clean = serverUrl.trim().trimEnd('/')
        if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            try {
                val parsed = URL(clean)
                val host = parsed.host.orEmpty().lowercase()
                if (host.isNotBlank() && host !in LOOPBACK_HOSTS) {
                    candidates.add(clean)
                }
            } catch (_: Exception) {}
        }
        val cleanCloud = cloudFallbackUrl.trim().trimEnd('/')
        if (cleanCloud.startsWith("http://", ignoreCase = true) || cleanCloud.startsWith("https://", ignoreCase = true)) {
            candidates.add(cleanCloud)
        }
        return candidates.toList()
    }

    private fun openConnectionWithRedirects(
        initialUrl: String,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
        accept: String? = null
    ): HttpURLConnection {
        var currentUrl = initialUrl
        var redirects = 0
        while (true) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                requestMethod = "GET"
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "PonelePlayTV")
                setRequestProperty("Cache-Control", "no-cache")
                if (!accept.isNullOrBlank()) {
                    setRequestProperty("Accept", accept)
                }
            }
            val code = conn.responseCode
            if (code in setOf(301, 302, 303, 307, 308) && redirects < 5) {
                val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                conn.disconnect()
                if (loc.isEmpty()) throw Exception("Redirección HTTP $code sin destino")
                currentUrl = URL(URL(currentUrl), loc).toString()
                redirects += 1
                continue
            }
            return conn
        }
    }

    suspend fun checkForUpdate(
        serverUrl: String,
        currentVersionCode: Int,
        cloudFallbackUrl: String = CLOUD_UPDATE_BASE_URL
    ): Result<AppUpdateInfo?> = withContext(Dispatchers.IO) {
        val candidates = buildCandidateBaseUrls(serverUrl, cloudFallbackUrl)
        var anySuccess = false
        var lastError: Throwable? = null

        for (baseUrl in candidates) {
            var conn: HttpURLConnection? = null
            try {
                val endpoint = "$baseUrl/api/tv/version"
                conn = openConnectionWithRedirects(endpoint, 8000, 10000, "application/json")
                val code = conn.responseCode
                if (code in 200..299) {
                    val jsonStr = conn.inputStream.bufferedReader().use { it.readText() }
                    val obj = JSONObject(jsonStr)
                    if (obj.optBoolean("ok", true)) {
                        anySuccess = true
                        val remoteVersionCode = obj.optInt("versionCode", 0)
                        val remoteVersionName = obj.optString("versionName", "")
                        val apkUrl = obj.optString("apkUrl", "").trim()
                        val notes = obj.optString("releaseNotes", "")
                        val mandatory = obj.optBoolean("mandatory", false)

                        if (
                            remoteVersionCode > currentVersionCode &&
                            (apkUrl.startsWith("http://", ignoreCase = true) || apkUrl.startsWith("https://", ignoreCase = true))
                        ) {
                            return@withContext Result.success(
                                AppUpdateInfo(
                                    versionCode = remoteVersionCode,
                                    versionName = remoteVersionName.ifBlank { "v$remoteVersionCode" },
                                    apkUrl = apkUrl,
                                    releaseNotes = notes.ifBlank { null },
                                    mandatory = mandatory
                                )
                            )
                        }
                    }
                } else {
                    lastError = Exception("HTTP $code en $endpoint")
                }
            } catch (e: Exception) {
                lastError = e
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {}
            }
        }

        if (anySuccess) {
            return@withContext Result.success(null)
        }
        return@withContext Result.failure(
            Exception("No se pudo conectar al servidor de actualizaciones (${lastError?.message ?: "sin conexión"})")
        )
    }

    suspend fun downloadApk(
        context: Context,
        apkUrl: String,
        onProgress: (progress: Float, downloadedBytes: Long, totalBytes: Long) -> Unit
    ): Result<File> = withContext(Dispatchers.IO) {
        val cleanApkUrl = apkUrl.trim()
        if (!cleanApkUrl.startsWith("http://", ignoreCase = true) && !cleanApkUrl.startsWith("https://", ignoreCase = true)) {
            return@withContext Result.failure(Exception("URL de actualización inválida: $cleanApkUrl"))
        }
        var conn: HttpURLConnection? = null
        try {
            conn = openConnectionWithRedirects(cleanApkUrl, 12000, 30000)
            if (conn.responseCode !in 200..299) {
                return@withContext Result.failure(Exception("Error HTTP ${conn.responseCode} al descargar el archivo"))
            }

            val totalBytes = conn.contentLength.toLong()
            val outputFile = File(context.cacheDir, "poneleplay-tv-update.apk")
            if (outputFile.exists()) {
                outputFile.delete()
            }

            conn.inputStream.use { input ->
                FileOutputStream(outputFile).use { output ->
                    val buffer = ByteArray(8 * 1024)
                    var bytesRead: Int
                    var downloaded: Long = 0

                    while (input.read(buffer).also { bytesRead = it } != -1) {
                        output.write(buffer, 0, bytesRead)
                        downloaded += bytesRead
                        val progress = if (totalBytes > 0) downloaded.toFloat() / totalBytes.toFloat() else 0.5f
                        onProgress(progress.coerceIn(0f, 1f), downloaded, totalBytes)
                    }
                    output.flush()
                }
            }

            if (outputFile.length() <= 100_000L) {
                outputFile.delete()
                return@withContext Result.failure(Exception("El archivo descargado está incompleto o corrupto."))
            }
            val header = ByteArray(2)
            outputFile.inputStream().use { it.read(header) }
            if (header[0] != 'P'.code.toByte() || header[1] != 'K'.code.toByte()) {
                outputFile.delete()
                return@withContext Result.failure(Exception("El servidor devolvió un archivo inválido en lugar del APK."))
            }

            return@withContext Result.success(outputFile)
        } catch (e: Exception) {
            return@withContext Result.failure(e)
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Exception) {}
        }
    }

    fun installApk(context: Context, apkFile: File): Result<Unit> {
        try {
            if (!apkFile.exists() || apkFile.length() <= 0) {
                return Result.failure(Exception("El archivo APK no se descargó correctamente."))
            }

            // Android O+ (API 26+) unknown sources permission check
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (!context.packageManager.canRequestPackageInstalls()) {
                    val manageIntent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${context.packageName}")
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(manageIntent)
                    return Result.failure(Exception("Se requiere autorizar 'Instalar apps desconocidas' para PonelePlay TV en los ajustes del televisor."))
                }
            }

            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile
            )

            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }

            context.startActivity(installIntent)
            return Result.success(Unit)
        } catch (e: Exception) {
            return Result.failure(e)
        }
    }
}

