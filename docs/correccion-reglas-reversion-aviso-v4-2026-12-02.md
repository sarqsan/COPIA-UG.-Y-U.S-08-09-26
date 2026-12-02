# Corrección Opción B — Incidencia «la aplicación se ve vacía (sin usuarios, sin cuadrantes, sin patrullas)»

**Fecha:** 2026-12-02 (UTC) · **Naturaleza:** investigación + corrección preparada en rama de trabajo. **NO se ha publicado, fusionado ni desplegado nada. Producción intacta. Datos reales no tocados.**

Rama de trabajo: `arena/3d42b7d1-copia-ug-y-u-s-08-09-26` (base `main` @ `941120e`).

Etiquetas: **[Acreditado]** evidencia directa en repo/CI · **[Probable]** patrón convergente pendiente de confirmación RO · **[Pendiente RO]** solo con token del propietario en Cloud Shell.

---

## 1. Causa raíz

**Cadena acreditada en código [Acreditado]:**

1. PR #9 (`f69a81a`, 2026-12-01) y PR #10 (`941120e`) ejecutaron la **reversión temporal** del Aviso de Protección de Datos v4 ordenada por el propietario: se desactivó el gate en cliente (`src/constants/featureFlags.ts` → `BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO = false`) y en el middleware del servidor. La constancia v4 dejó de ser registrable desde la UI (no existe pantalla de aceptación voluntaria en producción; el único modal de aceptación estaba desactivado).
2. La reversión **no re-publicó `firestore.rules`** [Acreditado: CI solo despliega Vercel; la publicación de reglas es manual; el documento `docs/reversion-temporal-alias-aviso-privacidad.md` dejó explícitamente abierto «reglas v4 siguen activas o no para lecturas directas del navegador… clave»].
3. `firestore.rules` en el repo (copia byte-exacta rotulada como `tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules`) **exige constancia v4** (`isDpAcceptedForUid`) en TODAS las funciones operativas: `isActiveUser`, `isAdmin`, `canReadOwnPersonaOrAdmin`, `canAccessAdminOrUnitGet/List`, `canAccessAdminOrUS/UG`, `canGet/List/Create/UpdateSolicitudCambio`, `canReadSignedDoc`, `canCreate/UpdateIncidenciaUG`, `canRead/CreateAusenciaUS`, `canGet/List/Create/UpdateNotificacion`, `canGet/List/WritePushBuzon`, `canCreateAuditLog`, `canCreatePatrullaAudit`, `canCuentaUpdateAccount` (rama admin).
4. Sin constancia v4 registrable ⇒ **todas** esas lecturas/escrituras devuelven `PERMISSION_DENIED` ⇒ los servicios cliente capturan el error **silenciosamente** y devuelven listas vacías o cachés/mocks [Acreditado: `personasService`, `cuadranteService`, `cambiosService`, `patrullaService` solo `console.warn`].
5. Síntomas resultantes, uno a uno:
   - «No hay usuarios» — `GET /cuentas` por el navegador requiere `isAdmin()`, que exigía DP ⇒ denegada. `cuentasService.getCuentas()` **caía además en datos ficticios** (`generateInitialMockCuentas(generateInitialMockPersonas())`: admin1/admin2 `@grupo.local` + plantillas sintéticas) ⇒ «únicamente la cuenta del administrador principal y cuentas ficticias».
   - «Sin cuadrantes ni patrullas» — `canAccessAdminOrUnit*` exigía DP ⇒ denegadas; `asegurarCuadranteInicial` está neutralizada (`return null`), no se recrean datos.
   - «Se puede iniciar sesión» — `/api/auth/login` y `/cuentas/{self}` **no** exigían DP (lectura propia con `isSelfAccount`) ⇒ login OK.
   - «Cuenta del administrador principal visible» — idem: la lectura de la propia cuenta sí pasa (sin DP), y el fallback mock mostraba admin1/admin2.
6. **Vía en cliente por la que se escapa la corrección de la reversión [Acreditado]:** `src/firebase/context.tsx` cargaba personas en la restauración de sesión solo si `dpStatus.aceptadoVigente` (residuo del gate no incluido en la reversión). Corregido en esta rama (`sesionPermiteCargarPersonas`, coherente con el interruptor).

**Hipótesis vivas pendientes de confirmación RO [Pendiente RO]:**

- H1 (principal, coherente con todos los síntomas): la base de datos **sí conserva** los documentos reales, pero las **reglas de producción** siguen siendo las del gate v4 (o equivalentes) ⇒ lectura denegada ⇒ app vacía.
- H2 (a descartar en paralelo): además hubo pérdida/vaciado real (contadores a cero) — no explicaría por sí solo «cuentas ficticias» ni la existencia del administrador, pero debe comprobarse antes de tocar nada.
- H3: la producción sirve un build distinto del esperado (deploys previos, env vars apuntando a otra base). Vercel connector: **Access denied** en `list_deployments`/`list_env_vars`/`list_projects` (permisos de lectura insuficientes) ⇒ no comprobable desde aquí.

**Lo que NO se puede acreditar desde este entorno:** el contenido exacto de las reglas efectivamente desplegadas (nunca se han publicado reglas desde CI; su versión real solo la muestra Firebase Console/Cloud Shell) y los contadores de colecciones (sin credenciales de servicio ni egreso a Google desde el sandbox). Ver §3 y §11 para el procedimiento RO exacto.

## 2. Proyecto y entorno [Acreditado]

| Pieza | Valor |
|---|---|
| Proyecto Firebase | `startup-sanctuary-sln7n` (`.firebaserc` `projects.default`) |
| Base de datos | **nombrada** `ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13` (`firebase.json` → target `firestore[0].database`; `src/firebase/config.ts` → `FIRESTORE_DATABASE_ID` desde `firebase-applet-config.json`; `server/firestoreRestClient.ts` `readConfiguredFirestoreDatabaseId()` con fallback a web client config; **no** existe `databases` hardcodeado en `zeroIamServerStore.ts`) |
| Cliente | `src/firebase/config.ts` (SDK Firestore con nombre de BD del applet config) |
| Servidor Vercel (serverless) | Zero-IAM: opera bajo el **ID token del usuario**; sin Admin SDK en producción; fallback web client idéntico (`server/firebaseWebClientConfig.ts`) |
| Auth | Firebase Auth con custom tokens del servidor (R-02) |
| Despliegue de reglas | **Manual** (Console/CLI). CI no toca reglas ni producción |
| Despliegue de app | Vercel desde GitHub (`main`); ramas `arena/**` solo ejecutan CI (lint, build, tests, emulador) |
| Entorno de trabajo | `arena/3d42b7d1-copia-ug-y-u-s-08-09-26` (rama activa, base `941120e`) |

## 3. Estado real de las colecciones — comprobación RO requerida [Pendiente RO]

Desde este entorno **no se ha ejecutado ninguna consulta a producción** (sin credenciales y egreso bloqueado; Vercel/Firebase sin permisos). Para cuantificar el daño, el propietario puede ejecutar en **Google Cloud Shell** (solo lectura, ninguna escritura):

```bash
# 0. Autenticación y proyecto (una vez)
gcloud auth login
gcloud config set project startup-sanctuary-sln7n
DB=ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13

# 1. Descripción de la base (existencia, tipo, ubicación)
gcloud firestore databases describe --database="$DB"

# 2. Contadores por colección (aggregation query v1; añadir "allDescendants": true para servicios)
TOKEN=$(gcloud auth print-access-token)
for C in cuentas personas cuadrantes patrullas solicitudes_cambio notificaciones \
         aceptaciones_proteccion_datos incidencias_ausencia ausencias_us \
         imaginarias_activadas_us decisiones_alias propuestas_alias \
         directorio_operativo respaldos_sistema auditLogs; do
  N=$(curl -s -X POST \
    "https://firestore.googleapis.com/v1/projects/startup-sanctuary-sln7n/databases/${DB}:runAggregationQuery" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"structuredAggregationQuery\":{\"aggregations\":[{\"alias\":\"n\",\"count\":{}}],\"structuredQuery\":{\"from\":[{\"collectionId\":\"$C\"}]}}}" \
    | python3 -c 'import sys,json
try:
  d = json.load(sys.stdin)
  print(d[0]["result"]["aggregateFields"]["n"]["integerValue"])
except Exception:
  print("ERROR")')
  echo "$C => $N"
done

# 3. Subcolección servicios (collection group)
curl -s -X POST \
  "https://firestore.googleapis.com/v1/projects/startup-sanctuary-sln7n/databases/${DB}:runAggregationQuery" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"structuredAggregationQuery":{"aggregations":[{"alias":"n","count":{}}],"structuredQuery":{"from":[{"collectionId":"servicios","allDescendants":true}]}}}'

# 4. Reglas efectivamente desplegadas (nombre + contenido actual)
gcloud firestore databases describe --database="$DB" --format='value(name)'
# Las reglas NO se describen por CLI; ver en Console:
#   Firebase Console → Firestore Database → seleccionada la base DB → pestaña «Reglas»
#   (comparar con el fichero del repo; exportar con «Publicar/Copiar» para auditoría previa)
```

Interpretación:

- Contadores **> 0** ⇒ **H1 confirmada**: hay datos; el bloqueo es de reglas ⇒ la corrección de esta rama + publicación de reglas restaura la visibilidad **sin tocar un solo documento**.
- Contadores **== 0** (o anómalamente bajos vs respaldo) ⇒ **H2**: antes de publicar nada, parar y planificar restauración desde respaldos (`respaldos_sistema`, `docs/restauracion-*`). **No restaurar por defecto.**

Preguntas agregadas sin datos personales que conviene registrar: `cuentas` activas totales, `cuentas` con `activo==true`, `personas` activas, `cuadrantes` por `tipoServicio`, `solicitudes_cambio` por estado, `aceptaciones_proteccion_datos` por `version`. Ninguna de estas lecturas expone nombres ni correos.

## 4. ¿Siguen existiendo cuentas y datos históricos?

**No acreditable desde aquí [Pendiente RO].** Lo que sí acredita la evidencia:

- La reversión **no contiene ninguna operación de borrado** [Acreditado: diff del PR #9/#10 solo toca featureFlags/cliente/middleware/UI; `docs/reversion-temporal-alias-aviso-privacidad.md` documenta que no borra constancias].
- **Ningún CI ni script de esta rama ejecutaba `deleteDoc`/`batch.delete` sobre producción** [Acreditado: NC-10.2 en suite: cero `deleteDoc(`/`batch.delete(` en `src/`; las suites corren contra emulador/memoria].
- El patrón «app vacía + propia cuenta visible + cuentas ficticias» **no requiere** pérdida de datos: la denegación de lectura por reglas lo explica completo [Acreditado].
- La restauración de credenciales/B1 del 2026-12-01 fue ejecutada por el propietario en Cloud Shell (no reproducible aquí).

Conclusión honesta: **muy probablemente los datos existen** (gate de reglas), pero la única respuesta admisible exige los contadores RO del §3. Si fuesen cero, hay que tratarlo como pérdida real y restaurar por procedimiento distinto (nunca en esta incidencia).

## 5. Condiciones concretas que provocan los rechazos [Acreditado en repo]

En `firestore.rules` (repo, idéntico a `tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules`):

| Retira | Dónde |
|---|---|
| `isDpAcceptedForUid(uid)` | `isActiveAccountByUid`, `canReadOwnPersonaOrAdmin`, `canAccessAdminOrUnitGet/List`, `canAccessAdminOrUS/UG`, `canGet/List/Create/UpdateSolicitudCambio`, `canReadSignedDoc`, `canCreate/UpdateIncidenciaUG`, `canRead/CreateAusenciaUS`, `canGet/List/Create/UpdateNotificacion`, `canGet/List/WritePushBuzon`, `canCreateAuditLog`, `canCreatePatrullaAudit`, `canCuentaUpdateAccount` (admin), `isAdmin` |
| `hasAcceptedCurrentDataProtection()` | `isActiveUser` |
| `isDpDocAccepted`, `isDpAcceptedForUid`, `aceptacionPdPath(For)` | helpers dedicados al gate (borrados) |

`/aceptaciones_proteccion_datos` **conservan intactos**: esquema v4 con `textoSha256` exacto, inmutabilidad, actualización solo v3→v4 legítima. Nada de eso era registrable ya; se conserva como registro histórico y por defensa en profundidad.

Colecciones operativas afectadas por el gate (todas): `personas`, `cuadrantes` (+`/servicios`), `ciclos`, `solicitudes_cambio`, `documentos_(cambios_)firmados`, `incidencias_ausencia`, `ausencias_us`, `imaginarias_activadas_us`, `compensacion_imaginarias_us`, `notificaciones`, `fcmTokens` (raíz), `patrullas`, `patrullas_config`, `matriculas_*` (admin), `configuracion_sistema`, `envios_email_cambios`, `respaldos_sistema` (+`/fragmentos`), `directorio_operativo`, `ausencias_us_cupos`, `push_buzones`, `auditLogs`, `patrullas_audit`, `auth_links` (list admin), `cuentas` (list/get admin; update admin privilegiado), `matriculas_indice_verificacion` (get US), `decisiones_alias`/`propuestas_alias` (update/admin).

## 6. Diferencias reglas desplegadas vs repositorio

| Fuente | Estado |
|---|---|
| Repo `firestore.rules` @ branch (post-corrección) | Sin exigencia de constancia v4; suspensión/aislamiento/inmutabilidad intactos (SHA-256 `01e48da5…`, ver RG-04/L-04 actualizados) |
| Repo `firestore.rules` @ `main` (`941120e`) | Gate v4 completo (SHA-256 `741d3783…`, fixture rotulado) |
| Reglas **efectivamente desplegadas** en la base nombrada | **[Pendiente RO]** — no observable desde este entorno; CI no publica reglas; la publicación exige Console/Cloud Shell del propietario |

Si §3/#4 muestran contadores > 0 y §2 de la app real sigue vacía tras republicar la corrección, entonces las reglas desplegadas eran distintas del repo (p. ej. publicación parcial) — esa verificación solo puede hacerla el propietario comparando el texto publicado en Console con `firestore.rules` de esta rama.

## 7. Corrección preparada (Opción B) — condición por condición

**Retirada:** la conjunción `isDpAcceptedForUid(uid)` (y `hasAcceptedCurrentDataProtection()` en `isActiveUser()`) de **todas** las funciones operativas listadas en §5.
**Reemplazo:** nada se relaja aguas abajo: cada función conserva `isSignedIn()`, `exists(p)` (cuenta en BD), `cuentaIsActive(...)` (o `isCuentaActiveByUid`) y — según el caso — `cuentaIsAdmin`, `cuentaUnit`, `cuentaPersonaId`. El **bloqueo por suspensión individual** (`accesoSuspendido == true`) sigue efectivo incluso sin constancia v4 (probado en emulador, casos B10–B12 y sección «Suspensión»).
**Lo que NO se reintrodujo:** Aviso v4 obligatorio; botón/acceso con Google; matrículas; cambios en cuadrantes/patrullas/permutas.
**Inmutabilidad y mínimo privilegio conservados:** `default-deny` final; `mensajes_chat` cerrado; `auditLogs`/`respaldos_sistema`/constancias v4 inmutables; `/cuentas` lista blanca de campos para auto-actualización (solo `ultimoAcceso` / `tokenValidAfter` monotónico / `requiereCambioCredenciales=false`); listados sin predicado de unidad denegados (`where tipoServicio==…` obligatorio); usuarios ordinarios solo leen su cuenta/ficha.

**Archivos modificados (rama):**

- `firestore.rules` — retirada quirúrgica del gate DP (21 líneas netas).
- `tests/firestoreRulesVerification.test.ts` — FR-08 reescrito a la nueva garantía (SÍ exige `isActiveUser()` sin DP + cuenta activa; SÍ conserva esquema/inmutabilidad de constancias).
- `tests/firestore.rules.emulator.test.mjs` — expectativas actualizadas (usuario sin constancia opera con aislamiento; suspendido sin constancia sigue bloqueado; admin heredado opera; queries reales `where` verificadas).
- `tests/opcionBAvisoV4.emulator.test.mjs` (**nuevo**) — FASE A con las reglas de `main` (fixture) **reproduce el fallo** (A1–A5); FASE B valida la corrección y 17 controles (B1–B17).
- `tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules` (**nuevo**) — copia byte-exacta de las reglas pre-corrección (referencia/rollback).
- `package.json` — `test:rules:emulator` incluye la nueva regresión.
- Baselines SHA-256 rotadas con justificación en `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`.
- Cliente: `src/firebase/context.tsx` (residual gate en restauración de sesión), `src/services/{personasService,cuadranteService,cuentasService,cambiosService,patrullaService}.ts` (diagnóstico + **cero sustitución silenciosa por datos ficticios en `getCuentas`**), `src/services/dataAccessDiagnostics.ts` (**nuevo**, sin PII), `src/components/layout/DataAccessIssueBanner.tsx` (**nuevo**), `src/components/layout/AdminLayout.tsx` (integración del banner; **el resto del archivo conserva el WIP de alias sin mezclar en el commit**), `src/pages/LoginPage.tsx` (sesión Google-recovery no administradora: aviso + «Cerrar sesión», nunca formulario inútil).

## 8. Rama y commits

- Rama: `arena/3d42b7d1-copia-ug-y-u-s-08-09-26`
- Commits de la incidencia:
  1. `939ab99` — `fix(acceso): Opción B — retirar exigencia de constancia Aviso v4 en firestore.rules`
  2. `9f4e9e0` — `fix(admin): diagnóstico diferenciado y mensajes ante fallo de lectura de datos`
  3. Addendum de verificación CI (este commit)
- **CI verde confirmado** en push de la rama — run `46828223898` (GitHub Actions, «Verificación CI y Emulador Oficial Firestore Rules»): lint, build, `npm test` **y la suite oficial del emulador (Rules + distribución + respaldo >1 MiB), con el Java 21 del runner**, todo en verde, incluida la regresión `tests/opcionBAvisoV4.emulator.test.mjs` (FASE A reproduce el bloqueo de producción con las reglas de `main`; FASE B valida la corrección y los controles B1–B17).

## 9. Resultados de validación

| Prueba | Resultado |
|---|---|
| `npm run lint` (tsc --noEmit) | **PASS** |
| `npm run build` (vite + esbuild) | **PASS** |
| `npm test` (37 suites restauración/backups/permutas/seguridad/reglas/alias/recuperación/…) | **PASS — 0 FAIL** |
| `npx tsx tests/firestoreRulesVerification.test.ts` | **PASS 19/19** |
| Emulador Firestore (`firestore.rules.emulator` + `opcionBAvisoV4.emulator` + distribuido + REST) | **PASS en CI** (run `46828223898`, step «Suite oficial del Emulador Firestore (Rules + Distribuido + Respaldo >1 MiB)»). No ejecutable en el sandbox local (sin JRE); CI instala Java 21 + `firebase-tools`. |

Compromisos de la suite nueva: A1–A5 reproducen exactamente el escenario desplegado (denegación con gate v4); B1–B17 demuestran corrección + suspensión + aislamiento + default-deny con la regla nueva.

## 10. Confirmación expresa de no modificación de producción

- **Cero** operaciones de escritura sobre producción (Firestore, Auth, reglas, despliegues).
- **Cero** cambios en cuentas, contraseñas, UID, roles, `auth_links`.
- **Cero** publicaciones de reglas. **Cero** fusiones/PRs creados por esta incidencia.
- **Cero** restauraciones ni importaciones.
- Producción (`copia-ug-y-us.vercel.app`) solo recibió —por parte del propietario fuera de este trabajo— el build actual de `main`; esta rama **no** está desplegada.
- El emulador corre en proyecto `demo-ug-us-rules-test` aislado; ningún test toca la base real.
- Vercel connector: solo `get_authenticated_user` (lectura); `list_deployments/list_env_vars/list_projects` → **Access denied** (registrado; no reintentado).

## 11. Instrucciones precisas para autorizar y publicar (en orden)

**Paso 0 — Veredicto RO (§3).** Contadores > 0 ⇒ seguir. Contadores == 0 ⇒ parar y escalar a plan de restauración.

**Paso 1 — Revisión del diff y CI.**
```bash
git fetch origin
git checkout arena/3d42b7d1-copia-ug-y-u-s-08-09-26
git log --oneline -3
# CI (automático al push de la rama): verificar job «verify-and-emulator» en verde en GitHub Actions
gh run list --branch arena/3d42b7d1-copia-ug-y-u-s-08-09-26 --limit 3
```

**Paso 2 — Autorizar la fusión a `main`** (despliega Vercel) y/o la publicación de reglas. Son **dos actos distintos**:

- **2a. Fusionar la rama** (requiere autorización del propietario): `gh pr create … && gh pr merge <n> --merge` (o desde la UI). Vercel despliega `main`. La app **no** vuelve a la normalidad hasta el paso 2b (las reglas publicadas siguen con el gate).
- **2b. Publicar las reglas corregidas** (requiere autorización expresa del propietario):
  ```bash
  gcloud auth login   # propietario
  firebase deploy --only firestore:rules --project startup-sanctuary-sln7n \
    --database ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13
  # (usa el firestore.rules de esta rama; firebase.json ya apunta a la base nombrada)
  ```
  Alternativa manual (sin CLI): Firebase Console → seleccionar la base nombrada → «Reglas» → pegar `firestore.rules` de la rama → **Publicar**.

**Paso 3 — Verificación post-publicación** (con la sesión del propietario): entrar → panel admin: datos reales visibles; sin banner rojo; «Cuentas de acceso» lista cuentas reales (o mensaje diferenciado, nunca ficticias); cuenta ordinaria de prueba ve su ficha/cuadrantes; cuenta suspendida (si existe) sigue bloqueada.

**Rollback:** re-publicar el fixture `tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules` (idéntico a `main` actual). Aviso: ese rollback **devuelve la app a vacía** porque el cliente desplegado ya no registra constancia v4; el rollback real exigiría además reactivar `BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO = true` y desplegar. Esta dependencia está documentada y es deliberada: el propietario ordenó la reversión y esta corrección la alinea con las reglas.

**Lo que esta autorización NO cubre:** publicar por su cuenta `main` desde esta sesión (no autorizado), tocar cuentas o datos, ni la recuperación individual de «la cuenta de la fotografía» (§12).

## 12. Cuenta de la fotografía («acceso de recuperación externo (Google)»)

- **Naturaleza [Acreditado en código]:** sesión Firebase **persistida** en el navegador (Auth guarda la sesión entre visitas) con contexto de recuperación externa (Google), no con la identidad ordinaria usuario/contraseña. La pantalla «Cambio Obligatorio de Contraseña» **nunca puede** cambiarla desde ese contexto (el servidor responde `EXTERNAL_PROVIDER_PASSWORD_MISMATCH`): hacerlo implicaría tocar la cuenta de Google del usuario, expresamente prohibido.
- **Estado asociado:** cuenta pendiente de «Activación de acceso ordinario» (alta ordinaria con contraseña temporal + primer acceso con cambio obligatorio) por un administrador. Sin ese acto, la cuenta no tiene vía ordinaria usable. **No se ha modificado nada de esa cuenta.**
- **Corrección en esta rama (solo UI):** en ese estado se muestra un mensaje claro y el botón «Cerrar sesión»; ya no se presenta un formulario condenado a fallar. El botón «Acceder con Google» **sigue retirado**.
- **Resolución operativa (tras recuperar la visibilidad de datos, con autorización aparte):** administrador → panel «Cuentas de acceso» → cuenta → «Activación de acceso ordinario» → entregar credencial temporal → el usuario entra y define su contraseña.
- **No verificar hasta entonces** el estado Auth real de la cuenta (sin acceso RO desde aquí).

## 13. Mensajes diferenciados en la aplicación (parte 6 de la orden)

- `src/services/dataAccessDiagnostics.ts` — registro central (fuente → tipo → mensaje seguro, **sin datos personales**): `permission-denied` (reglas/permisos), `unavailable` (conexión/disponibilidad), `misconfigured` (proyecto/BD/config). Las consultas con éxito limpian su diagnóstico.
- `src/components/layout/DataAccessIssueBanner.tsx` — banner en el panel admin con **cuatro estados diferenciados**:
  - **a)** sin fallo y sin documentos: «No hay documentos que mostrar…» (slate, `role="status"`).
  - **b)** `unavailable`: «No se han podido consultar los documentos…» (ámbar).
  - **c)** `permission-denied`: «Acceso rechazado por las reglas de acceso de la base de datos…» (rojo).
  - **d)** `misconfigured`: «Error de conexión o configuración con la base de datos…» (ámbar, icono distinto).
  - Siempre indica fuentes afectadas y que **los datos no se han perdido** + «no crees ni modifiques datos».
- **Cuentas ficticias ya no se sustituyen en silencio:** `getCuentas()` ante denegación/vacío devuelve caché o **lista vacía** (jamás `generateInitialMockCuentas`); usuarios verían el banner correspondiente, no plantillas sintéticas.
- `personas/cuadrantes/solicitudes/patrullas` reportan su estado al mismo diagnóstico central.

## 14. Trabajo no mezclado (WIP de permutas/alias, intacto)

Sin ningún cambio propio: `src/components/admin/RevisionAliasAdminPanel.tsx`, `src/components/common/Sidebar.tsx`, `src/components/notificaciones/NotificacionesModal.tsx`, `src/types/index.ts`, `src/services/aliasPropuestasService.ts` y **las porciones de alias del `AdminLayout.tsx` no entran en el/los commit(s) de esta incidencia**.
