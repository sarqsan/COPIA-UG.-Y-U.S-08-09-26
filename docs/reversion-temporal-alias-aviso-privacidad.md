# Informe final — Reversión temporal del acceso obligatorio con Aviso de Privacidad y elección obligatoria de alias

**Fecha:** 2026-12-01 · **Rama:** `arena/920833f1-copia-ug-y-u-s-08-09-26` · **Base:** `main` @ `ebb3254`
**Orden:** reversión TEMPORAL y controlada, exclusivamente de (1) la elección obligatoria del alias al acceder y (2) el Aviso de Privacidad + su mecanismo de aceptación/acuse y bloqueo asociado.

## 1. Resultado

La aplicación vuelve al comportamiento de acceso anterior a la implantación de esos dos mecanismos:

- Al iniciar sesión ya **no** se muestra la pantalla bloqueante de lectura del aviso ni se exige decidir/confirmar un alias para entrar.
- El servidor **no** devuelve HTTP 451 (`DATA_PROTECTION_ACCEPTANCE_REQUIRED`) bajo ninguna circunstancia mientras el interruptor esté desactivado.
- El cambio obligatorio inicial de contraseña, la autenticación Zero-IAM, los roles, permisos y las funcionalidades U.G. y U.S. quedan exactamente igual.

## 2. Mecanismo de reversión (preparado para reactivación futura)

Se ha creado `src/constants/featureFlags.ts` con un único interruptor explícito:

```ts
export const BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO = false;
```

- `false` (estado actual, por esta orden): gate desactivado en cliente y servidor; el trabajo técnico **se conserva íntegro** (pantalla bloqueante, middleware, endpoints `/api/proteccion-datos/*`, `/api/perfil/alias/decision`, constancias históricas y auditoría siguen en el código).
- Reactivación futura: SOLO por orden expresa + cambio consciente del valor a `true`. Al reactivar, revisar antes la versión jurídica del aviso (`PROTECCION_DATOS_AVISO_VERSION`, actualmente v4 `PREPARADO_LOCAL_PENDIENTE_REVISION_JURIDICA`, pendiente de validación jurídica profesional y de datos del titular) y re-ejecutar la suite completa. **No se reactiva automáticamente.**

## 3. Archivos y componentes modificados

| Archivo | Cambio |
|---|---|
| `src/constants/featureFlags.ts` | **NUEVO.** Interruptor único `BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO` + documentación de reactivación |
| `server/authMiddleware.ts` | `createRequireDataProtectionMiddleware`: con el interruptor en `false`, `next()` inmediato (sin 401/451). Lógica original intacta tras el guarda |
| `src/App.tsx` | Gate de frontend: `if (BLOQUEO_… && !dataProtectionAccepted)` |
| `src/firebase/context.tsx` | `dataProtectionAccepted=true` con gate desactivado; helper `sesionPermiteCargarPersonas(...)` gobierna la carga de /personas, FCM y avisos (idéntico a como era antes del bloqueo) |
| `src/pages/LoginPage.tsx` | Botón «Consultar Aviso de Privacidad» y modal retirados de la pantalla de acceso (solo con interruptor activo vuelven) |
| `tests/*.test.ts` (9 suites) | Assertions del bloqueo vuelven **condicionales al interruptor** (assert 451 con gate activo / notEqual sin él); sin cambios en assertions no relacionadas ni en la cobertura de datos históricos |
| `tests/vercelServerlessEsmSuite.test.ts` | `src/constants/featureFlags.ts` añadido a las listas de empaquetado ESM (V-02/V-03) para que Vercel lo compile |
| `docs/reversion-temporal-alias-aviso-privacidad.md` | Este informe |

**No modificado:** autenticación, contraseñas, UIDs, `/auth_links`, roles/permisos, cuadrantes, servicios, permutas, patrullas, vacaciones, matrículas, enmascaramiento, **retirada de fotografías**, **eliminación de campos personales ya ejecutada**, toma de constancias históricas, `firestore.rules`, lógica de aprobación de alias, endpoint público del aviso (`GET /api/proteccion-datos/aviso` sigue respondiendo 200 con el texto vigente para consulta voluntaria).

## 4. Funcionalidades revertidas (solo estas dos)

1. Elección/confirmación obligatoria del alias al acceder (pantalla bloqueante `AvisoProteccionDatosModal` + `saveAliasDecision` obligatorio en ese paso).
2. Aviso de Privacidad en pantalla de acceso + checkbox de constancia («Confirmar lectura y continuar») + bloqueo de montaje de paneles + HTTP 451 del middleware + enlace «Consultar Aviso de Privacidad» en el login.

## 5. Funcionalidades conservadas (expresamente)

- Retirada de fotografías y funcionalidades asociadas; eliminación de campos personales ejecutada; reducciones de datos.
- Constancias históricas de lectura (v1→v4) intactas en el almacén y en la lógica de versiones.
- Gestión U.G. (ROL 1/ROL 2, cuadrantes diario/mensual, patrullas) y U.S. (12 h, imaginarias, vacaciones/permisos/asuntos propios), avisos, notificaciones destinatario-real, exportaciones fail-closed.
- Elección **voluntaria** de alias y revisión ADMIN (flujo de alias completo intacto), consulta **voluntaria** del aviso dentro del portal (Header / UserPortalPage) — no está en la pantalla de acceso ni bloquea nada; si el propietario desea retirarla también, es un cambio menor adicional.
- Flujo de cambio obligatorio de contraseña en primer acceso (no era objeto de la orden).
- `AltaPublicaView` (alta pública) y endpoints `/api/proteccion-datos/*` operativos (registro de constancias sigue funcionando para cuando se reactive).

## 6. Pruebas ejecutadas y resultados

- `npm run lint` (tsc --noEmit): **verde**.
- `npm run build` (vite + esbuild server): **verde**.
- `npm test` (suite completa, 32 suites): **exit 0 · 0 FAIL** — incl. integración real Express para BLOQUE 4 (B4.2/B4.5 ahora verifican que NO hay 451 con reversión y seguirían exigiéndolo con el gate activo), MFA TOTP, login cliente cero-credenciales, matrices de aislamiento, preservación de datos.
- Suites clave: `proteccionDatosYRemediacionIntegral` 15/15 · `avisoPrivacidadV4YAliasVoluntario` 7/7 · `aliasLibreYPerfilProtegido` 9/9 · `clientFirebaseLoginFlowSuite` 6/6 · `zeroIamProductionSuite` 10/10 · `recuperacionAccesoGeneral` 19/19 · `correccionesFinalesUS` 7/7 · `securityRemediationSuite` 37/0 · `retiradaChatInterno` 10/0 (tras `npm run build`) · `terminologiaYPrivacidadRegresion` 8/8 · `vercelServerlessEsmSuite` 3/3 (empaquetado ESM con el nuevo módulo).
- Tests marcados con «REVERSIÓN TEMPORAL»: verifican el comportamiento revertido bajo el interruptor `false` y el original bajo `true`.

## 7. Confirmaciones expresas

- **No se han perdido cuentas, UIDs, vinculaciones `/auth_links` ni datos históricos.** No se ha ejecutado ninguna operación sobre datos reales, ninguna migración, ningún borrado ni ninguna escritura; el cambio es íntegramente de código. Los tests de preservación (`dataPreservationAndContinuity`) pasan.
- **Las fotografías y los demás datos personales retirados siguen sin aparecer** (suites `terminologiaYPrivacidadRegresion` y `privacidadDescargasCuadrante` en verde; `dist/` recompilado).
- **La aplicación vuelve al funcionamiento anterior únicamente en los dos aspectos indicados**; ningún otro mecanismo se ha relajado: persisten 401/403 por rol, restricciones por unidad (U.G.↔U.S.↔ADMIN), enmascaramiento para roles ordinarios, fail-closed de exports, cambio obligatorio de contraseña y lockout por fuerza bruta.
- **Reversión temporal y reversible**: nada borra el trabajo; `true` reactiva el gate completo (revisando antes el estado jurídico del aviso v4).

## 8. Riesgos / notas para el propietario

- Mientras la reversión esté activa, **no se registran nuevas constancias de lectura**: recabar base para la transparencia informativa queda en suspenso por decisión expresa; reponer el gate exige reactivación explícita (con texto v4 aún marcado como pendiente de revisión jurídica).
- La consulta voluntaria del aviso dentro del portal (no bloqueante) sigue visible; retirarla también sería un cambio adicional fuera de esta orden.
- **No fusionado ni desplegado**: este cambio vive en la rama de sesión; pasar a producción requiere merge a `main` y despliegue Vercel (autorización expresa del propietario).
