# AUDITORÍA INTEGRAL DE AUTENTICACIÓN, ADMINISTRACIÓN DE CUENTAS Y PERMUTAS U.G. — Informe consolidado

**Fecha de cierre del diagnóstico:** 2026-12-01 (UTC) · **Naturaleza:** DIAGNÓSTICO Y AUDITORÍA EXCLUSIVAMENTE · **Rama auditada:** `arena/d66cf238-…` (base `f69a81a`) · **Commit desplegado en producción (verificado vía API GitHub Deployments):** `8196861975` → `f69a81a`, 2026-12-01T13:25:46Z, `success`, alias público `copia-ug-y-us.vercel.app` (200).

**Ninguna acción contra producción ha sido ejecutada en esta auditoría**: sin sign-in de prueba, sin sondeos que requieran `gcloud` (ausente en el sandbox), sin ejecución de B1/B2, sin lectura de `/cuentas`, `auth_links` o `solicitudes_cambio` reales, sin modificación de datos. Toda afirmación lleva una etiqueta de fiabilidad:

- **[Acreditado]** = demostrado por artefactos del repo / API pública de GitHub/Vercel / comportamiento del código leído.
- **[Probable]** = patrón consistente con la evidencia, pendiente de confirmación por lectura o por el propietario.
- **[Pendiente — falta permiso/datos]** = no acreditable desde este sandbox; requiere orden/autorización o `gcloud`/acceso propietario.
- **[Hipótesis descartada]** = mecanismo leído y refutado por semántica del código.

**Secretos:** este informe no contiene ni contendrá contraseñas, hashes, correos personales ni claves. Las identidades técnicas se citan únicamente por su clase.

---

## 1. Resumen ejecutivo

| # | Problema reportado | Estado del diagnóstico |
|---|---|---|
| A | «Usuario o contraseña errónea» en **ambas unidades** | El mensaje es la familia (a) `INVALID_CREDENTIALS`: Firebase Auth rechaza la pareja **en el paso 1**, antes de servidor, `auth_links`, Aviso v4, MFA o límites. La causa por cuenta **no es acreditable** sin sondeo RO/`gcloud`; hay incoherencia A9 sin resolver (15/16 vs 42/42). Mira (U.G.) y el usuario U.S. renombrado: **pendiente**. Arquero/ADMIN2/Rol 1/Rol 2: **pendiente**. |
| B | Arquero no puede cambiar contraseñas «desde la app» | **Explicado por el diseño** [Acreditado]: la app solo ofrece (i) cambio **propio** (`/api/auth/change-password`, self-service estricto), (ii) activación/reemisión de credencial temporal Zero-IAM (solo si la cuenta **no** está ya ACTIVE; si está ACTIVE → `409 ALREADY_ACTIVATED_PASSWORD`), (iii) recuperación olvidada = **consola Firebase manual + reemisión** (fuera de la app), (iv) `provisionar-admin` (crea **nuevo** admin). **No existe ningún endpoint ni botón para "el admin cambia/restablece la contraseña de otro usuario con sesión válida".** Para Arquero además aplica el bloqueo circular (no hay identidad password y no puede entrar). |
| C | U.G. no pueden solicitar cambios (caso Delgado↔Ramos, 2026-12-09 ↔ 2026-12-19) | **Hallazgo nuevo acreditado:** al acceder como simulación admin «Ver como Delgado», los botones por-servicio/por-imaginaria «Solicitar Permuta» disparan el estado pero **el modal nunca se monta** (`!isImpersonating && …`) → no-op silencioso (§4.6). Adicionalmente, ninguna restricción heredada de U.S. se ha encontrado aplicada a U.G. Mecanismos que sí impiden la operación hoy: (1) el portal exige `currentPersona` + `cuadranteActivo`; si el directorio operativo proyectado no contiene al compañero (o la cuenta no resuelve `personaId`), no hay candidato ni botón operativo; (2) las reglas Firestore de `solicitudes_cambio` exigen Aviso v4 vigente (`isDpAcceptedForUid`) — el interruptor PR #9 **no** toca las reglas; (3) `crearSolicitudCambio` **traga** fallos de persistencia (`catch → console.warn`) y devuelve éxito igualmente; el usuario percibe «enviada» sin que exista en servidor; (4) el posible bloqueo *legítimo*: mismo empleo (`ROL 1`/`ROL 2`) y descansos contiguos (día libre antes y después) — **no verificable sin datos reales**. Segundo usuario U.G. afectado: **no identificable en las fuentes disponibles** (issues vacíos, docs sin menciones) — no se inventa. |

**Conclusión de alcance:** el defecto transversal más probable (afecta a A, C e indirectamente B) es la **capa Aviso v4 / reglas Firestore** combinada con el **directorio operativo Zero-IAM** (`/directorio_operativo`), no el motor de permutas ni el formulario de login.

---

## 2. BLOQUE A — Autenticación («Usuario o contraseña errónea»)

### 2.1 Entorno de producción y proyecto [Acreditado]

- Deploy de producción: `8196861975`, commit `f69a81a`, `success`, alias público 200, `/api/health` 200 (`{"status":"ok"}`), `/api/proteccion-datos/aviso` 200 (versión v4 visible pero **flag de bloqueo `BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO = false`** en `src/constants/featureFlags.ts` — mergeado en `f69a81a` vía PR #9).
- Proyecto Firebase: el que sirve la app desplegada (`startup-sanctuary-sln7n` según informes previos); **no** verificable directamente aquí (`gcloud` ausente).
- **Proveedor «contraseña» en Firebase Auth:** no verificable aquí; presumiblemente habilitado (los logins de otros usuarios sí funcionan para cuentas ACTIVE).
- CI (`.github/workflows`) no despliega reglas Firestore (verificado en auditoría v1).

### 2.2 Compatibilidad credenciales históricas ↔ mecanismo actual [Acreditado en diseño]

- Fase 2 (PR #6): identificador canónico único `<username_normalizado>@grupo.local` en cliente y servidor (`src/utils/authIdentifierHelper.ts`); login por `signInWithEmailAndPassword` en cliente (PR #2) y/o `loginViaServer` (`authClientService.ts`).
- PR #8: **B1** (importación controlada de hashes SHA256/PBKDF2 desde `/cuentas` a Firebase Auth) — **ejecutado exclusivamente por el propietario** según cuerpo de PR #8 y commit `d0cb7faabc`; herramienta `scripts/prepararImportacionAuthB1.ts`; guards duales SHA256/PBKDF2 y preservación de las 14 identidades existentes.
- **B2** (creación/activación de identidades **sin** hash histórico, cambio de contraseña): **no consta ejecutado**; orquestador `scripts/operacionRecuperacionZeroIam.ts --fase=activar-b2` exige `--confirmar-b2` y confirmación individual por cuenta. Cuentas históricas sin identidad previa en Auth ni B2 ejecutado ⇒ `INVALID_CREDENTIALS` garantizado **por diseño** (fail-closed).
- Importante: B1 **no** alinea correos; solo importa hashes. Por tanto la clase A9 (correo no canónico) sobrevive a B1.

### 2.3 Discrepancia A9 — el punto que impide cerrar el diagnóstico [Pendiente]

- `docs/opcionB-us-a9-1.md` (sondeo 2026-11-30, ref `418af07`): 16 identidades U.S. evaluadas → **15 canónicas + 1 no canónica** (`cuentasUsA9_noCanonico: 1`, destino libre), guion Opción B **no ejecutado**.
- Cuerpo PR #8 (2026-12-01): sondeo **multiunidad** (`ca77891237`, `scripts/diagnosticoA9UsSoloLectura.mjs --unidad=todas`) tras la ejecución B1 del propietario: **42/42 canónicas, 0 no canónicas, 0 sin candidato**.
- Ambas afirmaciones no pueden ser simultáneamente correctas para el mismo instante; no procede dar por buena ninguna sin re-ejecutar el sondeo RO (`--unidad=todas`, requiere `gcloud`, ausente). **Ninguna cuenta se da por confirmada.**
- `gh issue list --state all` → **vacío**: no hay incidencias registradas que nombren usuarios afectados.

### 2.4 Aracil (U.S.) [Probable / pendiente de acreditación]

1. Procesado determinista: `Aracil` → `aracil` → candidatos `aracil@grupo.local`, `aracil@portal.local`, `aracil@portal.es` (sin variante `rol1/rol2`).
2. Mismas 12 comprobaciones aplican; las que importan aquí: (a) identidad canónica en Auth (¿existe?), (b) si existe, ¿se importó hash en B1?, (c) `username` almacenado ≠ `aracil` (p. ej. `aracilrol1`), (d) Aviso v4 (irrelevante para este mensaje), (e) límite IP (mensaje distinto — descartable por semántica).
3. **No está acreditado** que Aracil sea la cuenta no canónica US-A9-1: el sondeo no imprime identidades; los reportes de U.S. son, hoy, de ese usuario. La ampliación previa (`docs/auditoria-fallo-acceso-ampliacion-2026-12-01.md` §3) concluye lo mismo. **No atribuir su caso a US-A9-1 sin sondeo.**
4. Si su `username` real es `aracilrol1` (sufijo `rol1` para ROL 1) y él teclea «Aracil», el generador **no inventa el sufijo** → candidato inexistente → `INVALID_CREDENTIALS`. Verificar el `username` almacenado en `/cuentas/{uid}` (RO, orden del propietario). **No cambiar IDs.**
5. Mecanismo actual: el login **no reconoce** `aracilrol1` como candidato para la entrada «Aracil»; reconoce exactamente lo almacenado.

### 2.5 Mira (U.G.) [Pendiente]

1. Procesado determinista: `Mira` → `mira` → candidatos `mira@grupo.local`, `mira@portal.local`, `mira@portal.es` (sin sufijo `rol`).
2. Alternativas abiertas: (a) identidad canónica inexistente (clase A9 en U.G. — **no acreditada**; el sondeo UG no se ha podido ejecutar aquí), (b) cuenta `NO_HASH` (requiere B2), (c) hash importado incompatible (reduce probabilidad: afectaría a todas), (d) `username` almacenado con sufijo u otro descriptor y el usuario teclea el nombre visible, (e) Aviso v4 (irrelevante para este mensaje).
3. **Mira y Aracil nunca se autentican en servidor si falla el paso 1**: nada de `/auth_links`, `tokenValidAfter`, MFA o proyecciones entra en juego para este mensaje.

### 2.6 El usuario U.S. cuyo identificador fue modificado siguiendo una recomendación anterior de Arena [Pendiente — no reconstruible]

Búsqueda exhaustiva en el repo (`grep -ri rename|renombr`), en `git log` (clon **shallow**, solo 3 commits), `gh search prs`, PRs #1–#9 y docs/:

- **No existe ningún commit de renombrado de identificador** ni registro en este repositorio.
- La única vía de modificación de `username` en la app es `CuentaModal.tsx` (campo «usuario» con `normalizeAccountUsername`) → `updateAccountFields` (`server/zeroIamServerStore.ts:574`) — cualquier cambio hecho por el propietario a través de la UI **no deja commit**.
- **No es posible recuperar desde los artefactos disponibles**: ID original, ID asignado, motivo, recomendación concreta, ni si se conservó UID/histórico/permisos (la vía `updateAccountFields` conserva UID y cuenta; solo escribe campos — pero qué se escribió, y si se hizo, **no consta**).
- Lo que sí puede afirmarse: si el `username` cambió, el login exige **exactamente** el nuevo identificador; el anterior deja de ser válido aunque la contraseña sea correcta. El UID, los vínculos `auth_links`, `personaId`, roles y cuadrantes **no** los altera esa vía. No revertir nada sin autorización del propietario.
- **No fue posible determinar si afectó a otros usuarios** con la información disponible. Necesita: declaración del propietario (a quién y cuándo se aplicó la recomendación) o lectura RO de `/cuentas` (historial de `username` no versionado; no auditado).

### 2.7 Arquero · ADMIN2 · Rol 1 y Rol 2 [Pendiente / por diseño]

| Perfil | Estado acreditado | Causa acreditada / probable |
|---|---|---|
| **Arquero (ADMIN)** | Sin identidad password por diseño (Google retirado de la app, PR #7). PR #8 añade `POST /api/admin/cuentas/provisionar-admin` para crear un **nuevo** admin (p. ej. Arquero) con contraseña temporal CSPRNG efímera y cambio obligatorio al primer acceso. **No consta ejecutado.** Hoy no puede entrar. | Arquero **no puede** cambiar contraseñas ni acceder: no hay cuenta de acceso ordinaria. Creación segura aún pendiente de orden expresa. |
| **ADMIN2 (ADMIN)** | Previsiblemente importada en B1 (14 identidades preservadas). Estado Auth/enlace/MFA: **desconocido aquí**. | Verificar con sondeo `--unidad=todas` y `estado-auth` (RO) una vez haya carril. |
| **Rol 1 U.G./U.S.** | Ídem; cuentas ordinarias, sin MFA admin. | B1/B2 según existiera identidad/hash. |
| **Rol 2** | Ídem. | Ídem. |

### 2.8 Estado real B1/B2 [Acreditado en parte]

- **B1**: ejecutado **solo** por el propietario (cuerpo PR #8 + commit `d0cb7faabc` + tooling `estado-b1`/`continuar-b1` idempotente en `dbfab75d9d`). No verificable aquí qué entró realmente; el propietario conserva el log de esa ejecución.
- **B2**: sin evidencia de ejecución. Sin B2, toda cuenta histórica sin identidad Auth previa sigue fallando con este mensaje.
- **A9**: contradicción abierta (§2.3). Hasta re-sondeo RO, **no se acredita** qué cuentas son canónicas.

### 2.9 Mensaje genérico oculta errores distintos [Acreditado]

- `LoginPage.tsx` (L~126-132): fallback «Usuario o contraseña errónea» para la familia INVALID_CREDENTIALS (Firebase `auth/invalid-credential|wrong-password|user-not-found`, etc.). Otros orígenes producen mensajes distintos: entorno/ proyecto (b), claves (c), límite de intentos IP (e), `auth/user-disabled`, sesión Google (409), 451 (DP), `PASSWORD_CHANGE_REQUIRED` (403), `RECENT_AUTH_REQUIRED` (401), `EMAIL_EXISTS` (409), `ALREADY_ACTIVATED_PASSWORD` (409), `EXTERNAL_PROVIDER_PASSWORD_MISMATCH` (409). «Incorrectos» ⇒ Firebase rechaza la pareja antes de servidor.

### 2.10 Límite de intentos / anti-enumeración [Acreditado en diseño]

- `loginViaServer` incluye contadores por IP/cuenta (L~466-496); homogeneiza el mensaje para no enumerar cuentas. No es la causa de los reportes (mensaje genérico = familia (a), no bloqueo), pero un IP saturado devolvería otro error, no «incorrectos».

### 2.11 Aracil vs Mira — comparación obligatoria

| Eje | Aracil (U.S.) | Mira (U.G.) |
|---|---|---|
| Candidatos generados | `aracil@grupo.local` (+fallbacks) | `mira@grupo.local` (+fallbacks) |
| ¿Se reconoce handle ≠ stored? | No: exige el exacto | No: exige el exacto |
| Causa dominante acreditada | Ninguna individual — paso 1 acreditado, etiología pendiente | Idéntica |
| Sondeo unitario disponible | `--unidad=us` (gcloud ausente) | `--unidad=ug` (gcloud ausente) |
| Relación con US-A9-1 | **No acreditar sin sondeo** | Analógica, en U.G., no acreditada |

### 2.12 Los 8 puntos por problema (Bloque A)

**(1) Causa raíz / hipótesis pendiente.** Raíz acreditada a nivel de paso: Firebase Auth rechaza la pareja en el paso 1 para los reportes en ambas unidades. Etiología por cuenta: **causa raíz concreta pendiente** (identidad no canónica A9 vs handle≠stored vs hash no importado/incompatible vs B2 pendiente). Hipótesis probable: combinación de A9 residual + B2 sin ejecutar + handle tecleado ≠ almacenado.

**(2) Evidencias.** PRs #2, #3, #6, #7, #8; `authClientService.ts` (`resolveTechnicalAuthIdentifier`, `mapFirebaseClientAuthError`, `loginViaServer`); `authIdentifierHelper.ts`; docs de auditoría v1/ampliación; cuerpo PR #8 vs `docs/opcionB-us-a9-1.md` (discrepancia §2.3); `firestore.rules` (`isDpAcceptedForUid` — no aplicable al paso 1); deploy `8196861975` success.

**(3) Perfiles afectados.** Reportados: **Aracil (U.S.)** y **Mira (U.G.)**; potencialmente ADMIN2/Rol 1/Rol 2 (no acreditados), y **Arquero** (sin identidad, por diseño). El usuario U.S. renombrado: **sin identificar** en fuentes; afecta exactamente a quien recibiera la recomendación.

**(4) Archivos/funciones responsables.** `src/pages/LoginPage.tsx` (mensaje fallback), `src/services/authClientService.ts` (candidatos, mapa de errores, loginViaServer), `src/utils/authIdentifierHelper.ts` (canónico), `src/components/cuentas/CuentaModal.tsx` (vía de edición de `username`), `server/zeroIamServerStore.ts:574` (`updateAccountFields`), `server.ts` (`/api/admin/cuentas/estado-auth` L3845, `activar-acceso[-lote]`, `vincular-firebase-auth`, `provisionar`, `provisionar-admin`), `scripts/operacionRecuperacionZeroIam.ts`, `scripts/prepararImportacionAuthB1.ts`, `scripts/diagnosticoA9UsSoloLectura.mjs`.

**(5) Alcance.** Ambas unidades; todos los perfiles con identidad password; posible alcance global si el hash importado fuera incompatible (descartable solo con testigo real: un login acreditado correcto).

**(6) Solución técnica propuesta (NO aplicada).** Secuencia bajo autorización y orden por perfil: (i) sondeo RO multiunidad (`gcloud`, propietario) → clasificar cada cuenta (canónica / no canónica / sin hash); (ii) para cada no canónica acreditada: protocolo Opción B individual (UN write de email técnico, reversible, `docs/opcionB-us-a9-1.md`); (iii) para cuentas sin identidad: B2 individual (`--confirmar-b2`, solo propietario, entrega privada); (iv) handle≠stored: instrucción al usuario del identificador exacto o corrección del `username` por el propietario vía UI (decisión suya); (v) verificar paso 1 con **un** testigo real por unidad (propietario); (vi) Arquero al final vía `provisionar-admin` (nunca recrear histórico).

**(7) Pruebas necesarias.** Sondeo RO; `estado-auth` por cuenta (RO); re-login del propietario-testigo; suite sintética `recuperacionAccesoGeneral` con emulador; verificación de que `signInWithEmailAndPassword` con la identidad canónica devuelve 200 para la cuenta testigo; comprobación de que ningún cambio se hace fuera del protocolo.

**(8) Riesgos.** Opción B toca un email técnico (reversible, documentada); B2 **redefine** credenciales (pérdida de acceso si se aplica a cuenta equivocada — por eso individual y con confirmación); reintentos masivos ⇒ bloqueo IP (riesgo de dejar a más gente fuera); ejecutar sondeos/correcciones sin acreditar ⇒ romper cuentas sanas; cualquier "arreglo masivo" está prohibido por la orden.

---

## 3. BLOQUE B — El administrador (Arquero) no puede cambiar contraseñas desde la app

### 3.1 Qué ofrece hoy la app (inventario exacto) [Acreditado]

1. **Cambio propio self-service** — `src/components/auth/CambiarPasswordModal.tsx` (botón «Cambiar contraseña» en `Header.tsx` y en el portal): solo sobre `currentCuenta`. Flujo: si hay `getAuthSessionToken()` → `changePasswordViaServer` → `POST /api/auth/change-password` (`server.ts:1244`): bloqueo de campos no autorizados, verificación de sesión externa (**409 `EXTERNAL_PROVIDER_PASSWORD_MISMATCH`** si la sesión es Google/externa), `passwordUpdatedInClient=true` → `RECENT_AUTH_REQUIRED` si sesión > 300 s; compatibilidad directa con `newPassword` (verificación de `currentPassword` por `signInWithEmailPasswordRest`). **Self-service estricto: `req.authUser!.uid`; no existe variante para «otro usuario».**
2. **Activación / reemisión de credencial (Zero-IAM)** — `CuentaTable.tsx` (botón «Activar acceso», visible solo si `passwordAuthStatus !== 'ACTIVE'`) → `CuentasPage.tsx` (`handleOpenActivationModal`, 4 modos: `GENERATE_TEMP`, `MANUAL_TEMP`, `ADMIN_SELF_PASSWORD` (solo sobre la propia cuenta ADMIN), `LINK_EXISTING_WITH_KNOWN_PASSWORD`) → `POST /api/admin/cuentas/activar-acceso` → `activateSingleAccountZeroIam` (`server.ts:3401`):
   - **Guard fatal para «resetear»**: si la cuenta **ya tiene vínculo `PASSWORD_LOCAL`**, todo modo excepto `LINK_EXISTING…`/`ADMIN_SELF…` devuelve **409 `ALREADY_ACTIVATED_PASSWORD`** con la guía «sigue el procedimiento seguro de recuperación».
   - **Procedimiento de recuperación para cuenta ACTIVE olvidada** (modal «Recuperación Segura» en `CuentasPage.tsx:983`): (1) consola Firebase → borrar **solo** la entrada del email técnico, (2) volver a la app → «Reactivar con Nueva Contraseña Temporal» → `GENERATE_TEMP`. Es decir: **el "reseteo" exige salir de la app y tocar la consola**; no hay botón «restablecer contraseña de este usuario» en la UI.
   - `LINK_EXISTING_WITH_KNOWN_PASSWORD` exige **conocer la contraseña actual** del usuario (verificación real por REST) — inútil para «olvidé mi contraseña».
   - Colisión `EMAIL_EXISTS` ⇒ 409 con guía (opción (1) vincular con existente, opción (2) consola). Nunca borra ni sobrescribe.
3. **`provisionar-admin`** (`server.ts:4565`, PR #8, commit `d0affd5cd7`): crea un **nuevo** admin (p. ej. Arquero) con contraseña temporal CSPRNG efímera, cambio obligatorio y sin tocar históricos. **No es un cambio/reseteo de contraseña de usuario existente.**
4. **«Recuperar»** en `CuentaTable.tsx` para cuentas ACTIVE: abre el modal-guía del punto 2 — no cambia nada por sí mismo.
5. **«Editar»** (`CuentaModal.tsx`): metadatos y `username` (con `normalizeAccountUsername`); en modo Zero-IAM el cambio de username **no** está soportado (`USERNAME_CHANGE_NOT_SUPPORTED_IN_ZERO_IAM` en `/api/auth/change-password`).

### 3.2 Por qué Arquero está fuera [Acreditado]

- **No tiene identidad**: el login ordinario exige Auth; su sesión es imposible. El cambio propio (1) está fuera de alcance para quien no entra.
- **El cambio para terceros no existe** como función: datos del punto 3.1 (2)–(4): solo activación de cuentas no activas o guía de consola.
- **Interruptor de cambio obligatorio**: `/api/auth/change-password` con `requiereCambioCredenciales` **bloquea todas las rutas** salvo la allowlist (`authMiddleware.ts` `ALLOWED_PATHS_BEFORE_PASSWORD_CHANGE` + `ALLOWED_ADMIN_RECOVERY_PATHS_BEFORE_PASSWORD_CHANGE` = `activar-acceso` y `estado-auth`). Aun entrando, un ADMIN con flag pendiente solo podría activar accesos, no usar el resto del panel hasta cambiar.
- **ADMIN1 vs ADMIN2**: no hay diferencia de permisos en servidor (`requireAdmin` = `rol === 'ADMIN'`, sin distinción de persona). Las diferencias prácticas: ADMIN1 = sesión Google histórica (409 al cambiar por ruta ordinaria; activación `ADMIN_SELF_PASSWORD` disponible), ADMIN2 = ruta Zero-IAM ordinaria. No es un problema de «permisos del panel», sino de **ausencia de endpoint de reseteo para terceros** y de **Arquero sin identidad**.
- **MFA admin**: si ADMIN2/Arquero tuvieran MFA perdido, no hay self-service (Firebase REST sin Admin SDK) — mencionar como riesgo asociado, no como causa de «no puedo cambiar contraseñas».

### 3.3 Determinación de la naturaleza del fallo [Acreditado]

- **Código/diseño** (ausencia de endpoint «admin restablece contraseña de un usuario con sesión válida» y guard `ALREADY_ACTIVATED_PASSWORD`), **no** de permisos del panel ni de configuración Firebase ni de Zero-IAM «que falle»: Zero-IAM funciona como se especificó; lo que no existe es la función. Si Arquero además «no puede entrar», es el bloqueo por inexistencia de identidad (Bloque A).
- Combinación: **(diseño deliberado fail-closed) + (Arquero sin provisión) + (flujos de recuperación dependientes de consola)**.

### 3.4 Los 8 puntos por problema (Bloque B)

**(1) Causa raíz.** Acreditada: no existe en la app ninguna operación «admin → contraseña de OTRO usuario (cuenta ya ACTIVA)»; el único reseteo posible desde la UI es sobre cuentas **no activas** o con identidad **por vincular y contraseña conocida**, o el procedimiento con consola Firebase + reemisión. Para Arquero: ausencia de identidad ordinaria → cualquier cambio está fuera de su alcance. No es (hasta donde alcanza esta auditoría) un bug de autorización ni de Firebase.

**(2) Evidencias.** `CambiarPasswordModal.tsx` (self-only), `cuentasService.ts:513` (`actualizarCredencialesUsuario`), `authClientService.ts` (`changePasswordViaServer`, 409), `server.ts:1244`, `server.ts:3401` (`activateSingleAccountZeroIam`, guard `ALREADY_ACTIVATED_PASSWORD`), `CuentasPage.tsx:983` (guía con consola), `CuentasPage.tsx:779-950` (modos existentes), `CuentaTable.tsx` (botones disponibles), `server.ts:4565` (`provisionar-admin`), `authMiddleware.ts` (allowlist pre-cambio), PRs #6–#8.

**(3) Perfiles afectados.** Arquero (TOTAL, por diseño), ADMIN1 (Google: solo activación ordinaria propia), ADMIN2 (puede activar cuentas no activas; no puede resetear una ACTIVE olvidada sin consola), todos los Rol 1/2 (ídem), y cualquier ADMIN futuro: mismo techo funcional.

**(4) Archivos/funciones responsables.** `src/components/auth/CambiarPasswordModal.tsx`; `src/services/cuentasService.ts:actualizarCredencialesUsuario`; `src/services/authClientService.ts:changePasswordViaServer`; `src/pages/CuentasPage.tsx:handleSubmitSingleActivation / handleOpenActivationModal / recoveryHelpTarget`; `src/components/cuentas/CuentaTable.tsx`; `server.ts` (`/api/auth/change-password`, `activateSingleAccountZeroIam`, `/api/admin/cuentas/*`); `server/authMiddleware.ts` (`requireAdmin`, allowlist).

**(5) Alcance.** Todas las cuentas ACTIVE con contraseña olvidada; todos los admins; toda la U.G. y U.S. Depende funcionalmente de acceso a la consola Firebase (fuera de la app).

**(6) Solución técnica propuesta (NO aplicada, requiere orden expresa).** Añadir un endpoint servidor **`POST /api/admin/cuentas/restablecer-password`** con `requireAdmin` + `requireDataProtection` + `rejectIfImpersonating`, que para `cuentaUid` con vínculo `PASSWORD_LOCAL`: (i) verifica capacidad real del Admin API REST disponible en Spark (si no es posible sin Admin SDK, la alternativa honesta es: generar contraseña temporal alta-entropía, **sobrescribir** las credenciales de esa identidad vía REST `accounts:update` con idToken **del propio admin** — no permitido; o bien documentar como procedimiento oficial «consola + reemisión»); o (ii) aceptar explícitamente el coste de un **Admin SDK** solo para esta función (contradice Spark 0 € — decisión de producto); o (iii) usar la vía existente: consola para invalidar la identidad + `activar-acceso` con `GENERATE_TEMP` — automatizando el checklist en la guía actual sin cambiar datos. Cualquiera de las tres exige orden del propietario; la auditoría **no** habilita privilegios extra ni cambia contraseñas.

**(7) Pruebas necesarias.** Con datos sintéticos/emulador: cuenta ACTIVE con hash → «reseteo» nuevo flujo → login con temporal → `requiereCambioCredenciales=true` → cambio y re-login; rechazo de reseteo sobre cuenta de otro admin sin rol; auditoría registrada; reversión documentada. Nunca contra cuentas reales en esta fase.

**(8) Riesgos.** Un reseteo de terceros es el primitivo de escalada más poderoso de la app: robarlo = control total. Riesgo de resetear la **cuenta equivocada** (UI debe exigir confirmación por handle + alias), de sobrescribir identidades con vínculos Google (preservar siempre el vínculo), de dejar `tokenValidAfter` inconsistente (invalidar sesiones previas), y de auditoría insuficiente (debe registrar actor/objetivo). Por eso la solución actual es deliberadamente fail-closed y **no debe** relajarse sin orden expresa.

---

## 4. BLOQUE C — Solicitudes de cambio U.G. (caso Delgado ↔ Ramos · 2026-12-09 ↔ 2026-12-19)

### 4.1 Mecánica real de la permuta U.G. [Acreditado en código]

- Entrada: `UserPortalPage.tsx` — botón «Solicitar Permuta» en cada servicio ≥ hoy (`item.servicio.fecha >= hoyStr`) y «Permutar Imaginaria»; ambos abren `SolicitarCambioModal` con `preselectedServicioId`.
- Modal: `modalidad='PERMUTA'`; candidatos = `getCandidatosViablesPermuta(...)` (`cambiosService.ts:1157`): **solo** compañeros `activo`, **mismo `empleo`** que el solicitante, de la **misma unidad** (U.G. excluye U.S. y viceversa; **no existe hoy ningún filtro heredado de U.S. aplicado a U.G.**).
- Por cada compañero: servicios futuros (≥ hoy) como titular ROL 1/ROL 2 o imaginarias de su rol; **validación atómica** de la permuta por cada par de fechas (`validarViabilidadPermuta`, `cambiosService.ts:695`): mismo empleo, fechas distintas (o Servicio↔Imaginaria mismo día), ausencias en A/B, **sin duplicidad** de puesto, **descanso obligatorio 24 h antes y después** para ambos tras el intercambio (regla central del cuadrante de 24 h).
- Envío: `crearSolicitudCambio` (`cambiosService.ts:1726`): rechaza fechas pasadas; re-valida; persiste en Firestore (`solicitudes_cambio`), notifica a destinatario y solicitante (`crearNotificacion`), estado `PENDIENTE_COMPAÑERO`. Reglas: creación permitida si `solicitantePersonaId == personaId` de la cuenta y `estado == 'PENDIENTE_COMPAÑERO'` (+ Aviso v4 vigente vía `isDpAcceptedForUid`).
- La selección del compañero y del servicio del compañero es **idéntica** en estructura para U.G. y U.S.; la UI U.G. usa selector estándar, la U.S. `SelectorTransparenteCandidatosUS` (más informativo). **Asimetría funcional, no bloqueo.**

### 4.2 Delgado (guardia 2026-12-09) ↔ Ramos (guardia 2026-12-19) [Pendiente — sin datos reales]

Hoy es 2026-12-01: ambas fechas son futuras → el filtro temporal no bloquea. Lo que bloquearía legítimamente, en orden de probabilidad:

1. **Empleos distintos** (`Delgado` ROL 1 vs `Ramos` ROL 2 o viceversa) → `Incompatibilidad de empleo` — rechazo correcto y deliberado del motor. **Acreditar empleos** (RO de `/personas` por el propietario).
2. **Descanso 24 h**: Delgado asumiría 2026-12-19 → debe tener libre **18 y 20** (y no estar imaginaria); Ramos asumiría 2026-12-09 → libre **08 y 10**. Cualquier servicio/imaginaria en esas fechas anula la permuta completa (validación atómica). **No verificable sin cuadrante real.**
3. **Ramos no aparece como candidato**: causas posibles visibles en código:
   - Ramos **inactivo** (`activo=false`) → excluido en `getCandidatosViablesPermuta`.
   - **Ramos ausente de `/directorio_operativo`** (proyección Zero-IAM; se sincroniza vía `syncOperationalProjectionsAdmin` o al guardar persona; si su alta o reactivación no se proyectó, un usuario U.G. ordinario **no lo ve**). La UI diría «0 compañeros con guardias viables».
   - **`personaId` de la cuenta incorrecto/ausente** (Ramos o Delgado) → el modal exige `currentPersona` y el paso «2. Compañero» está vacío; sin `currentPersona` el portal **ni siquiera monta** el modal (`UserPortalPage.tsx`: `{!isImpersonating && currentPersona && cuadranteActivo && (<SolicitarCambioModal …>)}`).
   - **`cuadranteActivo` nulo** → botón visible pero el modal no se monta; o lista vacía si `getCuadrantes({tipoServicio:'GUARDIA'})` devuelve `[]` por denegación de lectura Firestore (reglas exigen Aviso v4) con caché local vacía.
4. **Aviso v4 no aceptado** por Delgado/Ramos/**sus cuentas** → las reglas Firestore directas (lectura de cuadrantes/solicitudes desde el navegador) devuelven denegado; `getCuadrantes` degrada a caché local (vacío) → **portal sin servicios, sin botón efectivo**. Nótese: `BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO=false` desactiva el 451 **del servidor**, pero **no** modifica `firestore.rules` (bloque 451/v4 en reglas sigue vigente si rules desplegadas incluyen `isDpAcceptedForUid`).
5. **Persistencia silenciosa fallida**: `setDoc(solicitudes_cambio)` envuelto en `try { … } catch (console.warn)` → si las reglas deniegan create (p. ej. DP v4), la UI igualmente muestra éxito [Acreditado en código: `cambiosService.ts` `crearSolicitudCambio`, el catch no relanza]. El usuario cree haber enviado algo que **no existe en servidor**. Riesgo análogo de notificación.
6. **Cuenta no ACTIVE de Delgado o Ramos** → no entra (Bloque A) o entra sin datos.

### 4.3 Segundo usuario U.G. afectado [Pendiente — NO identificado; no se inventa]

Búsqueda en `docs/*.md`, `gh issue list --state all` (vacío), PRs #1–#9, código y semillas: los únicos nombres U.G. que constan son Mira (login) y el caso Delgado/Ramos (esta orden). **No hay nombre de segundo usuario U.G. con problemas de permutas en ninguna fuente disponible.** Para identificarlo sin inventar: (a) el propietario lo nombra; (b) inspección RO (`--estado-auth`/listado) de cuentas U.G. con `requiereCambioCredenciales` o sin actividad; (c) `solicitudes_cambio` históricas rechazadas (RO). Hasta entonces: **«segundo usuario U.G.» = pendiente de identificación por el propietario**.

### 4.4 Backend/validación y regresión UG/US [Acreditado]

- `canCreateSolicitudCambio` / `canUpdateSolicitudCambio` / `canListSolicitudCambio` (`firestore.rules:271-470`): sin sesgo U.S.→U.G.; unidad se deriva de `cuentaUnit()` y `isDataUG/isDataUS` (predicados positivos simétricos). **Las reglas no bloquean la permuta U.G. por sí mismas salvo por el gate DP v4.**
- `getSolicitudesCambio`/`subscribeSolicitudesCambio`: consultas filtradas por `tipoServicio`/`solicitantePersonaId`/`destinatarioPersonaId`, simétricas UG/US. Sin regresión cruzada.
- `crearSolicitudCambio`: `esSolicitudUS` solo para etiquetas visibles; `solicitanteGrupo` se guarda del solicitante; sin restricción UG nueva.
- Servicio expuesto al usuario (`servicios` en el modal) = servicios de **ambos cuadrantes** del usuario (en vigor + siguiente) de **su unidad** (`getCuadrantes({tipoServicio})`) — hasta el botón está correctamente particionado por unidad.
- **Riesgo de regresión real** detectado en código (no en UG/US balance, sino de robustez): escritura directa Firestore desde cliente con **fallo silencioso** + caché local como fuente de verdad percibida; y `applyFiltersAndSort` que **reordena** por `ordenRotacion` sin validar `empleo` tras proyección (`data.empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2'` — cualquier otro empleo se convierte en `ROL 2` en el directorio, silenciando errores de datos).

### 4.5 Los 8 puntos por problema (Bloque C)

**(1) Causa raíz / hipótesis pendiente.** Delgado↔Ramos 9↔19 dic.: **no acreditable** sin (i) empleos de ambos, (ii) `activo`/`personaId`/proyección directorio, (iii) estado Aviso v4 de ambas cuentas, (iv) cuadrante real de diciembre. **Ningún defecto de lógica UG/US se ha encontrado**; los puntos 3–5 de §4.2 son los sospechosos creíbles (directorio/DP/persistencia silenciosa), todos pendientes de datos. Probabilidad de bloqueo *legítimo* (empleo o descansos): no descartable.

**(2) Evidencias.** `SolicitarCambioModal.tsx` (candidatos, `getCandidatosViablesPermuta`, UG branch), `cambiosService.ts` (`getCandidatosViablesPermuta:1157`, `validarViabilidadPermuta:695`, `crearSolicitudCambio:1726`, `getSolicitudesCambio:1963`), `UserPortalPage.tsx` (montar modal condicionado a `currentPersona && cuadranteActivo`, botón «Solicitar Permuta»), `personasService.ts` (`getPersonas` → `/api/personas/directorio-operativo` → fallback `getSandboxPersonas()`), `zeroIamServerStore.ts:588,2019-2110` (proyección directorio), `server.ts:1858` (`/api/personas/directorio-operativo`), `firestore.rules:86-470` (`isDpAcceptedForUid`, `canCuenta*Solicitud`), `firebase/context.tsx:164-186` (carga de personas por unidad), PR #9 (`BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO=false` — **solo** servidor/cliente, **no** reglas).

**(3) Perfiles afectados.** Delgado y Ramos (caso reportado); **Mira y el resto de U.G.** en la medida en que dependan de directorio/DP/proyección; todo usuario U.G. con cuenta no ACTIVE o `personaId` no asignado; segundo usuario U.G. **sin identificar**.

**(4) Archivos/funciones responsables.** `src/components/cambios/SolicitarCambioModal.tsx`; `src/services/cambiosService.ts` (candidatos, validación, creación); `src/pages/UserPortalPage.tsx`; `src/firebase/context.tsx`; `src/services/personasService.ts`; `server/zeroIamServerStore.ts:listPersonasByUnit / syncOperationalProjectionsAdmin / buildDirectorioOperativoDoc`; `server.ts` (`/api/personas/directorio-operativo`, middleware DP); `firestore.rules`; `src/services/cuadranteService.ts` (`getCuadrantes` degradación silenciosa a caché).

**(5) Alcance.** Toda U.G. con permuta 24 h; misma estructura aplica a U.S. (allí con selector transparente). Riesgo: solicitudes "enviadas" que nunca persisten (confianza falsa del usuario).

**(6) Solución técnica propuesta (NO aplicada, requiere orden).** (i) Exigir orden del propietario para lectura RO (`estado-auth` + directorio directorio_operativo diff vs personas activas U.G. + aceptaciones v4 de Delgado/Ramos; jamás escrito). (ii) Si falta sincronización de proyección: botón «Sincronizar proyecciones» ya existente (`sincronizarIndicesZeroIamAdmin`) — pero **eso escribe** → solo bajo autorización explícita. (iii) Persistencia: hacer que `crearSolicitudCambio` **falle ruidosamente** si el `setDoc` es denegado (propragate error → toast), y no mostrar éxito hasta `response` OK. (iv) Aviso v4: decisión producto/legal del propietario (la reversión temporal no tocó reglas; si se quiere "sin v4", la reversión debe contemplarlo conscientemente). (v) Si la causa es empleo/descanso legítimo: comunicar al usuario la fecha alternativa viable; **no** tocar el cuadrante.

**(7) Pruebas necesarias.** Emulador/suite con cuentas sintéticas U.G.: permuta 9↔19 dic con empleos iguales/distintos; con Ramos activo/inactivo/ausente del directorio; con v4 aceptado/no aceptado; verificar toast de error si reglas deniegan; verificar que el candidato aparece solo si viabilidad atómica OK; tests de no-regresión US.

**(8) Riesgos.** Tocar el validador o las reglas puede abrir permutas que violan descansos 24 h (riesgos de seguridad operativa de los guardias). Sincronizar proyecciones escribe en Firestore (aunque no destructivo). Reactivar v4 bloquea accesos. Silenciar/disimular el fallo de persistencia sin corregirlo mantiene solicitudes fantasma. **Nada de esto se aplica en esta auditoría.**

---


## 4.6 BLOQUE C-BIS — Botón «Permutar servicio» no responde (simulación admin como Delgado) [Causa ACREDITADA]

**Síntoma reportado:** Admin con sesión válida entra en «Ver como usuario (Simulación)» sobre Delgado (U.G., guardia 2026-12-09), pulsa el botón de permutar y **no se abre ninguna pantalla, lista de candidatos ni error**.

### Recorrido completo clic → (no-)apertura

| Paso | Elemento (archivo:línea) | Comportamiento real |
|---|---|---|
| 1 | App renderiza `UserPortalPage` porque `isUsuario = rol==='USUARIO' \|\| impersonationState.active` (`src/firebase/context.tsx:739`) | Correcto por diseño R-07 (vista de solo lectura en memoria) |
| 2a | Botón rápido «Solicitar Permuta» — quick action (`src/pages/UserPortalPage.tsx:1200-1216`) | `disabled={isImpersonating}` → **el clic no dispara ningún evento**; el único indicio es el subtítulo «Solo lectura en simulación». No hay `onClick` ejecutable ni mensaje al pulsar. |
| 2b | Botón por-servicio «Solicitar Permuta» (`UserPortalPage.tsx:1553-1566`, pestaña «Mis Servicios») | **NO** lleva `disabled` ni consulta `blockIfReadOnlyImpersonation` (`:108`). El clic **sí ejecuta**: `setPreselectedServicioId`, `setPreselectedSlotTipo`, `setIsCambioModalOpen(true)`. |
| 2c | Botón «Permutar Imaginaria» (`UserPortalPage.tsx:1622-1636`) | Mismo patrón exacto que 2b. |
| 3 | Estado cambia (`isCambioModalOpen=true`) | Nada se renderiza a continuación |
| 4 | Montaje del modal: `{!isImpersonating && currentPersona && cuadranteActivo && (<SolicitarCambioModal …>)}` (`UserPortalPage.tsx:2463-2465`) | **`!isImpersonating` es `false` en simulación → el componente NO entra en el árbol** |
| 5 | Resultado | **Cero feedback**: ni diálogo, ni lista de candidatos, ni error, ni `console.*`. Es el síntoma reportado, determinista y reproducible. |

**Causa acreditada:** el flujo «admin simula a Delgado» hace que los botones por-fila (2b/2c) prometen una acción que el árbol de componentes **no puede** ejecutar (el modal de escritura está deliberadamente cerrado en modo solo-lectura, R-07), sin deshabilitarlos ni mostrar aviso. Incoherencia interna: la quick action (2a) sí respeta el modo simulación con `disabled` + etiqueta; los botones de fila no. **No es una excepción de JavaScript, ni un error de Firestore, ni un problema del directorio, del Aviso v4 o de Delgado/Ramos.** No hay promesa rechazada ni evento que no se dispare (2b/2c disparan; 2a es inerte por `disabled`).

**Ampliación de alcance (mismo silencio, otras condiciones) — Delgado real, sin simulación:** la condición de montaje del modal exige también `currentPersona` y `cuadranteActivo`. Si la cuenta de Delgado no resuelve `currentPersona` (p. ej. sin `personaId`, o el directorio proyectado no la incluye, o `getPersonas` cae al fallback de personas ficticias y el `personaId` no existe ahí) o si `getCuadrantes({tipoServicio:'GUARDIA'})` devuelve vacío/cae a caché por denegación de lectura Firestore (reglas con `isDpAcceptedForUid`), **el mismo no-op silencioso** ocurre aunque el botón siga visible (2b) o ni exista (cuadrante nulo → lista vacía). El cuadro 2b sigue siendo clicable y no produce ningún efecto visible.

### Las 10 comprobaciones obligatorias

1. **Botón localizado**: «Solicitar Permuta» quick-action `UserPortalPage.tsx:1200-1216`; por-servicio `:1553-1566`; «Permutar Imaginaria» `:1622-1636` (en simulación, «Permutar servicio» ≡ estos). El botón admin «Permutar Servicio ↔ Imaginaria» (`CuadranteEdicionManualModal.tsx`, `CuadrantesPage.tsx:1537`) es otra función y no está implicado.
2. **Recorrido completo**: clic → `setState` → condición de montaje `!isImpersonating && currentPersona && cuadranteActivo` → modal ausente → fin. Sin navegación ni ruta alternativa.
3. **Evento**: quick-action inerte por `disabled`; botones de fila **sí** disparan (verificado en máquina de estados sintética).
4. **Errores JS/promesas**: ninguno — el camino feliz no lanza; por eso no hay nada en consola. El fallo es de **composición de condiciones**, no de excepción.
5. **Condiciones que impiden abrir sin aviso**: `!isImpersonating` (simulación), `currentPersona==null`, `cuadranteActivo==null`. Las tres producen el mismo silencio.
6. **Estados de carga**: `cargarDatos()` no bloquea el botón; no hay spinner ni guard de «cargando» que intervenga en el montaje del modal.
7. **Identificación de Delgado y permisos efectivos**: en simulación, `currentPersona` = ficha de Delgado (U.G., ROL n), `currentCuenta` = cuenta simulada con `rol:'USUARIO'`; rol efectivo para UI = USUARIO solo-lectura (`App.tsx: isAdmin = rol==='ADMIN' && !isImpersonating` → renderiza `UserPortalPage`). Firestore desde el navegador viaja con la **sesión Firebase real del admin** (la simulación no autentica), por lo que las lecturas pueden pasar por reglas como admin — irrelevante: el modal está cerrado por diseño.
8. **Candidatos antes de mostrar pantalla**: en modo normal el modal monta y calcula candidatos en `useMemo` desde memoria (`getCandidatosViablesPermuta`) — síncrono, sin red previa; la pantalla se abriría. En simulación jamás se evalúa.
9. **Firestore / directorio / Aviso v4**: no son la causa de este síntoma en 2b/2c (el modal no llega a consultar nada). Sí intervienen en los escenarios C2/C3 del informe ampliado (§4.2 puntos 2-5) para el Delgado real.
10. **Reproducción aislada con datos sintéticos**: ejecutada (máquina de estados que reproduce el camino real del handler + aserciones sobre el fuente). Resultado: C1 (simulación Delgado) → modal ausente, sin feedback; C2/C3 → ídem; C4 (happy path) → modal presente. 14/14 comprobaciones PASS. Reproducción en navegador real con emulador Firestore: **pendiente** (sin emulador configurado en este sandbox; las cadenas de UI verificables están todas en el fuente).

### Estado frente a Delgado↔Ramos (9↔19 dic)

La apertura de la pantalla **no está bloqueada por la compatibilidad entre ambos**: está bloqueada mucho antes (montaje del modal). La viabilidad del intercambio (§4.2: empleos iguales, descansos 18/20 y 08/10, `activo`, proyección directorio, v4) solo se evalúa **después** de que el modal se abra; con la UI actual en simulación, nunca llega a evaluarse. Para el Delgado real, el mismo análisis §4.2 permanece vigente y pendiente de datos.

### Qué NO se hizo (por orden expresa)
No se modificó el botón, la interfaz, el servicio de permutas, las reglas, los cuadrantes ni ningún dato; no se crearon solicitudes.

## 5. Transversal U.G./U.S.

- **Separación de unidad en código**: correcta en UI (selector, pestañas, alias), servicios (`getCuadrantes({tipoServicio})`), reglas (`isDataUG/isDataUS` simétricas) y endpoints (`requireUnitUSOrAdmin`). **No se ha encontrado un filtro UG heredado de US.**
- **Interruptor PR #9** (`BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO=false`): desactiva 451 del servidor y el bloqueo cliente; **las reglas Firestore siguen dependiendo de `isDpAcceptedForUid`** (v4). Inconsistencia a resolver conscientemente por el propietario (producto+jurídico), no por esta auditoría.
- **Permisos de solicitud ≠ permisos admin**: `canCuentaCreateSolicitud` solo exige cuenta activa + ser solicitante + v4; `requireAdmin` solo para rutas admin. Sin escaladas cruzadas detectadas.
- **Permisos admin ≠ permutas**: un ADMIN puede crear solicitud como solicitante normal, pero el flujo UG/US es idéntico; ningún privilegio extra en permutas salvo bypass de estado en reglas (`cuentaIsAdmin`), aceptable.
- **Errores genéricos**: «incorrectos» (Firebase) ≠ bloqueos servidor (403/409/451) ≠ reglas denegadas (silencio de cliente). Los tres conviven; el tercero es el que más confusión genera en permutas.

---

## 6. Prioridades posteriores (NO autorizadas, orden sugerido)

1. **Acceso de cuentas** (Bloque A): sondeo RO → correcciones individuales (Opción B / B2) → testigo real → Arquero último.
2. **Capacidad legítima de Arquero de gestionar contraseñas** (Bloque B): orden expresa; opción (iii) documentada o nuevo endpoint con orden específica.
3. **Restablecer permutas U.G.** (Bloque C): verificación RO por Delgado/Ramos; corrección de proyección/directorio y de la persistencia silenciosa; decisión v4; identificar al segundo usuario U.G. por el propietario.
4. Conservar siempre: UID, `auth_links`, históricos, roles, permisos, lógica de guardias/cuadrantes/patrullas.

---

## 7. STOP GATE

**Fin del diagnóstico.** No se ejecutó reparación alguna, no se modificaron cuentas, cuadrantes, datos, reglas, despliegue ni PR; `git status` limpio salvo este documento; sin push. **Toda implementación requiere orden expresa separada, con datos y autorización por perfil.**

### Anexos de método
- Verificado vía `gh` RO: PRs #1–#9, Deployments API (`8196861975`), issues (vacío).
- `gcloud` ausente; egreso a Google bloqueado: cero lecturas de cuentas/identidades reales.
- Build local no ejecutable (`node_modules` ausente; `vite: not found`). Producción acreditada solo por API de GitHub/Vercel (alias 200; `/api/health` y aviso 200).
- Clon shallow: historia previa incompleta; renombrados no identificables por git.
- Entorno aislado con datos sintéticos: `npm ci` (574 paquetes, OK) + máquina de estados que reproduce el camino real del onClick del botón de permuta (C1-C4): 14/14 comprobaciones PASS. Sin emulador Firestore en el sandbox; sin tráfico de red de producción.
- Defecto conocido previo sin corregir: `docs/auditoria-fallo-acceso-ampliacion-2026-12-01.md` §1 afirma un build local que no existió.
