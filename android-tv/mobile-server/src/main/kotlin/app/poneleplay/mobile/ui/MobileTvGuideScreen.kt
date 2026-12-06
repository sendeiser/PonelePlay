package app.poneleplay.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.poneleplay.local.service.LocalServerStatus

private val BgDark = Color(0xFF070A13)
private val CardBg = Color(0xFF0F1526)
private val CardBgAlt = Color(0xFF141C33)
private val BorderCol = Color(0xFF253052)
private val CyanAccent = Color(0xFF22D3EE)
private val EmeraldOk = Color(0xFF10B981)
private val TextMain = Color(0xFFEEF2FF)
private val TextMuted = Color(0xFF94A3B8)

@Composable
fun MobileTvGuideScreen(
    status: LocalServerStatus
) {
    val context = LocalContext.current

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BgDark)
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Text(
            text = "TVs & Red Local",
            color = TextMain,
            fontSize = 22.sp,
            fontWeight = FontWeight.ExtraBold
        )
        Text(
            text = "Cómo conectar tus pantallas Android TV al servidor del celular sin PC",
            color = TextMuted,
            fontSize = 13.sp
        )

        // How to pair TVs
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
                    text = "Cómo vincular tus Android TV",
                    color = TextMain,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold
                )
                StepRow("1", "Abrí PonelePlay TV (v3.5.0 o superior) en el televisor conectado a la misma red Wi-Fi o al Hotspot de este celular.")
                StepRow("2", "Elegí el modo \"TV Cliente Solo Local\" (pantalla receptora LAN).")
                StepRow(
                    "3",
                    "La TV detecta automáticamente \"PonelePlay Mobile Server\" por mDNS, o podés ingresar esta dirección manualmente: ${status.lanIp}:${status.port}."
                )
                StepRow(
                    "4",
                    "Cuando aparezca el PIN de 6 dígitos en la TV, aprobala desde la pestaña Cabina -> TVs / QR."
                )
            }
        }

        // Hotspot mode
        Card(
            colors = CardDefaults.cardColors(containerColor = CardBg),
            border = BorderStroke(1.dp, BorderCol),
            shape = RoundedCornerShape(16.dp)
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text(
                    text = "Modo Zona Wi-Fi (Sin Router)",
                    color = CyanAccent,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = "Si el salón no tiene router, activá la Zona Wi-Fi (Hotspot) en este celular. Conectá la Android TV y los celulares de los invitados a esa red: todo el sistema local funciona igual y se muestra el QR de invitados.",
                    color = TextMuted,
                    fontSize = 13.sp
                )
                Text(
                    text = "Nota: Para buscar canciones nuevas en YouTube este celular necesita datos móviles o acceso Wi-Fi; la cola, votaciones y caché funcionan 100% offline.",
                    color = EmeraldOk,
                    fontSize = 12.sp
                )
            }
        }

        // Machine ID & Offline License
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
                    text = "ID de Dispositivo & Licencia PPL1",
                    color = TextMain,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = "Usá este Machine ID para emitir o renovar una licencia offline Ed25519 (PPL1). Luego pegala en Cabina -> Licencia.",
                    color = TextMuted,
                    fontSize = 12.sp
                )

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
                            text = status.machineId.ifBlank { "Iniciá el servidor primero" },
                            color = CyanAccent,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            modifier = Modifier.weight(1f)
                        )
                        if (status.machineId.isNotBlank()) {
                            OutlinedButton(
                                onClick = {
                                    copyToClipboard(context, "Machine ID PonelePlay", status.machineId)
                                },
                                border = BorderStroke(1.dp, BorderCol),
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = TextMain),
                                shape = RoundedCornerShape(10.dp)
                            ) {
                                Text("Copiar", fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(8.dp))
    }
}

@Composable
private fun StepRow(number: String, text: String) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.Top
    ) {
        Surface(
            color = CyanAccent.copy(alpha = 0.16f),
            border = BorderStroke(1.dp, CyanAccent.copy(alpha = 0.55f)),
            shape = RoundedCornerShape(999.dp)
        ) {
            Text(
                text = number,
                color = CyanAccent,
                fontSize = 12.sp,
                fontWeight = FontWeight.ExtraBold,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
            )
        }
        Text(
            text = text,
            color = TextMuted,
            fontSize = 13.sp,
            modifier = Modifier.weight(1f)
        )
    }
}
