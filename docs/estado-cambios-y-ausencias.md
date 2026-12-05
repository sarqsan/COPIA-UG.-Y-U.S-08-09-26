# Estado de las aprobaciones y ausencias

Este documento describe los cambios locales de esta rama; no acredita ningún despliegue ni datos o configuración de producción.

## Comprobado con datos sintéticos

- La aprobación de cambios U.G. y U.S. se planifica y confirma en una transacción Firestore del servidor. Las pruebas del emulador oficial incluyen firmas de aceptación, cambios entre cuadrantes, conflictos, reversión, concurrencia y la API autenticada.
- Las altas de ausencia y avisos se confirman juntos. La ratificación U.G. y la modificación/anulación U.S. se han probado con las reglas normales en el emulador oficial. La sincronización U.S. incompleta queda pendiente de reintento y los registros históricos ambiguos se conservan para revisión.
- La recepción tardía de aprobaciones invalida las lecturas afectadas; las cargas del portal de un mismo cuadrante se serializan. La cobertura automatizada es unitaria: aún falta una prueba integral de interacción React y snapshots tardíos.
- Las reglas locales normales y de mantenimiento se probaron con el emulador oficial. No se han verificado ni publicado las reglas activas de producción ni la identidad real del propietario.

## Pendiente antes de considerar el conjunto listo para producción

1. **Aislamiento de operaciones masivas.** La restauración por Admin SDK y la importación/regeneración de cuadrantes utilizan varias escrituras y pueden competir con aprobaciones u otros escritores. Una transacción de aprobación por sí sola no protege de una sobrescritura posterior de datos previamente leídos. Hace falta coordinación distribuida, recuperación ante interrupción y cobertura de todos los escritores y variantes de reglas. No ejecutar esas operaciones en paralelo ni desplegar esta solución suponiendo que están aisladas.
2. **Pruebas históricas de aprobación.** `npm test` falla en `permutasUSAdmin.test.ts`; también fallan por separado `flujoIntegralPermutasUGUS.test.ts`, `aprobacionPermutaDiciembre.test.ts` y `aprobacionUGConCoexistenciaUS.test.ts`. Las pruebas suponen la antigua aprobación en memoria; deben adaptarse a la transacción y a datos completos sin retirar su cobertura ni fingir persistencia. Las pruebas oficiales transaccionales no hacen que estas suites pasen automáticamente.
3. **Integración del portal.** Falta probar en navegador la llegada de snapshots tardíos durante cargas en curso, incluyendo desconexión y recuperación. Los tests unitarios de serialización y detección no sustituyen esa comprobación.
4. **Comprobaciones de entorno y aceptación.** Verificar con el responsable identidad, variables, reglas activas, acceso, respaldo y las comprobaciones D, una a una, antes de cualquier intervención real. Las constancias antiguas no prueban por sí mismas la aceptación de los términos actuales.

Sin despliegue, fusión ni modificación de datos reales desde este trabajo.
