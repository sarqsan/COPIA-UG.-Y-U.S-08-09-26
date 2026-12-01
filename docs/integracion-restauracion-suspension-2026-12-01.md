# INFORME FINAL — Integración restauración de credenciales + control individual de acceso

**Fecha:** 2026-12-01 (UTC) · **Proyecto:** U.G./U.S. Cuaderno digital · **Naturaleza:** integración y pruebas **SINTÉTICAS** en rama de trabajo. **CERO operaciones sobre cuentas, identidades, datos u obligaciones reales.** Sin push, sin merge, sin deploy. Sin llamadas de red contra servicios reales.
**Etiquetas:** **[Acreditado]** verificado en código/ejecución sintética · **[Probable]** criterio sólido sin entorno real · **[Pendiente]** requiere orden/acción del propietario.

---

## 1. Rama y commit resultante

| Elemento | Valor |
|---|---|
| Rama (fijada por la sesión) | `arena/d66cf238-copia-ug-y-u-s-08-09-26` |
| Commit de integración (código) | **`db830d8`** — `feat(admin): integración restauración de credenciales y control individual de acceso` |
| Commit base de este trabajo | `bd95b8a` (Vía B — panel admin de restauración) |
| Commit base del PR | `666f438` (PR #10, reservado; **no se tocó el remoto**) |
| Base común con producción | `f69a81a` (main = producción en Vercel, **intacta**) |
| Commit de este informe | segunda confirmación local sobre `db830d8` |
| Estado del remoto tras esta integración | **SIN push.** La rama local solo supera a remota en commits no publicados. |

## 2. Relación de archivos modificados (db830d8 + informe)

**Nuevos:** `server/suspensionAccesoService.ts` · `tests/suspensionAccesoRestablecimientoIndividual.test.ts` · `docs/integracion-restauracion-suspension-2026-12-01.md` (este).

**Modificados:** `server.ts` (suspensión/reactivación, restablecimiento con `ownerOauthToken`, restauración endurecida) · `server/authMiddleware.ts` (403 `ACCOUNT_SUSPENDED` + auditoría `SUSPENDED_ACCOUNT_BLOCKED`) · `server/restauracionCredencialesService.ts` (`allowOverwrite` parametrizado, huella) · `src/types/index.ts` (campos de cuenta) · `src/components/cuentas/CuentaTable.tsx` (badge «Acceso suspendido», botones suspender/reactivar escritorio y móvil) · `src/pages/CuentasPage.tsx` (modal de suspensión con motivo y criterio objetivo, sección OAuth owner-token) · `src/services/authClientService.ts` (cliente + normalizador de error) · `scripts/restaurarCredencialesIniciales.ts` · `firestore.rules` (suspensión en defensa en profundidad) · `package.json` (scripts de test) · `docs/restablecimiento-administrativo-password-2026-12-01.md` (nueva §8A) · tests: `firestoreRulesVerification` (FR-19), `restauracionInApp` (RA-07bis), `restauracionCredencialesIniciales`, `retiradaMatriculasYGoogleLogin`, `clientFirebaseLoginFlowSuite`, `phase2OrdinaryAuthSuite`, `privacidadDescargasCuadrante`, `recuperacionAccesoGeneral`, `visualizacionCuadrantesAlias` (rotaciones SHA toleradas y documentadas).

## 3. Explicación técnica de cada funcionalidad

### 3.1 Restauración general de credenciales originales (pozo: `bd95b8a`, revisada y endurecida) **[Acreditado en sintético]**
- **Mecanismo original conservado:** identificador inicial = apellido normalizado + `rol1`/`rol2` según empleo (`ROL 1`/`ROL 2`); contraseña inicial = la misma combinación; cambio obligatorio en el primer acceso. Endpoints `/api/admin/restauracion-credenciales/{analisis,aplicar}` sellados (`requireAuth+requireAdmin+requireDataProtection+rejectIfImpersonating+adminCredentialLimiter`). **Análisis = dry-run con CERO escrituras** y descarga de respaldo JSON; aplicación exige la frase exacta `RESTAURAR ACCESO ORIGINAL`, `backupDownloaded:true`, y **huella SHA-256 del plan** (incluye `includeRenamed`): un plan alterado tras el análisis se rechaza (`PLAN_FINGERPRINT_MISMATCH`, ver RA-07bis).
- **Incluye cuentas con contraseña o identificador ya cambiados** siempre que la correspondencia persona↔cuenta sea inequívoca (mismo apellido, empleo determinable, candidato único, identidad en Auth encontrada o vinculable sin conflicto). UID, `/auth_links`, `personaId`, rol, unidad, relaciones, cuadrantes, servicios e históricos **conservados**; nada se da de alta como cuenta nueva.
- **Exclusiones fail-closed (sin modificar nada):** `AMBIGUOUS_CANDIDATE` (mismo identificador derivado para varias cuentas → ninguna se toca), `NO_PERSONA`, `NO_DERIVATION`, `INACTIVE_ACCOUNT`, `ADMIN_DECISION` (admins: decisión expresa), `EMAIL_TAKEN_OTHER_UID` (identidad ajena con el email destino → prohibido sobrescribir), `RENAMED_IDENTIFIER` salvo `includeRenamed` explícito (rebase del email técnico con el nombre visible intacto).
- **Endurecimientos de esta revisión:** (i) `allowOverwrite=false` en **creaciones puras** (identidad ausente en el análisis): si alguien la crea en la ventana análisis→aplicación, Firebase rechaza (`OVERWRITE_REQUIRED`) y esa cuenta queda intacta en `failed[]`; (ii) mock de pruebas alineado con la semántica real de `accounts:batchCreate`; (iii) huella ligada a `includeRenamed`.
- **Interpretación transparente de «NO crear cuentas nuevas»:** la restauración **no crea cuentas** en `/cuentas` ni da de alta usuarios nuevos. Únicamente (a) sobrescribe la contraseña de identidades **ya existentes** cuyo `localId` = UID histórico, o (b) crea el **registro de autenticación ausente** reutilizando el UID histórico como `localId` para una cuenta Rol 1/2 cuya identidad Auth nunca existió. El caso (b) es la única «creación» y es la restauración del mecanismo original pedido; solo se ejecuta con tu orden expresa y respaldo previo.
- **«Para TODAS las cuentas»:** desde este entorno no puede verificarse ni ejecutarse sobre datos reales (orden). Lo verificable: el plan es **total** (toda cuenta Rol 1/2 se clasifica; ningún camino queda sin clasificar) y **conservador** (toda duda → exclusión, jamás adivinación). La cobertura real la dirá el `/analisis` en producción (solo lectura) ejecutado por ti con mi apoyo tras la orden.

### 3.2 Administración individual de contraseñas (cuentas ya ACTIVAS) **[Acreditado en sintético]**
- Endpoint `POST /api/admin/cuentas/restablecer-password` reutilizado con `ownerOauthToken` opcional. **No exige acceso manual previo a Google Cloud** como condición absoluta: basta con UNA de las dos credenciales (token owner-oauth obtenido al vuelo — §4 — o service account del §8 del doc de restablecimiento). Sin ninguna → **503 `ADMIN_SDK_NOT_CONFIGURED` fail-closed**, cero escrituras.
- Funciona sobre cuentas **activas** (además de las no activadas): el admin selecciona la cuenta, establece contraseña temporal individual (generada CSPRNG de 16 u manual validada ≥12) y `requiereCambioCredenciales=true` queda forzado — en el siguiente acceso, `App.tsx` renderiza el cambio obligatorio (`CambiarPasswordModal` → `/api/auth/change-password`) y solo entonces opera la cuenta.
- Identificación inequívoca previa: `Auth.uid === cuenta.uid` **o** `Auth.uid === auth_links[PASSWORD_LOCAL].firebaseUid`; cualquier desviación → **409 `IDENTITY_ACCOUNT_MISMATCH`**, operación abortada. Sesiones previas del afectado invalidadas vía `tokenValidAfter` (monótono). UID, identificador, rol, unidad, personaId, relaciones e históricos intactos. Nunca se persiste ni audita la contraseña. Sin modo masivo.

### 3.3 Suspensión y reactivación INDIVIDUAL del acceso (estado independiente) **[Acreditado en sintético]**
- **Estado de acceso independiente de `activo`:** la cuenta suspendida conserva íntegra la cuenta (UID, identificador, rol, unidad, personaId, relaciones, cuadrantes, servicios, históricos) y **sigue figurando activa** en `/cuentas`; únicamente se bloquea el acceso. Nuevos campos en `/cuentas`: `accesoSuspendido`, `accesoSuspension{AdminUid,Fecha,Motivo}`, `accesoReactivacion{...}`.
- **Servidor, no UI:** (i) `requireAuth` deniega con **403 `ACCOUNT_SUSPENDED`** toda llamada autenticada de una cuenta suspendida (incluida la suya) y audita `SUSPENDED_ACCOUNT_BLOCKED`; (ii) ambos logins (clásico e identidad Firebase) responden **403 `ACCOUNT_SUSPENDED`** aunque las credenciales sean correctas; (iii) `firestore.rules` cierra la vía cliente directa (defensa en profundidad): `cuentaIsActive` e `isCuentaActiveByUid` exigen `accesoSuspendido != true`, `isAdmin()` exige documento en BD y no suspendido (claims no bastan), y las autoescrituras Zero-IAM (`rate_limits`, `sesiones_revocadas`) y `fcmTokens` exigen cuenta no suspendida.
- **Sesiones anteriores invalidadas:** al suspender se fija `tokenValidAfter = max(anterior, ahora+1s)` — incluso los tokens emitidos en el mismo segundo quedan por debajo del umbral; al **reactivar no se reescribe** `tokenValidAfter` (las sesiones previas a la suspensión permanecen inválidas; el usuario inicia sesión de nuevo, sin recreación ni «recuperación»: no hay nada que recuperar).
- **Trazabilidad:** auditoría append-only con responsable, fecha-hora, cuenta objetivo y **motivo** (`ADMIN_SUSPENDER_ACCESO` / `ADMIN_REACTIVAR_ACCESO`, más `SUSPENDED_ACCOUNT_BLOCKED`); **jamás** contraseñas, tokens ni secretos. Rate limit y confirmación expresa (`confirm:true`) en ambos endpoints.
- **Criterios objetivos y uniformes:** idéntico procedimiento para cualquier cuenta/titular; motivo normalizado obligatorio (≥10/≤500 caracteres). El modal lo explicita: no válido como represalia por reclamaciones, denuncias o ejercicio de derechos; tu entrega lo refleja también en `server` y UI.
- **Reactivación:** mismo endpoint con `confirm:true` + motivo; pone `accesoSuspendido=false`, conserva todo lo demás. `requireAuth` desbloquea tras la reactivación. Un admin suspendido debe ser reactivado **por otro administrador** (por diseño; documentado).
- **UI (panel /cuentas):** badge «Acceso suspendido» (con motivo/fecha en `title`), botones Suspender/Reactivar en escritorio y móvil, modal con efectos diferenciados, textarea de motivo (mín 10), checkbox de confirmación, botón `btn-confirm-suspension-acceso`. Errores accionables (`ACCOUNT_ALREADY_SUSPENDED`, `ACCOUNT_NOT_SUSPENDED`, `INVALID_MOTIVO`).

### 3.4 Mecanismo «owner-oauth» (bd95b8a) — revisión y documentación §4 **[Acreditado en código/pruebas; token real jamás usado]**
Resumen (detalle íntegro en `docs/restablecimiento-administrativo-password-2026-12-01.md`, nueva **§8A**):
- **Obtención exacta:** OAuth 2.0 Playground (`developers.google.com/oauthplayground`), scope `https://www.googleapis.com/auth/cloud-platform` → «Authorize APIs» con la cuenta propietaria del proyecto → «Exchange authorization code for tokens» → copiar **Access token** (nunca el Refresh token). Alternativa: `gcloud auth print-access-token --scopes=...`. **No pide ni exige Cloud Shell ni creación de recursos.**
- **¿Google Cloud indispensable?** Solo esta acción externa del propietario **cuando el servidor no tiene credenciales**. Es el mínimo imprescindible: sin ALGUNA credencial (owner-oauth al vuelo o service account del §8) no existe vía programática segura para el restablecimiento (la arquitectura Zero-IAM no puede tocar identidades ajenas).
- **Permisos/alcance:** `cloud-platform` (cubre Identity Toolkit y Firestore REST); los permisos efectivos = rol de la cuenta propietaria (Owner/Editor o `roles/firebaseauth.admin`). Si falta el rol → Google rechaza → **401 `OWNER_TOKEN_REJECTED`**, cero escrituras.
- **Duración/caducidad:** ~3600 s (1 h); uso único en memoria dentro de la propia petición; sin renovación, sin Refresh token, sin Client secret, sin cacheo. UI: estado React volátil (`input type=password`, `autoComplete=off`), borrado tras cada operación y al cerrar.
- **No exposición:** ningún `.split(token).join('[redactado]')` camino de error esquiva el redactado; auditoría sin token; respuestas sin token (`success/code/message` únicamente, `setNoStoreSensitiveHeaders`); nada en repo ni en fixtures (tests usan token ficticio).
- **Validación/anti-reúso:** regex de formato (`INVALID_OWNER_TOKEN`), rate limit, cadena zero-trust completa, Google verifica el token en cada llamada, correspondencia identidad↔cuenta obligatoria antes de escribir, confirmación explícita. Sin uso repetido posible por terceros: caduca en 1 h y es revocable en `myaccount.google.com/permissions`.
- **Alternativa si el propietario no puede obtenerlo:** (a) **service account del servidor** (mecanismo A, `FIREBASE_SERVICE_ACCOUNT_JSON`, armado único → después cero intervención por operación); (b) **Firebase Console** (manual, siempre disponible); (c) sin ninguna → **503 fail-closed** y suspensión/reactivación y cambio obligatorio de contraseña siguen operativos (no dependen del token). La **restauración** sí exige siempre una de las dos vías de credencial.
- En desarrollo y pruebas: **jamás** se pidió ni almacenó el token real.

## 4. Requisitos reales para ejecutar la restauración (producción, tras tu orden)
1. **Orden expresa** del propietario (esta orden NO la autoriza hoy).
2. **Respaldo privado real previo** (fuera del repo; ya existe la exigencia de fail-closed en el flujo) + JSON descargado desde `/analisis` (el análisis **no escribe nada**; sirve de preflight).
3. Revisión del plan **cuenta por cuenta** (inactivas, ambiguas, sin persona, empleo indeterminable, admins y renombradas quedan **excluidas** salvo decisión expresa tuya; `includeRenamed` documentado: rebases del email técnico en Auth).
4. **Credencial:** owner-oauth (§3.4) válida ~1 h, o service account del servidor (mecanismo A) si prefieres desatenderla. Sin ninguna → `/aplicar` responde 503 y **no toca nada**.
5. **Aplicación:** frase exacta `RESTAURAR ACCESO ORIGINAL`, `backupDownloaded:true`, lotes (tope 50). Ventana análisis→aplicar: las identidades nacidas en esa ventana se rechazan (`allowOverwrite=false`) → revisar `failed[]` y re-analizar. Tras aplicar, verificación con **una cuenta testigo autorizada** (nunca sobre reales sin orden adicional).
6. Reversión: solo con el respaldo previo (que activaré/verificaré contigo) — nada es irreversible con respaldo, nada es ejecutable sin orden.

## 5. Resultados de todas las pruebas **[Acreditado]**

**Toolchain:** `npx tsc --noEmit` ✔ EXIT 0 · `npm run build` ✔ (vite + esbuild; `dist/server.cjs` ~550 KB) · **`npm test` ✔ EXIT 0** (cadena completa).

| Suite | Resultado |
|---|---|
| Restauración iniciales (`restauracionCredencialesIniciales`) | **20/20** |
| Restauración in-app E2E sintético (`restauracionInApp`, incl. RA-07bis) | **17/17** |
| Suspensión y restablecimiento individual (`suspensionAccesoRestablecimientoIndividual`, SU-01..14) | **14/14** |
| Verificación firestore.rules (`firestoreRulesVerification`, incl. FR-19) | **19/19** |
| Terminología y privacidad | **8/8** |
| Seguridad 37 · Integridad/continuidad 9 · Bloque 4 + NC-10..18: 15 · Zero-IAM 10 · Fase 2 10 · Login cliente 6 · Setup/recuperación 19 · Remediación PR#1 21 · U.G./U.S. 16+7 · Alias 9+7 · Aviso v4 7 · Correcciones U.S. 7 · Transición 4 · Vercel ESM 3 · Cuadrantes 10 · 61/61 integral · 32/32 · 28/28 · 18/18 · 15/15 · 13/13 · 12/12 · orden 69427: 11 | **todas PASS** |

**Cobertura de las pruebas mínimas exigidas:** restauración Rol 1/Rol 2 ✔ (derivación determinista + plan) · cuentas con contraseñas previamente modificadas ✔ (sobrescritura de identidad existente con UID preservado) · exclusión de ambiguas ✔ (`AMBIGUOUS_CANDIDATE` + huella) · UID y relaciones históricas conservadas ✔ (aserciones explícitas en ambas suites de restauración) · restablecimiento sobre cuenta activa ✔ (SU-09) · cambio obligatorio en el siguiente acceso ✔ (`requiereCambioCredenciales=true` tras restaurar/restablecer) · suspensión con credenciales correctas ✔ (SU-05: 403 en login y en `/api/perfil`) · sesiones previas rechazadas tras suspender ✔ (SU-05/SU-06, `tokenValidAfter` +1 s) · reactivación sin recrear ni recuperar ✔ (SU-06) · bloqueo por falta de permisos admin ✔ (SU-01/02/03; también `requireAdmin` en restauración) · ausencia de secretos en registros y auditorías ✔ (SU-08 y redactado sistemático) · ausencia de regresiones auth/panel/U.G./U.S. ✔ (`npm test` completo verde; baselines SHA-256 antiguos **rotados deliberadamente** con justificación escrita en 6 archivos de prueba: las reglas congeladas ahora exigen «no suspendida»; bloques de matrículas y Aviso v4 **intactos** — RG-05 y Aviso siguen verdes).

**Limitación de entorno:** no hay Java en esta máquina → la **verificación dinámica** de `firestore.rules` en emulador oficial (`test:rules:emulator`) **no pudo ejecutarse**; la verificación es estructural/contrato (19/19) + revisión manual. Debe ejecutarse en CI/entorno con Java antes de autorizar cualquier deploy que incorpore estas reglas. **[Pendiente]**

## 6. Confirmación expresa — cero datos reales modificados **[Acreditado]**
- Ninguna cuenta, identidad (Firebase Auth), contraseña, UID, `auth_links`, rol, `personaId`, permiso, relación persona↔cuenta, cuadrante, servicio, patrulla, histórico ni dato real ha sido **leído, creado, modificado ni borrado** en esta integración.
- **Cero** escrituras hacia Firebase/Firestore/Auth reales: toda la suite opera sobre dobles en memoria y `fetch` simulado (proyecto `*-test`, tokens ficticios). Ninguna petición de red salió del sandbox hacia Google/Vercel/Firebase.
- No se ejecutó la restauración ni ninguna suspensión/reactivación/restablecimiento reales; no se crearon ni eliminaron identidades; no se tocó el 1811; la puerta EPERM sigue sin abrir; ningún dato existente fue migrado.
- **Vercel:** no se ha desplegado ni tocado; el conector activado **no implica autorización** y no se usó.
- **Git/GitHub:** commit local `db830d8` creado; **sin push, sin merge del PR #10, sin cambios en `666f438`, sin deploy**. El remoto permanece como estaba: PR #10 @ `666f438`.
- Respaldos sintéticos verificados; respaldo **real** previo sigue siendo requisito para cualquier paso 1 (sin cambios).

## 7. Limitaciones pendientes y riesgos detectados
1. **Producción no verificada** (por orden): el comportamiento real del owner-oauth depende del rol efectivo del propietario y de la respuesta de Identity Toolkit; recomendable **una cuenta testigo autorizada** tras tu orden. **[Pendiente]**
2. **Emulador de reglas pendiente** (Java ausente) — ver §5. **[Pendiente]**
3. **Rotación de 6 baselines SHA** (retiradaMatriculasYGoogleLogin.test.ts, clientFirebaseLoginFlowSuite.test.ts, phase2OrdinaryAuthSuite.test.ts, privacidadDescargasCuadrante.test.ts, recuperacionAccesoGeneral.test.ts, visualizacionCuadrantesAlias.test.ts) documentada en los tests; si rechazas el cambio en `firestore.rules`, puedo revertir reglas y baselines juntos — a cambio el bypass cliente directo seguiría abierto como hoy (el bloqueo duro server-side permanece intacto). **[Riesgo residual si reviertes]**
4. `requireAuth` bloquea también a **admins suspendidos**: la reactivación exige otro administrador (por diseño). Si queda un único admin y es suspendido, la salida es Firebase Console del propietario (documentado en §8A/plan). **[Riesgo operativo]**
5. Ventana análisis→aplicación: identidades nacidas en ella se rechazan (no se pisan) y aparecen en `failed[]` — requiere re-análisis; nunca sobrescritura silenciosa.
6. `tokenValidAfter` monótono (+1 s en suspensión): invalida también tokens del mismo segundo del actor; sin impacto funcional; irreversible hasta que el affected user vuelva a entrar.
7. **Firestore rules no se «despliegan» con este commit:** surten efecto solo cuando el deploy autorizado las publique; hasta entonces rige el bloqueo server-side (cumplido igualmente).
8. Huella del plan ligada a `includeRenamed`: cambiar ese flag tras el análisis invalida la aplicación (comportamiento buscado). `includeRenamed` rebasa el **email técnico** Auth, jamás el nombre visible en /cuentas.
9. **owner-oauth**: alcance `cloud-platform` con caducidad 1 h — obtener justo antes de la operación, no compartir, no pegar en chats; revocar el consentimiento si se filtra.
10. Sigue abierta la **contradicción histórica 15/16 vs 42/42** de la orden de recuperación (no la resuelve esta integración). **[Pendiente histórico]**
11. `dist/` se genera en local y queda fuera de git (convención del repo); nada que ocultar ni que publicar hoy.

## 9. Cierre y verificación en CI (orden de 2026-12-01, cierre)

- **Baselines corregidos:** son **6** archivos de prueba (no «7»): `retiradaMatriculasYGoogleLogin` (RG-04), `clientFirebaseLoginFlowSuite` (L-04), `phase2OrdinaryAuthSuite` (D-04), `privacidadDescargasCuadrante`, `recuperacionAccesoGeneral` (R-08), `visualizacionCuadrantesAlias` (VC-10). Todas las aserciones siguen siendo `assert.equal(hash, hash_esperado)` — misma fuerza, nuevo valor de reglas.
- **Prueba dinámica de Firestore (emulador oficial) EJECUTADA EN CI Y EN VERDE** el 2026-12-01 sobre este commit: push `d8ae1d9` y evento `pull_request` del PR #10 — job «Lint, Build, Tests y Emulador Oficial Firestore» ✓ (Java 21 + Firebase CLI 14.x; `npm run test:rules:emulator`):
  - Suite oficial Rules Emulator: **sin errores (332 aserciones verificadas)** — incluye la matriz NUEVA de suspensión individual (usuario y administrador suspendidos denegados en lecturas/escrituras operativas y Zero-IAM, bypass por claim ignorado, lectura de la propia cuenta permitida solo para informar del estado, y reactivación que restaura el acceso sin recrear);
  - Suite distribuida + respaldo >1 MiB: **298/298**;
  - Suite REST Zero-IAM: **17/17**.
- **Token OAuth:** precisión obligatoria añadida en `restablecimiento-administrativo-password-2026-12-01.md` §8A — que la aplicación descarte el token **no equivale a su revocación en Google** (caduca en ~1 h o se revoca en `myaccount.google.com/permissions`).
- **Identidades Auth ausentes (`RESTORE_CREATE_IDENTITY`):** endurecidas (`allowOverwrite=false`) pero **fuera de cualquier ejecución real** hasta autorización explícita posterior tras conocer el `/analisis`.

## 8. Alcance no ejecutado — espero tus instrucciones
No hice push, merge ni deploy; no actualicé el PR; no operé contra datos reales; no ejecuté restauración ni suspensiones. Tras tu revisión puedes indicarme, por ejemplo: **(a)** autorizar el push de `db830d8` (+ este informe) y actualización del PR #10; **(b)** ordenar/autorizar o no el deploy a producción; **(c)** confirmar la vía de activación del restablecimiento (owner-oauth puntual o service account del §8); **(d)** aprobar el plan de ejecución **real** de la restauración con respaldo previo y cuenta testigo; **(e)** o revertir la rotación de baselines/reglas si lo decides.
