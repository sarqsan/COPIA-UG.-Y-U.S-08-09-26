# FASE 4 — Harness sintético nominal de activación

Fecha: 2026-12-03  
Ámbito: local, sintético y con stubs. Sin operaciones productivas.

## 1. Alcance

Harness nominal para las etiquetas **PARRES, GALLEGO, LEON_SALAS, MIRA, GIMENEZ y RAMOS**.

> Las etiquetas son únicamente nombres sintéticos de fixtures. No representan personas reales, no se han buscado datos personales y no se ha accedido a ninguna cuenta real.

Cobertura exigida:

- `accounts:signUp` stub;
- lookup propietario simulado;
- proveedores y vínculos;
- login inicial;
- ausencia/obsolescencia de identidad;
- errores de red, autorización y consulta;
- reintento sin duplicados;
- ausencia de cambios destructivos.

## 2. Implementación

Archivo: `tests/activacionNominalSinteticaFase4.test.ts`.

Infraestructura:

- Mock Firestore REST local en memoria.
- Mock Identity Toolkit local para `accounts:lookup`, `accounts:signUp` y `accounts:signInWithPassword`.
- Token OAuth2 sintético (`owner-synth-token-...`), nunca real.
- `createServerApp()` real con `restauracionFetchImpl` y `authRestFetchImpl` apuntando a los stubs.
- Sin `firebase-admin`, sin credenciales de servicio y sin salida a Internet.

Fixtures:

| Etiqueta | Rol sintético | Escenario |
|---|---|---|
| PARRES | ROL 1 | Activación inicial manual + login inicial + cambio obligatorio |
| GALLEGO | ROL 2 | Lookup propietario con identidad ausente + reintento |
| LEON_SALAS | ROL 1 | Identidad preexistente → `EMAIL_EXISTS` sin sobrescritura |
| MIRA | ROL 2 | Vínculo Google de recuperación preservado + identidad ordinaria nueva |
| GIMENEZ | ROL 1 | Vínculo histórico obsoleto → `STALE_AUTH_LINK` |
| RAMOS | ROL 2 | Red/token rechazado/permisos/HTTP 500 y reintento exitoso |

## 3. Resultados

**7 superadas / 0 fallidas**.

| ID | Verificación | Resultado |
|---|---|---|
| F4-01 | PARRES: alta stub, vínculo PASSWORD_LOCAL, login inicial, `requiereCambioCredenciales=true`, token no devuelto/persistido | PASS |
| F4-02 | GALLEGO: lookup con identidad ausente permite activar; una sola identidad; segundo intento → `ALREADY_ACTIVATED_PASSWORD` | PASS |
| F4-03 | LEON_SALAS: `EMAIL_EXISTS`; no borra, no sobrescribe y no crea identidad alternativa | PASS |
| F4-04 | MIRA: vínculo Google intacto; se crea identidad ordinaria independiente; `preservedGoogleRecovery=true` | PASS |
| F4-05 | GIMENEZ: `STALE_AUTH_LINK`; cero escrituras; reintento sin duplicados | PASS |
| F4-06 | RAMOS: red→502, rechazo→401, permisos→403, HTTP 500→502; cero escrituras; reintento crea una única identidad | PASS |
| F4-07 | Conservación de cuentas/personas sintéticas, ausencia de operaciones destructivas y de secretos persistidos | PASS |

Log: `.tmp-audit/fase4-nominal.log`.

## 4. Criterios de seguridad verificados

- `accounts:signUp` sólo crea la identidad esperada; el reintento no crea otra.
- `accounts:lookup` se usa como fuente verificada y no como prueba de ausencia cuando falla.
- Los errores de red/permiso/consulta no producen altas ni modifican vínculos.
- Los vínculos Google de recuperación se conservan intactos.
- No se emiten contraseñas en logs; las contraseñas sintéticas sólo existen en memoria del mock y en la respuesta efímera prevista por el flujo.
- No se realizan operaciones `DELETE` sobre Auth ni Firestore.
- No se modifica `firestore.rules`, configuración Firebase/Vercel ni datos reales.

## 5. Límites

- El resultado acredita comportamiento del código frente a stubs, **no** que exista acceso real para ninguna persona.
- No se ha probado contra Firebase Authentication real ni se han usado credenciales reales.
- Los nombres son etiquetas sintéticas y no deben interpretarse como validación de altas reales.

## 6. Archivos afectados

| Archivo | Motivo |
|---|---|
| `tests/activacionNominalSinteticaFase4.test.ts` | Harness sintético F4-01..F4-07 |
| `package.json` | Script `test:activacion-nominal-fase4` e inclusión en `npm test` |