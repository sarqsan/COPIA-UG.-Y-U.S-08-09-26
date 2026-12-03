# FASE 2 — Permutas U.G.: regresión y cobertura parcial de servicios

## Causa raíz

El portal carga bajo demanda sólo el cuadrante seleccionado y el siguiente
(`cargarServiciosCuadrante`, V-12). El motor de candidatos
(`getCandidatosViablesPermuta`) evalúa únicamente los servicios recibidos.
Si un compañero viable tiene sus servicios en otro cuadrante confirmado no
cargado, el modal concluía falsamente «No hay compañeros con servicios
permutables». La misma carencia podía producir el efecto contrario: dar por
válida una permuta al no ver un servicio adyacente que sí invalida el descanso.

## Corrección (sin restaurar descargas masivas)

- Nuevo `src/services/permutaCoverage.ts` (puro, sin lecturas):
  - `planificarCoberturaCandidatosPermuta()` determina los cuadrantes
    confirmados/simulados que aún pueden aportar fechas futuras y cuáles
    faltan. Excluye históricos.
  - `evaluarCoberturaCandidatos()` distingue `ready`, `loading`, `error` y
    `cached`. Sólo `ready` permite afirmar un vacío concluyente.
  - `MAX_CUADRANTES_COBERTURA_PERMUTA = 8` como límite anti-ráfagas.
- `src/pages/UserPortalPage.tsx`:
  - `asegurarCoberturaCandidatos()` se ejecuta al abrir el modal y cuando
    llegan cuadrantes/servicios. Carga bajo demanda sólo los cuadrantes
    faltantes, con deduplicación (`coberturaSolicitadaRef`) y cupo máximo por
    apertura. No hay sondeo periódico ni bucle `for (const c of confirmados)`.
  - `abrirSolicitudCambio()` centraliza la apertura desde botón general,
    servicio e imaginaria.
  - Reintento de carga reevalúa cobertura. Al recargar datos se reinicia el
    plan.
  - Se pasa `candidateCoverageNotice` al modal.
- `src/components/cambios/SolicitarCambioModal.tsx`:
  - Nueva prop `candidateCoverageNotice` y estado `coberturaNoFiable`.
  - Si la cobertura no es fiable, no se muestra «no hay compañeros» ni «sin
    candidatos compatibles»: se muestra un bloqueo con reintento.
  - La validación en vivo devuelve inválida mientras falte cobertura y el
    botón de envío queda deshabilitado, evitando aprobar una permuta sobre
    datos incompletos.

## Pruebas

- Nuevo `tests/permutasCoberturaParcialUG.test.ts` (17 PASS / 0 FAIL), derivado
  de `/tmp/repro-ug-full.ts` y `/tmp/repro-ug-roster.ts`:
  - P-01/P-02: carga completa vs parcial.
  - P-03/P-04: detección de cuadrantes faltantes y cobertura completa.
  - P-05/P-05B: vacío concluyente con cobertura completa y candidato real
    oculto por carga parcial.
  - P-06/P-07/P-08: error, caché y carga en curso no fiables.
  - P-09/P-10: exclusión de históricos y límite anti-ráfagas.
  - P-11: roster conserva compañeros con servicios parciales.
  - P-12: viabilidad con servicio de otro cuadrante.
  - P-14/P-15/P-16: cableado, V-12 y bloqueo de envío.
- Añadida a `npm test` y script `test:permutas-cobertura-parcial`.

## Regresiones ejecutadas

- permutasCoberturaParcialUG: 17/0
- permutasRol1UG: 12/0
- flujoIntegralPermutasUGUS: 32/0
- visorConsumoYEstadosCarga: 15/0
- visualizacionCuadrantesAlias: 11/0
- firestoreQuotaResilience: 24/0
- `npx tsc --noEmit`: EXIT 0

## Límites y riesgos

- La cobertura se basa en los metadatos `fechaInicio`/`fechaFin` de los
  cuadrantes confirmados. Si un cuadrante no tiene fechas, se incluye por
  seguridad.
- Si hay más de 8 cuadrantes futuros pendientes, no se descargan en bucle: se
  muestra un aviso de cobertura no fiable y se pide reintentar o consultar el
  cuadrante correspondiente.
- No se ha modificado `firestore.rules`, datos, cuentas ni configuración.
