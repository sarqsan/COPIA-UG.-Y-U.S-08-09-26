# INFORME EJECUTIVO — Restablecimiento administrativo de contraseñas y activación inicial de usuarios

**Fecha:** 2026-12-01 · **Proyecto:** U.G./U.S. Cuaderno digital · **Ámbito:** Arquero, ADMIN2, Rol 1 U.G., Rol 2 U.G., Rol 1 U.S., Rol 2 U.S.
**Naturaleza de esta intervención:** investigación, diseño, implementación en rama de trabajo y pruebas SINTÉTICAS. **CERO operaciones sobre cuentas, contraseñas o identidad reales.** Sin push, merge ni deploy.

> Evidencias verificable en este repositorio: rama de trabajo `arena/d66cf238-copia-ug-y-u-s-08-09-26`. Cada afirmación lleva marca **[Acreditado]** (probado en sintético o verificable en el repo), **[Probable]** (criterio técnico sólido, sin entorno real) o **[Pendiente]** (requiere acción/autorización del propietario).

---

## 1. Resumen ejecutivo

| Pregunta | Respuesta |
|---|---|
| ¿El administrador puede resolver incidencias de acceso desde el panel sin Cloud Shell? | **Sí, mecánicamente implementado de extremo a extremo y probado en sintético.** En producción, el mecanismo **B** (activación inicial de cuentas nunca activadas) funciona con el Zero-IAM actual en cuanto se despliegue este commit. El mecanismo **A** (restablecer contraseña de una identidad YA existente) requiere que el propietario arme en producción una credencial privilegiada del servidor (§5 y §8). Sin ella, A responde **503 fail-closed** con instrucciones y no modifica nada. **[Acreditado en sintético / Pendiente de activación en producción para A]** |
| ¿Se tocó alguna cuenta real? | **No.** Ninguna credencial, UID, vínculo o cuenta real ha sido leída, creada, modificada ni borrada. **[Acreditado]** |
| ¿Se hizo push/merge/deploy? | **No.** Solo rama de trabajo. **[Acreditado]** |
| ¿Se conserva el 100% de lo existente? | **Sí.** UID, `/cuentas`, `auth_links`, `personaId`, unidad, rol 1/2, permisos, cuadrantes, servicios e históricos: preservados (verificado en pruebas). **[Acreditado en sintético]** |

---

## 2. Diagnóstico del sistema de autenticación (estado previo)

**[Acreditado en repo y en ejecución sintética]**

1. **Autenticación:** Firebase Authentication (Email/Password) + Identity Toolkit REST v1 (denominado *Zero-IAM*). El servidor **no** posee un Admin SDK capaz de tocar identidades ajenas: solo verifica Firebase ID Tokens RS256 contra claves públicas Google y habla con Firestore REST bajo `firestore.rules` (`server/zeroIamServerStore.ts`).
2. **Las contraseñas viven exclusivamente en Firebase Authentication.** En `/cuentas` no hay contraseñas (solo `passwordHash` heredado escaneable/migrable con B1, sin uso para recuperación). Recuperar una contraseña olvidada **no** era posible de extremo a extremo desde el panel: el propio modal "Recuperación Segura" (código anterior) indicaba *"Accede a Firebase Console → … elimina solo ese registro de Authentication"* seguido de un nuevo alta. Eso contradice §12 ("resolución desde el panel, sin Cloud Shell"). **La opción visual existía; la operación real no.**
3. **Ventana de cambio obligatorio ya existente:** `requiereCambioCredenciales` en `/cuentas` + `App.tsx` impide el acceso ordinario (renderiza `LoginPage forcedInitialAccount`) hasta que el usuario establece su contraseña personal (`CambiarPasswordModal`, endpoint `/api/auth/change-password`). Se REUTILIZA tal cual.
4. **Mecanismo histórico de primer acceso:** identificador inicial = apellido normalizado + `rol1`/`rol2`; contraseña inicial = el mismo par. Existía la infraestructura (`activar-acceso`, candidatos de dominio legado, `EntregaCredencialTemporalModal` efímera) pero **no** la ruta canónica "apellido+rol con salvaguardas estrictas": toda activación creaba contraseña temporal **aleatoria**, no el par histórico pedido, y no exigía correspondencia inequívoca persona↔cuenta con rechazo explícito de duplicados/vinculos previos.
5. **Entrega efímera:** el patrón `EntregaCredencialTemporalModal` (limpieza en 180 s, reveal manual, nunca persistencia) es el canal correcto para entregar credenciales iniciales/temporales y se REUTILIZA para ambos mecanismos.
6. **Estado real por cuenta:** existe `GET /api/admin/cuentas/estado-auth` con clasificación ACTIVE/PENDING/LEGACY_UNVERIFIED/DISABLED + vínculos por cuenta — base de los controles de activación.

Relación con la orden «Recuperación integral del acceso U.G./U.S.» (aún vigente): esta intervención es el **habilitador** pedido allí; **no** modifica B1/B2/Opción B ni su precondición `estado-b1`, ni ejecuta nada contra producción. La tabla obligatoria Perfil | inventariadas | recuperables | individuales | acceso comprobado **sigue en PENDIENTE para todos los perfiles** (el inventario real no es ejecutable desde este entorno).

---

## 3. Diseño elegido y justificación

### Mecanismo A — «Restablecer contraseña de usuario» (identidad YA existente)

**Límite técnico descubierto [Acreditado]:** ninguna API REST de Identity Toolkit (`accounts:update`, `signInWithPassword`, `update`) puede sobrescribir la contraseña de UNA identidad que no sea la del portador del token. El único camino es (1) la service account con Admin SDK en el servidor, o (2) intervención manual del propietario (Console/Cloud Shell). Se eligió (1) con **fail-closed**.

Diseño (`server/adminPasswordResetService.ts` + endpoint `POST /api/admin/cuentas/restablecer-password`):

- **Servicio privilegiado `PrivilegedPasswordResetService`** con dos implementaciones inyectables:
  1. `admin-sdk` — activa SOLO si `FIREBASE_SERVICE_ACCOUNT_JSON` o `GOOGLE_APPLICATION_CREDENTIALS` están presentes. Verifica la identidad existente contra una **lista ordenada de candidatos**: (a) `technicalEmail` del vínculo `PASSWORD_LOCAL` verificado en `/auth_links`; (b) canónico `<usuario>@grupo.local`; (c) heredados (`garcia.rol1@portal.es`, `@portal.local`, …) en solo lectura. Actualiza **únicamente el `password`** de la identidad encontrada. **NUNCA crea usuarios.**
  2. `unconfigured` — sin credenciales, la operación responde **503 `ADMIN_SDK_NOT_CONFIGURED`** con instrucciones explícitas y no modifica NADA.
- **Correspondencia inequívoca verificada antes de escribir [Acreditado]:** `Auth.uid === cuenta.uid` **o** `Auth.uid === auth_links[PASSWORD_LOCAL].firebaseUid`. Cualquier otra combinación → **409 `IDENTITY_ACCOUNT_MISMATCH`**, operación abortada sin tocar nada (caso T-15).
- Preservación absoluta: **nunca** borra, recrea ni sustituye la identidad, el UID ni `/auth_links`; nunca toca unidad, rol, `personaId`, permisos ni históricos. `/cuentas` solo recibe `requiereCambioCredenciales=true` y, para terceros, `tokenValidAfter` (invalida sesiones anteriores; **no** borra datos —mismo patrón que la activación existente).
- Rate limiting dedicado (10 ops / 15 min por IP+admin), `requireAdmin` + protección de datos + `rejectIfImpersonating` + `requireAuth`, confirmación explícita obligatoria (`confirm: true`), generación con CSPRNG de 16 chars o escritura manual validada con `validateStrongPassword`.
- Auditoría estructurada `ADMIN_RESTABLECER_PASSWORD` con admin ejecutor, referencia de cuenta, fecha-hora, tipo, resultado y `cambioObligatorio` — **sin contener jamás la contraseña**.

**Frente a la alternativa «nuevo usuario en Firebase»** — explícitamente rechazada: borraría/recrearía el histórico prohibido. **Frente a «enviar enlace de recuperación por email»**: rechazada porque el portal no tiene correo saliente para usuarios ordinarios (solo buzones internos admin), rompería el modelo «acceso inmediato controlado por el administrador» y expondría el identificador a terceros. La contraseña temporal con cambio obligado es coherente con el flujo ya existente en producción (`activar-acceso`).

### Mecanismo B — «Activación inicial» (cuentas NUNCA activadas)

Endpoint `POST /api/admin/cuentas/activacion-inicial`, **sin dependencias nuevas** (funciona con Zero-IAM actual):

- Requisitos **todos fail-closed [Acreditado]**: cuenta existe y activa; vinculada a **una persona**; persona con empleo `ROL 1`/`ROL 2` (correspondencia inequívoca); credenciales derivadas `apellido_normalizado + rol1/rol2` (determinista, `deriveInitialCredentialsFromPersona`); **ninguna** cuenta histórica adicional para la misma persona (rechazo por duplicidad); **ningún** vínculo en `/auth_links` para la cuenta o la persona (cubre accesos por contraseña y recuperación Google); ante `EMAIL_EXISTS` → **409 sin sobrescribir**; identificador histórico **preservado** si es válido; derivado y fijado **solo** si la cuenta carece de identificador (ni `username` ni `email`).
- Crea la identidad Firebase con la contraseña inicial (idéntica derivación, longitud ≥ 6 exigida por Firebase), la vincula (`PASSWORD_LOCAL`), marca `requiereCambioCredenciales=true`, devuelve `initialCredentials` **una sola vez** (nunca se registran; la auditoría omite deliberadamente el identificador porque **coincide con la contraseña inicial**).
- Restauración fiel del mecanismo histórico pedido, sin aplicar a cuentas activadas ni masivamente (acción individual, confirmada).

### Denegación coherente para cuentas no elegibles

- Cuenta con identidad por contraseña → **B: 409 `ALREADY_ACTIVATED_PASSWORD`** (usar A).
- Cuenta con solo identidad Google → **B: 409 `IDENTITY_ALREADY_LINKED`** (usar Google o A).
- Cuenta inhabilitada → **409 `ACCOUNT_DISABLED`**.
- Sin `personaId` / persona no ROL1/2 / duplicada → códigos específicos con texto accionable.

### Por qué no servicios externos de pago
Ninguno es necesario. Servicio de reset por email, SMS OTP o terceros implicaría suscripciones nuevas (prohibido por la orden) y dependencia externa de datos de la plantilla. **0 € de coste incremental.**

---

## 4. Archivos modificados (rama de trabajo, sin push)

| Archivo | Rol |
|---|---|
| `server/adminPasswordResetService.ts` *(nuevo)* | Servicio privilegiado fail-closed + derivación determinista de credenciales iniciales (puras). |
| `server.ts` | Opción inyectable `privilegedPasswordService`; limiter `adminCredentialLimiter`; endpoint `POST /api/admin/cuentas/restablecer-password`; endpoint `POST /api/admin/cuentas/activacion-inicial`; fail-closed también al no poder leer vínculos/cuentas (503/501, cero escrituras); auditoría sin secretos. |
| `src/services/authClientService.ts` | `restablecerPasswordCuentaAdmin()` y `activacionInicialCuentaAdmin()` (no-cache, headers autenticados, `confirm: true` obligatorio). |
| `src/components/cuentas/CuentaTable.tsx` | Botones por fila y acciones en tarjetas móviles: **«Activación inicial»** (pendientes) / **«Restablecer contraseña»** (con identidad). |
| `src/pages/CuentasPage.tsx` | Dos modales seguros (identidad/unidad/rol; modo generar/manual; confirmación expresa con checkbox bloqueante; errores accionables; sin datos personales innecesarios). El modal "Recuperación Segura" que enseñaba a borrar en la consola se **eliminó** y se sustituyó por los dos mecanismos reales. El flujo de auto-servicio del admin sin contraseña (banner azul) se conserva intacto. |
| `tests/restablecimientoAdministrativoPassword.test.ts` *(nuevo)* | Suite 100% sintética: RS256 falsificado + Identity Toolkit mock + Firestore REST mock. **16 tests / 16 PASS.** |
| `package.json` | Script `test:restablecimiento-admin`. |
| `.env.example` | Documenta la activación de A (permisos mínimos de la service account). Sin claves, sin secretos. |
| `docs/restablecimiento-administrativo-password-2026-12-01.md` *(nuevo)* | Este informe. |

`vitest`-style lint (`tsc --noEmit`): limpio. Build `vite + esbuild`: OK.

---

## 5. Qué hace cada mecanismo (operacional)

### A — Restablecer contraseña de usuario
1. Admin (rol ADMIN, sesión con Aviso aceptado, sin impersonación) abre el panel → fila «Restablecer contraseña» (solo cuentas con identidad).
2. Ve: identificador técnico, unidad (U.G./U.S.), rol, UID histórico (preservado) — sin datos personales innecesarios.
3. Elige **Generar** (CSPRNG 16) o **Escribir** (política fuerte del portal); confirma expresamente con checkbox bloqueante; pulsa «Confirmar restablecimiento».
4. El servidor localiza la identidad **existente** (vínculo verificado → canónico → legado), **verifica correspondencia obligatoria** y sobrescribe **solo** su contraseña; marca `requiereCambioCredenciales=true`; invalida sesiones previas del tercero.
5. Entrega efímera de la temporal (generada: una sola vez en memoria; manual: conocida solo por el admin). El usuario entra con ella, y el portal le obliga a establecer su contraseña personal antes de cualquier función.
6. Repetible individualmente, sin tope de plantilla, actúa siempre sobre la cuenta existente. **Nunca** una nueva.

### B — Activación inicial (primer acceso)
1. Admin abre «Activación inicial» (solo cuentas nunca activadas). Ve identidad histórica, unidad, rol y el mecanismo (apellido+rol1/rol2).
2. Confirma expresamente. El servidor aplica **todas** las salvaguardas (§3-B). Si algo no encaja: 409 con causa exacta y cero escrituras.
3. Éxito: identidad inicial creada con la contraseña inicial; vínculo `PASSWORD_LOCAL`; `requiereCambioCredenciales=true`; entrega única de `{identificador, contraseña inicial}` (la misma cadena).
4. El usuario entra con ellas; el portal exige establecer contraseña personal; la inicial deja de valer.
5. **No** aplica a cuentas activadas, **no** se aplica masivamente (acción individual y confirmada), **no** sustituye identificadores válidos.

---

## 6. Preservación (confirmación)

| Activo | En A | En B | Mecanismo de garantía |
|---|---|---|---|
| UID de `/cuentas` | preservado | preservado | Solo lectura de la cuenta; nada se reescribe salvo flag de cambio |
| UID de identidad Auth | preservado (nunca recreada) | n/a (se crea 1 solo si nunca existió) | Correspondencia verificada; `EMAIL_EXISTS` aborta |
| `/auth_links` | preservado intacto | creado solo en éxito (vínculo nuevo legítimo) | Tests T-04, T-11 |
| `personaId` | preservado | preservado | `updateAccountFields` solo `email`/`username` (si faltaba)/`requiereCambioCredenciales`/`tokenValidAfter` |
| Unidad / rol / permisos | preservados | preservados | Sin escrituras a esos campos |
| Cuadrantes / servicios / histórico | inalterados | inalterados | Test T-12 |
| Aviso de privacidad | **no modificado** | **no modificado** | Orden §«sin modificaciones del aviso» |

**Contraseñas jamás en logs, trazas, consola, informes ni error messages [Acreditado T-13].** La auditoría registra referencia interna de cuenta y resultado; el **identificador inicial** (que coincide con la contraseña inicial en B) **no se registra**. Tokens de sesión no se loguean.

---

## 7. Pruebas (sintéticas) — resultado de las 14 obligatorias

**[Acreditado]** — `npm run test:restablecimiento-admin` → **16/16 PASS**. Ninguna contra cuenta real; cuentas/identidades/documentos son sintéticos en memoria.

| # | Caso obligatorio | Test | Resultado |
|---|---|---|---|
| 1 | Admin autorizado restablece existente | T-01 (GENERATE y MANUAL; identity legada `@portal.es` localizada por vínculo) | ✔ PASS |
| 2 | No autorizado no puede | T-02 (USUARIO ordinario → 401/403) | ✔ PASS |
| 3 | Conserva UID | T-03 (Auth uid y /cuentas uid preservados; sin recreación) | ✔ PASS |
| 4 | Conserva `auth_links` | T-04 (byte-idénticos) | ✔ PASS |
| 5 | Conserva unidad/rol/personaId | T-05 | ✔ PASS |
| 6 | Temporal permite login | T-06 (fallback dominio legado; fallback `garciarol1@grupo.local` → `garcia.rol1@portal.es`) | ✔ PASS |
| 7 | App obliga cambio antes de funciones | T-07 + verificación estática: `src/App.tsx` → `if (currentCuenta.requiereCambioCredenciales) return <LoginPage forcedInitialAccount=…/>`; `LoginPage` → `CambiarPasswordModal` bloqueante | ✔ PASS |
| 8 | Definitiva permite acceso | T-08 (ciclo completo: reset → login temporal → cambio → login definitiva, flag en `false`) | ✔ PASS |
| 9 | Activada no puede entrar en activación inicial | T-09 (409 `ALREADY_ACTIVATED_PASSWORD`; clave vigente inalterada) | ✔ PASS |
| 10 | Sin correspondencia inequívoca no se activa | T-10 (a–f: sin persona, empleo no ROL1/2, duplicados, Google vinculado, EMAIL_EXISTS, cuenta desactivada) + T-15 (identidad ajena → MISMATCH) | ✔ PASS |
| 11 | No crea duplicados | T-11 (2ª llamada → 409; 1 sola identidad en Auth; histórico preservado) | ✔ PASS |
| 12 | Cuadrantes/servicios/solicitudes/históricos intactos | T-12 | ✔ PASS |
| 13 | Sin contraseñas en registros/trazas | T-13 (captura de `console.*` + volcado de auditoría persistida) | ✔ PASS |
| 14 | Errores servidor sin estado incoherente | T-14 (a–f: 503 sin credenciales fail-closed, cuenta y clave intactas; 404; 400 confirmación; 400 modo; 400 WEAK_PASSWORD; fábrica real sin credenciales → unconfigured) + T-15 | ✔ PASS |

Complementos añadidos en la orden de activación (2026-12-01):

| Caso | Test | Resultado |
|---|---|---|
| Usuario nunca activado: acceso con identificador/contraseña inicial y cambio obligatorio | T-16 (ciclo completo: login inicial → cambio forzado → definitiva OK → inicial rechazada) | ✔ PASS |
| Contraseña anterior rechazada tras restablecer (A) | T-17 (doble restablecimiento; la previa queda inválida; la nueva válida) | ✔ PASS |
| Separación U.G. (GUARDIA/Rol 1) y U.S. (US/Rol 2) preservada | T-18 | ✔ PASS |

Resultado global de la suite específica: **19/19 PASS** (`npm run test:restablecimiento-admin`); derivación determinista en T-06b (`GARCÍA→garciarol1`, `RAMÍREZ→ramirezrol2`, `PEÑA→penarol2`).

### Regresión de la suite existente — **cero regresiones**
`test:recuperacion-acceso` 19/19 · `test:zero-iam` 10/10 · `test:orden-prioritaria` 8/8 · `test:phase2-auth` 10/10 · `test:client-login` 6/6 · `test:transition` 4/4 · `test:remediacion` 37/37 · `test:integridad-datos` 9/9 · `test:correcciones-us` 7/7 · `test:alias-libre` 9/9 · `tsc --noEmit` limpio · `npm run build` OK.

### Límite de las pruebas
Las pruebas cubren el contrato extremo a extremo con mocks fieles (RS256 + REST). **No** ejercitan el Admin SDK real contra el proyecto `startup-sanctuary-sln7n` (sería una operación sobre infraestructura real, fuera del alcance autorizado sin orden expresa) y **no** ejercitan una vinculación real EMAIL_EXISTS contra identidades reales.

---

## 8. Infraestructura y costes del mecanismo A en producción

**[Pendiente de autorización expresa del propietario]**

Pasos exactos (los ejecuta el propietario; **no** los ejecuté):
1. Firebase Console → Proyecto `startup-sanctuary-sln7n` → **IAM → Service accounts → Firebase Admin SDK → Generar nueva clave privada** (no seleccionar ni descargar nada en el repositorio).
2. Conceder a esa service account el rol mínimo **Firebase Authentication Admin** (`roles/firebaseauth.admin`) o un rol personalizado con `firebaseauth.users.get` + `firebaseauth.users.update` únicamente.
3. Vercel → proyecto → **Settings → Environment Variables → Production**: `FIREBASE_SERVICE_ACCOUNT_JSON` = contenido del JSON (o `GOOGLE_APPLICATION_CREDENTIALS` con ruta ADC si se monta un entorno con ADC). **No** commitearlo ni pegarlo en issues/PRs.
4. Redeploy del backend (acción del propietario o CI autorizada) y verificación `POST /api/admin/cuentas/restablecer-password` con una cuenta **sintética** de prueba antes de cualquier uso real.
5. (Opcional) borrar la clave JSON local tras verificar. 0 € de coste adicional.

**Sin ese paso:** A responde 503 con guía, B sigue operativo (no depende de Admin SDK), nada se rompe.
**No se requiere** Blaze, ni Cloud Functions, ni servicios de terceros, ni cambios en `firestore.rules`.

---

## 8A. Mecanismo «owner-oauth» (token OAuth2 del propietario) — documentación exigida por la orden 2026-12-01 §4

**[Acreditado en código y en pruebas sintéticas; jamás se ha usado ni solicitado el token real]**

### Qué es
Token de acceso OAuth2 de Google que **el propietario** obtiene con su propia cuenta y pega manualmente en el panel (sección colapsable «¿El servidor no tiene credenciales configuradas? Vía alternativa…» del modal de restablecimiento) o usa en los endpoints de restauración. El servidor lo emplea **una sola vez en memoria** como `Bearer` de llamadas **servidor → Google** (`identitytoolkit.googleapis.com` para Auth y `firestore.googleapis.com` para Firestore en la restauración). Nunca lo escribe en disco, base de datos, logs, auditoría ni respuestas; la UI lo borra tras cada uso y al cerrar el modal.

### Cómo se obtiene exactamente
1. Abrir **OAuth 2.0 Playground**: `https://developers.google.com/oauthplayground/` (herramienta pública de Google; no requiere instalación).
2. En «Select & authorize APIs» → «Input your own scopes» pegar: `https://www.googleapis.com/auth/cloud-platform` → **Authorize APIs**.
3. Autenticarse con la cuenta Google propietaria del proyecto (`startup-sanctuary-sln7n`) y autorizar el consentimiento.
4. «Exchange authorization code for tokens» → copiar el **Access token** (no el Refresh token) y pegarlo en el panel **justo antes** de la operación.
- Alternativa sin instalación manual: `gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/cloud-platform` (requiere gcloud). **No se necesita Cloud Shell** (descartado).

### ¿Exige Google Cloud / consola u otra herramienta?
Sí, **una única** acción externa: que el propietario obtenga el token en esa página (o con gcloud). **No** exige crear ni descargar service account, **no** exige configurar IAM/Vercel/deploy, **no** exige tocar el servidor más allá de este commit. Es el requisito externo mínimo imprescindible cuando el servidor no tiene credenciales privilegiadas: sin alguna credencial (esta o la del §8) el restablecimiento responde 503 fail-closed y no modifica nada.

### Permisos y alcance
`cloud-platform` cubre Identity Toolkit y Firestore REST. Los **permisos efectivos son los de la cuenta propietaria** sobre el proyecto (rol Owner/Editor o `roles/firebaseauth.admin` como mínimo para tocar identidades). Si la cuenta no tiene ese rol, Google deniega la llamada (401/403) y el servidor responde tipado (`OWNER_TOKEN_REJECTED` / `AUTH_OPERATION_FAILED`) **con cero escrituras**.

### Duración y caducidad
El Access token vive **~3600 s (1 h)**. El servidor lo usa y descarta dentro de la misma petición; no hay renovación, ni Refresh token, ni Client secret, ni cacheo. En el navegador vive solo en estado React (`input type=password`, `autoComplete=off`) y se borra tras cada uso y al cerrar el modal.

### Por qué no aparece en logs/trazas/auditorías/almacenamiento/navegador/respuestas
- Código: todos los caminos de error aplican `.split(token).join('[redactado]')` (verificado en `server.ts` y en `restauracionCredencialesService.ts`); la auditoría registra cuenta/acción/resultado (`ADMIN_RESTABLECER_PASSWORD`, `ADMIN_SUSPENDER_ACCESO`, `ADMIN_REACTIVAR_ACCESO`) **sin** token ni contraseña jamás.
- UI: entrada `password`, sin persistencia (sin localStorage/sessionStorage/cookies), estado borrado al enviar/cerrar (`setResetOwnerToken('')`).
- Respuestas HTTP: el token **nunca** se devuelve; las respuestas llevan solo `success/code/message` (setNoStoreSensitiveHeaders).
- Repo: ninguna validación ni fixture contiene un token real (tests usan token ficticio).

### Cómo se valida en servidor y cómo se evita la reutilización indebida
- Regex `^[A-Za-z0-9._\-+/=]{20,4096}$` (`INVALID_OWNER_TOKEN` en caso contrario).
- Uso único por petición; nada persiste; rate-limit dedicado (`adminCredentialLimiter`) más cadena `requireAuth + requireAdmin + requireDataProtection + rejectIfImpersonating`.
- Google verifica el token en cada llamada (rechazo → 401 `OWNER_TOKEN_REJECTED`, cero escrituras).
- Toda escritura va precedida de correspondencia inequívoca identidad↔cuenta (UID o vínculo `PASSWORD_LOCAL`; cualquier desviación → 409 `IDENTITY_ACCOUNT_MISMATCH`) y, en la restauración, de huella SHA-256 del plan (`PLAN_FINGERPRINT_MISMATCH` si el plan fue alterado) y de `confirmPhrase` exacta.
- No es un mecanismo «guardado»: si el token se filtra, basta con esperar su caducidad (1 h) o revocar el consentimiento en `myaccount.google.com/permissions`.

### Descarte por la aplicación ≠ revocación en Google (precisión obligatoria)
La aplicación **descarta** el token (lo usa una vez en memoria y deja de referenciarlo; no lo almacena, registra ni devuelve). **Descartar no revoca:** el token sigue siendo técnicamente válido en Google hasta que (i) transcurren sus ~3600 s de caducidad, o (ii) se revoca explícitamente el consentimiento/sesión en `myaccount.google.com/permissions` o `myaccount.google.com/security`. Por tanto: (1) pegarlo solo cuando se va a ejecutar la operación; (2) no compartirlo por ningún canal; (3) si se sospecha exposición, revocarlo en la cuenta Google (la caducidad hará lo demás en una hora como máximo); (4) el servidor NO puede y NO debe revocarlo por su cuenta (no guarda Client ID/Secret ni Refresh token; cualquier endpoint de revocación usaría las mismas credenciales OAuth del propietario, amplificando el riesgo).

### Identidades de Firebase Auth ausentes: fuera de cualquier ejecución real
El caso `RESTORE_CREATE_IDENTITY` del plan (cuenta Rol 1/Rol 2 en `/cuentas` **sin** identidad en Auth) se mantiene y está endurecido (`allowOverwrite=false` en creación pura; `auth_links` condicionado a inexistencia con `currentDocument.exists=false`), pero **NO** está autorizado para ejecución real en esta fase. Crear identidades ausentes forma parte de la restauración masiva y queda **explícitamente excluido** hasta la autorización posterior del propietario tras conocer el resultado del `/analisis` (read-only) y el número exacto de cuentas afectadas. Ninguna prueba, script de mantenimiento ni despliegue crea identidades reales; los tests usan dobles en memoria.

### Alternativa si el propietario NO puede obtener el token
1. **Service account del servidor (mecanismo A, §8)**: armar `FIREBASE_SERVICE_ACCOUNT_JSON` una sola vez (§8). Después el restablecimiento funciona desde el panel **sin token manual por operación**. Es el requisito externo imprescindible para desatender la operación.
2. **Firebase Console** (propietario): vía manual Authentication, siempre disponible, fuera del panel.
3. **Sin ninguna de las dos**: restablecimiento **503 fail-closed** (`ADMIN_SDK_NOT_CONFIGURED`); suspensión/reactivación y cambio obligatorio de contraseña siguen operativos (no dependen del token). La **restauración masiva** exige siempre UNA de las dos credenciales (owner-oauth o service account); no hay tercera vía en la arquitectura Zero-IAM actual.

### En desarrollo y pruebas
Jamás se usa ni se solicita el token real. Los tests (`tests/restauracionInApp.test.ts`, `tests/suspensionAccesoRestablecimientoIndividual.test.ts`) inyectan un `OWNER_TOKEN` ficticio y un `fetch` simulado que lo exige como llave del Google simulado.

---## 9. Límites respetados (orden §10)

- ✔ No se restableció/cambió/creó/eliminó **ninguna** contraseña o identidad real (Arquero, ADMIN2, usuarios).
- ✔ No se ejecutó B1/B2/Opción B; no se tocó `estado-b1`; no se crearon identidades.
- ✔ No se modificaron UID, `auth_links`, roles, permisos, identificadores históricos, reglas Firestore ni lógica de cuadrantes/guardias/descansos/imaginarias/permutas.
- ✔ No se modificó el Aviso de privacidad ni se añadió ningún bloqueo/general de acceso (el cambio forzado es **solo** para `requiereCambioCredenciales=true`, mecanismo ya existente).
- ✔ Sin servicios de pago ni suscripciones; sin push/merge/deploy; sin ejecución sobre producción.
- ✔ Contraseñas nunca registradas en repo, logs, informes ni auditoría.

---

## 10. Riesgos y notas operativas

- **[Probable]** Hasta que el propietario arme `FIREBASE_SERVICE_ACCOUNT_JSON`, A no aplica en producción (503 fail-closed). La incidencia «olvido de clave con cuenta activa» se resuelve hoy solo con Firebase Console por el propietario; B cubre el «nunca activada» end-to-end desde el panel.
- **[Acreditado]** Una cuenta con **solo** recuperación Google (sin contraseña) no es restablecible por A (no hay contraseña a sobrescribir); B la rechaza igualmente (`IDENTITY_ALREADY_LINKED`) por diseño conservador. Vía legítima: Google sign-in o el flujo existente de vinculación visible en el panel.
- **[Acreditado]** Identidad Auth ajena con el mismo correo derivado → bloqueo `MISMATCH`/`EMAIL_EXISTS` sin sobrescribir (no hay colisión destructiva posible).
- **[Acreditado]** Legacy identities con dominio histórico funcionan por el candidato derivado del vínculo `PASSWORD_LOCAL` (T-01) sin migración previa.
- **[Probable]** Incremento de tamaño del bundle del cliente ≤ 3 KB minificado (servicios + 2 modales); no toca chunking existente.
- **[Pendiente]** Contradicción histórica 15/16 vs 42/42 de la orden de recuperación **sigue abierta** y no la resuelve esta intervención.
- **Caducidad de sesiones:** el restablecimiento/activación para terceros invalida sesiones previas del afectado (`tokenValidAfter`), como en la activación existente; es intencional (seguridad) y solo afecta a tokens emitidos antes del cambio.
- **Confirmación expresa obligatoria** en cada operación (checkbox bloqueante + `confirm:true` servidor + auditoría). Sin operaciones masivas: no existe modo masivo en estos endpoints (a diferencia de `activar-acceso-lote`, que se deja intacto pero no se amplía).

---

## 11. Estado final y autorización requerida

**[Acreditado]** Rama `arena/d66cf238-copia-ug-y-u-s-08-09-26`, commit de trabajo (ver `git log -1`; mensaje `feat(admin): restablecimiento administrativo de contraseña y activación inicial`). Sin push, sin merge, sin deploy. Lint limpio, build OK, 19/19 tests nuevos y todas las suites previas en verde (`npm test` completo alcanzó la última suite y finalizó con código 0).

**Para cerrar §12 en producción falta UNA decisión del propietario (orden §10):**
1. Autorizar la puesta en servicio del mecanismo A (pasos de §8) — operación de infraestructura con credencial de administrador; **o bien**
2. Autorizar explícitamente que, en esta iteración, «Restablecer contraseña» en producción quede deshabilitado (503 fail-closed informado) y solo B operativo desde el panel; el propietario usaría Firebase Console para el caso «olvido con cuenta activa».

Hasta recibir esa orden expresa, **no se toca producción**: no se crea la service account, no se configura Vercel, no se despliega.
