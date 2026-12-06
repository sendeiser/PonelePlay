package app.poneleplay.tv.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.poneleplay.local.service.LocalServerStatus
import app.poneleplay.tv.TVButton
import app.poneleplay.tv.util.QrGenerator
import kotlinx.coroutines.delay

@Composable
fun TvStandaloneSetupScreen(
    serverStatus: LocalServerStatus,
    isOverlayAfterSetup: Boolean = false,
    onContinueToPlayer: () -> Unit = {},
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier
) {
    val panelUrl = remember(serverStatus.lanUrl) {
        "${serverStatus.lanUrl.trimEnd('/')}/panel"
    }
    val qrBitmap = remember(panelUrl, serverStatus.running) {
        if (serverStatus.running) QrGenerator.generate(panelUrl, 360) else null
    }
    val primaryFocus = remember { FocusRequester() }

    LaunchedEffect(serverStatus.running) {
        delay(120)
        try {
            primaryFocus.requestFocus()
        } catch (_: Exception) {}
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color(0xFF070A13))
            .padding(28.dp),
        contentAlignment = Alignment.Center
    ) {
        Row(
            modifier = Modifier
                .widthIn(max = 920.dp)
                .background(Color(0xFF0F1526), RoundedCornerShape(24.dp))
                .border(1.5.dp, Color(0xFF283459), RoundedCornerShape(24.dp))
                .padding(28.dp),
            horizontalArrangement = Arrangement.spacedBy(28.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            // Left: Instructions & URL
            Column(
                modifier = Modifier.weight(1.25f),
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                Text(
                    text = "📺 TV AUTÓNOMA • PANEL EN TU CELULAR",
                    color = Color(0xFF22D3EE),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace
                )
                Text(
                    text = if (serverStatus.setupCompleted) {
                        "Controlá tu TV desde el celular"
                    } else {
                        "Escaneá el QR para configurar tu local"
                    },
                    color = Color.White,
                    fontSize = 26.sp,
                    fontWeight = FontWeight.ExtraBold
                )
                Text(
                    text = "1. Conectá tu celular al mismo Wi-Fi que esta TV.\n" +
                        "2. Escaneá el código QR (o abrí la dirección en el navegador).\n" +
                        "3. Creá tu cuenta local y manejá la música, cola y licencias desde el celu.",
                    color = Color(0xFFCBD5E1),
                    fontSize = 14.sp,
                    lineHeight = 22.sp
                )

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFF080C17), RoundedCornerShape(14.dp))
                        .border(1.dp, Color(0xFF233052), RoundedCornerShape(14.dp))
                        .padding(14.dp)
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = "DIRECCIÓN DEL PANEL:",
                            color = Color(0xFF94A3B8),
                            fontSize = 10.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = if (serverStatus.running) panelUrl else "Iniciando servidor local...",
                            color = Color(0xFF22D3EE),
                            fontSize = 17.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold
                        )
                        if (serverStatus.machineId.isNotBlank()) {
                            Text(
                                text = "ID Equipo: ${serverStatus.machineId.take(16)}... • Licencia: ${serverStatus.licenseStatus.uppercase()} (${serverStatus.remainingDays}d)",
                                color = Color(0xFF94A3B8),
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace
                            )
                        }
                    }
                }

                if (!serverStatus.error.isNullOrBlank()) {
                    Text(
                        text = "Error: ${serverStatus.error}",
                        color = Color(0xFFF43F5E),
                        fontSize = 12.sp
                    )
                }

                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (isOverlayAfterSetup) {
                        TVButton(
                            text = "▶ Volver al Reproductor",
                            onClick = onContinueToPlayer,
                            isPrimary = true,
                            focusRequester = primaryFocus
                        )
                        TVButton(
                            text = "⚙️ Ajustes",
                            onClick = onOpenSettings
                        )
                    } else {
                        TVButton(
                            text = "⚙️ Ajustes / Cambiar Modo",
                            onClick = onOpenSettings,
                            isPrimary = true,
                            focusRequester = primaryFocus
                        )
                    }
                }
            }

            // Right: QR Code
            Box(
                modifier = Modifier
                    .size(270.dp)
                    .background(Color.White, RoundedCornerShape(20.dp))
                    .padding(14.dp),
                contentAlignment = Alignment.Center
            ) {
                if (qrBitmap != null) {
                    Image(
                        bitmap = qrBitmap.asImageBitmap(),
                        contentDescription = "QR Panel Local",
                        modifier = Modifier.fillMaxSize()
                    )
                } else {
                    CircularProgressIndicator(color = Color(0xFF4F46E5))
                }
            }
        }
    }
}
