# FASE 3 — Activación con token OAuth2 del propietario

Fecha: 2026-12-03  
Ámbito: local, sintético y con stubs. Sin operaciones productivas.

## 1. Objetivo

Completar el cableado de `ownerOauthToken` en la activación de acceso para que la verificación real de Firebase Authentication pueda hacerse cuando el servidor no dispone de Admin SDK, diferenciando con precisión:

- token ausente;
- token con formato inválido;
- token rechazado por Google;
- token sin permiso IAM;
- fallo de consulta/lookup;
- disponibilidad del estado de autenticación;
- errores de activación y colisiones.

El token se usa sólo en memoria, no se persiste, no se devuelve, no se audita y se limpia en la UI tras éxito, error, cancelación o cierre.

## 2. Diagnóstico previo

- `activarAccesoCuentaAdmin()` no aceptaba ni enviaba `ownerOauthToken`.
- `/api/admin/cuentas/activar-acceso` no leía ni reenviaba el token a `activateSingleAccountZeroIam()`.
- `/api/admin/cuentas/activar-acceso-lote` tampoco aceptaba/reenviaba token.
- `activateSingleAccountZeroIam()` usaba siempre `lookupIdentitiesForAccounts()` con la fuente configurada en servidor; si no había Admin SDK, un vínculo histórico podía terminar en `AUTH_STATE_UNVERIFIED` aunque el operador sí pudiera verificar con OAuth propietario.
- Los errores de `accounts:lookup` con token propietario se reducían a un resultado no verificado y podían confundirse con ausencia de identidad.
- `createOwnerOauthAuthIdentityLookup()` devolvía como `error` cualquier mensaje de excepción, incluidos `fetch failed` y timeouts; no era un contrato estable para la UI.

## 3. Cambios realizados

### 3.1 Servidor — `server.ts`

Se añadió un helper compartido `lookupIdentitiesForActivation()` que:

1. Sin token: mantiene el comportamiento existente (Admin SDK o UNVERIFIED fail-closed).
2. Con token:
   - valida formato (`OWNER_OAUTH_TOKEN_PATTERN`);
   - exige `projectId` configurado;
   - usa `resolveAuthIdentityLookup({ ownerToken, projectId, fetchImpl })`;
   - devuelve un resultado tipado de error cuando la consulta falla.
3. Normaliza el error con `mapOwnerIdentityLookupFailure()`:

| Código | HTTP | Significado |
|---|---:|---|
| `INVALID_OWNER_TOKEN` | 400 | Formato de token no válido |
| `OWNER_TOKEN_REJECTED` | 401 | Google rechazó el token (caducado, revocado o sin scope) |
| `OWNER_TOKEN_INSUFFICIENT_PERMISSION` | 403 | Falta `firebaseauth.users.get` |
| `AUTH_LOOKUP_FAILED` | 502 | Consulta a Identity Toolkit fallida o red/timeout |
| `AUTH_STATE_UNAVAILABLE` | 503 | No hay projectId o estado de autenticación no disponible |

Integración:

- `activateSingleAccountZeroIam()` recibe `ownerOauthToken?` y resuelve la identidad con el helper antes de decidir activación/colisión/omisión.
- `/api/admin/cuentas/activar-acceso` valida y reenvía el token.
- `/api/admin/cuentas/activar-acceso-lote` valida una vez el token, lo reenvía por cuenta y mantiene aislamiento de errores por cuenta.
- `/api/admin/cuentas/activacion-inicial` reutiliza el mismo helper, de modo que un token rechazado o sin permisos ya no se degrada a `AUTH_STATE_UNVERIFIED`.

Un fallo de lookup ya no se convierte en «usuario inexistente» ni en «AUTH_IDENTITY_NOT_FOUND».

### 3.2 Lookup propietario — `server/authIdentityLookup.ts`

`createOwnerOauthAuthIdentityLookup()` ahora propaga sólo códigos controlados:

- `OWNER_TOKEN_REJECTED`
- `OWNER_TOKEN_INSUFFICIENT_PERMISSION`
- `AUTH_LOOKUP_FAILED`

Cualquier excepción de red, timeout o error imprevisto se normaliza a `AUTH_LOOKUP_FAILED` sin exponer el mensaje interno.

### 3.3 Cliente — `src/services/authClientService.ts`

- `activarAccesoCuentaAdmin()` acepta `ownerOauthToken?: string`.
- `activarAccesoLoteAdmin(cuentaUids, options?: { ownerOauthToken?: string })` acepta y envía el token.
- `activacionInicialCuentaAdmin()` acepta `ownerOauthToken?: string`.
- La respuesta de lote conserva `code` para que la UI pueda distinguir autorización/disponibilidad.

### 3.4 UI — `src/pages/CuentasPage.tsx`

Se reutilizó el patrón existente de restablecimiento (campo condicional y limpieza) en:

- modal de activación ordinaria (`input-owner-token-activar`);
- modal de activación inicial (`input-owner-token-activacion-inicial`).

Comportamiento:

- El token vive sólo en estado React en memoria.
- Se envía como mucho una vez por intento.
- Se limpia inmediatamente después de la llamada (éxito o error), al cancelar, al cerrar y al abrir otro modal.
- Si el servidor responde `AUTH_STATE_UNVERIFIED`, `AUTH_STATE_UNAVAILABLE` o `AUTH_LOOKUP_FAILED`, se despliega el bloque para facilitar la verificación propietaria.
- No se usa `localStorage`, `sessionStorage`, cookies ni logs.

## 4. Pruebas

### 4.1 Suite nueva — `tests/activacionOwnerOauthToken.test.ts`

Resultado histórico de esta fase: **14 superadas / 0 fallidas**. Tras el endurecimiento M-2 la suite se amplió a **17/0** (F3-02 y F3-02B exigen bloqueo sin verificación; F3-02C identidad sin vínculo; F3-02D concurrencia). Ver `docs/fase5-validacion-final-2026-12-03.md`, sección 7.

| ID | Caso | Resultado |
|---|---|---|
| F3-01 | Token válido activa; token no devuelto ni persistido | PASS |
| F3-02 | Resultado histórico: alta nueva sin verificación previa. **Sustituido por M-2:** sin token ni Admin SDK la activación se bloquea con 409 `AUTH_STATE_UNVERIFIED`, cero escrituras y cero identidades; véase sección 7 de FASE 5 | PASS (histórico) |
| F3-03 | Token malformado → 400 `INVALID_OWNER_TOKEN`, sin tocar Auth | PASS |
| F3-04 | Token rechazado → 401 `OWNER_TOKEN_REJECTED`, cero escrituras | PASS |
| F3-05 | Token sin permiso IAM → 403 `OWNER_TOKEN_INSUFFICIENT_PERMISSION` | PASS |
| F3-06 | Lookup HTTP 500 → 502 `AUTH_LOOKUP_FAILED`, cero escrituras | PASS |
| F3-07 | Red caída → 502 `AUTH_LOOKUP_FAILED`, no crea identidad | PASS |
| F3-08 | Lookup verificado distingue vínculo obsoleto `STALE_AUTH_LINK`; no activa | PASS |
| F3-09 | Lote reenvía token y aísla rechazo por cuenta; no expone token | PASS |
| F3-10 | Lote con token inválido → 400 y no procesa cuentas | PASS |
| F3-11 | Activación inicial con token válido; no devuelve token | PASS |
| F3-12 | Activación inicial con token rechazado → 401, cero escrituras | PASS |
| F3-13 | Cliente/UI contienen campos y limpieza tras llamada | PASS |
| F3-14 | Sin token, vínculo histórico exige verificación real y falla cerrado | PASS |

Log: `.tmp-audit/fase3-owner-oauth.log`.

### 4.2 Regresiones ejecutadas

| Suite | Resultado |
|---|---|
| `restablecimientoAdministrativoPassword` | 29 / 0 |
| `suspensionAccesoRestablecimientoIndividual` | 19 / 0 |
| `phase2OrdinaryAuthSuite` | 10 / 0 |
| `firestoreQuotaResilience` | 24 / 0 |
| `npx tsc --noEmit` | exit 0 |

Logs: `.tmp-audit/fase3-restablecimiento.log`, `.tmp-audit/fase3-suspension.log`, `.tmp-audit/fase3-phase2.log`, `.tmp-audit/fase3-cuota.log`.

## 5. Separación diagnóstico / activación

- El diagnóstico de sólo lectura sigue siendo `/api/admin/cuentas/estado-auth/diagnostico` y no se ha mezclado con la activación.
- La activación sólo usa el lookup para decidir; no expone identidad, proveedores ni secretos adicionales en la respuesta.
- No se ha añadido persistencia del token en `cuentas`, `auth_links`, auditoría ni almacenamiento del navegador.

## 6. Archivos afectados

| Archivo | Motivo |
|---|---|
| `server.ts` | Helper de lookup para activación, validación/reenvío de token individual/lote/inicial y errores diferenciados |
| `server/authIdentityLookup.ts` | Normalización de errores controlados del lookup propietario |
| `src/services/authClientService.ts` | Parámetro `ownerOauthToken` en activación ordinaria, lote e inicial |
| `src/pages/CuentasPage.tsx` | Controles de token propietario y limpieza en memoria |
| `tests/activacionOwnerOauthToken.test.ts` | Regresión sintética F3-01..F3-14 |
| `package.json` | Script `test:activacion-owner-oauth` e inclusión en `npm test` |

## 7. Límites y riesgos

- Las pruebas son sintéticas: no demuestran que una cuenta real concreta tenga ya acceso. Sólo demuestran el comportamiento del código con stubs.
- El token debe tener `firebaseauth.users.get`; sin ese permiso se devuelve 403 y no se activa.
- Un vínculo histórico `STALE_AUTH_LINK` sigue bloqueado por seguridad; el token permite diagnosticarlo correctamente, no saltarse el bloqueo.
- No se ha tocado producción, Firebase, Vercel, reglas, cuentas ni datos reales.