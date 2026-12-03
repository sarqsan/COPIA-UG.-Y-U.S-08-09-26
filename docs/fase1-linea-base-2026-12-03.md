# FASE 1 — Línea base de validación (2026-12-03)

Rama: `arena/779c26e7-copia-ug-y-u-s-08-09-26` · HEAD `d941612e814fe88c0664ac744610053f3043700c`.
Ámbito: validación local. Sin despliegues, publicación de reglas, cambios en Firebase/Vercel,
commits ni operaciones sobre datos reales.

## Comandos y resultados

| Comprobación | Comando | Resultado |
|---|---|---|
| Build Vite + bundle `server.ts` | `npm run build` | **EXIT 0** (Vite 9,18 s; `dist/server.cjs` 616,7 kB). Sólo avisos de chunks > 500 kB y módulos dinámicos/estáticos. Log: `.tmp-audit/fase1/build.log`. |
| Suite principal | `npm test` | **EXIT 0**. 38 archivos encadenados, todos con 0 fallos. Log: `.tmp-audit/fase1/npm-test.log`. |
| Tipos | `npx tsc --noEmit` | **EXIT 0**. Log: `.tmp-audit/fase1/typecheck.log`. |
| Suites no incluidas en `npm test` | `npx tsx <archivo>` | Todas EXIT 0 salvo `preparacionPdfYProgramacionMadrid.test.ts` (ver abajo). |
| Scripts de diagnóstico | `node --test scripts/__tests__/*.test.mjs` | **27/27 PASS**, EXIT 0. Log: `.tmp-audit/fase1/scripts-tests.log`. |
| Suites con emulador Firestore | `npm run test:rules:emulator` / `test:emulator:*` / `test:e2e` | **NO EJECUTADAS**: `firebase-tools` no está instalado como dependencia ejecutable y no hay Java (`java: command not found`) para el emulador. Limitación de infraestructura, no fallo de código. |

## Resultados agregados de suites

- `npm test`: restauración credenciales 20/0; backups 61/0; orden 69427 11/0; cuota 24/0;
  restauración in-app 17/0; suspensión/restablecimiento 19/0; activación ordinaria 16/0;
  visor/estados 15/0; visualización/alias 11/0; fase 2 auth 10/0; recuperación acceso 19/0;
  permutas ROL 1 12/0; flujo integral permutas 32/0; y resto de suites encadenadas con 0 fallos.
- Ejecutadas aparte (no estaban en `npm test`): ajuste horas 7h OK; aprobación permuta diciembre OK;
  aprobación UG/US 5/0; authIdentityResolution 10/0; authIdentitySharedAccess 7/0;
  backupAccessVisibility 19/0; cuadranteUSImaginariaCupo 15/0; gestión permisos 31/0;
  navidad equidad US 27/0; permutasUSImaginariaAdyacente 15/0;
  presenteFinDeSemanaFestivo OK; retirada ausencias médicas 9/0; validación/aprobación alias 11/0;
  restablecimiento administrativo 29/0; testSolucionEquidadFDS EXIT 0.
- `testSolucionEquidadFDS.ts`, `auditarNoviembre.ts`, `diagnosticoPasoAPasoNoviembre.ts`,
  `inspectWeekendChoices.ts` y `traceNovemberGeneration.ts` son utilidades/diagnósticos, no suites
  encadenadas. Sólo se ejecutó la primera; las demás no se ejecutaron por ser scripts de inspección.

## Fallo localizado (preexistente, no corregido en esta fase)

- `tests/preparacionPdfYProgramacionMadrid.test.ts` → **EXIT 1**.
  - Error: `AssertionError [ERR_ASSERTION]: Celda UG Diciembre (6,3) debe coincidir con la descarga manual`
    en `tests/preparacionPdfYProgramacionMadrid.test.ts:514`.
  - Actual: `'PEREZ R1'` · esperado por el test: `'PER*****'`.
  - Clasificación: **fallo preexistente**. Se reprodujo también sobre el commit base `d941612`
    en un worktree aislado (`BASE_EXIT=1`; allí el esperado era `'PER** **'`, coherente con la
    máscara anterior). El test no está incluido en `npm test`, por lo que no afecta al gate principal.
  - Causa probable: el test compara la celda de una exportación generada con una expectativa de
    enmascarado que no coincide con el comportamiento vigente de la máscara/alias; requiere
    revisión específica fuera de la FASE 1 (no se corrige ahora, por orden de trabajo).

## Integridad y producción

- `firestore.rules` SHA-256 `01e48da58e05206664417ab2faf60cdea9f210575f110ec4c6c3ef64fd18e98a`;
  `git diff --exit-code -- firestore.rules` → 0.
- Sin build previo eliminado: `dist/` es artefacto local ignorado por Git.
- Producción no consultada ni modificada.
