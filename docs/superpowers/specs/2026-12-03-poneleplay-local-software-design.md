# PonelePlay Local Desktop (Windows + SQLite + Ed25519) — Especificación de Diseño

**Fecha:** 2026-12-03  
**Estado:** Borrador para revisión del usuario  
**Alcance:** Versión instalable para Windows (`PonelePlay-Setup.exe`) que ejecuta la plataforma 100% en red local (Wi-Fi/Ethernet) **sin depender de Supabase**, optimizada para PCs de bajos recursos, compatible con invitados/mozos vía navegador/PWA y con la app nativa Android TV (`v3.3.1+`), protegida por licencias criptográficas offline **Ed25519**.

---

## 0. Resumen Ejecutivo, Propósito y Criterios de Éxito

### Propósito
Permitir comercializar e instalar **PonelePlay** como un software tradicional de escritorio Windows en bares, salones de pool, cervecerías, quintas y fiestas privadas con **costo fijo de nube igual a `$0`** en base de datos, mensajería en tiempo real y hosting web, sin pedirle al cliente conocimientos técnicos ni instalaciones previas (como Node.js).

### Decisiones Confirmadas y Alcance
- **Topología de red:** **100% Red Local (LAN / Wi-Fi del lugar)**. Los invitados y el personal acceden al QR local (`http://<IP-LAN>:<puerto>/p/<slug>`); no requiere Supabase ni servidor web en la nube para operar. Internet se utiliza únicamente cuando la sala busca o reproduce temas nuevos de YouTube o consulta letras no cacheadas; con pistas MP3/MP4 locales opera 100% offline.
- **Dispositivos y roles:**
  - **PC Windows del local:** ejecuta el software instalable (`PonelePlay.exe` con servidor unificado + base SQLite + Cabina).
  - **Invitados y Mozos:** usan la web/PWA local desde Chrome/Safari del celular escaneando el QR en el Wi-Fi del local (sin instalar desde Play Store).
  - **Televisor / Proyector:** usa la app nativa **Android TV** actual (`v3.3.1+`) descubriendo automáticamente la PC por `mDNS` (`_poneleplay._tcp.local.`), o el reproductor web `/player/[slug]` en la misma red.
- **Modelo comercial integrado:** licencias firmadas offline con **Ed25519**, vinculadas al hardware de la PC del local, con soporte para abonos mensuales/anuales de bares y pases de evento (48 hs) o DJ.
- **Estrategia de código único (`Dual Runtime`):** se reutiliza el **mismo código Next.js 15** del repositorio mediante el selector `PONELEPLAY_RUNTIME=local` (por defecto `cloud` en despliegues web), evitando mantener dos productos paralelos.

### No-Objetivos (Fuera de Alcance de esta V1)
- No se reescribe la interfaz ni la lógica de dominio en un backend Express + Vite separado.
- No se incluye acceso por 4G externo mediante túneles en esta V1 (los celulares usan el Wi-Fi del local).
- No se agregan instaladores para macOS o Linux en el empaquetado inicial (el foco es Windows 10/11 64-bit).

### Criterios de Éxito Medibles
1. **Consumo en PCs de bajos recursos (4 GB RAM / Celeron / i3):**
   - Ventana de Cabina abierta: `<= 280 MB` de RAM total.
   - Modo Bandeja / Solo Servidor (ventana cerrada/minimizada al reloj): `<= 100 MB` de RAM total manteniendo activos WebSockets, votación Wi-Fi y TV.
2. **Aislamiento de nube:** con `PONELEPLAY_RUNTIME=local`, Cabina, Invitados, Mozos, TV Web y Android TV realizan **`0` peticiones a Supabase** (`*.supabase.co`) y **`0` peticiones al worker externo** cuando operan offline.
3. **Instalación y descubrimiento:** el instalador NSIS instala en un doble clic, crea la regla de Firewall en perfil Privado y la app Android TV detecta el servidor local por `mDNS` en `< 5 segundos` sin escribir IPs.
4. **Seguridad de licencias:** validación 100% offline mediante firma Ed25519, rechazo automático de copias en otra PC, detección de retroceso de reloj (`CLOCK_ROLLBACK_DETECTED`) y gracia operativa que nunca interrumpe una noche abierta.
5. **No regresión:** las **41 suites / 166 pruebas unitarias existentes** de la versión nube siguen pasando al 100%, junto con las nuevas suites de SQLite local, licencias y prueba de humo local end-to-end.

---

## 1. Arquitectura Desktop Unificada y Optimización para PCs de Bajos Recursos

### Diagrama de Arquitectura Local

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  PC WINDOWS DEL LOCAL (PonelePlay-Setup.exe -> PonelePlay.exe)            │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │ Proceso 1 — Servidor Local Unificado (ELECTRON_RUN_AS_NODE=1)       │  │
│  │  • Next.js 15 Standalone (Cabina, PWA Invitados, APIs /api/local/*) │  │
│  │  • WebSocket Sync (/ws/:slug usando SyncRoomEngine)                 │  │
│  │  • Anuncio mDNS (_poneleplay._tcp.local. con puerto HTTP y slug)    │  │
│  │  • SQLite WAL (%APPDATA%\PonelePlay\poneleplay.db)                  │  │
│  │  • Streaming de medios locales (%APPDATA%\PonelePlay\media\...)     │  │
│  └───────────────▲────────────────────────────────────▲────────────────┘  │
│                  │ http://127.0.0.1:<puerto>          │ HTTP + WS LAN     │
│  ┌───────────────┴────────────────┐                   │ (Puerto 3000..10) │
│  │ Proceso 2 — Shell Electron     │                   │                   │
│  │  • Splash + Tray Icon Windows  │                   │                   │
│  │  • BrowserWindow (Cabina UI)   │                   │                   │
│  │  *Al minimizar a bandeja se    │                   │                   │
│  │   destruye BrowserWindow y     │                   │                   │
│  │   libera ~180 MB de Chromium*  │                   │                   │
│  └────────────────────────────────┘                   │                   │
└───────────────────────────────────────────────────────┼───────────────────┘
                                                        │
           ┌────────────────────────────────────────────┴───────────────────┐
           ▼                                                                ▼
  📱 Celulares Invitados / Mozos                                   📺 App Android TV
  Escanean QR en Wi-Fi del local                                   Auto-descubierta por mDNS
  http://<IP-LAN>:<puerto>/p/<slug>                                _poneleplay._tcp.local.
  (Web / PWA en pantalla de inicio)                                (o IP manual en 1 toque)
```

### Las 4 Optimizaciones Clave para PCs de Bajos Recursos

1. **Un único proceso servidor sin doble `node.exe` (`ELECTRON_RUN_AS_NODE=1`):**
   - Electron ya incluye el runtime de Node.js compatible con `node:sqlite` nativo. En lugar de empaquetar un segundo binario `node.exe` y correr `lan-hub` por separado, `desktop/main.cjs` lanza el servidor unificado usando el mismo ejecutable de Electron con `ELECTRON_RUN_AS_NODE=1`.
   - Fusiona Next.js Standalone, el servidor WebSocket (`SyncRoomEngine` compartido en `src/lib/sync/room-engine.ts`) y el anunciador `mDNS` (`bonjour-service`) en un solo puerto TCP y un solo proceso (~80–100 MB de RAM).
2. **"Modo Bandeja / Solo Servidor" (ahorro de ~180 MB de RAM):**
   - El dueño puede pulsar **"Minimizar a bandeja (Modo Liviano)"** (o cerrar la ventana con el botón `[X]` cuando el servidor está activo).
   - Al pasar a bandeja, Electron **destruye la instancia de `BrowserWindow`** (liberando el proceso Renderer y gran parte del proceso GPU de Chromium), mientras el proceso servidor sigue corriendo en segundo plano atendiendo votaciones Wi-Fi, TV y control remoto desde el celular del dueño.
   - Con doble clic en el ícono de bandeja (o menú contextual *Abrir Cabina*), la ventana se recrea en < 1 segundo conservando todo el estado.
3. **Montaje condicional de reproductor en Cabina (`TV_ONLY`):**
   - En [panel-playback-footer.tsx](file:///d:/Vibe%20Coding%20Practica/src/components/panel/panel-playback-footer.tsx), cuando el enrutamiento de audio es `TV_ONLY` (el sonido sale por el televisor), la PC de Cabina no necesita decodificar el stream oculto de YouTube. En modo escritorio, `PanelAudioEngine` omite instanciar/reproducir el iframe oculto cuando `audioRouting === "TV_ONLY"`, eliminando decodificación audiovisual innecesaria en procesadores Celeron/i3.
4. **Cuidado de disco, caché acotada, red automática y Firewall:**
   - Electron fija límites de caché HTTP (`--disk-cache-size=52428800`, 50 MB máx.) y desactiva servicios pesados no usados en segundo plano.
   - SQLite abre con `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;` para lecturas concurrentes sin bloqueos en discos mecánicos (HDD).
   - **Selección inteligente de puerto:** intenta escuchar en `0.0.0.0:3000`; si está ocupado, prueba `3001..3010` automáticamente, pasa el puerto elegido a Next.js y al anunciador `mDNS`, y actualiza el QR en tiempo real.
   - **Detección dinámica de IP LAN:** elige la interfaz IPv4 activa prioritaria (Wi-Fi/Ethernet, filtrando adaptadores virtuales WSL/Hyper-V/VirtualBox/VPN) para generar el QR (`http://192.168.x.x:<puerto>/p/<slug>`). Si cambia la IP de la red, regenera el QR y re-anuncia `mDNS`.
   - **Regla de Firewall automática:** el instalador NSIS ejecuta `netsh advfirewall firewall add rule name="PonelePlay Local Server" dir=in action=allow program="$INSTDIR\PonelePlay.exe" profile=private,domain enable=yes` para que los celulares del Wi-Fi nunca sean bloqueados por Windows Defender Firewall.

### Comportamiento de PWA en Red Local (HTTP LAN)
En redes Wi-Fi locales sin dominio público HTTPS (`http://192.168.x.x:<puerto>`), Chrome en Android y Safari en iOS abren la interfaz móvil completa al instante con WebSockets en vivo (`ws://192.168.x.x:<puerto>/ws/<slug>`) y permiten **"Agregar a pantalla de inicio"** como acceso directo a pantalla completa. Debido a la restricción nativa de navegadores sobre orígenes `http://` no-localhost, el Service Worker de PWA solo se registra en `https://` o `localhost`; en una futura V2 puede sumarse opcionalmente un dominio local TLS si se requiriera caché Service Worker offline para invitados.

---

## 2. Motor Local sin Supabase (`SQLite + Auth + Medios + Modo Dual`)

### Selector de Entorno (`cloud` vs `local`)
- **Variable de entorno:** `PONELEPLAY_RUNTIME` con valores `"cloud"` (default) o `"local"`.
- **Detección server:** helper `isLocalRuntime()` en `src/lib/api/env.ts` (`process.env.PONELEPLAY_RUNTIME === "local"`).
- **Detección client:** `GET /api/local/runtime-info` (y meta/cookie inyectada al servir páginas desde el servidor local) informa al navegador el modo activo, el origen LAN actual (`lanOrigin`), puerto WS y estado de licencia sin depender de `.env` públicos de Supabase.

### Límite Limpio de Abstracción (Cero Reescritura de Pantallas)
Los componentes UI actuales (`NightDashboard`, `ClientNight`, `PlayerScreen`, `PanelPlaybackFooter`, `CatalogManager`, `CodesManager`, `StaffManager`, `SettingsManager`) invocan funciones en `src/lib/api/*` y rutas `/api/*`, las cuales usan `createBrowserSupabase()` y `createAdminSupabase()`:

1. **Adaptador Server ([admin.ts](file:///d:/Vibe%20Coding%20Practica/src/lib/api/supabase/admin.ts)):**
   - Cuando `isLocalRuntime()` es `true`, `createAdminSupabase()` devuelve un cliente respaldado por SQLite (`createLocalAdminClient()`) que expone la misma interfaz encadenable usada en el repositorio: `.from(table).select(...).insert(...).update(...).delete().eq(...).in(...).neq(...).order(...).limit(...).single().maybeSingle()` y `.rpc(fnName, params)`.
2. **Adaptador Browser (`src/lib/api/supabase/browser.ts`):**
   - Cuando el runtime activo es `"local"`, `createBrowserSupabase()` devuelve `createLocalBrowserClient()` que:
     - Redirige `.rpc(fnName, params)` a `POST /api/local/rpc`.
     - Redirige `.from(table)...` a `POST /api/local/query` (solo operaciones autorizadas de lectura/gestión que hoy consumen tablas directamente desde cliente, como `fallback_tracks` o `venues` en cabina).
     - Redirige `.auth` (`signInWithPassword`, `signUp`, `signOut`, `getUser`, `getSession`) a `/api/local/auth`.
     - Redirige `.channel(topic)` / `.send(...)` al cliente WebSocket local unificado (`PoneleSyncClient` apuntando a `ws://<location.host>/ws/<slug>`), eliminando cualquier conexión a `realtime.supabase.co`.

### Esquema SQLite Completo (`%APPDATA%\PonelePlay\poneleplay.db`)

Al arrancar el servidor local, `src/lib/local-db/schema.ts` aplica migraciones idempotentes versionadas (`PRAGMA user_version`) creando las **12 tablas equivalentes de Supabase** más **5 tablas de soporte local** (`17 tablas en total`):

| Grupo | Tablas SQLite | Propósito clave |
| :--- | :--- | :--- |
| **Local y Ajustes** | `venues`, `venue_settings`, `staff_members` | Locales (`slug`, `name`, `accent_color`, `logo_url`), reglas (`max_queue_size`, `max_proposals`, `proposals_enabled`, `explicit_filter`, `party_config_json`), PINs de mozos/dueño (`scrypt` + sal). |
| **Noche y Votación** | `night_sessions`, `participants`, `credit_codes`, `votes` | Noches abiertas/cerradas, dispositivos invitados anónimos con saldo de créditos, tickets de 4–6 caracteres para mesas/impresión, votos acumulados. |
| **Catálogo y Cola** | `tracks`, `fallback_tracks`, `venue_playlists`, `playlist_tracks`, `queue_items` | Catálogo YouTube + archivos locales (`storage_path`), canciones automáticas de respaldo, playlists y `__party_config__` / `__subscription_config__`, cola activa y propuestas. |
| **TV y Reproducción** | `venue_playback_state`, `player_devices`, `tv_pairing_codes` | Tema actual, posición/ancla, mute cabina/TV, modo karaoke, JSON `display_config`, TVs vinculadas por token y códigos PIN de 6 dígitos con expiración. |
| **Soporte Local** | `local_owners`, `local_cache`, `local_license` | Cuentas de dueño locales (`scrypt`), caché persistente de búsquedas YouTube (TTL 24h) y letras LRCLIB/YT (TTL 30d), y estado de licencia Ed25519 + marca de tiempo monotónica. |

### Mapa Completo de las 30 RPCs en SQLite (`src/lib/local-db/rpcs.ts`)
Todas las 30 RPCs identificadas en el proyecto se ejecutan en transacciones atómicas síncronas dentro de SQLite (`BEGIN IMMEDIATE ... COMMIT`):
- **Noche e Invitados (6):** `get_night_state`, `join_night`, `redeem_code`, `propose_track`, `cast_vote`, `cast_party_turbo_vote`.
- **Códigos y Staff (6):** `owner_generate_code`, `get_code_history`, `increment_code_prints`, `owner_create_staff`, `owner_list_staff`, `owner_reset_staff_pin`.
- **Operación Cabina y Cola (6):** `owner_open_night`, `owner_close_night`, `owner_night_summary`, `owner_queue_action`, `owner_delete_track`, `resolve_voting_round`.
- **Reproducción y Emparejamiento TV (10):** `get_playback_state`, `send_playback_command`, `player_state`, `player_event`, `request_tv_pairing_code`, `check_tv_pairing_status`, `confirm_tv_pairing_code`, `owner_pair_player`, `list_venue_player_devices`, `owner_revoke_player`.
- **Modo Fiesta (2):** `update_party_settings`, `reset_party_guest_votes`.

### Copias de Seguridad Automáticas (`Backups`)
- Cada vez que se ejecuta `owner_open_night` (inicio de jornada), SQLite genera una copia consistente usando `VACUUM INTO` hacia `%APPDATA%\PonelePlay\backups\poneleplay-YYYY-MM-DD.db`.
- Mantiene una rotación automática de los últimos **7 archivos** (borrando los más antiguos para cuidar disco).
- Desde Ajustes en Cabina, el dueño dispone de botones **"Exportar copia (.db)"** y **"Restaurar copia"** (verificando integridad `PRAGMA integrity_check` antes de reemplazar).

### Autenticación Local y Seguridad en Middleware
- **Dueño (`local_owners`):** registro en primer inicio con email/usuario y contraseña hasheada con `crypto.scryptSync` + sal aleatoria de 16 bytes.
- **Sesión (`HttpOnly`):** cookie firmada `poneleplay_local_session` (payload JSON con `ownerId`, `venueSlug`, `exp` + firma HMAC-SHA256 con secreto persistido por instalación en `%APPDATA%\PonelePlay\.session-secret`).
- **`src/middleware.ts`:** cuando `isLocalRuntime()` es `true`, valida la firma HMAC de `poneleplay_local_session` en `0 ms` locales para todas las rutas `/panel/:path*` sin llamar a ningún servidor externo ni requerir internet.
- **Mozos e Invitados:** el personal usa el login local de staff (`/api/staff/action` validando contra `staff_members`), y los celulares invitados reciben automáticamente su `participantId` en `join_night`.

### Música Local (Sin Internet) y Caché de YouTube / Letras
- **Subida local:** las rutas de subida guardan los archivos MP3/M4A/WAV/MP4 dentro de `%APPDATA%\PonelePlay\media\<venueId>\<trackId>.<ext>` con `storagePath = "local:<venueId>/<trackId>.<ext>"`.
- **Streaming con Seek (`HTTP 206`):** `src/app/api/audio/route.ts` en modo `local` lee desde `%APPDATA%\PonelePlay\media\` aceptando cabecera `Range: bytes=start-end` (imprescindible para que Android TV `MediaPlayer` y HTML5 Audio adelanten/retrocedan al instante).
- **Caché de YouTube y Letras:** `/api/youtube/search` (TTL 24 hs) y `/api/lyrics` (TTL 30 días) consultan primero `local_cache` en SQLite; si hay hit, responden en `< 2 ms` incluso cuando falla internet.

### Descubrimiento Automático de Android TV en LAN (`mDNS`)
- El servidor local unificado anuncia `_poneleplay._tcp.local.` con registros TXT: `wsPort=<puerto>`, `httpPort=<puerto>`, `slug=<venueSlug>`, `mode=local`, `version=<appVersion>`.
- Ajuste acotado en `android-tv` ([LanDiscoveryManager.kt](file:///d:/Vibe%20Coding%20Practica/android-tv/app/src/main/kotlin/app/poneleplay/tv/sync/LanDiscoveryManager.kt) y [MainActivity.kt](file:///d:/Vibe%20Coding%20Practica/android-tv/app/src/main/kotlin/app/poneleplay/tv/MainActivity.kt)): cuando la app de TV descubre un hub local con `mode=local`, conecta automáticamente su `serverUrl` a `http://<lan-ip>:<httpPort>` (tanto para `/api/tv/[slug]`, `/api/playback/command`, `/api/lyrics`, `/api/audio` y WebSocket `/ws/[slug]`), conservando también el campo editable manual en Ajustes de TV como respaldo.

---

## 3. Licencias Offline (Ed25519), Empaquetado Windows y Estrategia de Pruebas

### Criptografía y Formato de Clave de Licencia
- **Algoritmo:** firma asimétrica **Ed25519** con `node:crypto` nativo (cero dependencias externas).
  - La **clave privada (`private.pem`)** reside exclusivamente en el equipo del creador/vendedor (excluida en `.gitignore`, jamás entra en el instalador).
  - La **clave pública (`public.pem`)** se embebe de solo lectura en `src/lib/license/public-key.ts`.
- **Formato de licencia legible:**
  `PPL1.<base64url(payloadJson)>.<base64url(ed25519Signature)>`
- **Campos del payload firmado:**
  ```json
  {
    "v": 1,
    "licenseId": "LIC-2026-0042",
    "machineId": "PP-8F3A-2C91",
    "planId": "bar_pro_monthly",
    "venueName": "Billar Aurora",
    "issuedAtMs": 1796344800000,
    "expiresAtMs": 1798936800000,
    "maxTvScreens": 4,
    "maxGuests": 0
  }
  ```
  - Planes soportados: `trial_7d` (prueba automática 7 días, máx. 1 TV y 15 invitados), `bar_starter_monthly` (1 TV), `bar_pro_monthly` (4 TVs), `bar_pro_annual` (10 TVs), `party_pass_48h` (2 TVs, 48 hs), `party_dj_monthly` (8 TVs).

### Identificador de Equipo (`machineId`) y Protecciones
- **Cálculo de `machineId` (`src/lib/license/machine-id.ts`):** obtiene el `MachineGuid` único del registro de Windows (`HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`), combinado con nombre de placa/CPU en fallback, aplica `SHA-256` y formatea los primeros 8 caracteres hexadecimales como `PP-XXXX-XXXX`.
- **Protección Anti-Retroceso de Reloj:**
  - SQLite persiste `last_seen_epoch_ms` en `local_license` cada 60 segundos mientras el servidor está activo.
  - Si al arrancar o abrir una noche se cumple `Date.now() + 300_000 < last_seen_epoch_ms` (tolerancia de 5 minutos para ajustes menores), se marca `CLOCK_ROLLBACK_DETECTED` y se bloquea abrir nuevas noches hasta restaurar la fecha real del sistema.
- **UX Segura (Cero Cortes en Vivo):**
  - Si una licencia vence **mientras hay una noche abierta**, **no se corta la música ni el voto durante el evento**; el bloqueo entra en vigencia recién cuando se cierra la noche actual o se intenta ejecutar `owner_open_night`.
  - Desde **5 días antes** del vencimiento aparece un banner discreto en la barra superior de Cabina recordando renovar clave.
- **Límite de Pantallas TV (`maxTvScreens`):** en `confirm_tv_pairing_code` y `owner_pair_player`, se verifica la cantidad de dispositivos activos en `player_devices`; si supera `maxTvScreens` de la licencia activa, rechaza nuevas TVs indicando liberar una existente desde el gestor de TVs.

### Herramienta CLI para Vos (Vendedor)
En `scripts/license-cli.mjs` (con scripts en `package.json`: `license:keygen` y `license:gen`):
```bash
npm run license:gen -- --machine PP-8F3A-2C91 --plan bar_pro_monthly --days 30 --tvs 4 --venue "Billar Aurora"
```
Genera al instante la cadena `PPL1....` lista para copiar y enviar por WhatsApp al cliente sin conexión ni paneles externos.

### Estructura de Empaquetado Windows (`desktop/`)
```text
desktop/
  ├── main.cjs            # Ciclo de vida Electron, Tray, Modo Liviano, puerto libre, manejo WAL shutdown
  ├── preload.cjs         # Bridge seguro IPC (obtener IP/QR, minimizar a bandeja, abrir carpeta de datos)
  ├── server-runner.mjs   # Arranca Next.js Standalone + WebSocket /ws/:slug + Bonjour mDNS en 1 proceso
  ├── tray.cjs            # Menú de bandeja (Abrir Cabina, Modo Solo Servidor, Ver QR LAN, Salir)
  ├── splash.html         # Pantalla liviana de arranque mientras inicia SQLite y el servidor HTTP
  ├── installer.nsh       # Hook NSIS para regla de Firewall Windows (perfil Privado/Dominio)
  └── electron-builder.yml# Configuración NSIS (PonelePlay-Setup-<ver>.exe) + ejecutable portable opcional
```

### Manejo de Errores y Resiliencia Operativa
- **Puerto ocupado:** si `3000` ya está usado en la PC del bar, `server-runner.mjs` escanea `3001..3010`, vincula el primero disponible y actualiza QR + `mDNS`.
- **Cierre limpio (`before-quit`):** al salir de PonelePlay, Electron detiene el servidor HTTP/WS, ejecuta `PRAGMA wal_checkpoint(TRUNCATE)` sobre SQLite para volcar toda transacción al archivo principal y cierra `mDNS` sin dejar puertos bloqueados.
- **Recuperación ante base corrupta:** si `PRAGMA integrity_check` falla al arranque, respalda el archivo dañado como `.corrupt-<ts>` y restaura automáticamente el backup sano más reciente de `%APPDATA%\PonelePlay\backups\`.
- **Rechazo de múltiples instancias:** `app.requestSingleInstanceLock()` evita abrir dos instancias peleando por la misma base SQLite; si ya está corriendo en bandeja, trae la ventana al frente.

### Estrategia de Pruebas y Criterios de Aceptación
1. **Pruebas unitarias del motor SQLite (`tests/unit/local-db.test.ts`):** creación idempotente de las 17 tablas, modo `WAL`, backups rotativos con `VACUUM INTO`, y flujo completo de una noche local (`owner_open_night` → `owner_generate_code` → `join_night` → `redeem_code` → `propose_track` → `cast_vote` → `send_playback_command` → `resolve_voting_round` → `owner_close_night`).
2. **Pruebas del motor de licencias (`tests/unit/license-engine.test.ts`):** generación y verificación Ed25519 válida, firma adulterada, `machineId` distinto, prueba gratuita de 7 días (tope 1 TV / 15 invitados), retroceso de reloj (`CLOCK_ROLLBACK_DETECTED`), gracia en noche abierta y límite `maxTvScreens`.
3. **Pruebas de auth local y medios (`tests/unit/local-auth-media.test.ts`):** hash `scrypt` + cookie HMAC, validación en `middleware.ts` sin red y streaming HTTP `206 Partial Content` en `/api/audio`.
4. **Prueba de humo del servidor local unificado:** arrancar el bundle standalone en `PONELEPLAY_RUNTIME=local` contra una base temporal, verificar HTTP 200 en Cabina/Invitados/`/api/tv/[slug]`, handshake WebSocket `/ws/[slug]` y **0 requests externos** a Supabase.
5. **Regresión nube obligatoria:** ejecutar `npm run typecheck`, `npm run lint`, `npx vitest run` (41 archivos / 166 tests existentes + nuevos) y `npm run build` asegurando 0 errores.

---

## 4. Hoja de Ruta por Fases (para el Plan de Implementación)

Una vez aprobada esta especificación, se desglosará en 4 fases ejecutables incrementalmente:
- **Fase 1 — Motor Local Dual (`local-db` + Auth + Medios + Adaptadores):** esquema SQLite (`node:sqlite`), las 30 RPCs, backups, autenticación HMAC/`scrypt`, streaming local `206`, caché YouTube/letras y adaptadores `admin.ts`/`browser.ts` con `PONELEPLAY_RUNTIME=local`.
- **Fase 2 — Servidor Local Unificado (`WS + mDNS + QR LAN`):** unificación de Next.js Standalone + `SyncRoomEngine` WebSocket + `bonjour-service` en 1 proceso Node, selector automático de IP LAN y banner/modal de QR local en Cabina.
- **Fase 3 — Licencias Offline Ed25519 + Asistente de Primer Inicio:** validación Ed25519, `machineId` Windows, reloj monotónico, prueba de 7 días, UI de activación/estado de licencia en Cabina y script CLI `npm run license:gen`.
- **Fase 4 — Aplicación de Escritorio Windows (`desktop/`) + Android TV LAN Auto-Sync:** shell Electron optimizado (Modo Bandeja con destrucción de `BrowserWindow`, skip iframe en `TV_ONLY`), splash, regla de Firewall en NSIS, empaquetado `PonelePlay-Setup.exe` y ajuste en Android TV para adoptar automáticamente el `serverUrl` LAN por `mDNS`.
