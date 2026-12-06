package app.poneleplay.mobile.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import app.poneleplay.local.service.LocalServerStatus
import app.poneleplay.mobile.MobileServerFormatters

private val BgDark = Color(0xFF070A13)
private val CardBg = Color(0xFF0F1526)
private val BorderCol = Color(0xFF253052)
private val CyanAccent = Color(0xFF22D3EE)
private val TextMain = Color(0xFFEEF2FF)
private val TextMuted = Color(0xFF94A3B8)

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun EmbeddedPanelScreen(
    status: LocalServerStatus,
    existingWebView: WebView?,
    onWebViewCreated: (WebView) -> Unit,
    onStartServer: () -> Unit
) {
    val context = LocalContext.current

    if (!status.running) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(BgDark)
                .padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Card(
                colors = CardDefaults.cardColors(containerColor = CardBg),
                border = BorderStroke(1.dp, BorderCol),
                shape = RoundedCornerShape(16.dp)
            ) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Text(
                        text = "El servidor local está detenido",
                        color = TextMain,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Text(
                        text = "Iniciá el servidor para administrar tu bar, vincular TVs y gestionar la cola de canciones desde acá.",
                        color = TextMuted,
                        fontSize = 13.sp
                    )
                    Button(
                        onClick = onStartServer,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = CyanAccent,
                            contentColor = BgDark
                        ),
                        shape = RoundedCornerShape(12.dp)
                    ) {
                        Text("Iniciar Servidor Local", fontWeight = FontWeight.ExtraBold)
                    }
                }
            }
        }
        return
    }

    val localUrl = MobileServerFormatters.buildLocalWebViewPanelUrl(status.port)
    val externalLanUrl = MobileServerFormatters.buildPanelUrl(status.lanUrl)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BgDark)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(CardBg)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column {
                Text(
                    text = "Cabina Local",
                    color = TextMain,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = "127.0.0.1:${status.port}",
                    color = CyanAccent,
                    fontSize = 11.sp
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = { existingWebView?.reload() },
                    border = BorderStroke(1.dp, BorderCol),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = TextMain),
                    shape = RoundedCornerShape(10.dp)
                ) {
                    Text("Recargar", fontSize = 12.sp)
                }
                OutlinedButton(
                    onClick = {
                        try {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(externalLanUrl)))
                        } catch (_: Throwable) {}
                    },
                    border = BorderStroke(1.dp, CyanAccent.copy(alpha = 0.5f)),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = CyanAccent),
                    shape = RoundedCornerShape(10.dp)
                ) {
                    Text("Navegador", fontSize = 12.sp)
                }
            }
        }

        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                val wv = existingWebView ?: WebView(ctx).apply {
                    setBackgroundColor(android.graphics.Color.parseColor("#070A13"))
                    settings.apply {
                        javaScriptEnabled = true
                        domStorageEnabled = true
                        databaseEnabled = true
                        mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                        useWideViewPort = true
                        loadWithOverviewMode = true
                    }
                    val cm = CookieManager.getInstance()
                    cm.setAcceptCookie(true)
                    cm.setAcceptThirdPartyCookies(this, true)
                    webChromeClient = WebChromeClient()
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            view: WebView?,
                            request: WebResourceRequest?
                        ): Boolean {
                            val host = request?.url?.host.orEmpty()
                            if (host == "127.0.0.1" || host == "localhost" || host.isBlank()) {
                                return false
                            }
                            return try {
                                ctx.startActivity(Intent(Intent.ACTION_VIEW, request?.url))
                                true
                            } catch (_: Throwable) {
                                false
                            }
                        }
                    }
                    loadUrl(localUrl)
                    onWebViewCreated(this)
                }
                (wv.parent as? ViewGroup)?.removeView(wv)
                wv
            },
            update = { wv ->
                if (wv.url.isNullOrBlank()) {
                    wv.loadUrl(localUrl)
                }
            }
        )
    }
}
