# RECUPERACIÓN INTEGRAL DEL ACCESO U.G./U.S. — Estado, discrepancias y plan individualizado

**Fecha:** 2026-12-01 (UTC) · **Naturaleza:** verificación de evidencias + plan individualizado a PRIORIDAD ABSOLUTA (acceso) · **Ninguna operación de recuperación ejecutada todavía.**

Etiquetas de fiabilidad: **[Acreditado]** (evidencia directa) · **[Probable]** (patrón consistente, pendiente de confirmación) · **[Pendiente — falta acceso RO/credenciales]** (solo el propietario con Google Cloud Shell puede ejecutar) · **[Sintético]** (datos de demostración del repo; NO es producción).

**Secretos:** no se han leído, copiado ni persistido credenciales reales. Este documento no contiene contraseñas, hashes ni correos personales. Las identidades se citan por clase y perfil, nunca por dato personal.

---

## 1. Qué se ha hecho en esta intervención

| Acción | Resultado |
|---|---|
| Verificación de capacidades del entorno | **Sin `gcloud`, sin Firebase CLI, sin `firebase-admin` operativo, sin service account** (ni en env ni en disco). Arquitectura **Zero-IAM**: el servidor nunca tiene Admin SDK; opera bajo el ID token del usuario y las reglas. El acceso a producción **exige** la cuenta OAuth2 del propietario en Google Cloud Shell. |
| `npm ci` (entorno local) | OK (574 paquetes) — habilita pruebas sintéticas locales; no toca producción. |
| API GitHub (solo lectura): PRs #1–#9, `deployments`, `runs`, `issues` | Deploy producción **8196861975** → `f69a81a`, 2026-12-01T13:25:46Z, `success`. Previos: prod `ebb3254` 12:44; previews 12:17/12:20. CI = emulador; **ningún CI lee producción**. `gh issue list` → vacío. |
| Conector Vercel (cuenta habilitada en esta sesión) | `list_teams` → `{"teams": []}`; `list_deployments` → **Access denied** (sin permisos). No reintentado; producción acreditada por API de GitHub. |
| Lectura de código/scripts locales | `estado-b1`, `continuar-b1`, `prepararImportacionAuthB1.ts`, `diagnosticoA9UsSoloLectura.mjs` inspeccionados: **100% SOLO LECTURA** o idempotentes con guards; todos exigen token OAuth2 del propietario (`GOOGLE_OAUTH_ACCESS_TOKEN` o `gcloud auth print-access-token`) y, `estado-b1` además, el **directorio privado de respaldo** del propietario (`assertPathOutsideGitRepository`). |
| Semillas del repo | **[Sintético]** (`seedService.ts`: GARCÍA… ORTIZ / CAMPOS… BENÍTEZ; admin1/admin2 `@grupo.local`). **El repo NO contiene el censo real.** |
| Operaciones contra producción | **NINGUNA** (sin sign-in, sin escrituras, sin sondeos: requieren token del propietario y egreso a Google, bloqueados aquí). |

**Conclusión de capacidad:** desde este entorno **no es posible** producir el inventario individual real (Firebase Auth + `/cuentas` + `auth_links` + `personas` + `directorio_operativo`) ni comprobar accesos reales. Todo dato de perfil queda como **[Pendiente — falta acceso RO]** hasta que el propietario ejecute los comandos de §7 en Cloud Shell y entregue los contadores anonimizados. **No se presentan cifras parciales como inventario completo.**

---

## 2. Reconciliación de evidencias (sin elegir versión sin comprobar)

| Afirmación | Fuente | Estado |
|---|---|---|
| «15/16 identidades U.S. canónicas, 1 no canónica, destino libre» | `docs/opcionB-us-a9-1.md` (sondeo 2026-11-30, código `418af07`) | **No verificable hoy** (sondeo requiere `gcloud`; ausente). |
| «42/42 canónicas, 0 no canónicas, 0 sin candidato (U.G.+U.S.)» | Cuerpo del PR #8 (2026-12-01, `ca77891237`; y `dd37c4f6`/«verificado 42/42») | **No verificable hoy**; mismo requisito. **Contradicción abierta frente al informe anterior** — no se da por buena ninguna. |
| «B1 ejecutado exclusivamente por el propietario» | Cuerpo PR #8 (commits `d0cb7faabc` guards, `dbfab75d9d` `estado-b1`/`continuar-b1`) | **Afirmado, no acreditado aquí.** Solo el respaldo privado previo + `estado-b1` (§7.1) lo acreditará. |
| «B2 ejecutado» | — | **No consta en ninguna fuente.** Previsiblemente **sin ejecutar** → cuentas históricas sin identidad Auth previa siguen rechazadas por diseño. |
| Identidad U.S. modificada por recomendación previa (≠ Aracil) | Orden del propietario (2026-12-01) | **No identificable** en repo/PR/issues (clon shallow; ningún commit de renombrado; la vía UI (`CuentaModal` → `updateAccountFields`) no deja rastro en git). **No debe confundirse con Aracil.** Su `username` actual es la única vía de login válida. |
| «Aracil (U.S.) sigue fallando; usa `aracilrol1`» | Informe ampliación 2026-12-01 + orden | Identificador de trabajo acreditado como el que Aracil teclea; **causa individual no acreditada** (¿existe `aracilrol1` en Auth? ¿importó B1 su hash?). |
| «Mira (U.G.)» | Informe ampliación | Mismo patrón, unidad U.G. **No acreditada.** |
| Otros usuarios con problemas de acceso | Orden (sin nombres) | **No identificables** en fuentes; issues vacíos. |
| Producción sirve `f69a81a` con PR #9 (interruptor Aviso OFF) | Deployments API GitHub | **[Acreditado]** (8196861975 success; previo prod `ebb3254`). |
| `firestore.rules` vigentes en el DB | No desplegadas por CI; estado actual desconocido desde aquí | **[Pendiente]** — clave §5 (reglas v4 siguen activas o no para lecturas directas del navegador). |

**Implicación:** el diagnóstico de autenticación sigue en «paso 1 acreditado (Firebase rechaza la pareja); etiología por cuenta pendiente». Ninguna discrepancia se resuelve sin las comprobaciones RO de §7.

---

## 3. Inventario completo de identidades — estructura y estado por perfil

El inventario real tiene estas fuentes, todas **RO** y del propietario:

1. `estado-b1` (§7.1) → contadores: activos totales, recuperados en Auth (UID directo), pendientes por algoritmo, vínculos creados/pendientes/conflicto, preservadas 14 preexistentes, total Auth actual, datos modificados vs backup (debe ser **0**).
2. Sondeo A9 multiunidad `node scripts/diagnosticoA9UsSoloLectura.mjs --unidad=todas` (§7.2) → `cuentasUsA9_noCanonico` / `cuentasUGA9_noCanonico`, `cuentasUsA9_ningunCandidato` / UG, Q1–Q5 por candidata.
3. `auth:export` RO (Firebase Console → Authentication → «⋮ Export Users») o listado desde Cloud Shell → conteo de identidades Password.
4. Listado RO de `/cuentas` y `/auth_links` (JSON) → UID, `username`, `activo`, `rol`, `tipoServicio`, `personaId`, `requiereCambioCredenciales`, `tokenValidAfter`.

### 3.1 Tabla por perfil (estado real: PENDIENTE)

| Perfil | Cuentas inventariadas | Existencia identidad Auth | Email/Password habilitado | Identidad en `/cuentas` | Operativa compatible (canónica `<user>@grupo.local`) | `auth_links` correcto | UID ↔ persona histórica | Contraseña actual válida | Inconsistencias | Puede entrar |
|---|---|---|---|---|---|---|---|---|---|---|
| Arquero (ADMIN principal) | **PENDIENTE** | Desconocida (por diseño no existía; provisionar-admin no consta ejecutado) | n/d | Sí (semilla/real en prod) | n/d | n/d | n/d (cuenta admin sin persona) | **No hay contraseña que validar hoy** | Sin identidad ordinaria | **NO** (sin identidad) |
| ADMIN2 (ADMIN) | **PENDIENTE** | Probable B1 | PENDIENTE | Sí | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE |
| Rol 1 U.G. | **PENDIENTE** | Probable B1 (cuentas con hash histórico) | PENDIENTE | Sí | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE |
| Rol 2 U.G. | **PENDIENTE** | Probable B1 | PENDIENTE | Sí | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE |
| Rol 1 U.S. | **PENDIENTE** (A9 histórico: 16 evaluadas 2026-11-30) | Probable B1 | PENDIENTE | Sí | 1 no canónica según informe 11-30; **contradicho 42/42** | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE |
| Rol 2 U.S. | **PENDIENTE** | Probable B1 | PENDIENTE | Sí | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE |
| Aracil (U.S., `aracilrol1`) | 1 | **PENDIENTE** | PENDIENTE | Sí | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | Handle ≠ «display-name»محتمل | PENDIENTE |
| Mira (U.G.) | 1 | **PENDIENTE** | PENDIENTE | Sí | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE |
| Cuenta U.S. renombrada (≠ Aracil) | 1 | **PENDIENTE** | PENDIENTE | Sí (username actual = único válido) | PENDIENTE | PENDIENTE | PENDIENTE | PENDIENTE | `username` cambiado respecto al original | PENDIENTE |

**Únicas cifras con algún respaldo documental (sin confirmar en producción):** 16 identidades Rol 1/2 U.S. evaluadas por el sondeo A9 (2026-11-30); 14 identidades preexistentes en Auth preservadas por B1 según la documentación del propietario; «42/42» según cuerpo PR #8 (total ambas unidades según ese mensaje); 0 issues documentados; ~2 cuentas nombradas individualmente (Aracil, Mira) + Arquero/ADMIN2 + 1 US renombrada.

### 3.2 Checklist por identidad (a rellenar RO, sin datos personales en informes generales)

Para **cada** cuenta: (a) existe `/cuentas/{uid}` y `activo`; (b) `username` y `email` canónico; (c) identidad Auth `{uid}` con `password` proveedor y email canónico idéntico; (d) `auth_links/{firebaseUid}` → `cuentaUid` == uid; (e) `personaId` → persona con unidad/empleo correctos; (f) `rol` coherente (ADMIN/USUARIO); (g) `requiereCambioCredenciales`, `tokenValidAfter`; (h) Aviso v4 (`aceptaciones_proteccion_datos/{uid}` o claim `pdVersion`); (i) prueba controlada de acceso (§5).

---

## 4. Plan de recuperación por fases

> Regla transversal: **parada y no continuar el lote** ante cualquier error; respaldo verificado ANTES de cualquier escritura; ningún UID, `auth_links`, rol, unidad, username ni histórico se toca fuera del paso exacto aquí descrito; nada masivo sin acreditación por identidad.

### Fase A — Recuperación sin pérdida de credenciales (B1)

Objetivo: confirmar **qué identidades históricas quedaron recuperadas con B1** y evitar re-ejcuciones.

1. Propietario ejecuta §7.1 (`estado-b1`). Salida esperada: `estadoB1` ∈ {`COMPLETADA`, `INTERRUMPIDA_PARCIAL`, `NO_INICIADA`} + cuadro §7.1. Si `COMPLETADA`: **no repetir B1**. Si `INTERRUMPIDA_PARCIAL`: identificar exactamente qué cuentas quedaron fuera por algoritmo (`pendientesPorAlgoritmo`) y si son `NO_HASH` (→ Fase B) u otra causa.
2. Clasificación por cuenta de la salida:
   - Recuperada (Auth password + email canónico + `auth_links` OK) → **no tocar**.
   - `NO_HASH` (nunca tuvo hash histórico) → Fase B (B2 individual).
   - Hash incompatible/pendiente → revisar clasificación exacta (`SHA256`, `PBKDF2`, `SCRYPT`, desconocida) antes de decidir; **no importar de nuevo** identidades que B1 ya recuperó (`continuar-b1` es idempotente: re-ejecutar **solo** bajo orden expresa del propietario tras ver `estado-b1`).
   - Correo no canónico (A9) → **Opción B individual** (`docs/opcionB-us-a9-1.md`, un único write del email técnico, reversible) — **solo** con precheck destino libre y autorización del propietario, cuenta a cuenta, jamás en lote.
3. Cuentas testigo por unidad (propietario elige 1 Rol 1 y 1 Rol 2 de cada unidad + ADMIN2): verificación real de acceso (§5.3) — **sin** probar cuentas ajenas.

### Fase B — Recuperación individual de cuentas restantes (B2 individual)

Aplica a las que Fase A clasifique como no recuperables preservando hash (básicamente `NO_HASH`).

1. Correspondencia inequívoca por cuenta: `/cuentas/{uid}` ↔ persona ↔ unidad ↔ rol ↔ username canónico; **sin** duplicados en Auth para ese email (precheck tipo Opción B).
2. Consecuencias previas a cualquier B2 (comunicar al propietario ANTES de ejecutar): contraseña **temporal nueva** entregada por canal privado del propietario; `requiereCambioCredenciales=true`; la contraseña histórica deja de existir (no aplicable en NO_HASH); sessions invalidadas.
3. Ejecución individual con `--confirmar-b2` y confirmación por cuenta (`runFaseActivarB2`); **jamás en lote** sin revisión identidad a identidad; registro en anexo privado del propietario.
4. Verificación post: sign-in con temporal → cambio obligatorio → prueba real del perfil (§5.3).

### Fase C — Arquero (ADMIN principal)

**Primero comprobar si existe identidad administrativa histórica recuperable. No crear nada todavía.**

1. `estado-b1` dirá si `admin1@grupo.local` (o equivalente) sobrevivió preservada (de las 14 preexistentes) y si los vínculos de admins están íntegros; el backup previo a B1 + comparación de Auth (`identidadesPrevias*`) revela alteraciones.
2. Si existe identidad admin histórica y Auth la acepta (witness del propietario): **NO crear** administrador nuevo; ruta ordinaria `/api/auth/change-password` o activación `ADMIN_SELF_PASSWORD` desde sesión abierta. UID, vínculos, históricos: intactos.
3. Si **no** existe identidad admin histórica utilizable: **DETENERSE** y presentar al propietario, antes de ejecutar nada: (i) por qué no es recuperable, (ii) procedimiento exacto de creación controlada (`POST /api/admin/cuentas/provisionar-admin` o `--fase=crear-arquero --confirmar-arquero`): identidad **nueva** (UID nuevo, contraseña temporal CSPRNG efímera de primer acceso, cambio obligatorio, **cero** modificación de históricos, históricos siguen referenciando «Administrador 1» como ficha), (iii) consecuencias (Arquero pierde «continuidad» de UID si esperamos a uno inexistente), (iv) rollback no aplicable a una creación. **Requiere autorización expresa.**
4. Mientras Arquero no tenga identidad: el «cambio de contraseñas desde la app» no le es aplicable (self-only / activación no-activas / provisionar-admin); ver bloque B del informe integrado — no se improvisa un mecanismo.

### Fase D — ADMIN2 + Rol 1 + Rol 2 (todas las unidades)

1. Tras Fase A/B/C, por cuenta: (a) sign-in testigo (§5.3), (b) `estado-auth`/`/api/auth/me` (rol, unidad, `requiereCambioCredenciales`), (c) carga de datos propia del perfil (cuadrante de la unidad) — comprueba **post-auth** (vinculaciones/reglas/DP v4), no solo la contraseña.
2. Cualquier cuenta que autentique pero no vea datos → clasificar en §5.4 (incidencia posterior, no de autenticación): DP v4 pendiente (reglas), proyección directorio desincronizada (habilitar sync SOLO con orden expresa: `sincronizarIndicesZeroIamAdmin` **escribe**), o `personaId`/vínculo roto.

---

## 5. Comprobación del acceso real (autenticación ≠ post-auth)

1. **Error «Usuario o contraseña errónea»** → Firebase rechaza (paso 1). Nada de la app (servidor, proyecciones, avisos, límites) opera todavía.
2. **Sesión válida pero datos inaccesibles** → middleware DP/reglas/proyección: pantalla vacía, cuadrante sin datos, directorio ficticio de respaldo (`getSandboxPersonas()`), canvas sin servicios. **No es fracaso de contraseña.**

Pruebas diferenciadas por perfil (a repetir para Arquero, ADMIN2, Rol 1 U.G., Rol 2 U.G., Rol 1 U.S., Rol 2 U.S., Aracil, Mira, renombrada):

| Paso | Método | Ejecutor |
|---|---|---|
| Sintético | Suite `recuperacionAccesoGeneral` (emulador) + verificaciones de código de esta auditoría | local (ya ejecutable) |
| Real paso 1 | Un sign-in controlado con la identidad canónica por cuenta testigo (propietario, **nunca** este agente repetidamente; riesgo de bloqueo IP/cuenta) | Propietario |
| Real post-auth | Abrir app, verificar carga de cuadrante/datos del rol | Propietario |

**Sin testigos reales no hay «acceso comprobado».** Este entorno no puede ni debe signarse con cuentas reales (restricción vigente: no experimentos con cuentas reales).

### 5.4 Clasificación post-auth típica

- Sin Aviso v4 → reglas deniegan lecturas directas del navegador (`isDpAcceptedForUid`); el interruptor PR #9 solo desactiva el 451 del servidor, **no** las reglas.
- `/directorio_operativo` desincronizado/hombre-unit incorrecto → compañeros invisibles.
- `tokenValidAfter` > `iat` → `401 TOKEN_EXPIRED` percibido como «me echa».
- `requiereCambioCredenciales=true` → LoginPage fuerza cambio obligatorio (no es «no entra»; es flujo de primer acceso).

---

## 6. Protección de datos — compromisos vigentes confirmados

- Sin borrar cuentas Auth ni `/cuentas`; sin sustituir UID; sin tocar vínculo Google en respaldo; sin modificar roles/unidades/permisos «para que entre»; sin sobrescribir históricos; **cero emails ficticios**; sin exportar credenciales; sin commitear datos reales.
- `/tmp` de este sandbox: sin datos sensibles almacenados (ninguno leído).
- Respaldo previo a cualquier escritura futura: directorio privado del propietario **fuera del repo**, con manifiesto verificado (ya existe mecanismo `verifyBackupManifestIntegrity` en el tooling).
- Ante cualquier error en operación futura: **detención total** y no continuar el lote (regla escrita en el orquestador: `--fase=activar-b2` confirma por cuenta; `continuar-b1` es idempotente).

---

## 7. Autorización y control de ejecución — qué necesito exactamente, en orden

1. **`estado-b1`** (Solo lectura, acredita B1 real): en Cloud Shell, con el directorio privado de respaldo:
   `node scripts/operacionRecuperacionZeroIam.ts --fase=estado-b1 --backup-dir="<ruta-privada-respaldo>"`
   (o `GOOGLE_OAUTH_ACCESS_TOKEN=<token efímero> node …`). **Entrega esperada:** el bloque «COMPROBACIÓN REAL DEL ESTADO DE B1 …» (anonimizable adicional). **Decisiones que desbloquea:** repetir/no repetir B1; qué cuentas van a Fase B.
2. **Sondeo A9 multiunidad** (Solo lectura, resuelve la contradicción 15/16 vs 42/42):
   `node scripts/diagnosticoA9UsSoloLectura.mjs --unidad=todas`
   **Entrega:** contadores U.S./U.G.; con eso decidimos Aracil/Mira/renombrada y la Opción B iterativa por cuenta.
3. **Listado RO** de `/cuentas` + `auth_links` (JSON) o `estado-auth` administrativo: perfil exacto de **Arquero, ADMIN2, Aracil, Mira y renombrada**; sin estos cinco datos no hay plan individual honesto.
4. **Testigo real por unidad** (propietario): 1 Rol 1 + 1 Rol 2 de cada unidad + ADMIN2 — sign-in + carga de datos; confirma B1 y post-auth.
5. **Decisiones direccionales** (del propietario, orden expresa): (i) B2 para NO_HASH (cuenta a cuenta), (ii) Opción B para cada A9 acreditada, (iii) Arquero fase C (recuperar existente vs crear vía `provisionar-admin` con las consecuencias de §4.Fase C), (iv) Aviso v4/reglas (producto + jurídico), (v) restauración proyectada directorio si queda desincronizada.
6. **Nada** de lo anterior se ejecuta sin (1)–(4). **No** se realizarán push/merge/deploy sin autorización expresa adicional; **no** se tocan cuadrantes/permutas.

---

## 8. Informe final (§8 de la orden) — pre-relleno honesto

| Perfil | Cuentas inventariadas | Recuperables conservando credenciales | Requieren recuperación individual | Acceso real comprobado |
|---|---|---|---|---|
| Arquero (ADMIN principal) | PENDIENTE | PENDIENTE (sin identidad: no hay credencial que conservar) | **Sí** (Fase C: existente→recuperar; inexistente→orden) | **No** |
| ADMIN2 | PENDIENTE | PENDIENTE | PENDIENTE | **No** |
| Rol 1 U.G. | PENDIENTE | PENDIENTE | PENDIENTE | **No** |
| Rol 2 U.G. | PENDIENTE | PENDIENTE | PENDIENTE | **No** |
| Rol 1 U.S. | PENDIENTE (16 evaluadas 11-30) | PENDIENTE | PENDIENTE | **No** |
| Rol 2 U.S. | PENDIENTE | PENDIENTE | PENDIENTE | **No** |
| Aracil (U.S.) | 1 | PENDIENTE | PENDIENTE | **No** |
| Mira (U.G.) | 1 | PENDIENTE | PENDIENTE | **No** |
| US renombrada (≠ Aracil) | 1 | PENDIENTE | PENDIENTE | **No** |

- **Identidades históricas:** sin recuento fiable (se citan dos cifras documentales contradictorias: 16 U.S. evaluadas; «42/42» ambas unidades; 14 preexistentes Auth preservadas según owner). **No son inventario.**
- **Identidades operativas:** mismo estado.
- **Desajustadas + motivo:** A9 histórico (1, U.S.) + Mira/Mira pendientes + renombrada (handle ≠ texto visible) — **sin acreditar ninguna**.
- **B1:** ejecutada según el propietario (PR #8); **sin acreditar**; posible parcial (`INTERRUMPIDA_PARCIAL`). **B2:** sin constancia.
- **Aracil / Mira / renombrada:** como en §2 y §3.1 — pendiente de §7.2/§7.3/§7.4.
- **Arquero / ADMIN2:** sin acceso ni comprobación; plan fase C/D listo.
- **Siguen sin poder acceder y causa:** todos los perfiles, causa individual pendiente de RO; causas probables catalogadas (§2/§4/§5).
- **Operaciones efectuadas:** ninguna (cero). **Pendientes:** §7 completas.
- **Pruebas reales vs sintéticas:** reales — ninguna ejecutada (prohibido improvisar); sintéticas — suites del repo ejecutables localmente (`npm test` incluye `recuperacionAccesoGeneral.test.ts`; verificación estática de código) — **no acreditan acceso de cuentas reales.**

---

## 9. Condición de cierre — NO alcanzada

Cierre exige: (i) inventario RO completo ejecutado, (ii) B1 acreditada (o re-planificada por el owner), (iii) correcciones individuales aprobadas y aplicadas una a una, (iv) Arquero con acceso legítimo, (v) **testigo real por cada perfil** con datos propios cargados, (vi) cuentas aún sin acceso identificadas con causa individual. **Hoy ninguno de los seis puntos está cumplido.** Este documento es el plan y el estado de evidencias, no el cierre.

**STOP operativo:** no repetir B1, no ejecutar B2, no Opción B, no crear/provisionar identidades, no desplegar, hasta §7.1–§7.4 entregados y la orden direccional del propietario.
