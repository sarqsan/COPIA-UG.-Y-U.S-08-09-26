# FASE 5 — Validación final y comparación con línea base

Fecha: 2026-12-03  
Rama: `arena/779c26e7-copia-ug-y-u-s-08-09-26`  
Base: `d941612e814fe88c0664ac744610053f3043700c`  
Ámbito: local. Sin commits, merges, integraciones, despliegues ni cambios productivos.

## 1. Comandos ejecutados

| Comprobación | Comando | Resultado |
|---|---|---|
| Build Vite + bundle `server.ts` | `npm run build` | **EXIT 0**. Vite 8,77 s; `dist/server.cjs` 620,7 kB; sourcemap 1,1 MB. Sólo avisos ya conocidos de chunks > 500 kB y módulos dinámicos/estáticos. Log: `.tmp-audit/fase5-build.log`. |
| Suite principal | `npm test` | **EXIT 0**. Incluye las nuevas suites de FASE 2, FASE 3 y FASE 4. Log: `.tmp-audit/fase5-npm-test.log`. |
| Tipos | `npx tsc --noEmit` | **EXIT 0**. Log: `.tmp-audit/fase5-typecheck.log`. |
| Suites adicionales no encadenadas | `node --import tsx <archivo>` | 14/14 EXIT 0. Log: `.tmp-audit/fase5-suites-adicionales.log`. |
| Suite PDF/programación no encadenada | `node --import tsx tests/preparacionPdfYProgramacionMadrid.test.ts` | **EXIT 1**, mismo fallo preexistente de FASE 1. Log: `.tmp-audit/fase5-preparacionPdfYProgramacionMadrid.log`. |
| Scripts de diagnóstico | `node --test scripts/__tests__/*.test.mjs` | **27/27 PASS**, EXIT 0. Log: `.tmp-audit/fase5-scripts-tests.log`. |
| Emuladores Firestore | `npm run test:rules:emulator` / `test:emulator:*` / `test:e2e` | **NO EJECUTADAS**: sin `firebase-tools` ejecutable ni Java, igual que en FASE 1. |
| Higiene de diff | `git diff --check` | **EXIT 0**. |

## 2. Resultados agregados de `npm test`

Todas las suites encadenadas terminaron con 0 fallos, incluidas:

- restauración de credenciales 20/0;
- suite integral seguridad 37/0;
- integridad y continuidad 9/0;
- bloque 4 + NC-10..18 15/0;
- terminología y privacidad 8/0 (incluida la comprobación del bundle);
- verificación de `firestore.rules` 19/0;
- alias libre/perfiles 9/0;
- aviso privacidad V4 7/0;
- correcciones finales US 7/0;
- remediación PR1 21/0;
- Zero-IAM 10/0;
- Vercel serverless ESM 3/0;
- login cliente Firebase Auth 6/0;
- fase 2 auth 10/0;
- visualización/alias 11/0;
- **cobertura permutas U.G. 17/0**;
- **FASE 3 activación con token propietario 14/0**;
- **FASE 4 harness nominal sintético 7/0**;
- cuota 24/0;
- visor/estados 15/0;
- activación ordinaria 16/0;
- suspensión/restablecimiento 19/0;
- permutas ROL 1 12/0;
- flujo integral permutas 32/0;
- resto de suites encadenadas con 0 fallos.

## 3. Suites adicionales ejecutadas fuera de `npm test`

| Suite | Exit |
|---|---:|
| `ajusteHoras7h` | 0 |
| `aprobacionPermutaDiciembre` | 0 |
| `aprobacionUGConCoexistenciaUS` | 0 |
| `authIdentityResolution` | 0 |
| `authIdentitySharedAccess` | 0 |
| `backupAccessVisibility` | 0 |
| `cuadranteUSImaginariaCupo` | 0 |
| `gestionPermisosConcedidos` | 0 |
| `navidadEquidadUS` | 0 |
| `permutasUSImaginariaAdyacente` | 0 |
| `presenteFinDeSemanaFestivo` | 0 |
| `restablecimientoAdministrativoPassword` | 0 |
| `retiradaAusenciasMedicas` | 0 |
| `validacionYAprobacionAlias` | 0 |

## 4. Comparación línea base / final

| Aspecto | FASE 1 | FASE 5 | Cambio |
|---|---|---|---|
| `npm run build` | EXIT 0, Vite 9,18 s, `server.cjs` 616,7 kB | EXIT 0, Vite 8,77 s, `server.cjs` 620,7 kB | OK; bundle crece por nuevos módulos |
| `npm test` | EXIT 0, 38 archivos | EXIT 0, 41 archivos | +3 suites (cobertura permutas, FASE 3, FASE 4) |
| `tsc --noEmit` | EXIT 0 | EXIT 0 | Sin regresiones |
| Suites adicionales | 15/16 EXIT 0 | 14/14 EXIT 0 en el subconjunto repetido | Sin nuevas fallos; la única excepción se mantiene |
| Scripts `.mjs` | 27/27 | 27/27 | Igual |
| Emuladores | No ejecutados (infra) | No ejecutados (infra) | Igual |
| `preparacionPdfYProgramacionMadrid` | EXIT 1, `'PEREZ R1'` vs `'PER*****'` | EXIT 1, idéntico | **Preexistente, no regresión** |

### Fallo preexistente conservado

`tests/preparacionPdfYProgramacionMadrid.test.ts:514` sigue fallando:

- actual: `'PEREZ R1'`
- esperado: `'PER*****'`

Es el mismo fallo documentado en FASE 1 y reproducido sobre el commit base en worktree aislado. No se ha corregido porque no forma parte de los frentes autorizados y no está en `npm test`.

## 5. Revisión de seguridad y alcance

### 5.1 Descargas masivas / V-12

- `src/pages/UserPortalPage.tsx` no contiene `for (const c of confirmados)` ni llamadas a carga completa de cuadrantes para candidatos.
- La cobertura de permutas usa `planificarCoberturaCandidatosPermuta()` y carga bajo demanda sólo cuadrantes faltantes, con deduplicación, caché y cupo de 8 por apertura.
- La regresión `permutasCoberturaParcialUG` (P-15) verifica estáticamente la ausencia del patrón prohibido.

### 5.2 Lecturas innecesarias

- La activación usa lecturas dirigidas (`getAccountByUid`, `getPersonaById`, consultas por `cuentaUid`/`personaId`).
- Las suites de cuota y restablecimiento confirman que no se descargan `/cuentas`, `/personas` ni `/auth_links` completos en las mutaciones de credenciales.
- El lote de activación sigue procesando por cuenta con lectura dirigida; no se ha restaurado `listAuthLinksAdmin()` para el lote.

### 5.3 Exposición personal

- Las nuevas pruebas usan etiquetas sintéticas; no contienen datos personales reales.
- La regresión terminológica/privacidad final (8/0) verifica ausencia de términos prohibidos, imágenes PII y correos personales en `src/` y en el bundle.
- El harness F4 usa `PARRES`, `GALLEGO`, `LEON_SALAS`, `MIRA`, `GIMENEZ` y `RAMOS` sólo como etiquetas sintéticas.

### 5.4 Persistencia de tokens

- No hay `localStorage`/`sessionStorage` en `CuentasPage`.
- El token propietario se mantiene en estado React, se envía una vez y se limpia tras éxito/error/cancelación/cierre.
- Las pruebas F3 comprueban que el token no se devuelve en JSON ni queda en documentos de negocio.

### 5.5 Cambios reales / operaciones destructivas

- No se ha ejecutado ninguna operación contra Firebase/Vercel/producción.
- No se han activado, desactivado, suspendido, restablecido ni modificado cuentas reales.
- No hay operaciones `DELETE` en los stubs ni cambios de datos fuera de los mocks.

### 5.6 Reglas y configuración

- `firestore.rules` SHA-256: `01e48da58e05206664417ab2faf60cdea9f210575f110ec4c6c3ef64fd18e98a` (idéntico a FASE 1).
- Sin cambios en `vercel.json`, `firebase.json` ni reglas de Firestore.
- Sin publicación de reglas ni despliegue.

## 6. Estado local

- Cambios sin commit, sin merge, sin integración y sin despliegue.
- `dist/` es artefacto local ignorado por Git; no se ha publicado.
- `.tmp-audit/` contiene logs locales de validación.
- No se ha modificado el remoto ni la aplicación conectada de Vercel.
## 7. Validación posterior a M-2, B-1, B-2 y B-3

Esta sección se añade después de la validación histórica de FASE 5. Las cifras
anteriores (FASE 2: 17/0; FASE 3: 14/0; FASE 4: 7/0) describen el estado de
entonces. **No deben presentarse como resultado del endurecimiento posterior.**

### 7.1 Correcciones aplicadas después de la validación histórica

- **M-2 / fail-closed de activación:** sin una lectura real de Firebase Auth
  (Admin SDK o token OAuth del propietario) no se afirma ausencia ni se crea una
  identidad. `NOT_FOUND` sólo habilita activación cuando la verificación es
  `VERIFIED`; sin verificación se devuelve `AUTH_IDENTITY_UNVERIFIED` y se
  bloquea la creación. Se mantiene la excepción acotada de
  `LINK_EXISTING_WITH_KNOWN_PASSWORD`, que autentica la identidad existente con
  su clave conocida y no ejecuta un alta.
- **Acotación por cuenta:** `buildSingleAccountAuthState()` ya no razona sobre
  las identidades de otras cuentas. Filtra por candidatos de login, correo
  almacenado, UID de cuenta y vínculos propios antes de invocar al resolvedor.
- **B-2:** el diagnóstico distingue `OWNER_TOKEN_REJECTED` (401),
  `OWNER_TOKEN_INSUFFICIENT_PERMISSION` (403), `AUTH_LOOKUP_FAILED` (502 para
  fallos HTTP/red/timeout) y `INVALID_OWNER_TOKEN` (400). Un fallo de red o
  permiso no se convierte en identidad inexistente ni en `AUTH_STATE_UNAVAILABLE`.
- **B-3:** en el diagnóstico multi-cuenta se construye `scopedIdentities` por
  afectado y se usa tanto para resolver el estado como para `identityCount`.
  Las identidades de otros afectados no alteran el resultado ni incrementan el
  contador. `identityCount` nunca se calculó como cardinal global en la versión
  corregida.
- **Concurrencia:** la activación de una cuenta se serializa por `cuentaUid`
  dentro del proceso y libera el bloqueo en `finally`. Esto evita dos altas
  simultáneas de la misma cuenta; `EMAIL_EXISTS` sigue siendo la barrera final.
  No se presenta como bloqueo distribuido entre instancias.
- **`ADMIN_SELF_PASSWORD`:** la activación propia de administración ya no está
  exenta de los bloqueos por conflicto verificado ni por vínculo de contraseña
  sin verificación. Sigue exigiendo `account.uid === actorUid` y rol `ADMIN`.
- **UI:** la acción visible de activar/asignar usa
  `authAccessCanActivateInitial`/`authAccessCanResetPassword`; los estados
  `UNVERIFIED` no habilitan activación ni restablecimiento.

### 7.2 Regresiones añadidas en esta pasada

| Suite | Nuevas comprobaciones |
|---|---|
| `suspensionAccesoRestablecimientoIndividual` | SU-16B: token 403, red y HTTP 500 del lookup → códigos B-2, cero escrituras de negocio. SU-20: diagnóstico conjunto de dos cuentas con identidades distintas → ambas `ACTIVATED`, `PASSWORD_IDENTITY_VERIFIED`, `identityCount = 1`, sin `UNLINKED_AUTH_IDENTITY` cruzado. |
| `recuperacionAccesoGeneral` | Fixture `privilegedPasswordService.lookupAuthIdentities` que expone únicamente las identidades sembradas. R-07/R-10 vuelven a ejercitar B2 con verificación real sin relajar el fail-closed de producción. |
| `authIdentitySharedAccess` | 11 contratos: UNVERIFIED no activa/restablece; NOT_FOUND verificado/no verificado; identidad ajena sin vínculo; Google vinculado permite acceso ordinario independiente. |
| `activacionOwnerOauthToken` | 17 pruebas: F3-02/F3-02B bloqueo sin verificación; F3-02C identidad existente sin vínculo; F3-02D concurrencia en proceso. |

### 7.3 Resultados vigentes tras M-2 y B-3

| Comprobación | Resultado | Log |
|---|---|---|
| `npx tsc --noEmit` | **EXIT 0** | `.tmp-audit/final-typecheck.log` |
| `npm run build` | **EXIT 0**; Vite 12,70 s; `dist/server.cjs` 625,3 kB | `.tmp-audit/final-build.log` |
| `npm test` | **EXIT 0**, 41 suites encadenadas, 0 fallos | `.tmp-audit/final-npm-test.log` |
| FASE 2 `phase2OrdinaryAuthSuite` | **10 PASS / 0 FAIL** | `.tmp-audit/final-fase2-b.log` |
| FASE 3 `activacionOwnerOauthToken` | **17 / 0** | `.tmp-audit/final2-fase3.log` |
| FASE 4 `activacionNominalSinteticaFase4` | **7 / 0** | `.tmp-audit/final2-fase4.log` |
| `authIdentityResolution` + `authIdentitySharedAccess` | **2 / 0** (10 + 11 aserciones internas) | `.tmp-audit/final-auth-resolver.log` |
| `restablecimientoAdministrativoPassword` | **29 / 0** | `.tmp-audit/final2-restablecimiento.log` |
| `suspensionAccesoRestablecimientoIndividual` | **21 / 0** | `.tmp-audit/final2-suspension.log` |
| `recuperacionAccesoGeneral` | **19 / 0** | `.tmp-audit/recuperacion-after-m2-fixture.log` |
| `git diff --check` | **EXIT 0** | — |

`npm test` incorpora además, con 0 fallos: restauración 20/0, seguridad 37/0,
integridad/continuidad 9/0, bloque 4 15/0, terminología/privacidad 8/0,
`firestore.rules` 19/0, alias 9/0, aviso V4 7/0, correcciones U.S. 7/0,
remediación PR1 21/0, Zero-IAM 10/0, Vercel ESM 3/0, login cliente 6/0,
visualización/alias 11/0, cobertura permutas 17/0, cuota 24/0,
activación ordinaria 16/0, visor/estados 15/0 y el resto de suites encadenadas.

### 7.4 Fallos detectados y corregidos durante esta pasada

- La primera ejecución completa de `npm test` tras M-2 falló en R-07
  (`batchJson.summary.activated = 0`, `errores = 2`) y R-10 (Arquero no
  provisionado). La causa era que la suite no inyectaba ninguna fuente real de
  identidades, por lo que el nuevo fail-closed bloqueaba correctamente las
  altas. Se corrigió la fixture de prueba —no la protección— y la suite quedó
  **19/0**.
- El diagnóstico multi-cuenta todavía podía recibir identidades globales en el
  resolvedor (B-3 residual). Se acotó por afectado y se añadió SU-20. La
  primera versión del test B-2 usaba indebidamente `AUTH_STATE_UNAVAILABLE` como
  resultado esperado para el mock de «token rechazado»; se corrigió para cubrir
  403, red y 500, y SU-16 ya conserva el 401.

### 7.5 Límites que permanecen

- Sin cambios en `firestore.rules`, `vercel.json` ni `firebase.json`.
- Sin commits, merges, despliegues ni operaciones productivas. HEAD sigue en
  `d941612e814fe88c0664ac744610053f3043700c`.
- `preparacionPdfYProgramacionMadrid.test.ts:514` conserva el fallo histórico
  ajeno (`'PEREZ R1'` vs `'PER*****'`), no incluido en `npm test`.
- Emuladores Firestore/E2E no ejecutados por falta de `firebase-tools`/Java.
- Las pruebas son sintéticas: no demuestran que una cuenta real concreta haya
  recuperado acceso ni sustituyen la verificación operativa autorizada.
