# PonelePlay Local Desktop (Windows + SQLite + Ed25519) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Convertir PonelePlay en una aplicación de escritorio instalable para Windows (`PonelePlay-Setup.exe`) 100 % local en LAN/Wi-Fi (sin Supabase ni internet para operar), con base de datos SQLite en `WAL`, licenciamiento offline Ed25519 (`PPL1`), bajo consumo para PCs modestas (≤ 280 MB ventana abierta, ≤ 100 MB en bandeja del sistema) y auto-descubrimiento mDNS para Android TV.

**Architecture:** Un único proceso Node 24 (`ELECTRON_RUN_AS_NODE=1` en producción y runner unificado en desarrollo) sirve la app Next.js 15 Standalone, el servidor WebSocket `SyncRoomEngine` y el anuncio Bonjour mDNS (`_poneleplay._tcp`) en el primer puerto libre de `3000..3010`. La capa dual-runtime (`PONELEPLAY_RUNTIME=local`) enruta `createAdminSupabase()` y `createBrowserSupabase()` a SQLite `node:sqlite` + `/api/local/*` manteniendo intacto el modo nube (`supabase`). Electron actúa como shell liviano opcional que puede destruir el `BrowserWindow` en Modo Bandeja sin interrumpir la fiesta ni las TVs conectadas.

**Tech Stack:** Next.js 15 (Standalone), Node 24 (`node:sqlite` `DatabaseSync`, `node:crypto` Ed25519/scrypt/HMAC), TypeScript, Vitest, `ws`, `bonjour-service`, `qrcode`, Electron 35 + `electron-builder` (NSIS), Kotlin/Android TV (`NsdManager`).

**Spec:** `docs/superpowers/specs/2026-12-03-poneleplay-local-software-design.md`

---

## Global Constraints

- **Compatibilidad dual-runtime:** Cuando `PONELEPLAY_RUNTIME !== "local"`, toda la aplicación, middleware y rutas API deben conservar exactamente el comportamiento existente con Supabase. Nunca romper el modo nube.
- **Zero dependencias nativas C++ nuevas para DB:** Usar estrictamente `node:sqlite` (`DatabaseSync` de Node 24) en el backend local; prohibido `better-sqlite3` o `sqlite3` con `node-gyp`.
- **Bajo consumo de recursos:** SQLite siempre en `WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`. Modo Bandeja destruye `BrowserWindow` manteniendo vivo el proceso servidor (`ELECTRON_RUN_AS_NODE=1`). Cabina no monta iframe de YouTube cuando `audioRouting === "TV_ONLY"`.
- **Seguridad y criptografía:** Contraseñas locales con `scryptSync` + `timingSafeEqual`; cookies de sesión firmadas con HMAC-SHA256; licencias offline verificadas con llave pública Ed25519 embebida (la llave privada nunca entra al código fuente ni al instalador).
- **TDD obligatorio:** Cada tarea sigue ciclo Rojo → Verde → Refactor y se verifica con `npx vitest run` antes de hacer commit. No modificar ni stagear archivos ajenos al alcance de cada tarea.

---

## Review Focus

1. **Integridad SQLite y concurrencia en LAN** → Pinned by **Task 1** (`WAL`, `busy_timeout`, `foreign_keys`, backup atómico en caliente) y **Task 2** (transacciones `BEGIN IMMEDIATE` en votos/cola sin race conditions ni votos duplicados).
2. **Aislamiento de rutas y Auth local vs Nube** → Pinned by **Task 3** (cookies HMAC, fail-closed de `/panel/*` sin sesión válida y pass-through transparente cuando `PONELEPLAY_RUNTIME !== "local"`).
3. **Streaming HTTP 206 sin buffering en RAM** → Pinned by **Task 4** (`fs.createReadStream` por rangos `Range: bytes=start-end`, status `206 Partial Content`, `Accept-Ranges: bytes` y protección contra path traversal).
4. **Resiliencia de puerto y limpieza de cierre** → Pinned by **Task 5** (fallback automático en puertos `3000..3010`, selección de IPv4 LAN privada y `unpublishAll` + cierre de WS/SQLite en `SIGTERM`/`SIGINT`).
5. **Anti-tampering de licencias offline** → Pinned by **Task 7** (rechazo de firma alterada, rechazo de `machineId` distinto al host, detección de retroceso de reloj `> 300_000 ms` bloqueando emisión/activación y tope `trial_7d` de `1 TV` / `15 guests`).

---

## File Structure

### Runtime & SQLite Core (Fase 1)
- `src/lib/local/runtime.ts` — Detección de `PONELEPLAY_RUNTIME === "local"`, resolución de `PONELEPLAY_DATA_DIR` y helpers de entorno.
- `src/lib/local/db/connection.ts` — Singleton `DatabaseSync` (`WAL`, `busy_timeout=5000`, `synchronous=NORMAL`, `foreign_keys=ON`) + helpers `runInTransaction` / `closeLocalDb`.
- `src/lib/local/db/schema.ts` — DDL idempotente de las 17 tablas + índices + `schema_migrations`.
- `src/lib/local/db/backup.ts` — Respaldo automático en caliente al abrir y exportación/importación atómica `.db`.
- `src/lib/local/db/query-builder.ts` — Query builder estilo PostgREST (`.from().select().eq().in().is().order().limit().single().maybeSingle().insert().update().upsert().delete()`) sobre `node:sqlite`.
- `src/lib/local/db/rpcs.ts` — Implementación transaccional de los 30 RPCs de Supabase sobre SQLite + enforcements de licencia.
- `src/lib/local/db/admin-adapter.ts` — Objeto compatible con `createAdminSupabase()` (`.from()`, `.rpc()`, `.storage.from("track-audio")`).

### Auth, Dual-Runtime & Media (Fase 1–2)
- `src/lib/local/auth/password.ts` — Hash y verificación con `scryptSync` + `timingSafeEqual`.
- `src/lib/local/auth/session.ts` — Cookie `poneleplay_local_session` firmada con HMAC-SHA256.
- `src/lib/local/auth/local-auth-service.ts` — Login, setup inicial de venue/owner, staff PINs y lectura de sesión.
- `src/app/api/local/auth/route.ts` — Endpoints `GET` (sesión actual), `POST` (login/logout) y setup inicial.
- `src/app/api/local/rpc/route.ts` — Endpoint interno que ejecuta `executeLocalRpc` solo en modo local.
- `src/app/api/local/query/route.ts` — Endpoint interno con whitelist de tablas y validación de operador para el cliente navegador local.
- `src/app/api/local/runtime-info/route.ts` — Expone `{ runtime, lanUrl, port, hostIp, licenseSummary, machineId }` al frontend.
- `src/lib/local/db/browser-adapter.ts` — Cliente browser-safe que delega `.from()`, `.rpc()` y `.auth` hacia `/api/local/*`.
- `src/lib/api/env.ts` — Permitir `PONELEPLAY_RUNTIME=local` sin exigir variables Supabase en `parsePublicEnv`.
- `src/lib/api/supabase/admin.ts` y `src/lib/api/supabase/browser.ts` — Desvío dual-runtime hacia los adaptadores locales.
- `src/middleware.ts` — Verificación HMAC local para `/panel/:path*` cuando `PONELEPLAY_RUNTIME === "local"`.
- `src/lib/local/storage/media-store.ts` — Almacenamiento de MP3/M4A locales en `<dataDir>/media/`, limpieza segura y protección contra path traversal.
- `src/app/api/audio/route.ts` — Streaming HTTP `206 Partial Content` con `Range` desde disco en modo local.
- `src/lib/local/cache/yt-lyrics-cache.ts` — Caché SQLite en `local_yt_cache` y `local_lyrics_cache` (TTL configurable) usada por `/api/youtube/*` y `/api/lyrics`.

### LAN Server, UX Local & Licencias (Fase 2–3)
- `src/lib/local/network/lan-info.ts` — Selección de IPv4 privada estable (excluyendo loopback/virtuales cuando hay LAN real) y detección de primer puerto libre en `3000..3010`.
- `server/local-server.mjs` — Runner unificado (HTTP Next + WebSocket `SyncRoomEngine` + Bonjour `_poneleplay._tcp` + backup al arranque + apagado ordenado).
- `src/app/api/local/backup/route.ts` — Exportación (`GET` `.sqlite`/`.zip`) e importación (`POST`) de base local para la vista de configuración.
- `src/components/local/LanQrCard.tsx` y `src/components/local/BackupManagerCard.tsx` — Tarjeta con QR dinámico de `lanUrl` + exportación/importación desde `/panel`.
- Cabina audio skip (`src/app/panel/cabina/**` o componente player): omitir montaje del iframe YouTube cuando `audioRouting === "TV_ONLY"`.
- `src/lib/local/license/constants.ts` — Llave pública Ed25519 embebida (SPKI PEM), límites de planes (`trial_7d`, `monthly`, `lifetime`) y tolerancia de reloj (`300_000 ms`).
- `src/lib/local/license/machine-id.ts` — Cálculo determinista del `machineId` SHA-256 usando GUID de Windows / hostname + MAC primaria.
- `src/lib/local/license/verifier.ts` — Verificación `PPL1.<payload_b64url>.<sig_b64url>`, reloj monotónico anti-rollback y obtención de límites activos.
- `src/lib/local/license/license-service.ts` — Inicialización automática de `trial_7d` al primer arranque, activación de clave `PPL1` y consulta de estado.
- `src/app/api/local/license/route.ts` — `GET` estado de licencia/trial/machineId y `POST` activación offline.
- `scripts/license-cli.mjs` — CLI de generación de par de llaves Ed25519 (fuera del repo) y emisión de claves `PPL1` para clientes.
- `src/components/local/FirstRunWizardModal.tsx` y `src/components/local/LicenseBanner.tsx` — Wizard inicial (Venue + Owner + contraseña) y modal de activación offline.

### Desktop Electron & Android TV (Fase 4)
- `desktop/package.json` — Configuración de Electron + `electron-builder` (NSIS x64, ícono, `extraResources` de Next standalone).
- `desktop/main.js` — Main process: lanza `server/local-server.mjs` con `ELECTRON_RUN_AS_NODE=1`, espera `/api/local/runtime-info`, abre `BrowserWindow`, crea `Tray` con Modo Bandeja (destruye ventana manteniendo servidor) y limpia proceso hijo al salir.
- `desktop/preload.js` — `contextBridge` mínimo (`enterTrayMode`, `getAppStatus`).
- `desktop/installer.nsh` — Regla automática de Windows Defender Firewall (`netsh advfirewall`) para el binario en redes privadas/públicas al instalar y limpiar al desinstalar.
- `next.config.ts` — Habilitar `output: "standalone"` cuando `NEXT_OUTPUT_STANDALONE=true`.
- `android-tv/app/src/main/kotlin/app/poneleplay/tv/sync/LanDiscoveryManager.kt` y `MainActivity.kt` / `SyncWebSocketClient` — Parsing de TXT `mode=local` / `version` y auto-conexión directa a `ws://<host>:<port>/ws/sync` sin intervención manual.

---

### Task 1: Runtime flag, rutas de datos y núcleo SQLite (`node:sqlite` WAL + Backup)

**Files:**
- Create: `src/lib/local/runtime.ts`
- Create: `src/lib/local/db/connection.ts`
- Create: `src/lib/local/db/schema.ts`
- Create: `src/lib/local/db/backup.ts`
- Create: `src/lib/local/__tests__/sqlite-core.test.ts`

**Interfaces:**
- Consumes: `process.env.PONELEPLAY_RUNTIME`, `process.env.PONELEPLAY_DATA_DIR`, `node:sqlite` (`DatabaseSync`)
- Produces:
  - `isLocalRuntime(): boolean`
  - `getLocalDataDir(): string`
  - `getLocalDb(dbPath?: string): DatabaseSync`
  - `closeLocalDb(): void`
  - `runInTransaction<T>(db: DatabaseSync, fn: () => T): T`
  - `ensureLocalSchema(db: DatabaseSync): void` (crea las 17 tablas + índices + `schema_migrations`)
  - `createHotBackup(db: DatabaseSync, destPath: string): Promise<string>`
  - `rotateStartupBackups(dataDir: string, db: DatabaseSync, maxKeep?: number): Promise<string>`

- [ ] **Step 1: Escribir tests fallidos para runtime, PRAGMAs WAL, esquema de 17 tablas y backup atómico**
  En `src/lib/local/__tests__/sqlite-core.test.ts`, verificar con un directorio temporal (`fs.mkdtempSync`):
  - `isLocalRuntime()` retorna `true` solo cuando `PONELEPLAY_RUNTIME === "local"` y `false` por defecto.
  - `getLocalDb()` configura `journal_mode = "wal"`, `foreign_keys = 1`, `busy_timeout >= 5000`.
  - `ensureLocalSchema(db)` crea exactamente las 17 tablas de la especificación (`venues`, `venue_settings`, `venue_playlists`, `tracks`, `playlist_tracks`, `night_sessions`, `queue_items`, `votes`, `fallback_tracks`, `player_devices`, `tv_pairing_codes`, `venue_playback_state`, `local_users`, `local_yt_cache`, `local_lyrics_cache`, `local_license_state`, `schema_migrations`) y es idempotente al llamarse dos veces.
  - **Review Focus #1 (concurrencia/integridad):** `createHotBackup()` genera un `.sqlite` legible independientemente mientras hay datos sin checkpoint final, y `rotateStartupBackups(dir, db, 5)` mantiene como máximo 5 archivos en `<dataDir>/backups/`.
  - `runInTransaction()` hace rollback automático si la función lanza un error.

- [ ] **Step 2: Ejecutar el test y confirmar fallo por módulos faltantes**
  Run: `npx vitest run src/lib/local/__tests__/sqlite-core.test.ts`
  Expected: FAIL (`Cannot find module '../runtime'`).

- [ ] **Step 3: Implementar `runtime.ts`, `connection.ts`, `schema.ts` y `backup.ts`**
  - `runtime.ts`: `isLocalRuntime()` lee `process.env.PONELEPLAY_RUNTIME === "local"`; `getLocalDataDir()` usa `process.env.PONELEPLAY_DATA_DIR || path.join(os.homedir(), ".poneleplay")`.
  - `connection.ts`: singleton de `DatabaseSync` abriendo `<dataDir>/poneleplay.db`, ejecutando `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`. `runInTransaction` ejecuta `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`.
  - `schema.ts`: SQL DDL completo de las 17 tablas con columnas alineadas al esquema Supabase actual (incluyendo `storage_path`, `youtube_id`, `voting_mode`, `audio_routing`, etc.) más `local_users`, `local_yt_cache`, `local_lyrics_cache`, `local_license_state` y `schema_migrations`.
  - `backup.ts`: usa `VACUUM INTO ?` (nativo de SQLite para backups consistentes en caliente sin bloquear lectores `WAL`) sobre un archivo temporal `.tmp` + `fs.renameSync` atómico, y limpia archivos antiguos dejando `maxKeep = 5`.

- [ ] **Step 4: Ejecutar tests y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/sqlite-core.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/lib/local/runtime.ts src/lib/local/db/connection.ts src/lib/local/db/schema.ts src/lib/local/db/backup.ts src/lib/local/__tests__/sqlite-core.test.ts`
  `git commit -m "feat(local): add runtime flag, node:sqlite WAL core, 17-table schema and hot backup"`

---

### Task 2: Query builder SQLite y los 30 RPCs transaccionales

**Files:**
- Create: `src/lib/local/db/query-builder.ts`
- Create: `src/lib/local/db/rpcs.ts`
- Create: `src/lib/local/db/admin-adapter.ts`
- Create: `src/lib/local/__tests__/query-and-rpcs.test.ts`

**Interfaces:**
- Consumes: `getLocalDb`, `runInTransaction`, `ensureLocalSchema` (Task 1)
- Produces:
  - `createLocalQueryClient(db: DatabaseSync)` (`.from(table)` con `select`, `insert`, `update`, `upsert`, `delete`, `eq`, `neq`, `in`, `is`, `gte`, `lte`, `ilike`, `order`, `limit`, `range`, `single`, `maybeSingle`)
  - `executeLocalRpc(db: DatabaseSync, fnName: string, params?: Record<string, unknown>): { data: unknown; error: { message: string; code?: string } | null }`
  - `createLocalAdminClient()` (implementa `.from()`, `.rpc()`, `.storage.from(bucket)` compatible con `createAdminSupabase()`)

- [ ] **Step 1: Escribir tests fallidos para query builder + flujos críticos de los 30 RPCs**
  En `src/lib/local/__tests__/query-and-rpcs.test.ts`:
  - Probar filtros (`eq`, `in`, `is(null)`, `order`, `limit`, `maybeSingle`, `insert().select().single()`, `upsert().onConflict()`), incluyendo serialización JSON de columnas tipo array/jsonb y booleanos `0/1 ↔ false/true`.
  - Probar el ciclo completo de noche local vía `executeLocalRpc`:
    - `owner_open_night` crea `night_sessions` + `venue_playback_state`.
    - `owner_generate_code`, `redeem_code`, `join_night`, `propose_track`, `cast_vote` (**Review Focus #1:** un mismo invitado no puede duplicar voto en la misma ronda/ítem dentro de `BEGIN IMMEDIATE`), `cast_party_turbo_vote`, `resolve_voting_round`, `reset_party_guest_votes`, `update_party_settings`.
    - `owner_queue_action`, `send_playback_command`, `player_event`, `player_state`, `get_night_state`, `get_playback_state`.
    - TV pairing y dispositivos: `request_tv_pairing_code`, `confirm_tv_pairing_code`, `check_tv_pairing_status`, `owner_pair_player`, `list_venue_player_devices`, `owner_revoke_player`.
    - Staff & Owner CRUD: `owner_create_staff`, `owner_list_staff`, `owner_reset_staff_pin`, `owner_delete_track`, `get_code_history`, `increment_code_prints`, `owner_night_summary`, `owner_close_night`.
  - Verificar que todos los 30 nombres de RPC registrados en un `Set` coincidan 1:1 con la lista del spec y no devuelvan `"UNKNOWN_RPC"`.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/query-and-rpcs.test.ts`
  Expected: FAIL (`Cannot find module '../db/query-builder'`).

- [ ] **Step 3: Implementar `query-builder.ts`, `rpcs.ts` y `admin-adapter.ts`**
  - `query-builder.ts`: generar SQL parametrizado (`?`) con validación estricta de identificadores de tabla y columna (solo `[a-zA-Z0-9_]`) para evitar SQL injection. Soportar relaciones simples `select("*, tracks(*)")` si algún callsite existente de `src/` las usa.
  - `rpcs.ts`: mapa explícito de los 30 RPCs envuelto en `runInTransaction(db, ...)` para operaciones de escritura. Incluir hook opcional de política de licencia (`assertCanPairPlayer`, `assertCanJoinGuest`) que se conectará con Task 7 sin crear dependencias circulares.
  - `admin-adapter.ts`: exponer `from(table)`, `rpc(fn, args)` y `storage.from("track-audio")` (`createSignedUrl`, `upload`, `remove`) apuntando a URL local `/api/audio?trackId=...`.

- [ ] **Step 4: Ejecutar tests y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/query-and-rpcs.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/lib/local/db/query-builder.ts src/lib/local/db/rpcs.ts src/lib/local/db/admin-adapter.ts src/lib/local/__tests__/query-and-rpcs.test.ts`
  `git commit -m "feat(local): implement SQLite query builder, 30 transactional RPCs and admin adapter"`

---

### Task 3: Auth local (`scrypt` + HMAC), middleware y adaptadores dual-runtime

**Files:**
- Create: `src/lib/local/auth/password.ts`
- Create: `src/lib/local/auth/session.ts`
- Create: `src/lib/local/auth/local-auth-service.ts`
- Create: `src/app/api/local/auth/route.ts`
- Create: `src/app/api/local/rpc/route.ts`
- Create: `src/app/api/local/query/route.ts`
- Create: `src/app/api/local/runtime-info/route.ts`
- Create: `src/lib/local/db/browser-adapter.ts`
- Modify: `src/lib/api/env.ts`
- Modify: `src/lib/api/supabase/admin.ts`
- Modify: `src/lib/api/supabase/browser.ts`
- Modify: `src/middleware.ts`
- Create: `src/lib/local/__tests__/auth-and-dual-runtime.test.ts`

**Interfaces:**
- Consumes: `isLocalRuntime`, `getLocalDb` (Task 1), `createLocalAdminClient`, `executeLocalRpc`, `createLocalQueryClient` (Task 2)
- Produces:
  - `hashPassword(plain: string): string` / `verifyPassword(plain: string, stored: string): boolean`
  - `signSessionToken(payload: LocalSessionPayload): string` / `verifySessionToken(token: string): LocalSessionPayload | null`
  - `setupInitialOwnerAndVenue(input: { venueName: string; email: string; password: string }): Promise<{ userId: string; venueId: string }>`
  - `createLocalBrowserClient()` (usado por `src/lib/api/supabase/browser.ts` en modo local)
  - Endpoints `/api/local/auth`, `/api/local/rpc`, `/api/local/query`, `/api/local/runtime-info`

- [ ] **Step 1: Escribir tests fallidos para Auth local, Middleware dual-runtime y `parsePublicEnv`**
  En `src/lib/local/__tests__/auth-and-dual-runtime.test.ts`:
  - `hashPassword` + `verifyPassword`: acepta la contraseña correcta, rechaza incorrectas con comparación tiempo constante.
  - `signSessionToken` + `verifySessionToken`: valida firma HMAC-SHA256 y expiración (`exp`).
  - **Review Focus #2 (aislamiento Auth & Nube):**
    - Con `PONELEPLAY_RUNTIME=local`, `parsePublicEnv({})` no exige `NEXT_PUBLIC_SUPABASE_URL` ni `NEXT_PUBLIC_SUPABASE_ANON_KEY`.
    - Con `PONELEPLAY_RUNTIME` indefinido, `parsePublicEnv({})` sigue fallando si faltan las envs de Supabase, y `createAdminSupabase()` / `createBrowserSupabase()` no toman el camino SQLite.
    - En `middleware(req)` para `/panel/cabina`: en modo local sin cookie válida redirige a `/panel/login`; con cookie `poneleplay_local_session` HMAC válida deja pasar (`NextResponse.next()`).
    - `/api/local/query` rechaza tablas fuera de whitelist con HTTP `403` y devuelve `404` si `isLocalRuntime()` es `false`.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/auth-and-dual-runtime.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implementar Auth local, rutas `/api/local/*`, `browser-adapter.ts` y desvíos en `env.ts`, `admin.ts`, `browser.ts`, `middleware.ts`**
  - `session.ts`: secreto HMAC derivado/persistido automáticamente en `<dataDir>/session.secret` (64 hex bytes en primer uso) para sobrevivir reinicios sin configuración manual.
  - `local-auth-service.ts`: soporta setup inicial único (crea fila en `venues`, `venue_settings` con `voting_mode` por defecto, `local_users` con `role = 'owner'` y `venue_playlists`), login email+password y login staff por PIN.
  - `browser-adapter.ts`: implementa `.from()`, `.rpc()` y `.auth` (`getSession`, `getUser`, `signInWithPassword`, `signOut`, `onAuthStateChange`) haciendo `fetch` a `/api/local/query`, `/api/local/rpc` y `/api/local/auth`.
  - `src/middleware.ts`: verificar runtime con edge-safe check o Web Crypto HMAC (`crypto.subtle`) compatible con Next Edge/Node middleware cuando `process.env.PONELEPLAY_RUNTIME === "local"`.
  - `src/lib/api/supabase/admin.ts` & `browser.ts`: si `isLocalRuntime()` es `true`, devolver `createLocalAdminClient()` / `createLocalBrowserClient()`; caso contrario mantener implementación Supabase intacta.

- [ ] **Step 4: Ejecutar tests de Auth + suite preexistente de `src/middleware` / `env` para verificar cero regresiones**
  Run: `npx vitest run src/lib/local/__tests__/auth-and-dual-runtime.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/lib/local/auth/ src/lib/local/db/browser-adapter.ts src/app/api/local/ src/lib/api/env.ts src/lib/api/supabase/admin.ts src/lib/api/supabase/browser.ts src/middleware.ts src/lib/local/__tests__/auth-and-dual-runtime.test.ts`
  `git commit -m "feat(local): add scrypt/HMAC local auth, /api/local routes and dual-runtime adapters"`

---

### Task 4: Almacenamiento de audio local (`HTTP 206`) y caché SQLite YouTube/Lyrics

**Files:**
- Create: `src/lib/local/storage/media-store.ts`
- Create: `src/lib/local/cache/yt-lyrics-cache.ts`
- Modify: `src/app/api/audio/route.ts`
- Modify: las rutas existentes `src/app/api/youtube/**` y `src/app/api/lyrics/**` (verificar ruta exacta en paso 1)
- Create: `src/lib/local/__tests__/media-and-cache.test.ts`

**Interfaces:**
- Consumes: `isLocalRuntime`, `getLocalDataDir`, `getLocalDb` (Task 1)
- Produces:
  - `saveLocalMediaFile(trackId: string, ext: string, bytes: Buffer | ReadableStream): Promise<{ storagePath: string; sizeBytes: number }>`
  - `resolveSafeMediaPath(storagePath: string): string` (lanza error ante `..` o escape fuera de `<dataDir>/media/`)
  - `getCachedYouTube(cacheKey: string): unknown | null` / `setCachedYouTube(cacheKey: string, payload: unknown, ttlSec: number): void`
  - `getCachedLyrics(cacheKey: string): unknown | null` / `setCachedLyrics(cacheKey: string, payload: unknown, ttlSec: number): void`
  - `GET /api/audio` soportando `Range: bytes=start-end` → HTTP `206 Partial Content` en modo local

- [ ] **Step 1: Inspeccionar rutas reales de YouTube y Lyrics + escribir tests fallidos**
  - Localizar archivos reales bajo `src/app/api/` con `rg --files src/app/api`.
  - En `src/lib/local/__tests__/media-and-cache.test.ts`:
    - **Review Focus #3 (HTTP 206 & seguridad de path):**
      - Guardar un buffer MP3 sintético vía `saveLocalMediaFile("track-1", "mp3", buf)` y registrar `tracks` en SQLite.
      - Hacer request `GET /api/audio?trackId=track-1` con header `Range: bytes=0-99`: verificar `status === 206`, `Content-Range: bytes 0-99/<total>`, `Accept-Ranges: bytes` y exactamente 100 bytes en el cuerpo (sin leer el archivo entero en memoria).
      - Request sin `Range`: retorna `status === 200`, `Accept-Ranges: bytes` y `Content-Length`.
      - Intentar `resolveSafeMediaPath("../../Windows/win.ini")` → lanza error de path traversal.
    - Verificar lectura/escritura/expiración TTL de `getCachedYouTube` y `getCachedLyrics` en SQLite.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/media-and-cache.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implementar `media-store.ts`, `yt-lyrics-cache.ts`, `HTTP 206` en `src/app/api/audio/route.ts` y caché en `/api/youtube/*` y `/api/lyrics`**
  - En `src/app/api/audio/route.ts`: si `!isLocalRuntime()`, preservar 100 % la redirección a Supabase `createSignedUrl`. Si `isLocalRuntime()`, resolver `storage_path` desde `tracks`, abrir `fs.createReadStream(absPath, { start, end })` y devolver `NextResponse` con `Readable.toWeb(stream)`.
  - En las rutas de YouTube/Lyrics: solo cuando `isLocalRuntime()` es `true`, consultar primero `local_yt_cache` / `local_lyrics_cache` antes de intentar fetch remoto, y si está offline sin match devolver caché/vacío elegante sin romper la app.

- [ ] **Step 4: Ejecutar tests y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/media-and-cache.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/lib/local/storage/ src/lib/local/cache/ src/app/api/audio/route.ts src/lib/local/__tests__/media-and-cache.test.ts <rutas youtube/lyrics modificadas>`
  `git commit -m "feat(local): add HTTP 206 local audio streaming and SQLite YouTube/lyrics cache"`

---

### Task 5: Servidor local unificado (`HTTP + WS SyncRoomEngine + Bonjour mDNS + LAN IP/Port`)

**Files:**
- Create: `src/lib/local/network/lan-info.ts`
- Create: `server/local-server.mjs`
- Create: `src/lib/local/__tests__/lan-info.test.ts`
- Check: `package.json` (verificar si `ws`, `bonjour-service`, `tsx` ya están instalados; si falta `bonjour-service`, instalarlo limpiamente sin tocar dependencias ajenas)

**Interfaces:**
- Consumes: `SyncRoomEngine` (existente en `lan-hub/` o `src/`), `getLocalDb`, `rotateStartupBackups` (Task 1)
- Produces:
  - `pickPreferredLanIp(interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>): string`
  - `findAvailablePort(startPort?: number, endPort?: number, host?: string): Promise<number>`
  - `startLocalServer(options?: { port?: number; dataDir?: string }): Promise<{ port: number; lanUrl: string; shutdown: () => Promise<void> }>`
  - Anuncio Bonjour `_poneleplay._tcp` con TXT `{ mode: "local", version, port }`

- [ ] **Step 1: Inspeccionar `lan-hub/` para localizar `SyncRoomEngine` y escribir tests fallidos de `lan-info.ts`**
  - Leer `lan-hub/` para identificar cómo se monta `SyncRoomEngine` sobre `http.Server` / `WebSocketServer`.
  - En `src/lib/local/__tests__/lan-info.test.ts`:
    - **Review Focus #4 (puerto libre + IPv4 + shutdown limpio):**
      - `pickPreferredLanIp(mockInterfaces)` prioriza `192.168.x.x` / `10.x.x.x` IPv4 no internas sobre interfaces virtuales (`vEthernet`, `Hyper-V`, `Loopback`) y hace fallback a `127.0.0.1` si no hay red.
      - `findAvailablePort(3900, 3910)` salta un puerto ocupado por un `net.createServer()` activo y devuelve el siguiente libre (`3901`), lanzando error claro si todo el rango está ocupado.
      - Probar inicio + `shutdown()` limpio del servidor HTTP/WS cerrando sockets sin colgar handles.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/lan-info.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implementar `src/lib/local/network/lan-info.ts` y `server/local-server.mjs`**
  - `server/local-server.mjs`:
    1. Fija `PONELEPLAY_RUNTIME=local`, inicializa SQLite + esquema + `rotateStartupBackups(dataDir, db, 5)` + licencia trial si no existe.
    2. Elige puerto libre en `3000..3010` e IP LAN (`pickPreferredLanIp`).
    3. Inicia Next.js (Standalone en build de producción o `next({ dev })` en desarrollo) sobre un único `http.Server`.
    4. Monta `WebSocketServer` (`noServer: true`, path `/ws/sync` según protocolo de `lan-hub/`) conectado a `SyncRoomEngine`.
    5. Publica servicio Bonjour `_poneleplay._tcp` en el puerto elegido con TXT `{ mode: "local", version }`.
    6. Expone señales `SIGINT`/`SIGTERM` para `bonjour.unpublishAll()`, cierre de WS/HTTP y `closeLocalDb()`.

- [ ] **Step 4: Ejecutar tests y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/lan-info.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/lib/local/network/ server/local-server.mjs src/lib/local/__tests__/lan-info.test.ts`
  `git commit -m "feat(local): add unified HTTP + WS SyncRoomEngine + Bonjour mDNS local server"`

---

### Task 6: QR dinámico LAN, Backup UI/API y optimización Cabina `TV_ONLY`

**Files:**
- Create: `src/app/api/local/backup/route.ts`
- Create: `src/components/local/LanQrCard.tsx`
- Create: `src/components/local/BackupManagerCard.tsx`
- Modify: componente de Cabina (localizar archivo exacto bajo `src/app/panel/**` o `src/components/**` que monta el iframe YouTube del preview de Cabina)
- Modify: vista de configuración en `/panel/**` para renderizar `LanQrCard` y `BackupManagerCard` solo cuando el runtime sea `"local"`
- Create: `src/lib/local/__tests__/backup-api-and-cabina.test.ts`

**Interfaces:**
- Consumes: `/api/local/runtime-info` (Task 3), `createHotBackup`, `getLocalDb`, `closeLocalDb` (Task 1)
- Produces:
  - `GET /api/local/backup` (descarga archivo SQLite validado `application/x-sqlite3`)
  - `POST /api/local/backup` (valida header SQLite `SQLite format 3\0`, crea respaldo previo de seguridad y reemplaza `poneleplay.db` atómicamente)
  - `shouldMountCabinaYoutubeIframe(audioRouting: string, isLocal: boolean): boolean` (helper puro testeable: retorna `false` si `audioRouting === "TV_ONLY"`)

- [ ] **Step 1: Localizar el iframe YouTube de Cabina y las pestañas de `/panel`, luego escribir tests fallidos**
  - Buscar `youtube` / `audioRouting` / `TV_ONLY` bajo `src/app/panel` y `src/components`.
  - En `src/lib/local/__tests__/backup-api-and-cabina.test.ts`:
    - `GET /api/local/backup` sin sesión de owner válida retorna `401`; con sesión válida retorna bytes válidos de SQLite (`SQLite format 3`).
    - `POST /api/local/backup` rechaza archivos corruptos que no comiencen con `"SQLite format 3\0"` con HTTP `400` sin tocar la DB activa.
    - `shouldMountCabinaYoutubeIframe("TV_ONLY", true)` retorna `false`; `shouldMountCabinaYoutubeIframe("CABINA_ONLY", true)` retorna `true`.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/backup-api-and-cabina.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implementar `/api/local/backup/route.ts`, `LanQrCard.tsx`, `BackupManagerCard.tsx` y optimización `TV_ONLY`**
  - `LanQrCard.tsx`: lee `lanUrl` desde `/api/local/runtime-info`, genera SVG/Canvas QR con `qrcode` para mostrar en barra o en mesa y botón copiar URL.
  - `BackupManagerCard.tsx`: botón Exportar DB (`GET /api/local/backup`) y Restaurar DB (`POST /api/local/backup`).
  - En Cabina: usar `shouldMountCabinaYoutubeIframe(...)` para evitar instanciar Chromium/YouTube iframe pesado cuando el sonido sale exclusivamente por la TV.

- [ ] **Step 4: Ejecutar tests y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/backup-api-and-cabina.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/app/api/local/backup/ src/components/local/LanQrCard.tsx src/components/local/BackupManagerCard.tsx src/lib/local/__tests__/backup-api-and-cabina.test.ts <archivos de panel/cabina modificados>`
  `git commit -m "feat(local): add dynamic LAN QR, atomic DB backup UI/API and TV_ONLY iframe skip"`

---

### Task 7: Motor de licencias offline Ed25519, `machineId` y protección anti-tampering

**Files:**
- Create: `src/lib/local/license/constants.ts`
- Create: `src/lib/local/license/machine-id.ts`
- Create: `src/lib/local/license/verifier.ts`
- Create: `src/lib/local/license/license-service.ts`
- Create: `src/app/api/local/license/route.ts`
- Modify: `src/lib/local/db/rpcs.ts` (conectar enforcement de `maxTvs` en `owner_pair_player`/`confirm_tv_pairing_code` y `maxGuests` en `join_night`)
- Create: `src/lib/local/__tests__/license-ed25519.test.ts`

**Interfaces:**
- Consumes: `getLocalDb`, `runInTransaction` (Task 1)
- Produces:
  - `getMachineId(overrideSeed?: string): string` (SHA-256 hex lowercase determinista en Windows desde `MachineGuid` / fallback hostname+MAC)
  - `verifyLicenseKey(key: string, machineId: string, publicKeyPem?: string, nowMs?: number): VerifiedLicenseResult`
  - `initializeTrialIfNeeded(db: DatabaseSync, machineId: string, nowMs?: number): LicenseStatus`
  - `activateLicenseKey(db: DatabaseSync, key: string, machineId: string, nowMs?: number): LicenseStatus`
  - `getCurrentLicenseStatus(db: DatabaseSync, machineId: string, nowMs?: number): LicenseStatus`
  - Límites exactos: `trial_7d` (`maxTvs: 1, maxGuests: 15`), `monthly` / `lifetime` según payload `limits`.

- [ ] **Step 1: Escribir tests fallidos cubriendo criptografía Ed25519, `machineId`, reloj y topes de RPC**
  En `src/lib/local/__tests__/license-ed25519.test.ts` (generando un par de llaves Ed25519 efímero en memoria dentro del test):
  - **Review Focus #5 (anti-tampering completo):**
    - Firma un payload válido `PPL1.<payload_b64url>.<sig_b64url>` y verifica estado `"active"` con `plan`, `expiresAt`, `limits`.
    - Altera 1 byte del payload o firma → rechazo con código `"INVALID_SIGNATURE"`.
    - Licencia emitida para otro `machineId` → rechazo `"MACHINE_MISMATCH"`.
    - Licencia `monthly` expirada (`nowMs > expiresAt`) → estado `"expired"`.
    - Reloj atrasado (`nowMs < lastSeenAt - 300_000`) → lanza `"CLOCK_ROLLBACK_DETECTED"` y bloquea `activateLicenseKey` y RPCs protegidos.
    - En modo `trial_7d`: el 1er TV (`confirm_tv_pairing_code`/`owner_pair_player`) pasa, el 2do falla con error de límite `"LICENSE_LIMIT_TV"`; hasta 15 `join_night` únicos en la sesión pasan y el #16 falla con `"LICENSE_LIMIT_GUESTS"`.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/license-ed25519.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implementar módulo `src/lib/local/license/*`, `/api/local/license/route.ts` y enforcement en `rpcs.ts`**
  - `constants.ts`: definir `EMBEDDED_PUBLIC_KEY_PEM` (placeholder válido reemplazable antes del release + lectura opcional de `PONELEPLAY_LICENSE_PUBKEY_PEM` para tests/staging) y `CLOCK_ROLLBACK_TOLERANCE_MS = 300_000`.
  - `machine-id.ts`: en Windows leer `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` vía `reg query` con caché en memoria + fallback determinista (`os.hostname()` + primera MAC no interna) si falla, hasheado con SHA-256.
  - `verifier.ts` & `license-service.ts`: persistir en `local_license_state` (`plan`, `license_key`, `machine_id`, `activated_at`, `expires_at`, `last_seen_at`) actualizando `last_seen_at` de forma monotónica.

- [ ] **Step 4: Ejecutar tests de licencias + RPCs y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/license-ed25519.test.ts src/lib/local/__tests__/query-and-rpcs.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- src/lib/local/license/ src/app/api/local/license/ src/lib/local/db/rpcs.ts src/lib/local/__tests__/license-ed25519.test.ts`
  `git commit -m "feat(local): add Ed25519 PPL1 license engine, clock rollback check and RPC limits"`

---

### Task 8: CLI generador de licencias (`scripts/license-cli.mjs`) y UX de Onboarding / Activación

**Files:**
- Create: `scripts/license-cli.mjs`
- Create: `src/components/local/FirstRunWizardModal.tsx`
- Create: `src/components/local/LicenseBanner.tsx`
- Modify: layout/wrapper del panel (`/panel/**`) para mostrar `FirstRunWizardModal` cuando no exista owner en `local_users` y `LicenseBanner` cuando el trial esté por vencer/expirado
- Create: `src/lib/local/__tests__/license-cli.test.ts`

**Interfaces:**
- Consumes: `verifyLicenseKey` (Task 7), `/api/local/auth` (Task 3), `/api/local/license` (Task 7)
- Produces:
  - CLI `node scripts/license-cli.mjs keygen --out-dir <dir>` y `node scripts/license-cli.mjs sign --key <priv.pem> --machine <id> --plan <monthly|lifetime> --days <n> --max-tvs <n> --max-guests <n>`
  - `FirstRunWizardModal`: flujo en 1 paso para crear Venue + Owner + Contraseña y luego botón copiar `machineId` + pegar clave `PPL1` si ya adquirió licencia.

- [ ] **Step 1: Escribir tests fallidos para `scripts/license-cli.mjs` generando llaves y claves `PPL1` verificables**
  En `src/lib/local/__tests__/license-cli.test.ts`:
  - Ejecutar funciones exportadas (o CLI con `--out-dir` temporal) de `keygen` y `sign`.
  - Verificar que la clave `PPL1....` generada por el CLI pasa `verifyLicenseKey(token, machineId, generatedPubPem)` exactamente con los límites solicitados.
  - Verificar que ningún archivo bajo `scripts/` ni `src/` contiene una clave privada hardcodeada.

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/license-cli.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implementar `scripts/license-cli.mjs`, `FirstRunWizardModal.tsx` y `LicenseBanner.tsx`**
  - `scripts/license-cli.mjs`: exporta `generateKeypairFiles` y `issueLicenseToken` y funciona como CLI executable (`node scripts/license-cli.mjs ...`).
  - `FirstRunWizardModal.tsx` y `LicenseBanner.tsx`: componentes limpios en español para el dueño del bar, permitiendo copiar el `machineId` para enviarlo por WhatsApp al vendedor y activar pegando el código `PPL1...` 100 % offline.

- [ ] **Step 4: Ejecutar tests y confirmar verde**
  Run: `npx vitest run src/lib/local/__tests__/license-cli.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add -- scripts/license-cli.mjs src/components/local/FirstRunWizardModal.tsx src/components/local/LicenseBanner.tsx src/lib/local/__tests__/license-cli.test.ts <archivo panel modificado>`
  `git commit -m "feat(local): add seller Ed25519 license CLI, first-run wizard and activation banner"`

---

### Task 9: Shell Desktop Electron de bajo consumo, Modo Bandeja e instalador Windows NSIS

**Files:**
- Modify: `next.config.ts`
- Create: `desktop/package.json`
- Create: `desktop/main.js`
- Create: `desktop/preload.js`
- Create: `desktop/installer.nsh`
- Create: `desktop/scripts/prepare-standalone.mjs`
- Create: `src/lib/local/__tests__/desktop-packaging.test.ts`

**Interfaces:**
- Consumes: `server/local-server.mjs` (Task 5), build Next Standalone (`.next/standalone`)
- Produces:
  - `next.config.ts` con `output: process.env.NEXT_OUTPUT_STANDALONE === "true" ? "standalone" : undefined`
  - `desktop/main.js` con single-instance lock (`app.requestSingleInstanceLock()`), spawn único `ELECTRON_RUN_AS_NODE=1`, Tray icon + "Modo Bandeja (Ocultar UI — máx. ahorro RAM)", "Abrir PonelePlay" y "Salir por completo" (mata proceso hijo antes de salir).
  - `desktop/installer.nsh` con regla de Firewall automática para el binario en redes Privadas/Públicas.

- [ ] **Step 1: Escribir tests fallidos de empaquetado, `next.config.ts` y lógica pura del ciclo de vida Electron**
  En `src/lib/local/__tests__/desktop-packaging.test.ts`:
  - Verificar que `next.config.ts` exporta `output: "standalone"` cuando `NEXT_OUTPUT_STANDALONE=true` y `undefined` en modo normal (sin romper Vercel/nube).
  - Validar `desktop/package.json` (`build.nsis`, `asar: true`, `extraResources` incluyendo standalone + `server/local-server.mjs`).
  - Validar `desktop/installer.nsh` contiene `netsh advfirewall firewall add rule` al instalar y `delete rule` al desinstalar.
  - Validar helper de argumentos/entorno para spawn (`ELECTRON_RUN_AS_NODE: "1"`, `PONELEPLAY_RUNTIME: "local"`, `PONELEPLAY_DATA_DIR`).

- [ ] **Step 2: Ejecutar el test y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/desktop-packaging.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Configurar `next.config.ts` e implementar `desktop/`**
  - Actualizar `next.config.ts` con `output` condicional según `NEXT_OUTPUT_STANDALONE`.
  - Escribir `desktop/package.json` con `electron`, `electron-builder` y scripts `pack:win` / `dist:win`.
  - Escribir `desktop/main.js` con:
    - Single instance lock (si el usuario abre el `.exe` dos veces, restaura la ventana del primer proceso).
    - Spawn de `server/local-server.mjs` con `env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PONELEPLAY_RUNTIME: "local", PONELEPLAY_DATA_DIR: app.getPath("userData") }`.
    - Espera de readiness (`http://127.0.0.1:<port>/api/local/runtime-info`) antes de abrir `BrowserWindow` (o carga directa si ya responde).
    - Botón/menú **Modo Bandeja** que llama `mainWindow.destroy()` dejando el servidor vivo (`<= 100 MB` RAM) y re-crea `BrowserWindow` al hacer doble clic en el ícono del Tray.
  - Escribir `desktop/scripts/prepare-standalone.mjs` para copiar `.next/standalone`, `.next/static`, `public/` y `server/` dentro de `desktop/resources/app-server/`.

- [ ] **Step 4: Ejecutar tests y probar build standalone de Next**
  Run: `npx vitest run src/lib/local/__tests__/desktop-packaging.test.ts`
  Expected: PASS.
  *(Si los recursos del entorno lo permiten, validar también `$env:NEXT_OUTPUT_STANDALONE="true"; npm run build`)*

- [ ] **Step 5: Commit**
  `git add -- next.config.ts desktop/ src/lib/local/__tests__/desktop-packaging.test.ts`
  `git commit -m "feat(desktop): add low-resource Electron tray shell, standalone prep and NSIS firewall installer"`

---

### Task 10: Auto-conexión Android TV `mode=local` y test E2E de servidor local completo

**Files:**
- Modify: `android-tv/app/src/main/kotlin/app/poneleplay/tv/sync/LanDiscoveryManager.kt`
- Modify: `android-tv/app/src/main/kotlin/app/poneleplay/tv/MainActivity.kt` (y/o helper que mapea `DiscoveredLanHub` → URL WebSocket/server)
- Create: `android-tv/app/src/test/kotlin/app/poneleplay/tv/sync/LanDiscoveryModeTest.kt` (si hay suite JUnit en `android-tv`)
- Create: `src/lib/local/__tests__/local-e2e-smoke.test.ts`

**Interfaces:**
- Consumes: `DiscoveredLanHub` (`LanDiscoveryManager.kt`), servidor unificado (`server/local-server.mjs`, Task 5)
- Produces:
  - `DiscoveredLanHub` extendido con `val mode: String = "hybrid"` y `val version: String = ""` + helper `toWsBaseUrl(): String` / `toHttpBaseUrl(): String`
  - Conexión automática en `MainActivity` cuando `mode == "local"` usando `http(s)/ws://<host>:<port>` del TXT/servicio sin requerir dominio Vercel ni ingreso manual de IP.
  - Test E2E Node/Vitest del flujo completo SQLite + Auth + RPCs + Licencia Trial + Audio Range 206.

- [ ] **Step 1: Inspeccionar `MainActivity.kt` y `SyncWebSocketClient` alrededor de `LanDiscoveryManager`, luego escribir tests fallidos**
  - Leer las líneas relevantes de `MainActivity.kt` donde se consume `LanDiscoveryManager`.
  - En `src/lib/local/__tests__/local-e2e-smoke.test.ts`: test integrado sin mocks pesados que levanta la DB en tempdir → inicializa Trial 7 días → registra Venue + Owner vía `setupInitialOwnerAndVenue` → abre noche (`owner_open_night`) → empareja 1 TV (`request_tv_pairing_code` + `confirm_tv_pairing_code`) → une invitado (`join_night`) → propone y vota track (`propose_track` + `cast_vote`) → hace streaming de audio `206 Partial Content` → exporta backup consistente.

- [ ] **Step 2: Ejecutar los tests y confirmar fallo**
  Run: `npx vitest run src/lib/local/__tests__/local-e2e-smoke.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Actualizar `LanDiscoveryManager.kt` / `MainActivity.kt` y completar `local-e2e-smoke.test.ts`**
  - En `LanDiscoveryManager.kt`: leer `serviceInfo.attributes["mode"]` y `serviceInfo.attributes["version"]` al resolver `NsdServiceInfo`.
  - En `MainActivity.kt`: cuando el hub descubierto reporte `mode == "local"`, configurar el `serverUrl` efectivo de sesión apuntando a `http://${hub.host}:${hub.port}` y WebSocket `ws://${hub.host}:${hub.port}/ws/sync` automáticamente.
  - Completar `local-e2e-smoke.test.ts` cubriendo todo el flujo end-to-end.

- [ ] **Step 4: Verificación final de toda la suite Vitest + compilación Kotlin**
  Run: `npx vitest run`
  Expected: PASS (toda la suite previa + todos los tests nuevos en verde sin regresiones).
  *(Si Gradle/JDK está disponible en el host: `cd android-tv; .\gradlew testDebugUnitTest`)*

- [ ] **Step 5: Commit**
  `git add -- android-tv/ src/lib/local/__tests__/local-e2e-smoke.test.ts`
  `git commit -m "feat(tv,test): add mDNS mode=local auto-discovery on Android TV and local E2E smoke test"`

---

## Execution Handoff

Plan completo guardado en `docs/superpowers/plans/2026-12-03-poneleplay-local-software.md`.
