package app.poneleplay.tv.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.poneleplay.tv.TVButton
import kotlinx.coroutines.delay

enum class TvOperationMode {
    UNSELECTED,
    STANDALONE_SERVER,
    LOCAL_CLIENT;

    companion object {
        fun fromStored(raw: String?): TvOperationMode = when (raw?.trim()) {
            "STANDALONE_SERVER" -> STANDALONE_SERVER
            "LOCAL_CLIENT" -> LOCAL_CLIENT
            else -> UNSELECTED
        }
    }
}

@Composable
fun TvModeSelectionScreen(
    onSelectMode: (TvOperationMode) -> Unit,
    modifier: Modifier = Modifier
) {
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
            .background(
                Brush.verticalGradient(
                    colors = listOf(Color(0xFF070A13), Color(0xFF0B1122))
                )
            )
            .padding(32.dp),
        contentAlignment = Alignment.Center
    ) {
        Column(
            modifier = Modifier.widthIn(max = 860.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(24.dp)
        ) {
            Text(
                text = "PONELEPLAY TV • MODO LOCAL",
                color = Color(0xFF22D3EE),
                fontSize = 13.sp,
                fontWeight = FontWeight.Black,
                fontFamily = FontFamily.Monospace,
                letterSpacing = 2.sp
            )
            Text(
                text = "¿Cómo vas a usar esta TV?",
                color = Color.White,
                fontSize = 30.sp,
                fontWeight = FontWeight.ExtraBold,
                textAlign = TextAlign.Center
            )
            Text(
                text = "Elegí si esta TV funciona como servidor autónomo sin PC, o como pantalla conectada a tu PC Desktop / Celular Servidor en el Wi-Fi.",
                color = Color(0xFF94A3B8),
                fontSize = 14.sp,
                textAlign = TextAlign.Center,
                modifier = Modifier.widthIn(max = 620.dp)
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(20.dp)
            ) {
                // Standalone Autonomous TV Card
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .background(Color(0xFF0F162B), RoundedCornerShape(20.dp))
                        .border(1.5.dp, Color(0xFF2A3B66), RoundedCornerShape(20.dp))
                        .padding(22.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text(
                        text = "📺 TV Autónoma (Todo-en-Uno)",
                        color = Color.White,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.ExtraBold
                    )
                    Text(
                        text = "• Sin PC ni servidor externo\n• Base SQLite + Licencia PPL1 (7 días demo) embebidas\n• Manejás todo desde el navegador de tu celular por QR\n• Los clientes votan directo en el Wi-Fi",
                        color = Color(0xFFCBD5E1),
                        fontSize = 13.sp,
                        lineHeight = 20.sp
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    TVButton(
                        text = "Usar como TV Autónoma",
                        onClick = { onSelectMode(TvOperationMode.STANDALONE_SERVER) },
                        isPrimary = true,
                        focusRequester = firstFocus,
                        modifier = Modifier.fillMaxWidth()
                    )
                }

                // Local-Only Screen Client Card
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .background(Color(0xFF0F162B), RoundedCornerShape(20.dp))
                        .border(1.5.dp, Color(0xFF2A3B66), RoundedCornerShape(20.dp))
                        .padding(22.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text(
                        text = "📡 Pantalla Solo Local",
                        color = Color.White,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.ExtraBold
                    )
                    Text(
                        text = "• Se conecta solo a tu red Wi-Fi local (cero nube)\n• Compatible con PonelePlay Desktop (PC) o Celular Servidor\n• Descubrimiento automático mDNS o IP manual\n• Vinculación por PIN de 6 dígitos",
                        color = Color(0xFFCBD5E1),
                        fontSize = 13.sp,
                        lineHeight = 20.sp
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    TVButton(
                        text = "Conectar a Servidor Local",
                        onClick = { onSelectMode(TvOperationMode.LOCAL_CLIENT) },
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            }
        }
    }
}
