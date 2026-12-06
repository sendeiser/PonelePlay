package app.poneleplay.tv.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.poneleplay.tv.TVButton
import kotlinx.coroutines.delay

@Composable
fun TvLocalClientWaitingScreen(
    manualLanHost: String,
    isScanningLan: Boolean,
    lanScanStatusText: String?,
    onAutoScanLan: () -> Unit,
    onSaveManualLanHost: (String) -> Unit,
    onSwitchToStandalone: () -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier
) {
    var ipInput by remember(manualLanHost) { mutableStateOf(manualLanHost) }
    val firstFocus = remember { FocusRequester() }

    LaunchedEffect(Unit) {
        delay(120)
        try {
            firstFocus.requestFocus()
        } catch (_: Exception) {}
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color(0xFF070A13))
            .padding(28.dp),
        contentAlignment = Alignment.Center
    ) {
        Column(
            modifier = Modifier
                .widthIn(max = 620.dp)
                .background(Color(0xFF0F1526), RoundedCornerShape(24.dp))
                .border(1.5.dp, Color(0xFF2A365C), RoundedCornerShape(24.dp))
                .padding(26.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (isScanningLan) {
                    CircularProgressIndicator(
                        color = Color(0xFF22D3EE),
                        modifier = Modifier.size(20.dp),
                        strokeWidth = 2.5.dp
                    )
                }
                Text(
                    text = "📡 PANTALLA SOLO LOCAL (SIN NUBE)",
                    color = Color(0xFF22D3EE),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace
                )
            }

            Text(
                text = "Buscando PonelePlay en tu red Wi-Fi",
                color = Color.White,
                fontSize = 23.sp,
                fontWeight = FontWeight.ExtraBold,
                textAlign = TextAlign.Center
            )

            Text(
                text = "Esta pantalla trabaja 100% en red local (conectada a PonelePlay Desktop en Windows o a tu Celular/TV Servidor). Si no se detecta sola, ingresá la IP abajo:",
                color = Color(0xFF94A3B8),
                fontSize = 13.sp,
                textAlign = TextAlign.Center
            )

            if (!lanScanStatusText.isNullOrBlank()) {
                Text(
                    text = lanScanStatusText,
                    color = Color(0xFFFBBF24),
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                    fontWeight = FontWeight.SemiBold
                )
            }

            OutlinedTextField(
                value = ipInput,
                onValueChange = { ipInput = it },
                singleLine = true,
                label = { Text("IP del servidor local (ej: 192.168.18.2:3000)", fontSize = 12.sp) },
                colors = OutlinedTextFieldDefaults.colors(
                    focusedTextColor = Color.White,
                    unfocusedTextColor = Color.White,
                    focusedBorderColor = Color(0xFF22D3EE),
                    unfocusedBorderColor = Color(0xFF3B4970),
                    focusedLabelColor = Color(0xFF22D3EE),
                    unfocusedLabelColor = Color(0xFF94A3B8)
                ),
                modifier = Modifier.fillMaxWidth()
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                TVButton(
                    text = "🔌 Conectar IP",
                    onClick = { onSaveManualLanHost(ipInput.trim()) },
                    isPrimary = true,
                    focusRequester = firstFocus,
                    modifier = Modifier.weight(1f)
                )
                TVButton(
                    text = if (isScanningLan) "Buscando..." else "🔍 Buscar Wi-Fi",
                    onClick = onAutoScanLan,
                    modifier = Modifier.weight(1f)
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                TVButton(
                    text = "📺 Cambiar a TV Autónoma",
                    onClick = onSwitchToStandalone,
                    modifier = Modifier.weight(1f)
                )
                TVButton(
                    text = "⚙️ Ajustes",
                    onClick = onOpenSettings,
                    modifier = Modifier.weight(0.6f)
                )
            }
        }
    }
}
