package app.poneleplay.mobile.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.poneleplay.local.service.LocalServerStatus
import app.poneleplay.mobile.MobileLivePlaybackState
import app.poneleplay.mobile.MobileQrGenerator
import app.poneleplay.mobile.MobileServerFormatters
import org.json.JSONObject

private val BgDark = Color(0xFF070A13)
private val CardBg = Color(0xFF0F1526)
private val CardBgAlt = Color(0xFF141C33)
private val BorderCol = Color(0xFF253052)
private val CyanAccent = Color(0xFF22D3EE)
private val EmeraldOk = Color(0xFF10B981)
private val AmberWarn = Color(0xFFF59E0B)
private val RoseErr = Color(0xFFF43F5E)
private val TextMain = Color(0xFFEEF2FF)
private val TextMuted = Color(0xFF94A3B8)

@Composable
fun ServerDashboardScreen(
    status: LocalServerStatus,
    isIgnoringBatteryOptimizations: Boolean,
    livePlayback: MobileLivePlaybackState? = null,
    onStartServer: () -> Unit,
    onStopServer: () -> Unit,
    onRefreshNetwork: () -> Unit,
    onOpenPanelTab: () -> Unit,
    onPlaybackCommand: (String, JSONObject) -> Unit = { _, _ -> },
    onOpenSettingsInPanel: () -> Unit = onOpenPanelTab
) {
    val context = LocalContext.current
    val panelUrl = remember(status.lanUrl) { MobileServerFormatters.buildPanelUrl(status.lanUrl) }
    val guestUrl = remember(status.lanUrl, status.venueSlug) {
        MobileServerFormatters.buildGuestUrl(status.lanUrl, status.venueSlug)
    }
    var showGuestQr by remember(guestUrl) { mutableStateOf(guestUrl != null) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BgDark)
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        // Header
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column {
                Text(
                    text = "PonelePlay Servidor",
                    color = TextMain,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.ExtraBold
                )
                Text(
                    text = if (status.venueName.isNotBlank()) status.venueName else "Modo Celular Servidor Local",
                    color = TextMuted,
                    fontSize = 13.sp
                )
            }
            StatusPill(
                text = if (status.running) "ACTIVO" else "DETENIDO",
                color = if (status.running) EmeraldOk else RoseErr
            )
        }

        // Server Status & Controls Card
        Card(
            colors = CardDefaults.cardColors(containerColor = CardBg),
            border = BorderStroke(1.dp, BorderCol),
            shape = RoundedCornerShape(16.dp)
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = if (status.running) "Servidor LAN en línea" else "Servidor apagado",
                            color = TextMain,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = if (status.running) {
                                "Puerto ${status.port} · mDNS _poneleplay._tcp."
                            } else {
                                "Presioná Iniciar para abrir la red local"
                            },
                            color = TextMuted,
                            fontSize = 12.sp
                        )
                    }
                }

                if (status.error != null) {
                    Surface(
                        color = RoseErr.copy(alpha = 0.14f),
                        border = BorderStroke(1.dp, RoseErr.copy(alpha = 0.45f)),
                        shape = RoundedCornerShape(12.dp)
                    ) {
                        Text(
                            text = status.error.orEmpty(),
                            color = Color(0xFFFECDD3),
                            fontSize = 12.sp,
                            modifier = Modifier.padding(10.dp)
                        )
                    }
                }

                if (status.running && MobileServerFormatters.isLoopbackOnlyIp(status.lanIp)) {
                    Surface(
                        color = AmberWarn.copy(alpha = 0.14f),
                        border = BorderStroke(1.dp, AmberWarn.copy(alpha = 0.45f)),
                        shape = RoundedCornerShape(12.dp)
                    ) {
                        Text(
                            text = "Sin IP Wi-Fi/Hotspot detectada (127.0.0.1). Conectate al Wi-Fi del salón o activá Zona Wi-Fi (Hotspot) en este celular y tocá Actualizar IP.",
                            color = Color(0xFFFDE68A),
                            fontSize = 12.sp,
                            modifier = Modifier.padding(10.dp)
                        )
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    if (status.running) {
                        Button(
                            onClick = onStopServer,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = RoseErr.copy(alpha = 0.2f),
                                contentColor = Color(0xFFFDA4AF)
                            ),
                            border = BorderStroke(1.dp, RoseErr.copy(alpha = 0.5f)),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.weight(1f)
                        ) {
                            Text("Detener", fontWeight = FontWeight.Bold)
                        }
                        OutlinedButton(
                            onClick = onRefreshNetwork,
                            border = BorderStroke(1.dp, BorderCol),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = CyanAccent),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.weight(1f)
                        ) {
                            Text("Actualizar IP", fontWeight = FontWeight.Bold)
                        }
                    } else {
                        Button(
                            onClick = onStartServer,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = CyanAccent,
                                contentColor = BgDark
                            ),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text("Iniciar Servidor Local", fontWeight = FontWeight.ExtraBold)
                        }
                    }
                }
            }
        }

        // Live Playback Control Card (native controls right in Servidor tab)
        if (status.running && status.setupCompleted) {
            LivePlaybackControlCard(
                pb = livePlayback,
                onPlaybackCommand = onPlaybackCommand,
                onOpenPanelTab = onOpenPanelTab,
                onOpenSettingsInPanel = onOpenSettingsInPanel
            )
        }

        // Quick Stats Row
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            StatTile(
                label = "TVs en vivo",
                value = status.connectedTvs.toString(),
                accent = CyanAccent,
                modifier = Modifier.weight(1f)
            )
            StatTile(
                label = "Invitados",
                value = status.connectedGuests.toString(),
                accent = EmeraldOk,
                modifier = Modifier.weight(1f)
            )
            StatTile(
                label = "Licencia",
                value = MobileServerFormatters.formatLicenseBadge(status.licenseStatus, status.remainingDays),
                accent = if (status.licenseStatus == "expired") RoseErr else AmberWarn,
                modifier = Modifier.weight(1f)
            )
        }

        // LAN URLs Card
        if (status.running) {
            Card(
                colors = CardDefaults.cardColors(containerColor = CardBg),
                border = BorderStroke(1.dp, BorderCol),
                shape = RoundedCornerShape(16.dp)
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Text(
                        text = "Accesos en red local (Wi-Fi / Hotspot)",
                        color = TextMain,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold
                    )

                    UrlActionRow(
                        title = "Cabina Local",
                        url = panelUrl,
                        onCopy = { copyToClipboard(context, "Cabina PonelePlay", panelUrl) },
                        onShare = { shareText(context, "Cabina local PonelePlay: $panelUrl") }
                    )

                    if (guestUrl != null) {
                        UrlActionRow(
                            title = "Invitados (QR)",
                            url = guestUrl,
                            onCopy = { copyToClipboard(context, "Invitados PonelePlay", guestUrl) },
                            onShare = { shareText(context, "Pedí y votá temas en el Wi-Fi: $guestUrl") }
                        )
                    } else {
                        Surface(
                            color = CardBgAlt,
                            border = BorderStroke(1.dp, BorderCol),
                            shape = RoundedCornerShape(12.dp)
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(10.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = "Falta configurar tu bar en Cabina para habilitar el link /p/...",
                                    color = TextMuted,
                                    fontSize = 12.sp,
                                    modifier = Modifier.weight(1f)
                                )
                                Button(
                                    onClick = onOpenPanelTab,
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = CyanAccent,
                                        contentColor = BgDark
                                    ),
                                    shape = RoundedCornerShape(10.dp)
                                ) {
                                    Text("Abrir Cabina", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                }
                            }
                        }
                    }
                }
            }

            // QR Card
            Card(
                colors = CardDefaults.cardColors(containerColor = CardBg),
                border = BorderStroke(1.dp, BorderCol),
                shape = RoundedCornerShape(16.dp)
            ) {
                val activeQrUrl = if (showGuestQr && guestUrl != null) guestUrl else panelUrl
                val qrBitmap = remember(activeQrUrl) { MobileQrGenerator.generate(activeQrUrl, 480) }

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (guestUrl != null) {
                            ModeToggleButton(
                                text = "QR Invitados",
                                selected = showGuestQr,
                                onClick = { showGuestQr = true },
                                modifier = Modifier.weight(1f)
                            )
                        }
                        ModeToggleButton(
                            text = "QR Cabina Remota",
                            selected = !showGuestQr || guestUrl == null,
                            onClick = { showGuestQr = false },
                            modifier = Modifier.weight(1f)
                        )
                    }

                    if (qrBitmap != null) {
                        Box(
                            modifier = Modifier
                                .size(210.dp)
                                .clip(RoundedCornerShape(16.dp))
                                .background(Color.White)
                                .padding(10.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            Image(
                                bitmap = qrBitmap.asImageBitmap(),
                                contentDescription = "QR PonelePlay Local",
                                modifier = Modifier.fillMaxSize()
                            )
                        }
                    }

                    Text(
                        text = activeQrUrl,
                        color = CyanAccent,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }

        // Event 24/7 Stability Card
        Card(
            colors = CardDefaults.cardColors(containerColor = CardBg),
            border = BorderStroke(1.dp, BorderCol),
            shape = RoundedCornerShape(16.dp)
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "Estabilidad de evento (2º plano)",
                        color = TextMain,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold
                    )
                    StatusPill(
                        text = if (isIgnoringBatteryOptimizations) "SIN RESTRICCIÓN" else "OPTIMIZADO",
                        color = if (isIgnoringBatteryOptimizations) EmeraldOk else AmberWarn
                    )
                }
                Text(
                    text = if (isIgnoringBatteryOptimizations) {
                        "Android tiene permitida la ejecución continua sin suspender el Wi-Fi ni el servidor Ktor."
                    } else {
                        "Para evitar que Android corte el servidor durante la noche con la pantalla apagada, desactivá la optimización de batería."
                    },
                    color = TextMuted,
                    fontSize = 12.sp
                )
                if (!isIgnoringBatteryOptimizations && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Button(
                        onClick = { openBatteryOptimizationSettings(context) },
                        colors = ButtonDefaults.buttonColors(
                            containerColor = AmberWarn.copy(alpha = 0.18f),
                            contentColor = Color(0xFFFCD34D)
                        ),
                        border = BorderStroke(1.dp, AmberWarn.copy(alpha = 0.5f)),
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("Permitir ejecución continua (Batería)", fontWeight = FontWeight.Bold)
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(8.dp))
    }
}

@Composable
private fun StatusPill(text: String, color: Color) {
    Surface(
        color = color.copy(alpha = 0.16f),
        border = BorderStroke(1.dp, color.copy(alpha = 0.55f)),
        shape = RoundedCornerShape(999.dp)
    ) {
        Text(
            text = text,
            color = color,
            fontSize = 11.sp,
            fontWeight = FontWeight.ExtraBold,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
        )
    }
}

@Composable
private fun StatTile(label: String, value: String, accent: Color, modifier: Modifier = Modifier) {
    Card(
        modifier = modifier,
        colors = CardDefaults.cardColors(containerColor = CardBg),
        border = BorderStroke(1.dp, BorderCol),
        shape = RoundedCornerShape(14.dp)
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            Text(text = label, color = TextMuted, fontSize = 11.sp)
            Text(
                text = value,
                color = accent,
                fontSize = 16.sp,
                fontWeight = FontWeight.ExtraBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun UrlActionRow(
    title: String,
    url: String,
    onCopy: () -> Unit,
    onShare: () -> Unit
) {
    Surface(
        color = CardBgAlt,
        border = BorderStroke(1.dp, BorderCol),
        shape = RoundedCornerShape(12.dp)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(text = title, color = TextMuted, fontSize = 11.sp, fontWeight = FontWeight.Bold)
            Text(
                text = url,
                color = CyanAccent,
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = onCopy,
                    border = BorderStroke(1.dp, BorderCol),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = TextMain),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text("Copiar", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                }
                OutlinedButton(
                    onClick = onShare,
                    border = BorderStroke(1.dp, CyanAccent.copy(alpha = 0.5f)),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = CyanAccent),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text("Compartir", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
private fun ModeToggleButton(
    text: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    Button(
        onClick = onClick,
        colors = ButtonDefaults.buttonColors(
            containerColor = if (selected) CyanAccent.copy(alpha = 0.18f) else CardBgAlt,
            contentColor = if (selected) CyanAccent else TextMuted
        ),
        border = BorderStroke(1.dp, if (selected) CyanAccent else BorderCol),
        shape = RoundedCornerShape(10.dp),
        modifier = modifier
    ) {
        Text(text = text, fontSize = 12.sp, fontWeight = FontWeight.Bold, maxLines = 1)
    }
}

internal fun copyToClipboard(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
    Toast.makeText(context, "Copiado al portapapeles", Toast.LENGTH_SHORT).show()
}

private fun shareText(context: Context, text: String) {
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
    }
    context.startActivity(Intent.createChooser(intent, "Compartir enlace PonelePlay"))
}

private fun openBatteryOptimizationSettings(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    try {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${context.packageName}")
        }
        context.startActivity(intent)
    } catch (_: Throwable) {
        try {
            context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        } catch (_: Throwable) {}
    }
}

@Composable
private fun LivePlaybackControlCard(
    pb: MobileLivePlaybackState?,
    onPlaybackCommand: (String, JSONObject) -> Unit,
    onOpenPanelTab: () -> Unit,
    onOpenSettingsInPanel: () -> Unit
) {
    val volumeRemote = pb?.volume ?: 85
    var sliderVolume by remember(volumeRemote) { mutableFloatStateOf(volumeRemote.toFloat()) }
    LaunchedEffect(volumeRemote) {
        sliderVolume = volumeRemote.toFloat()
    }

    val posSec = pb?.positionSeconds?.toInt() ?: 0
    val durSec = pb?.durationSeconds?.coerceAtLeast(1) ?: 210
    val progress = if (pb?.trackTitle != null) {
        (posSec.toFloat() / durSec.toFloat()).coerceIn(0f, 1f)
    } else 0f

    Card(
        colors = CardDefaults.cardColors(containerColor = CardBg),
        border = BorderStroke(1.dp, CyanAccent.copy(alpha = 0.45f)),
        shape = RoundedCornerShape(16.dp)
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "REPRODUCCIÓN EN CURSO",
                    color = CyanAccent,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.ExtraBold
                )
                StatusPill(
                    text = if (pb?.venueType == "party") "FIESTA" else "BAR",
                    color = if (pb?.venueType == "party") AmberWarn else CyanAccent
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = pb?.trackTitle ?: "Sin canción activa",
                    color = TextMain,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.ExtraBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = pb?.trackArtist ?: "Buscá o encolá temas en la pestaña Cabina",
                    color = TextMuted,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            if (pb?.trackTitle != null) {
                LinearProgressIndicator(
                    progress = { progress },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(RoundedCornerShape(999.dp)),
                    color = CyanAccent,
                    trackColor = CardBgAlt
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(formatSec(posSec), color = TextMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
                    Text(
                        text = if (pb.isPaused) "PAUSADO" else "EN VIVO",
                        color = if (pb.isPaused) AmberWarn else EmeraldOk,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Text(formatSec(durSec), color = TextMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
                }
            }

            // Transport bar: Restart, -10s, Play/Pause, +10s, Next
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                ControlCompactBtn("⏮", Modifier.weight(1f)) {
                    onPlaybackCommand("restart", JSONObject())
                }
                ControlCompactBtn("-10s", Modifier.weight(1f)) {
                    onPlaybackCommand("seek_delta", JSONObject().put("deltaSeconds", -10.0))
                }
                Button(
                    onClick = { onPlaybackCommand("toggle_pause", JSONObject()) },
                    colors = ButtonDefaults.buttonColors(containerColor = CyanAccent, contentColor = BgDark),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                    modifier = Modifier.weight(1.3f)
                ) {
                    Text(
                        text = if (pb?.isPaused == true) "▶ Play" else "⏸ Pausa",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.ExtraBold,
                        maxLines = 1
                    )
                }
                ControlCompactBtn("+10s", Modifier.weight(1f)) {
                    onPlaybackCommand("seek_delta", JSONObject().put("deltaSeconds", 10.0))
                }
                ControlCompactBtn("⏭", Modifier.weight(1f)) {
                    onPlaybackCommand("skip", JSONObject())
                }
            }

            // Quick Toggles: TV Mute, Karaoke, Settings
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                OutlinedButton(
                    onClick = { onPlaybackCommand("toggle_tv_mute", JSONObject()) },
                    border = BorderStroke(1.dp, if (pb?.tvMuted == true) RoseErr else BorderCol),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = if (pb?.tvMuted == true) RoseErr else TextMain
                    ),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text(if (pb?.tvMuted == true) "🔇 TV" else "🔊 TV", fontSize = 12.sp, maxLines = 1)
                }
                OutlinedButton(
                    onClick = { onPlaybackCommand("set_karaoke_mode", JSONObject()) },
                    border = BorderStroke(1.dp, if (pb?.karaokeMode == true) CyanAccent else BorderCol),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = if (pb?.karaokeMode == true) CyanAccent else TextMain
                    ),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text("🎤 Karaoke", fontSize = 12.sp, maxLines = 1)
                }
                OutlinedButton(
                    onClick = onOpenSettingsInPanel,
                    border = BorderStroke(1.dp, CyanAccent.copy(alpha = 0.5f)),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = CyanAccent),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text("⚙ Config", fontSize = 12.sp, maxLines = 1)
                }
            }

            // Volume Slider
            Column {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text("Volumen TV", color = TextMuted, fontSize = 12.sp)
                    Text(
                        "${sliderVolume.toInt()}%",
                        color = CyanAccent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
                Slider(
                    value = sliderVolume,
                    onValueChange = { sliderVolume = it },
                    onValueChangeFinished = {
                        onPlaybackCommand("set_volume", JSONObject().put("volume", sliderVolume.toInt()))
                    },
                    valueRange = 0f..100f,
                    colors = SliderDefaults.colors(
                        thumbColor = CyanAccent,
                        activeTrackColor = CyanAccent,
                        inactiveTrackColor = CardBgAlt
                    )
                )
            }

            if (pb?.trackTitle == null) {
                OutlinedButton(
                    onClick = onOpenPanelTab,
                    border = BorderStroke(1.dp, BorderCol),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = CyanAccent),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("Buscar canciones en Cabina", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
private fun ControlCompactBtn(label: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick,
        border = BorderStroke(1.dp, BorderCol),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = TextMain),
        shape = RoundedCornerShape(10.dp),
        contentPadding = PaddingValues(horizontal = 4.dp, vertical = 6.dp),
        modifier = modifier
    ) {
        Text(text = label, fontSize = 12.sp, fontWeight = FontWeight.Bold, maxLines = 1)
    }
}

private fun formatSec(sec: Int): String {
    val s = sec.coerceAtLeast(0)
    return "%d:%02d".format(s / 60, s % 60)
}
