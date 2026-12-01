# AUDITORÍA INTEGRAL — FALLO DE ACCESO DE USUARIOS (U.G. y U.S.)

**Fecha:** 2026-12-01 · **Proyecto:** startup-sanctuary-sln7n (Firebase) · **Repositorio:** sarqsan/COPIA-UG.-Y-U.S-08-09-26
**Base auditada:** `main` = `f69a81a69d521dda4bbccae7470c833e7277d1c1` (merge PR #9, 2026-12-01T13:24:50Z; CI del merge run 46655459650 = **success**)
**Carácter:** SOLO AUDITORÍA Y DIAGNÓSTICO. **STOP GATE: no se ha reparado ni se reparará nada sin autorización expresa del propietario.**

---

## 0. Resumen ejecutivo

- La reversión del aviso/alias (PR #9) **no puede solucionar** los reportes de «no pueden acceder con sus credenciales habituales»: la reversión solo desactiva el bloqueo 451 y el modal. El acceso real depende de **tres sistemas independientes** que NO se tocaron y ninguno de los cuales está verificado como operativo en producción:
  1. **Identidades en Firebase Authentication** (migración Zero-IAM / B1 / B2) — sin registro en el repositorio de que se haya ejecutado o completado.
  2. **`firestore.rules` Zero-IAM desplegadas en la base `ai-studio-…-f13`** — Vercel NO despliega reglas; solo `firebase deploy` lo hace, manual. Sin reglas correctas, el login muere en la resolución de cuenta (503 `RULES_TRANSITION_PENDING` para cuentas heredadas).
  3. **Aceptación del Aviso v4 (2026-11-27-v4)** exigida por las reglas para **todo** acceso a datos operativos (cuadrantes, `/directorio_operativo`, cupos, permutas…). La reversión **no** retira este control —correctamente—: cualquier usuario sin aceptación v4 entra con el aviso desactivado pero **no puede ver ningún dato**.
- Adicionalmente existen **defectos propios acumulados** (respaldo de identificador incompleto, respaldo de personas ficticias, acoplamiento `requiereCambioCredenciales`) y **riesgos operativos** (límite de login por IP, ausencia de MFA-reset self-service).
- Se midió tamaño del bundle producción razonable localmente: `dist/assets/index-CB_MPhiz.js` (build local del árbol merged = limpio, sin errores).
- **No se ha modificado, creado ni recreado nada**: ningún código de producción, ninguna regla, ninguna cuenta, ningún enlace, ningún dato Firestore, ninguna Vercel/Firebase config. Solo lecturas de código, probes públicos GET de producción y este informe.

---

## 1. Estado real de producción

| Elemento | Estado verificado | Evidencia |
|---|---|---|
| Rama auditada == `main` | id[éntica | `f69a81a…` (rama `arena/d66cf238-…`), `git status` limpio |
| CI del merge PR #9 | **success** (run 46655459650, 2026-12-01) | `gh pr checks 9` OK |
| Build local del árbol merged (`npm ci && npm run build`) | **correcto** (vite 13.6 s + esbuild) | `dist/assets/index-CB_MPhiz.js`, `dist/server.cjs` |
| URL producción `https://copia-ug-y-us.vercel.app` | **200**, muestra «Portal Operativo de Cuadrantes — Acceso mediante usuario y contraseña» | fetch_page 2026-12-01 |
| API `GET /api/health` en producción | **200** `{"status":"ok"}` → serverless arranca sin secretos faltantes | fetch_page 2026-12-01 |
| API `GET /api/proteccion-datos/aviso` en producción | **200**, versión v4 | fetch_page 2026-12-01 |
| **Commit desplegado en Vercel** | **NO VERIFICABLE** | Conector Vercel: `list_projects`, `list_deployments`, `list_user_events` → **Access denied** (todas). fetch_page no expone el hash del bundle. |
| Reglas Firestore realmente desplegadas | **NO VERIFICABLE** | Requiere consola Firebase o token del dueño; la red desde este entorno no alcanza `firestore.googleapis.com`. |
| Identidades Firebase Auth existentes | **NO VERIFICABLE** | Consola/Firebase CLI por parte del propietario (o `gcloud` en Cloud Shell). |
| Estado B1/B2 | **NO VERIFICABLE y sin constancia en el repo** | No hay documento de cierre de la migración B1/B2 (docs/ solo la reversión y opcionB-us). `scripts/operacionRecuperacionZeroIam.ts` y `prepararImportacionAuthB1.ts` existen y están testeados, pero **su ejecución en producción no está registrada**. |
| Preview/ramas Arena/branch previews | irrelevantes para el fallo de producción | Vercel preview checks en PR #9 = pass |

**Conclusión §1:** NO se puede afirmar que lo fusionado esté publicado; ÚNICAMENTE puede afirmarse que (a) el dominio producción responde 200 con la app, (b) la API serverless responde, (c) `main` compila. El **deployment real, su commit y las reglas activas deben confirmarlos el propietario** en el panel de Vercel (Deployments) y en Firebase (Firestore → Reglas + Authentication → Users). Si la producción sigue sirviendo un bundle previo al merge (p. ej. pre-revert), los usuarios verían el modal 451 bloqueante, lo que reproduce exactamente el síntoma reportado en una parte de los casos.

---

## 2. Arquitectura de autenticación activa (Zero-IAM, verificada en código)

```
Navegador
  └─ signInWithEmailAndPassword(<usuario>@grupo.local [o candidato heredado de solo lectura])
      · src/services/authClientService.ts:439 loginViaServer
      · src/utils/authIdentifierHelper.ts (canónico @grupo.local; fallback @portal.local/@portal.es + variante dotted rol1/rol2)
  └─ getIdToken(true)  →  POST /api/auth/login  (server.ts:607)
      · verifyFirebaseIdTokenZeroIam (server/firebaseIdTokenVerifier.ts) — RS256, kid, aud == projectId,
        iss == securetoken.google.com/{projectId}, exp/iat/auth_time
        · certs Google cacheados 1 h; si la descarga falla y no hay caché → 503 AUTH_CONFIG_ERROR (CERTS_UNAVAILABLE)
      · tokenValidAfter: isTokenBeforeValidAfter (server/securityConfig.ts:222) — normaliza ms→s (umbral 1e11)
      · resolución de cuenta (server/zeroIamServerStore.ts):
          1) REST get cuentas/{firebaseUid} con el ID token del usuario (rules isSelfAccount) — línea ~281
          2) si no → REST get auth_links/{firebaseUid} — línea ~292; valida activo!=false, cuentaUid string no vacía y sin espacios;
             errores: AUTH_LINK_DISABLED / MISSING_CUENTA_UID / WHITESPACE_CUENTA_UID → 403 AUTH_LINK_INVALID
             · 403 en auth_links ⇒ **reglas Zero-IAM no desplegadas** (comentario del propio código) → 503 RULES_TRANSITION_PENDING
      · cuenta requerida: activo==true, token no revocado (sesiones_revocadas, fail-open), tokenValidAfter ok
      · MFA TOTP solo si rol ADMIN y cuenta mfaEnabled+mfaSecret
      · proteccionDatos se calcula pero NO bloquea login (flag off → requireDataProtection es pass-through; authMiddleware.ts `createRequireDataProtectionMiddleware`)
  └─ Restauración de sesión: context.tsx bootstrapAuth → /api/auth/me (server.ts:1135)
      · fallback: lecturas directas SDK `cuentas/{uid}` + `auth_links/{uid}` (context.tsx resolveAccountByUid)
  └─ Datos operativos: SIEMPRE sujetos a `firestore.rules` (vercel.json NO despliega reglas; firebase.json sí las empareja con la DB ai-studio…)
      · Toda lectura de datos exige isDcAcceptedForUid (Aviso v4) — ver §5.3
      · requireDataProtection flag-off ⇒ los endpoints de servidor responden, pero las reglas siguen exigiendo v4 para las lecturas REST con el token del usuario
```

Puntos estructurales de diseño (sin juicio): **no hay Service Account ni Admin SDK en producción**; toda la autorización la imponen las reglas + el middleware. Un fallo en reglas o en identidades ⇒ **cero acceso**, sin vía de apelación técnica desde el servidor.

---

## 3. Causas exactas del fallo y evidencias

> Clasificación: **CRÍTICO** = impide acceso · **ALTO** = puede impedir acceso/recuperación de sesión · **MEDIO** = afecta parcialmente · **INFORMATIVO**.

### 3.1 CRÍTICO-C1 — Las identidades de Firebase Authentication para las cuentas históricas **pueden no existir** (B1 no confirmado) o **ser incompatibles** (hashes importados incorrectamente / sin hash ⇒ B2 nunca ejecutado)
**Mecanismo.** `signInWithEmailAndPassword` es el **único** punto de entrada. `scripts/prepararImportacionAuthB1.ts` clasifica los hashes históricos (SHA256_V1 64-hex `SHA256("salt:pwd")`, PBKDF2_SHA256, STANDARD_SCRYPT `scrypt$N$r$p$hex`, o `NO_HASH`) y solo los tres primeros son importables vía `firebase auth:import`; las **cuentas `NO_HASH` no tienen —ni pueden tener— contraseña en Firebase Auth**: jamás podrán entrar salvo B2 individual. Para SHA256_V1 el `salt` debe incluir `:` y `--rounds=1 --hash-input-order=SALT_FIRST`; para STANDARD_SCRYPT los `--mem-cost/--block-size/--parallelization/--dk-len` deben reproducir exactamente N=16384/r=8/p=1/dkLen=64.
**Evidencia repo:** `prepararImportacionAuthB1.ts: classifyHistoricalPasswordHash` (~L159), `buildSafeB1MigrationPlan` (excluye ya existentes, exige `allowOverwrite=false`, detecta colisión canónica), `requiresB2Activation` para sin-hash; `operacionRecuperacionZeroIam.ts` describe fases `ejecutar-b1`, `activar-b2`, `crear-arquero` (esta última bloqueada hasta recuperar el resto).
**Síntoma para usuarios:** «Usuario o contraseña incorrectos» (401/`INVALID_CREDENTIALS`) aunque su contraseña habitual sea correcta. `mapFirebaseClientAuthError` (`src/services/authClientService.ts` L119-311) lo comunica como `INVALID_CREDENTIALS` sin distinguir hash inexistente vs incompatible.
**Verificación sin tocar:** solo el propietario (Cloud Shell + token): `firebase auth:export` y cruzar `localId`/email/hashType; fixtures aisladas `buildIsolatedB1ProbeFixture` existentes para probar en proyecto sintético.
**Por qué es el principal sospechoso:** nada en el repo prueba que B1/B2 se ejecutara en producción; la orden del propietario («recuperar acceso conservando credenciales») es exactamente lo que esos scripts hacen.

### 3.2 CRÍTICO-C2 — Las `firestore.rules` de producción pueden ser anteriores a Zero-IAM (no hay deploy automático de reglas) ⇒ `503 RULES_TRANSITION_PENDING` en el login de cuentas heredadas
**Mecanismo.** Si la DB ai-studio… sirve reglas pre-Zero-IAM, `auth_links/{uid}` no es legible por el propietario del documento. En `zeroIamServerStore.ts`, `resolveAccountUidForFirebaseUid` **traga** un 403 en lectura directa de `cuentas/{firebaseUid}` y cae al vínculo; un 403 en `auth_links` lanza `ZeroIamRulesTransitionPendingError` (comentario del propio código: *«Un 403 aquí indica de forma determinista que las reglas Zero-IAM todavía no están desplegadas»*). Resultado: **login imposible** para toda identidad que no sea cuenta directa `cuentas/{localId}`, con mensaje «Actualización de reglas de acceso de Firestore en curso. Reintenta en unos segundos».
**Cuentas afectadas:** todas las importadas en modo `LINKED_NON_OVERWRITE_UID` (identidad preexistente sin contraseña → identidad `b1link-<hash24>` + `auth_links`), es decir, precisamente las «cuentas dos veces migradas». Las directas sobreviven si las reglas viejas permitían self-read.
**Evidencia:** `zeroIamServerStore.ts: ZeroIamRulesTransitionPendingError`; reglas repo (`auth_links` match L829, `isSelfAccount` L54) — correctas SOLO si fueron desplegadas (`firebase deploy --only firestore:rules`).
**Verificación sin tocar:** el propietario compara reglas servidas (Firebase Console → Firestore → Reglas) con `firestore.rules` del repo (SHA-256 del archivo).

### 3.3 CRÍTICO-C3 — Las reglas EXIGEN aceptación Aviso v4 (`isDpAcceptedForUid`) para **todo dato operativo**; la reversión no lo retira ⇒ usuarios «entran» pero no ven nada
**Mecanismo.** `firestore.rules` (repo, y por extensión producción si están desplegadas): `canAccessAdminOrUnitList` (L218) exige `isDpAcceptedForUid(uid)` (L86, token `pdVersion=='2026-11-27-v4'` o `aceptaciones_proteccion_datos/{uid}` con `version==v4 && estado=='ACEPTADO'`); `isActiveUser()` (L145) también. Afecta a `cuadrantes`, `directorio_operativo` (L1165), `ciclos`, `personas/directorio` vía servidor REST (endpoint `/api/personas/directorio-operativo` devuelve **500** si `runQuery` denegado: server.ts ~L1985-ish «No se pudo obtener el directorio operativo»), `ausencias_us_cupos`, permutas/cambios, FCM…
**Resultado:** login responde 200 con `proteccionDatos.aceptadoVigente=false`; el cliente, con el flag off, marca `sesionPermiteCargarPersonas=true` **pero las reglas deniegan** — el panel queda vacío o roto por completo. El cliente oculta además la carga de personas si `aceptadoVigente=false` (`context.tsx` L121), por lo que parte del comportamiento es silenciosamente vacío.
**Agravante ALTO-C7:** en ese escenario, el cliente además cae en `getSandboxPersonas()` (personas **ficticias**) (`personasService.ts` fallback en catch), mostrando personal inexistente o memoria de sesiones anteriores.
**Por qué es conflictivo con la reversión:** el propietario ordenó «el acceso se comporta como antes de la implantación», pero la parte de **datos** sigue bloqueada para no-aceptores de v4. Es exactamente el tipo de diferencia «login OK ≠ aplicación usable».
**NOTA legal/de producto:** relajar las reglas v4 NO está autorizado en esta auditoría y no lo autorizaría esta fase; la vía prevista es que los usuarios acepten v4 (o el propietario ordene otra cosa).

### 3.4 ALTO-A1 — Cuentas sin hash (`NO_HASH`) ⇒ B2 nunca ejecutado ⇒ **acceso matemáticamente imposible**
Solo existe la activación B2 individual (cambio de credenciales con generación de ARN/entrega privada); hasta entonces `signInWithEmailAndPassword` siempre devuelve inválido. Es por diseño (fail-closed), pero si no se ejecutó B2, afecta 100 % de esas cuentas — **probable para cuentas de primer acceso históricas y posiblemente para Arquero y al menos Parte de ADMIN2/Rol1/Rol2**. El orquestador `--fase=activar-b2` exige `--confirmar-b2` y confirmación individual por cuenta.

### 3.5 ALTO-A2 — No consta ejecución ni resultado de `/api/admin/indices/sincronizar` ⇒ directorio operativo vacío
`server/zeroIamServerStore.ts syncOperationalProjectionsAdmin` (L~2003) puebla `/directorio_operativo` y `/ausencias_us_cupos` **a partir de los datos maestros** por llamada ADMIN. Sin ella, usuarios ordinarios ven directorios vacíos (500 en el endpoint → fallback sandbox). **Deadlock operativo:** la única forma de sincronizar es iniciar sesión como ADMIN; si ADMIN2/Arquero no pueden entrar (C1/C2), **nadie puede poblar las proyecciones**. Además, la sincronización NORMALIZA `tipoServicio` faltante en cuentas/cuadrantes históricos — sin ella, unidades → `GUARDIA` por defecto y filtros U.S. rotos.

### 3.6 ALTO-A3 — `requiereCambioCredenciales` histórico ⇒ primer login fuerza «Cambio Obligatorio de Contraseña» que el usuario percibe como acceso bloqueado
`finishLoginResponse` (LoginPage.tsx L62) intercepta cuentas con `requiereCambioCredenciales=true` y traslada a la pantalla de cambio obligatorio. El cambio real exige que `updatePassword` en Firebase funcione (depende de que la identidad exista — C1) y, en ruta servidor, sesión < 300 s de `authTime`. Si falla, el usuario nunca «entra»; si tiene MFA ADMIN y perdió el TOTP, **no hay vía self-service** (MFA requiere Admin SDK inexistente en Zero-IAM).

### 3.7 MEDIO-M1 — Respaldo de identificadores heredados incompleto o ineficaz
`buildLoginTechnicalIdentifierCandidates` ofrece canónico + heredados (`portal.local|portal.es`, variante dotted `garcia.rol1`) pero el **fallback solo se intenta si el error es `INVALID_CREDENTIALS` y no `auth/wrong-password`** (`authClientService.ts` L505-521): con la protección anti-enumeración DESactivada (proyectos tempranos, comportamiento configurable en Firebase), un fallo de **credencial en la identidad primaria se trata como error terminal** y **nunca** se prueban las identidades heredadas correctas. Con protección anti-enumeración ACTIVADA (por defecto en proyectos nuevos), `auth/invalid-credential` cubre ambos casos y el fallback funciona. Es un **bug latentes de compatibilidad**, dependiente de la configuración del proyecto — no verificable desde fuera.
Además: `buildLegacyTechnicalEmailCandidates` rechaza `localPart` que no case `/^[a-z0-9._-]+$/` tras normalización; cuentas visuales con guiones bajos bien, pero cualquier otra forma (p. ej. puntos irregulares) no se generará como candidata.

### 3.8 MEDIO-M2 — `tokenValidAfter`: segundos vs milisegundos **está resuelto en código**, pero las reglas exigen `is int`
`normalizeTokenValidAfterSeconds` (≥ 1.0e11 → /1000) cubre cuentas históricas en ms; `computeNextTokenValidAfterValue` conserva la escala (ms) para respetar la monotonía `new >= old` de las reglas y `isTokenBeforeValidAfter` compara en segundos (L222-236). **Compatibilidad s/ms: CORRECTA en servidor.** Residual: (a) si un documento histórico trae floats (p. ej. `…123.0`), la regla `hasOnlyAllowedUserSessionLifecycleChanges` (`tokenValidAfter is int`, rules L725) rechaza la escritura → **bloquea únicamente `updateAccountFields`** (ultimoAcceso/tokenValidAfter), NO el login; (b) tras un cambio de contraseña, las sesiones anteriores caducan deliberadamente (401 `TOKEN_EXPIRED`, mensaje «sesión anterior revocada») — percibido como «me echó y no me deja volver» si el usuario reintenta sin re-login.

### 3.9 MEDIO-M3 — Limitador de login por IP (15 intentos / 15 min) — falsos positivos colectivos
`authLoginLimiter` (server.ts L334): 15 req/15 min por IP en `/api/auth/login`. Una unidad compartiendo NAT/IP pública con N usuarios reautenticándose tras un despliegue puede agotar la cuota **colectivamente** (429 «Demasiados intentos de inicio de sesión desde esta dirección…»). Añadir además el rate-limit distribuido por Firestore (`/rate_limits_servidor`, fail-closed si el almacén no está disponible → 503).

### 3.10 INFORMATIVO-I1..I4
- **I1:** verificador Zero-IAM correcto y robusto (aud/iss/sub/iat/exp/kid, caché certs 1h, force-refresh en kid desconocido) — sin hallazgos salvo §3.5/§CERTS_UNAVAILABLE.
- **I2:** revocación `sesiones_revocadas` **fail-open** (error de lectura ⇒ sesión admitida) — decisión consciente (disponibilidad) pero notable.
- **I3:** `/api/auth/me` **no** crea rutas de bypass: `requireAuth` + resolución Zero-IAM real; `createFirebaseCustomToken` devuelve siempre `null` (correcto, sin claves).
- **I4:** client account fallback `resolveAccountByUid` replica la validación de `auth_links` (activo, formato) y sign-out implícito si no hay vínculo — fallo «suave» pero con mensaje explícito «Tu usuario no está vinculado a ninguna cuenta operativa».
- **I5:** `/api/auth/refresh` depende de Identity Toolkit REST (refreshToken); no gestionado por el cliente (usa onIdTokenChanged) — sin hallazgo.
- **I6:** 451 flag-off confirmado en middleware (`createRequireDataProtectionMiddleware` next()) y en cliente (`sesionPermiteCargarPersonas`, `dataProtectionAccepted=true`) — coherente con PR #9; NO constituye reparación de auth (§5).
- **I7:** Deploys de **Preview** de Vercel NO prueban reglas ni identidades de producción — un Preview «verde» no implica producción funcional.

---

## 4. Secuencia cronológica del acceso — dónde cae exactamente y por qué

| Paso | Punto | Fallo posible | Mensaje al usuario | Causa § |
|---|---|---|---|---|
| 1 | GET / | ninguno | — | — |
| 2 | Identidad Firebase (SDK) | **A**: identidad inexistente / hash importado incompatible / cuenta deshabilitada en Firebase | «Usuario o contraseña incorrectos» / «Tu cuenta se encuentra desactivada» | 3.1, 3.4, 3.7 |
| 3 | getIdToken | fallo de red Firebase | «NETWORK_UNAVAILABLE» | externo |
| 4a | Verificación RS256 (servidor) | **B**: aud/iss no coincide, certs inaccesibles, token expirado/revocado | 401 `TOKEN_INVALID`/`TOKEN_EXPIRED` / 503 `AUTH_CONFIG_ERROR` | env Vercel / Firebase |
| 4b | Resolución cuenta REST | **C**: 403 en auth_links ⇒ reglas no desplegadas | 503 `RULES_TRANSITION_PENDING` («reglas… en curso») | 3.2 |
| 4b | Resolución cuenta REST | **D**: vínculo presente pero inválido | 403 `AUTH_LINK_INVALID` / `AUTH_LINK_DISABLED` / `WHITESPACE_CUENTA_UID` | 3.2 |
| 4b | Sin cuenta directa ni vínculo | **E**: cuenta Firebase sin registro operativo | 403 `ACCOUNT_NOT_LINKED` («no está vinculada a una ficha operativa») | 3.1/3.4 |
| 4c | Cuenta `activo=false` | **F**: desactivada | 403 `ACCOUNT_DISABLED` | 3.1 |
| 4d | `tokenValidAfter` | **G**: token anterior al umbral | 401 `TOKEN_EXPIRED` («revocada») | 3.8 |
| 4e | MFA (solo ADMIN) | **H**: TOTP no disponible/incorrecto | 401 `MFA_VERIFICACION_FALLIDA`, bucle `mfaRequired` | 3.6 |
| 5 | Cliente recibe cuenta | **I**: `requiereCambioCredenciales=true` → pantalla «Cambio Obligatorio de Contraseña» en vez de la app | pantalla bloqueante de primer acceso | 3.6 |
| 6 | Restauración (recarga) | /api/auth/me 401/403 como arriba | vuelta a login | 3.1/3.2 |
| 7 | **Panel / datos** | **J**: reglas exigen v4 ⇒ todo vacío/500; client fallback sandbox (personas ficticias) | «entro pero no veo nada / datos ficticios» | 3.3, 3.5 |

**Diagnóstico de pasos exactos por reporte futuro:** pedir al usuario afectado **copia literal del mensaje** y hora. Con eso se clasifica: A⇒C1/C7(identidades); B⇒env Vercel/certs; C⇒reglas desplegadas; E⇒B1/B2; G⇒cambio de contraseña previo; H⇒MFA ADMIN; I⇒flag credenciales; J⇒Aviso v4/proyecciones.

### 4.1 Los cuatro perfiles (matriz exacta)

| Perfil | Existe Firebase? | Vínculo | credencial | MFA | v4 | Riesgo dominante |
|---|---|---|---|---|---|---|
| **Arquero** (ADMIN principal) | ❌ previsiblemente NO (identity Google eliminada; scripts prevén creación controlada `--fase=crear-arquero`, bloqueada hasta recuperar los demás) | ❌ | ❌ | ❌ | ❌ | **TOTAL** — no puede entrar hoy por diseño; solo orden: crear identidad con hash bajo confirmación, sin tocar Firestore histórico |
| **ADMIN2** (ADMIN) | ⚠️ sin evidencia | ⚠️ si importado, directo o b1link | ⚠️ SHA256/scrypt importado o **sin hash ⇒ imposible** | ⚠️ si `mfaEnabled` (p. ej. ADMIN real) | ❌/✅ | C1+C2+C7 + MFA; si ADMIN2 entra, es el único que puede sincronizar `/directorio_operativo` |
| **Rol 1 U.G.** (`*role1*`) | idem | idem | idem | n/a (no ADMIN) | ❌ probable | C1/C2; app vacía por v4 hasta aceptar aviso |
| **Rol 2 U.G./U.S.** (`*role2*`) | idem | idem | idem | n/a | ❌ probable | idem; además filtro unidad U.S. roto si falta normalización `tipoServicio` |

Ningún perfil está exento de C1–C3. Las diferencias reales entre perfiles solo serán medibles con los diagnósticos de §6.

---

## 5. Relación con los cambios recientes — migración vs errores acumulados

1. **Los fallos A–J dependen estructuralmente de la migración Zero-IAM.** Antes (Admin SDK), el servidor podía resolver cuentas con `FIREBASE_SERVICE_ACCOUNT_JSON` aunque las reglas estuvieran desalineadas; en Zero-IAM **no puede**. El coste de una migración incompleta se manifiesta como bloqueo total, no como error parcial.
2. **La reversión del aviso/alias (PR #9, merge f69a81a, 2026-12-01 13:24Z) NO es ni repara la autenticación** — tal como sospechaba el propietario. Su efecto: 451 y modal desactivados; datos operativos **siguen** exigiendo Aviso v4 en reglas (§3.3). Confundir ambas cosas retrasa la solución.
3. **Aviso v4 (reglas) es un tercer eje, introducido 2026-11-27-v4**, seis días antes de la orden: cambia la audiencia de «la mayoría de usuarios habituales» a «solo aceptores v4» para cualquier dato. Es la causa más probable del fallo masivo **si el login «funciona» pero la app está vacía**, y la más fácil de confundir con «no puedo acceder».
4. **Errores acumulados independientes** (no originados por la migración pero que empeoran el fallo): fallback de candidatos se detiene en `wrong-password` (M1), fallback de personas ficticias (C7), flag `requiereCambioCredenciales` histórico (A3), límite por IP (M3), ausencia de self-service MFA (A3).
5. **Conclusión:** predominio claro de la migración/configuración de producción (C1+C2+B2) sobre la suma de defectos de código; los defectos de código son agravantes, no causa principal. No hay un único commit causante dentro de los merged en esta rama; hay una **dependencia de estado de producción no verificada y ausente del repositorio**.

---

## 6. Cuentas y vinculaciones históricas en riesgo

| Clase | Identificación | Riesgo | Acción futura (SOLO con autorización) |
|---|---|---|---|
| Directa | `cuentas/{uid}` == `localId` B1 | bajo (si B1 corrió) | verificación de hashType |
| b1link | identidad `b1link-<sha24>` + `auth_links` activo | **ALTO** si falta vínculo o `activo==false`, o whitespace en `cuentaUid`, o reglas no desplegadas | revincular (no recrear cuenta); nunca borrar |
| Legacy domain | `*@portal.local` / `*@portal.es` | MEDIO (con protección anti-enumeración desactivada: nunca probado; ver M1) | B1-run con fallback tests aislados |
| Sin hash | `NO_HASH` en Firestore | **ALTO** — imposible acceder | B2 individual, activación uno a uno con entrega privada |
| Desactivada en Firebase (import `disabled=true`) | Firebase user-disabled | ALTO | confirmar con el propietario; NO reactivar en masa sin orden |
| Dotted rol | `garcia.rol1@*` | MEDIO | candidate list lo cubre si está activo el respaldo; probar en aislado |
| Arquero | — | TOTAL (ausente) | creación final bajo `--fase=crear-arquero`, nunca antes de recuperar el resto |

`auth_links` inexistentes/incorrectos **sí impiden el acceso** de forma determinista (403 → 503). **No existe ningún contador de «cuántas» vinculaciones faltan en producción** — solo puede saberse con el diagnóstico de solo-lectura (`--fase=diagnostico`) del orquestador, ejecutado por el propietario.

---

## 7. Solución concreta por causa y validación sin afectar usuarios

> **Nada de esto se aplicará en esta auditoría. Orden actual: STOP.**

| Causa | Solución propuesta (cuando se autorice) | Validación segura sugerida |
|---|---|---|
| C1 | Ejecutar `--fase=diagnostico` (solo lectura) en Cloud Shell; si B1 no corrió: `ejecutar-b1` por lotes con `allowOverwrite=false`; verificar re-login de **un** ADMIN2 real con su contraseña habitual; **luego** Rol1/Rol2; Arquero al final | (a) Fixtures aisladas `buildIsolatedB1ProbeFixture` en proyecto sintético; (b) comparación export antes/después (conteos, candados); (c) sign-in sintético; (d) suite `tests/recuperacionAccesoGeneral.test.ts` + `tests/zeroIamProductionSuite.test.ts` + `tests/clientFirebaseLoginFlowSuite.test.ts` en CI |
| C2 | Desplegar `firestore.rules` del repo a la DB ai-studio… (`firebase deploy --only firestore:rules --project startup-sanctuary-sln7n`) por el propietario; confirmar propagación (auth_links get → 404/200, no 403) | Emulador: `npm run test:rules:emulator` (renombra a NO ejecutar contra prod); comprobación owner-side con `auth:export` + un `get` controlado con cuenta de prueba |
| C3 | **Decisión de producto/legal del propietario**: (a) promover aceptación v4 (in-app) y/o (b) ordenar relajación temporal de reglas v4 para lectura operativa (requiere orden escrita + revisión jurídica + suite) | Test de **datos sintéticos**: cuenta prueba que acepta v4 ⇒ ve cuadrantes; cuenta prueba que no acepta ⇒ denegado (estado actual) |
| A1 | `--fase=activar-b2` individual con entrega privada (sobrescribiendo únicamente el remanente sin hash) | Probe en proyecto sintético; nunca en masa sin confirmación por cuenta |
| A2 | `POST /api/admin/indices/sincronizar` por ADMIN2/Arquerotras recuperar acceso; verificar `/directorio_operativo` (count personas vs count proyección) | Test aislado en emulador (`zeroIamProductionSuite.test.ts` cubre sync admin/no-admin) |
| A3 | Respetar y, si el propietario lo autoriza, documentar flujo: `requiereCambioCredenciales` se limpia solo al completar el cambio (indestructible); NO limpiar flags en masa. MFA perdido: restauración one-account bajo orden expresa (nada self-service posible hoy) | Suite `recuperacionAccesoGeneral` cubre migración con requiresCambioCredenciales=true |
| M1 | Orden explícita si el propietario autoriza: permitir fallback también ante `auth/wrong-password` (riesgo de amplified attempts bajo límites reales → despreciable: los candidatos son deterministas del propio username) **o** documentar que con protección actvada no aplica | Test unitario sobre `buildLoginTechnicalIdentifierCandidates` + `mapFirebaseClientAuthError` |
| M2 | Ninguna (correcto hoy); opcional normalizar floats históricos con merge no destructivo bajo orden expresa | Unidad: `tests/zeroIamProductionSuite` / `recuperacion…` ya cubre monotonía tokenValidAfter |
| M3 | Orden explícita si hay falsos positivos por unidad co-localizada: subir a p. ej. 30/15 min o IP+cuenta como clave (requires code change + review) | Pruebas locales de rate-limit (existe suite limitadora) |
| C7 | Tras A2 y aceptación v4, forzar refresco del caché: las personas ficticias no deben mostrarse en producción; confirmar que el fallback sandbox nunca pinta en prod o eliminarlo (orden aparte) | Test de `personasService` con fetch fallando → sandbox solo si `import.meta.env.DEV`-like guard (no implementado) |
| H | Documentar al usuario: el "cambio obligatorio" **es** el flujo de entrada la primera vez; recuperación de ADMIN desbloqueado por propietario, uno a uno | — |

**Definición de éxito (fase posterior, con autorización):** ADMIN2 entra con credencial habitual y ve su panel; Rol1 y Rol2 ídem; después Arquero (identidad nueva controlada, sin tocar históricos); `/api/admin/indices/sincronizar` con «synced:true»; directorio visible por unidad; **sin** contraseñas recreadas, **sin** UIDs reemplazados, **sin** tocar `auth_links` existentes.

---

## 8. Qué debe ejecutar/verificar el propietario (bloqueante del diagnóstico)

1. **Panel Vercel** → Deployments: commit/deployment de producción activo vs `f69a81a`; si no coincide, decidir publicar (orden aparte) y confirmar `/api/health` y navegador en incógnito tras deploy.
2. **Firebase Console → Firestore → Reglas**: ¿coinciden con `firestore.rules` del repo? (comparar SHA-256 local `sha256sum firestore.rules`). Si no: `firebase deploy --only firestore:rules` (decisión suya).
3. **Firebase Console → Authentication → Settings**: (a) ¿Email/Password habilitado? (b) ¿`copia-ug-y-us.vercel.app` en "Authorized domains"? (c) ¿Email enumeration protection on/off? (d) conteos de usuarios con hashType `scrypt` (SHA256_V1) / `SCRYPT` / `PBKDF2_SHA*` / sin proveedor.
4. **Firestore (consola o gcloud)**: conteos de `cuentas` activo/total; conteos `auth_links` (activo==true/false); muestras de `tokenValidAfter` (s vs ms); cuenta de `aceptaciones_proteccion_datos` con `version=='2026-11-27-v4'` y `estado=='ACEPTADO'` por unidad; count `directorio_operativo` vs `personas`.
5. **Cloud Shell (`gcloud auth login`)**: `--fase=diagnostico` de `scripts/operacionRecuperacionZeroIam.ts` (100 % lectura) — produce informe **anonimizado** con conteos por clase (sin contraseñas/hashes); resultado: cuántas directas, cuántas b1link, cuántas NO_HASH, cuántas desactivadas, cuántos colisiones de email canónico.
6. **Reproducir con UN usuario no crítico (no Arquero)** en modo lectura: pedirle mensaje exacto en pantalla y hora — clasifica §4 en segundos.
7. Decidir formalmente la política del Aviso v4 para el acceso operativo (hasta entonces, cualquiera sin aceptación verá la app vacía aunque «entre»).
8. Tras el arreglo: `verificar-prod` (`--fase=verificar-prod`) con orden expresa, y **nunca** introducir login con Google.

---

## 9. Prohibiciones respetadas (acción negativa auditada)

NO se ha: creado/recreado/duplicado/eliminado cuentas; restablecido ni mostrado contraseñas (ni hashes/sales/tokens); modificado UID, `auth_links`, Firebase Auth, roles, permisos, reglas, middleware, código de producción; importado usuarios; modificado Firestore; fusionado ni desplegado nada; reactivado el aviso ni el alias obligatorio; reintroducido Google login; usado token/secreto alguno; impreso PII. ÚNICO artefacto producido: este fichero. Build local (`npm ci`+`npm run build`) no altera la rama ni producción.

---

## 10. Limitaciones honestas de esta auditoría

- El conector Vercel niega **toda** lectura (proyecto/deployments/eventos) ⇒ el commit real desplegado **no pudo verificarse**; cualquier afirmación contraria sería invención.
- Este entorno **no alcanza** `googleapis.com`/`firebase.googleapis.com`; no se pudo leer Firestore ni Firebase Auth de producción; `GET /api/proteccion-datos/aviso` y `/api/health` (200) demuestran solo que el serverless arranca.
- El clone local de `sarqsan/COPIA-UG.-Y-U.S-08-09-26` es **shallow** (1 commit): no se dispone del historial para datar cuándo se desplegaron qué reglas ni cuándo se ejecutó B1/B2.
- El síntoma exacto del reporte («no pueden acceder») no distingue entre A..J — el §4 es el árbol de decisión; con **1 reporte con mensaje exacto** se acota la causa raíz en minutos.
- El análisis de `getSandboxPersonas` como «fallback incorrecto en producción» es una observación de código, no un evento observado.

---

## 11. Conclusión y STOP GATE

**La aplicación, tal como está y según el código merged en `f69a81a`, autentica correctamente contra Firebase Auth solo si (a) la identidad existe con hash compatible, (b) las reglas Zero-IAM están desplegadas en la DB ai-studio…, (c) el token no ha sido revocado, (d) no hay MFA ADMIN roto. Incluso autenticando, los datos operativos exigen aceptación del Aviso v4. Ninguno de estos cuatro requisitos está verificado en producción desde esta auditoría, y existen defectos de código acumulados adicionales.**

**No se repara nada hasta nueva autorización expresa del propietario.** La reparación, cuando se ordene, debe seguir este orden estricto: (1) diagnósticos de §8 (solo lectura) → (2) ADMIN2 + Rol 1 + Rol 2 conservando credenciales (B1/B2 individual) → (3) sincronización de proyecciones → (4) decisión v4 → (5) Arquero en último lugar, con identidad independiente creada bajo control, **sin tocar** UIDs ni `auth_links` históricos ni credenciales de nadie.

*Fin del informe — cualquier modificación a continuación requiere autorización explícita.*
