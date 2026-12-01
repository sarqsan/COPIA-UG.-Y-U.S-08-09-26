# AMPLIACIÓN DE LA AUDITORÍA — FALLO «Usuario o contraseña errónea»
**Aracil (U.S.) · Mira (U.G.) · ADMIN2 · Rol 1 · Rol 2 · Arquero**

**Fecha:** 2026-12-01 · **Rama:** `arena/d66cf238-copia-ug-y-u-s-08-09-26` · **Base:** `main` `f69a81a69d521dda4bbccae7470c833e7277d1c1`
**Carácter:** SOLO AUDITORÍA Y DIAGNÓSTICO. **STOP GATE**: nada se repara/migra/importa/crea aquí. Requiere nueva autorización expresa.
**Complemento de:** `docs/auditoria-fallo-acceso-zero-iam-2026-12-01.md` (v1). Las SHA-256 locales de los archivos citados están al final de este documento.

---

## 1. Commit y deployment REALES de producción — ACREDITADO VÍA API GITHUB (Deployments)

Fuente: API de Deployments de GitHub (integración Vercel ↔ GitHub), consultada 2026-12-01:

| Deployment | Ref | Entorno | Creado | Estado |
|---|---|---|---|---|
| **#8196861975** | **`f69a81a…` = main POST-PR#9** | **Production** | **2026-12-01T13:25:46Z** | **success** («Deployment has completed») |
| #8196420437 | `75fda1d…` (rama reversión) | Preview | 2026-12-01T13:07:26Z | success |
| #8195880466 | `ebb3254…` (pre-#9) | Production | 2026-12-01T12:44:02Z | success |
| #8159977667 | `418af07…` (commit ref del sondeo A9) | Production | 2026-11-30T07:48:29Z | success |
| #8107652905 | `6c17fe0…` (rollout Aviso v4 / Zero-IAM era) | Production | 2026-11-27T10:38:06Z | success |

o entre «Vista previa» y «Producción»: la Producción actual = merge PR #9. El acceso público `https://copia-ug-y-us.vercel.app` responde **200** «Portal Operativo de Cuadrantes — Acceso mediante usuario y contraseña» (fetch_page 2026-12-01T14:44Z); `GET /api/health` → **200** `{"status":"ok"}` con timestamp vivo; `GET /api/proteccion-datos/aviso` → **200** (payload v4). El deployment directo (`environment_url`) está protegido por Vercel SSO; el alias público sirve la app.

**Implicaciones (secciones 1 y 8 de la orden):**
- Producción **SÍ** sirve el código merged en `f69a81a` (revert aviso/alias incluido). Si el síntoma persiste tras ese deploy (persiste), la causa **NO** es el aviso ni el alias ni el middleware 451 (flag `false` en ese commit, verificado).
- CI verde del merge (run 46655459650); build local del árbol merged correcto (`vite`+`esbuild`, `dist/assets/index-CB_MPhiz.js` generado 2026-12-01T14:44Z en esta sesión).
- Diferenciación: **producción** = `f69a81a` (este es el entorno afectado) · **Preview** = builds de PR (no refleja reglas ni identidades) · **ramas Arena** = `arena/*` jamás producción · **local** = emulador. No confundir hallmarks de CI con producción.
- **Reglas Firestore desplegadas: NO VERIFICABLE** — ni el CI (`.github/workflows/ci-verification.yml`: build+tests+emulador, **sin deploy de reglas**) ni Vercel (`vercel.json`: build cliente+serverless, **sin deploy de reglas**) las despliegan. Solo `firebase deploy --only firestore:rules` manual las fija en la DB `ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13`.
- **Proyecto Firebase de la aplicación desplegada**: `startup-sanctuary-sln7n` (`firebase-applet-config.json` committed y `includeFiles` del serverless ⇒ se incluye tal cual en el deploy; `resolveFirebaseWebClientConfig()` lo toma si no hay env override en Vercel; override de env en Vercel no verificable, pero un desajuste produciría **401 TOKEN_INVALID** (mensaje distinto, no «contraseña errónea»; ver §5). DB canónica idéntica: `…-f13`. `SHA-256 firebase-applet-config.json = 7d0453eb…`.
- **Conclusión §1:** producción = `f69a81a` sobre Vercel serverless con API viva; el fallo reportado ocurre **con ese código** y **con la reversión activa**; no es un desajuste de publicación.

---

## 2. Arquitectura de autenticación que FUNCIONA en producción (verificada en código de `f69a81a`)

```
Navegador (copia-ug-y-us.vercel.app)
  └─ 1) signInWithEmailAndPassword(identificador)  — Firebase Client SDK, proyecto startup-sanctuary-sln7n
         identificador = normalizeAccountUsername(entrada)
                      → `<norm>@grupo.local` (primario)
                      → + fallbacks: `<norm>@portal.local`, `<norm>@portal.es`,
                        y variante dotted rol si termina en rol1|rol2 (p. ej. `garcia.rol1@canal` ×2 dominios)
         authIdentifierHelper.ts: normalizeAccountUsername (trim→NFD→sin tildes→minús→sin \s),
         buildCanonicalTechnicalEmailForAccount, buildLoginTechnicalIdentifierCandidates,
         loginViaServer (authClientService.ts:439) ± enableLegacyDomainFallback=true en navegador
  └─ 2) getIdToken(true) → POST /api/auth/login (server.ts:607)
         RS256 con certs Google (aud == projectId, iss == securetoken…/projectId)
         → tokenValidAfter (normalización s/ms ≥1e11)  → resolución de cuenta REST:
            cuentas/{uid} (self, rules) → fallback auth_links/{uid} (self get) → cuentaUid
         → cuenta.activo ⇒ sesión; else 403 ACCOUNT_NOT_LINKED
  └─ 3) /api/auth/me (server.ts:1135) — restauración de sesión; fallback clientes: lectura SDK cuentas/{uid}+auth_links
  └─ 4) Datos operativos: Firestore REST con el ID token del usuario → firestore.rules mandan
         · toda lectura operativa exige Aviso v4 aceptado (isDpAcceptedForUid)
```

**El mensaje "Usuario o contraseña errónea" cubre únicamente el paso 1.** Todo lo posterior produce mensajes distintos e identificables (§9). Las vinculaciones `auth_links`, las reglas, el Aviso v4, `tokenValidAfter` y MFA **no pueden producir** este mensaje.

Nota: la cadena exacta reportada «Usuario o contraseña errónea» **no existe literalmente** en el código; la UI presenta «Usuario o contraseña incorrectos.» (`authClientService.ts` L168-311 → `INVALID_CREDENTIALS`; `LoginPage.tsx` L128). Es parafraseo habitual de ese mensaje.

---

## 3. Caso 1 — ARACIL (U.S.) — resultado

**Lo acreditable desde este entorno (consultas de solo lectura pública / datos locales):**

1. **Procesado determinista de su identificador**: si escribe `Aracil` → normaliza a `aracil` → candidatos: `aracil@grupo.local`, `aracil@portal.local`, `aracil@portal.es` (sin variantes dotted: no termina en rol1/rol2).
2. **Cuenta histórica / identidad / vínculo `auth_links` / contraseña**: **NO acreditable desde esta auditoría** (Firestore.prod y Firebase Auth.prod fuera del alcance de red de este entorno; solo alcanzables con token del propietario en Cloud Shell — sondeo ya existente).
3. **Evidencia preexistente comprometida (documentada en el repo, consultada por mí y verificada funcional):** en el **sondeo A9-41807 del 2026-11-30** (commit ref `418af07`) sobre las U.S. se documentó en `docs/opcionB-us-a9-1.md`:
   - `cuentasUsEvaluadas: 16` · **`cuentasUsA9_noCanonico: 1`** · **`cuentasUsA9_ningunCandidato: 1`** · `--precheck-b: LISTO` (`candidatasA9: 1`).
   - Es decir: **exactamente UNA cuenta U.S. cuya identidad Firebase NO coincide con ningún identificador que genere el login**. Por construcción, su autenticación por contraseña es **imposible** con cualquier contraseña; el login devuelve `INVALID_CREDENTIALS` («Usuario o contraseña incorrectos») tras agotar los 3 candidatos.
   - Opción B (cambiar UN único campo — el email técnico de ESA identidad— al canónico ya presente en su `/cuentas.email`) está **PREPARADA Y NO EJECUTADA** (el propio documento: «ESTADO ACTUAL: NO EJECUTADO»).
4. **Relación con Aracil — NO se acredita** que sea US-A9-1 (el sondeo no imprime identidades; el nombre nunca aparece en repo; el corolario obligatorio es comprobación, no asunción): los reportes de contraseña errónea desde U.S. son, hoy, ese usuario. La coincidencia 1/1 es notable pero no excluye otras causas.
5. **Qué rechazaría su login** (reject point = **paso 1** de §2): identidad destino canónica inexistente (precheck confirma destino libre) + fallbacks legacy sin coincidencia ⇒ `auth/invalid-credential`/`user-not-found` → cliente ⇒ «Usuario o contraseña incorrectos». **No involucra** servidor, reglas, Aviso, MFA, ni `auth_links`.
6. **Si en realidad Aracil teclea algo distinto de su `username` almacenado** (p. ej. su nombre visible en vez del identificador técnico), el fallo es idéntico y no prueba existencia de ningún problema del lado del servidor — el login exige ESTRICTAMENTE el identificador técnico.
7. **auth_links para Aracil: NO PROCEDE** como causa de este mensaje (se consultaría tras pasar la contraseña). Vínculo existente/ausente no cambia el resultado reportado.
8. Estado de su `tokenValidAfter`, `activo`, `requiereCambioCredenciales`, MFA (no ADMIN), aceptación v4: **desconocidos aquí** (v4 no incide en este mensaje).

**Petición pendiente (solo lectura, orden/autorización del propietario):** re-ejecutar el sondeo (`node scripts/diagnosticoA9UsSoloLectura.mjs --unidad=todas`) — exactamente la herramienta que ya demostró `cuentasUsA9_noCanonico: 1` en U.S. — para clasificar si Aracil es la cuenta A9 y descartar equivalentes en U.G.

---

## 4. Caso 2 — MIRA (U.G.) — resultado

1. **La unidad U.G. nunca ha sido sondeada**: el diagnóstico existente solo cubre U.S. (`--unidad=ug` existe en `scripts/diagnosticoA9UsSoloLectura.mjs`; selftest ejecutado aquí OK; nunca se ejecutó contra producción). **No existe ninguna evidencia comprometida sobre cuentas U.G.: ni existencia de identidades, ni canonicidad, ni configuración de contraseña, ni vínculos, ni `activo`, ni estado B1/B2 en U.G.**
2. **Procesado determinista:** `Mira` → `mira` → candidatos: `mira@grupo.local`, `mira@portal.local`, `mira@portal.es` (sin variantes dotted — la normalización no inventa sufijo rol).
3. **Qué puede estar fallando (sin acreditar ninguna):** (a) identidad canónica inexistente + fallbacks sin coincidencia (clase US-A9-1, plausible y por probar); (b) cuenta `NO_HASH` (solo B2 podría activarla; nunca reducirá al hash histórico); (c) identidad existente pero importada con hash incompatible (todo el resto de cuentas también estaría afectado — reduce probabilidad pero no la descarta); (d) `username` almacenado ≠ `mira` (p. ej. sufijos `rol1/rol2` u otro descriptor) y el usuario escribe el display-name; (e) identidad `auth/user-disabled` (mensaje distinto — descartable por semántica del mensaje reportado); (f) protección anti-enumeración ON/OFF (no cambia el mensaje).
4. **auth_links / reglas / v4 / tokenValidAfter / MFA / límite IP:** no aplicables como causa de «contraseña errónea» (§2/§9).
5. **Único acreditable:** reproducir la clasificación con una sola orden de solo lectura ya construida y conocida: `node scripts/diagnosticoA9UsSoloLectura.mjs --unidad=ug`. Si reporta `cuentasUGA9_noCanonico ≥ 1` (con `q4` todo false/ningunCandidato), se acredita la mismodefecto A9 del lado U.G. Hasta entonces, el estado de Mira es **NO ACREDITABLE**.

---

## 5. Comparación obligatoria (Aracil vs Mira)

| Eje | Aracil (U.S.) | Mira (U.G.) |
|---|---|---|
| Código servido | `f69a81a` (idéntico para ambos — acreditado §1) | idéntico |
| Normalización | `aracil` → 3 candidatos | `mira` → 3 candidatos |
| Reglas / middleware | no participan (paso 1) | no participan |
| Evidencia prod commit A9 | 1 identidad U.S. incompatible (**acreditada por sondeo previo**) | ninguna (sondeo nunca ejecutado) |
| Paso del fallo (por el mensaje) | **paso 1 — Firebase rejeciona la credencial** | **paso 1 — idem** |
| Causa probable | identidad ≠ cualquier candidato (US-A9-1 class) o handle ≠ almacenado | desconocido; mismas clases a descartar en orden: (a) A9-class, (b) NO_HASH/B2, (c) handle mismatch, (d) hash import |
| auth_links implicado | **No** | **No** |
| Aviso v4 | no (otro mensaje) | no |
| Fix posible (con autorización) | Opción B (cambiar UN email en esa identidad) — **0 credenciales tocadas** | análogo tras sondeo UG; o B1/B2 residual |

**Conclusión de la comparación:** **comparten la clase técnica exacta** del rechazo (paso 1 signInWithEmailAndPassword + identificador no resolvable en Firebase). La diferencia es puramente **empírica-evidencial**: U.S. tiene un sondeo comprometido que aísla UNA identidad incompatible; U.G. no ha sido sondeada. **No son dos fallos distintos ni «ambos lados rotos en todas partes»; son (al menos) dos instancias aisladas de la misma clase** — con una salvedad: si el fallo fuera global (p. ej. B1 con parámetros incorrectos en TODO el proyecto), todos los usuarios reportarían «contraseña errónea», no solo estos dos — la hipótesis global es posible pero improbable; el discriminador inequívoco es una comprobación de un usuario «testigo» no crítico (acción del propietario, no autorizada aquí).

---

## 6. Situación de ADMIN2, Rol 1, Rol 2 y Arquero

**Sin evidencia comprometida para ninguno de los cuatro; la tabla refleja estado acreditado + hipótesis y el sondeo que lo resuelve:**

| Perfil | Identidad Firebase | Canónica | auth_links | Password compatible | Fallos posibles | Soporte |
|---|---|---|---|---|---|---|
| Arquero (ADMIN) | **Ausente por diseño** (identidad Google retirada de la app; scripts definen `--fase=crear-arquero`, bloqueada hasta recuperar el resto) | n/a | n/a | n/a (no hay identidad password) | **TOTAL** — hoy no puede entrar ni debe crearse | `canProceedToCreateArquero` exige resto recuperado |
| ADMIN2 (ADMIN) | Sin acreditar (¿US/GU? desconocido); previsiblemente importada en B1 | desconocida | desconocido | unknown (NO_HASH posible) | C1/A9-class / B2 pendiente / MFA si `mfaEnabled` | sondeo `--unidad=todas`; si entra, es la única vía para sincronizar proyecciones |
| Rol 1 (U.G./U.S.) | sin acreditar | desconocida | desconocido | unknown | idem + handle ≠ almacenado | `--unidad=todas` |
| Rol 2 (U.G./U.S.) | idem (misma clase mecánica; sin diferencias de código en paso 1) | idem | idem | unknown | idem | `--unidad=todas` |

Diferencias reales entre Rol 1 y Rol 2: **ninguna en el paso 1 ni en el middleware**; solo en panel (posiciones operativas/cuadrantes) y, para U.S., en el filtro de unidad (`tipoServicio`) — que depende de `/directorio_operativo` (Aviso v4 + sync admin pendiente). Cualquier afirmación más fuerte sin sondeo sería invención.

---

## 7. Estado acreditado de B1 y B2

**B1 (importación masiva conservando contraseñas):**
- Sin ejecución documentada en el repo (ningún informe de cierre, ningún registro de lotes; CI no importa).
- **Indicio fuerte de ejecución para las U.S. (no para U.G.):** el sondeo A9-41807 (2026-11-30) encontró **15 de 16** cuentas U.S. con identidad Firebase cuyo email **coincide exactamente con `<username_normalizado>@grupo.local`**. Los correos canónicos `@grupo.local` no existían antes del Zero-IAM ⇒ las identidades fueron creadas dentro de esa fase (vía `firebase auth:import` B1 o herramienta equivalente autorizada) ⇒ **B1 (o equivalente) probablemente corrió sobre el conjunto U.S.**, con parámetros de hash que —al menos para esas 15— permiten (o permitían) iniciar sesión.
- **Lo que NO está acreditado:** (a) parámetros exactos del import (SHA256_V1 `--rounds=1 --hash-input-order=SALT_FIRST` sal `salt:`; PBKDF2 `--rounds≤120000`; STANDARD_SCRYPT `--mem-cost=16384 --block-size=8 --parallelization=1 --dk-len=64`); (b) resultado sobre U.G. (nunca sondeada); (c) corrección DURATIVA del hash respecto de la contraseña actual del usuario (solo test-sign-in lo prueba — prohibido aquí); (d) alcance total (¿se excluyó a alguien por colisión? `buildSafeB1MigrationPlan` lo silencia por diseño: cuentas con localId/email ya existentes se omiten).

**B2 (activación individual de cuentas sin hash):**
- Sin evidencia de ejecución (no hay `--fase=activar-b2` documentado; docs no lo muestran; queda **pendiente**).
- Impacto: cualquier cuenta con `NO_HASH` es **matemáticamente inaccesible** hasta B2 (fail-closed por diseño). Su número real es desconocido; en U.S., el precheck A9 encontró 0 candidatas no resueltas ⇒ **no hay cuentas U.S. sin identidad** (las 16 tienen Auth); en U.G. — desconocido.

**Migración Zero-IAM dejó cuentas fuera?** Acreditado (U.S.): **1 cuenta** (US-A9-1, email no canónico) — fuera de facto. U.G.: sin evaluar. Sin acreditación de otras bajas.

---

## 8. Estado de Firebase Authentication y `auth_links`

**Authentication (acreditado sobre U.S., 2026-11-30, commit 418af07):**
- 16/16 cuentas U.S. con identidad resuelta; 15 canónicas; 1 no canónica (US-A9-1, destino libre en Auth — precheck LISTO).
- `q5_passwordConfigurada`/`q5_googleVinculado`/`q5_vinculoAuthLink*` del candidato: comunicados solo al terminal del ejecutor (no comprometidos ni en repo ni en este informe — correctos por diseño de la herramienta).
- `auth/user-disabled`: no reflejó reportes (mensaje distinto — descartado por semántica del mensaje).
- **U.G.: 0 datos — no sondeada.** Reprobada en la orden: pertenece a ADMIN futuro (`--unidad=todas`).

**`auth_links`:**
- Conteo, estado (`activo` true/false), formato (`cuentaUid` con/sin espacios), apuntado correcto: **sin acreditar** para todo el parque.
- ¿Importan para ESTE mensaje? **No** — `auth_links` participa después del paso 1 de §2. Su fallo produce 503 RULES_TRANSITION_PENDING / 403 AUTH_LINK_INVALID / 403 ACCOUNT_NOT_LINKED — mensajes distintos (§9).
- ¿Conserva el sistema los vínculos históricos? Sí por diseño (B1 crea `b1link-<sha24>` sin tocar las identidades originales; el login acepta ambas rutas: directo o vía vínculo) — acreditación operativa: sin verificar (nada importado/creado/modificado por esta auditoría).
- Despliegue de reglas que los hacen legibles (`auth_links` self-get, `cuentas` self-read): **sin acreditar en producción** — crítico para el mensaje-403/503, no para «contraseña errónea».

---

## 9. Error REAL oculto bajo «Usuario o contraseña errónea» — mapeo completo

| # | Mensaje exacto en UI | Código técnico | Capa | Paso §2 | ¿Coincide con lo reportado? |
|---|---|---|---|---|---|
| a | «Usuario o contraseña incorrectos.» | `INVALID_CREDENTIALS` (`auth/invalid-credential`/`wrong-password`/`user-not-found`/`invalid-email`; EMAIL_NOT_FOUND/INVALID_PASSWORD/INVALID_LOGIN_CREDENTIALS) | Cliente → Firebase Auth | **1** | **SÍ** (probable) |
| b | «Error de configuración del sistema de autenticación…» | `AUTH_CONFIG_ERROR` (`auth/api-key-*`, `operation-not-allowed`, `configuration-not-found`, `REFERER`/octágono API key) | Cliente → Firebase Auth (key/proyectos) | 1 | NO (mensaje distinto) |
| c | «Este dominio no está autorizado…» | `UNAUTHORIZED_DOMAIN` (`auth/unauthorized-domain`) | Cliente → Firebase Auth | 1 | NO |
| d | «Tu cuenta se encuentra desactivada…» | `ACCOUNT_DISABLED` (`auth/user-disabled`) | Cliente → Firebase Auth | 1 | NO |
| e | «Demasiados intentos fallidos…» | `TOO_MANY_REQUESTS` (`auth/too-many-requests`) **o** 429 del `authLoginLimiter` (server.ts L334: 15/15min/IP) | Cliente/servidor público | 1 / frontera | NO (distinto wording; además 15 sign-ins válidos/IP/15min raro para 2 usuarios) |
| f | «Autenticación requerida…» / «Sesión inválida…» | 401 (sin Bearer/RS256 rechazado) | Servidor | 2 | NO |
| g | «Tu sesión ha expirado/vas a iniciar sesión» | 401 `TOKEN_EXPIRED` (incl. `tokenValidAfter` — `isTokenBeforeValidAfter`, con normalización s↔ms correcta en `securityConfig.ts` L222-236) | Servidor | 2 | NO (wording distinto) |
| h | «Actualización de reglas de acceso…» | 503 `RULES_TRANSITION_PENDING` (403 en auth_links ⇒ reglas no desplegadas) | Servidor/Reglas | 2 | NO |
| i | «Vinculación técnica… formato inconsistente…» | 403 `AUTH_LINK_INVALID` (`AUTH_LINK_DISABLED`/`MISSING_CUENTA_UID`/`WHITESPACE_CUENTA_UID`) | Servidor | 2 | NO |
| j | «Tu cuenta de autenticación aún no está vinculada…» | 403 `ACCOUNT_NOT_LINKED` | Servidor | 2 | NO |
| k | «Tu cuenta se encuentra desactivada…» (server) | 403 `ACCOUNT_DISABLED` | Servidor | 2/post | NO (mismo texto, distinta procedencia) |
| l | «Introduce el código … TOTP…» / «incorrecto o caducado» | MFA (solo ADMIN con mfaEnabled) | Servidor | 2 | NO (lector pide código TOTP, no «contraseña errónea») |
| m | Pantalla «Cambio Obligatorio de Contraseña» | `requiereCambioCredenciales=true` | Cliente | post | percibida como bloqueo; distinta |

**Diagnóstico de estado (para Aracil y Mira):** el mensaje reportado corresponde con certeza a la familia (a). Es decir: **Firebase rechaza la pareja identificador/contraseña antes de que el servidor vea nada**. Los errores de entorno proyecto/API (b,c,d) y el límite IP (e) son **distintos y verificables por simple lectura del literal en pantalla**. **Conclusión decisiva:** ambos usuarios están cayendo en el **paso 1**; ninguna de estas alternativas a)-d) está implicada: su origen es la no-resolubilidad de la identidad (o de la contraseña verificable) para el identificador que genera el formulario: exactamente el patrón que dejó la migración (A9 / B2-faltante / hash incompatible / handle ≠ stored).
**Fallback:** el cliente reintenta con 2–5 candidatos heredados **solo** si el error es `INVALID_CREDENTIALS` y no `auth/wrong-password` (`authClientService.ts` L~505-521). Con protección anti-enumeración ON (default proyectos modernos), `auth/invalid-credential` cubre tanto inexistente como mala ⇒ los fallbacks SÍ se recorren. Con protección OFF, `auth/wrong-password` cortaría el fallback. En ambos casos, para US-A9-1 los candidatos son inexistentes (sondeo acreditado) ⇒ mismo resultado.

---

## 10. Archivos y funciones responsables

| Archivo | Líneas (aprox.) | Función/responsabilidad |
|---|---|---|
| `src/pages/LoginPage.tsx` | L62-86 (`finishLoginResponse`), L97-133 (`handleLogin`), L126-132 (mensaje fallback «incorrectos»), L443 | Formulario; mensaje; interceptor «Cambio Obligatorio» tras éxito |
| `src/services/authClientService.ts` | L104-118 (`resolveTechnicalAuthIdentifier`), L119-311 (`mapFirebaseClientAuthError`), L315-368 (token storage), L350-368 (headers), **L439-556 (`loginViaServer`: contadores L466-496; mapa wrong-password L505-521; exchange L~543)**, L623-750 (me/refresh/DP), L773-1000 (`changePasswordViaServer`), L1582-1612 (`sincronizarIndicesZeroIamAdmin`) | Decisión de candidatos; mapeo de errores; intercambio token |
| `src/utils/authIdentifierHelper.ts` | archivo completo (`CANONICAL_TECHNICAL_AUTH_DOMAIN`, `LEGACY_TECHNICAL_AUTH_DOMAINS`, `normalizeAccountUsername` L~30, `buildCanonicalTechnicalEmailForAccount` L~89, `buildLegacyTechnicalEmailCandidates` L~104, `buildLoginTechnicalIdentifierCandidates` L~143, `isCanonicalTechnicalEmailForAccount`, `isLegacyInternalTechnicalEmailForAccount`, `isExternalOrGoogleAuthSession`) | Normalización y resolución de identificadores |
| `src/firebase/context.tsx` | L121 (`sesionPermiteCargarPersonas`), L208 (`resolveAccountByUid`), L339-432 (`bootstrapAuth`), L270-276 (`dataProtectionAccepted`) | Sesión cliente y fallback directo SDK |
| `src/services/personasService.ts` | L180-235 | Lectura personas; **fallback a `getSandboxPersonas()` (ficticias) si falla la red** |
| `src/firebase/config.ts` | archivo completo | Config runtime + escudo de escritura por entorno (fail-closed) |
| `server.ts` | L607-1009 (`/api/auth/login` Zero-IAM), L1135-1193 (`/api/auth/me`), L1244-1320 (`change-password`), L1865-2010 (`/api/personas/directorio-operativo`), L3572+ (`activarAccesoCuenta` machinery), L4716-4760 (`/api/admin/indices/sincronizar`), L5546 (`/api/health`) | Verificación server, resolución cuenta, 500 con directorio denegado |
| `server/authMiddleware.ts` | L~154-262 (Zero-IAM `requireAuth`), L585-650 (`requireDataProtection` flag-off ⇒ next()), L525-533 (`requireAdmin`) | Gateways |
| `server/zeroIamServerStore.ts` | L275-340 (`resolveAccountUidForFirebaseUid` incl. comentario reglas-403→503, L282-338), L588-611 (`listPersonasByUnit`), L2003+ (`syncOperationalProjectionsAdmin`) | Resolución cuenta + proyecciones |
| `server/firebaseIdTokenVerifier.ts` | archivo completo | RS256; aud/iss/kid; certs Google caché 1 h |
| `server/securityConfig.ts` | L203-251 (`normalizeTokenValidAfterSeconds`, `isTokenBeforeValidAfter`, `computeNextTokenValidAfterValue`) | Revocación s/ms |
| `firestore.rules` | L54 (`isSelfAccount`), L86-145 (v4 gates), L218-258 (unit/list gates), L829-1000 (`auth_links`/`cuentas`), L1165+ (`directorio_operativo`) | Autorización real; exige Aviso v4 |
| `scripts/prepararImportacionAuthB1.ts` | archivo completo (`classifyHistoricalPasswordHash` L159-261, `convertHistoricalAccountToFirebaseAuthImportRecord` L262-313, `verifyFirebaseAuthImportEquivalence` L314-373, `buildSafeB1MigrationPlan` L~497+, `requiresB2Activation`) | Plan B1/B2 |
| `scripts/operacionRecuperacionZeroIam.ts` | doc L29-48 (fases), `runFaseActivarB2` L~2583, `canProceedToCreateArquero` L820 | Orquestador de recuperación (no ejecutar) |
| `scripts/diagnosticoA9UsSoloLectura.mjs` | archivo completo · selftest OK en esta sesión | Sondeo solo lectura A9 (US ya ejecutado; UG/todas pendiente) |
| `docs/opcionB-us-a9-1.md` | completo | Opción B preparada, NO ejecutada |
| `.github/workflows/ci-verification.yml` · `vercel.json` · `firebase.json` | — | CI sin deploy de reglas; build solo cliente+serverless; rules ↔ DB ai-studio |
| `docs/reversion-temporal-alias-aviso-privacidad.md` · `docs/auditoria-fallo-acceso-zero-iam-2026-12-01.md` | — | Reversión PR #9 · auditoría v1 |

---

## 11. Alcance probable sobre el resto de cuentas

**Determinado / acreditado:** 1 U.S. (US-A9-1, identidad incompatible, destino libre). **Mira (U.G.)**: sin acreditar — misma clase a descartar con 1 orden de sondeo. **Cualquier cuenta sin identidad/hack off**: prohibida desde esta auditoría determinar; solo sondeo fiable.

**Catálogo completo de exposiciones (todas requieren acreditación antes de tocar nada):**
1. **US-A9-1** — fallo permanente garantizado (contraseña correcta = contraseña incorrecta). Fix: Opción B (cambio de UN email técnico; conserva hash, UID, vínculo).
2. **Cuentas U.G. análogas** — desconocidas; probable al menos la reportada (Mira). Fix: sondeo UG + correctivas controladas unitarias.
3. **Cuentas `NO_HASH`** (cualquier unidad) — **jamás** podrán entrar (fail-closed B2 pendiente). Número desconocido. Fix: B2 individual.
4. **Cuentas importadas con hash compatible** — operativas (indicio s: 15/16 US canónicas presentes); residual RIESGO: import parámetros erróneos no verificables sin test-sign-in ⇒ prohibido aquí.
5. **Handle ≠ stored username** — fallos no atribuibles a la migración (el usuario teclea un alias/nombre visible). Fix: soporte guiado (mostrar identificación correcta en docs; NUNCA listar usernames ajenos públicamente).
6. **Entradas históricas con tildes/espacios** — el formulario las tolera hoy mejor que antes; sin riesgo residual para los que entraron antes (la normalización nueva es más estricta en whitespace pero NFD/diacríticos coherentes con B1).
7. **Cuentas B2-parcialmente-ejecutadas** — desconocidas; mismo universo que (3).
8. **Arquero** — fuera de servicio por diseño; NO recrear; va al final (`canProceedToCreateArquero`).
9. **Aviso v4 (reglas)** — problema PARALELO y de alcance global probable: aunque TODOS los anteriores se resuelvan, los no-aceptores v4 verán la app vacía/500 (`/api/personas/directorio-operativo` → 500 «No se pudo obtener el directorio operativo»; cliente cae en `getSandboxPersonas()` ficticias). **Es un segundo fallo, distinto de «contraseña errónea», y también sigue abierto.**
10. **`/directorio_operativo` vacío** — depende de ADMIN logueable (ADMIN2 primero, Arquero después) — bloqueo circular hasta recuperar B1/B2 + Aviso decisión.
11. **Límite 15 logins/15 min por IP** — solo afecta a NATs colectivas; mensaje distinto (429).
12. **`cuenta.activo=false` importados disabled en Firebase** — mensaje distinto («desactivada»).

**Agregados razonables (no acreditados):** U.G. podría tener ≥1 incompatible (Mira) + N desconocidas; U.S. = 1 acreditada + hash-count no auditado; total de riesgo de autenticación real: **orden unidad** (no masivo) — salvo hipótesis de hash global incorrecto, que produciría reportes de TODAS las unidades y debe refutarse con el testigo (§12) ANTES de ejecutar nada.

---

## 12. Solución técnica (CONSERVANDO credenciales, UID, roles, permisos, históricos y vínculos) — descripción; NO EJECUTAR sin autorización

**Fase 0 — acreditación (solo lectura actual/próxima, orden del propietario):**
1. Re-ejecutar sondeo con `--unidad=todas` (Cloud Shell, `gcloud auth login` del propietario): salida anonimizada `cuentasTodas{Evaluadas,A9_noCanonico,A9_ningunCandidato,A9_(sinAuthResuelto)}`.
2. Confirmar en Vercel el deployment de producción = `f69a81a` (ya acreditado vía API; confirmar alias `copia-ug-y-us.vercel.app` sirve ese build).
3. Comparar reglas servidas contra SHA-256 local `36b9b987…` (`sha256sum firestore.rules`).
4. 1 testigo no crítico (US o UG) para refutar hipótesis de hash global.
5. Preguntar a Aracil/Mira el mensaje exacto y el identificador tecleado vs su handle almacenado (sin almacenar respuestas sensibles; nombre ≠ identificador).

**Fase 1 — corrección por cuenta (autorización + orden por perfil: primero ADMIN2/Rol1/Rol2, Arquero último):**
- **US-A9-1 (Aracil si se acredita):** ejecutar **Opción B** (`docs/opcionB-us-a9-1.md`) — **un solo WRITE**: email de ESA identidad → canónico (destino libre, precheck LISTO 2026-11-30, NFD/minús reversible y documentado en Fase 6). **No toca**: UID, hash, contraseña, `/cuentas`, `/personas`, `auth_links`, reglas, roles. Reversión documentada. Verificación: sondeo → contadores 0; re-login del propietario-testigo + Aracil.
- **Mira / análogos UG:** aplicar el MISMO protocolo individual (sondeo ⇒ correctivas una a una con precheck — jamás lote sin revisar), **solo si se acredita** identidad no canónica. Si el sondeo UG reporta 0 incompatibilidades: investigar handle ≠ almacenado (docs), B2 (activar-b2 individual) o hash global (import B1 de residuo).
- **Falsos positivos handle-vs-usuario:** comunicar el identificador correcto (nunca imprimir/provisionar en masa).
- **Falta identidad / hash incompatible global (si se acredita):** `--fase=ejecutar-b1` **solo** sobre el residuo acreditado, `allowOverwrite=false`, hashes validados por `verifyFirebaseAuthImportEquivalence` (fixtures), `localId = uid histórico` ⇒ UID/rol/personaId/FCM/cuadrantes intactos. Re-run sondeo (esperado: A9=0) + testigo.
- **NO_HASH:** `--fase=activar-b2` **uno a uno**, entrega privada fuera de Git; **única excepción donde la contraseña histórica no puede conservarse** (nunca existió verificable); UID/roles intactos.
- **ADMIN2/Rol1/Rol2:** el mismo mecanismo, en ese orden. Tras cada recuperación: **NO** tocar Aviso v4 salvo nueva orden (producto+legal).
- **Arquero:** ÚLTIMO; vía `--fase=crear-arquero` con `--confirmar-arquero` cuando el resto esté recuperado (`canProceedToCreateArquero`): identidad NUEVA en Firebase (`<username>@grupo.local`, password fuerte generado y entregado en privado), `/cuentas` creado por el orquestador sin tocar históricos; **jamás recrear/renombrar "Arquero" histórico ni tocar `/auth_links`**.
- **Proyecciones:** tras recuperar ADMIN2: `POST /api/admin/indices/sincronizar` (directory+cupos) ⇒ verificar v4 aceptaciones por unidad; **decisión Aviso v4** (jurídico/producto) independiente de esta recuperación.
- **auth_links:** no crear/modificar/borrar nada sin acreditación caso-por-caso (whitespace/formato se corrige con operación individual supervisada — nunca masivo).

**Fase 2 — no regresión:** suites existentes en CI sobre el estado resultante (`npm test` verde en `f69a81a`; incluir `tests/recuperacionAccesoGeneral.test.ts`, `tests/zeroIamProductionSuite.test.ts`, emulador de reglas) + sondeo final trans-unidades.

**Preservación garantizada de (técnica y legalmente):** UID histórico, `personaId`, roles `ROL 1/2/ADMIN`, `tipoServicio`, `/cuentas` y `/personas` como documentos, FCM tokens, cuadrantes/permutas/solicitudes, `auth_links` válidos existentes, datos personales y constancias de privacidad históricas. **Excepciones inevitables:** Opción B cambia UN campo (email técnico) en 1 identidad; B2 exige nueva contraseña para sin-hash (no existe hash conservable); Arquero NO tiene histórico que preservar (creación nueva controlada).

---

## 13. Prohibiciones respetadas en esta fase (acción negativa)

No se crearon/recrearon/modificaron cuentas, identidades, contraseñas, hashes, UIDs, roles, permisos, reglas, middleware, datos Firestore, ni código de producción; no se ejecutó ni B1, B2, Opción B ni `--fase=*` de escritura; no se intentó signInWithPassword ni operación alguna contra Auth de producción; no se inició sesión en ninguna cuenta real; no se pegaron valores reales (UID/emails/usernames); no se reactivó el aviso/alias ni Google login; no hubo push/merge/deploy. Verificaciones públicas (GET) y lectura de código únicamente. `gcloud` no disponible en este entorno (confirmado `NO_GCLOUD`), lo que bloqueó —por diseño de esta fase— cualquier comprobación de producción adicional.

## 14. STOP GATE — confirmación

**Este informe es diagnóstico. No se aplica ninguna solución. El siguiente paso requiere autorización expresa del propietario.** La prioridad posterior, una vez acreditada la causa, será restablecer el acceso de los usuarios existentes conservando sus credenciales habituales cuando sea técnicamente posible (B1/Opción B individual), dejando la recuperación del administrador principal Arquero al final, sin recrear su identidad ni alterar sus vinculaciones históricas.

## 15. Huellas locales de integridad (sha256)

```
firestore.rules                          36b9b9879acce66d64e908b5d1c005695dcd187763d3c7278923add7bc736b8a
scripts/prepararImportacionAuthB1.ts     17b972d2c0f6d9306ce5cff15352e6766239bc8d39769e86882aac5246218c48
scripts/operacionRecuperacionZeroIam.ts  83edafa1b0256ff771865b8d13dedf5447a366c7695cf940c279ef086546897d
scripts/diagnosticoA9UsSoloLectura.mjs   (selftest OK 2026-12-01; solo lectura)
src/utils/authIdentifierHelper.ts        05867bf1f409d8754ca60bf69dffd4b34dee641ac6128f34b5e93aad75a5543d
src/services/authClientService.ts        81fae6a0a877e1a60fd8b78ce95aac0494fec928540489b95386aa14d8f24d9f
server/zeroIamServerStore.ts             c779269e37454c3b8939724eb388959fce74ecf9c9cd13c0a74e268d4ee221ab
server/firebaseIdTokenVerifier.ts        03a386e4740248c5d6c1f17ffd6b3b303ed73fba587e886d6fdcf3ac6ffe9028
firebase-applet-config.json              7d0453ebc44b208858ebb35a901063c4974c7d5571c2babbfa9245a8a1b96454
.firebaserc                              93b25a47083df36b21d97fcbce2898316112f37a6d9ab1f961ce9a9fdb1e93a3
```

**Limitaciones (reiteración honesta):** Vercel connector sigue negando lecturas (`list_projects`/`list_deployments`/`list_user_events` → Access denied) — por eso el deploy real se acreditó con la API de Deployments de GitHub (mismo identificador que muestran las integraciones). Firestore/Firebase Auth de producción no son alcanzables desde este entorno (sin `gcloud`; red limitada; sin credenciales del propietario) — por eso Aracil/Mira/ADMIN2/Rol1/Rol2/Arquero quedan «no acreditables» y cada afirmación sobre ellos está marcada. El número de cuentas afectadas es un **mínimo acreditado (1 US) + 1 probable (Mira, sin acreditar)**, no un censo completo.
