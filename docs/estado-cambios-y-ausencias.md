# Estado de las aprobaciones y ausencias

Este documento describe los cambios locales de esta rama; no acredita ningún despliegue ni datos o configuración de producción.

## Comprobado con datos sintéticos

- La aprobación de cambios U.G. y U.S. se planifica y confirma en una transacción Firestore del servidor. Las pruebas del emulador oficial incluyen firmas de aceptación, cambios entre cuadrantes, conflictos, reversión, concurrencia y la API autenticada.
- Las altas de ausencia y avisos se confirman juntos. La ratificación U.G. y la modificación/anulación U.S. se han probado con las reglas normales en el emulador oficial. La sincronización U.S. incompleta queda pendiente de reintento y los registros históricos ambiguos se conservan para revisión.
- La recepción tardía de aprobaciones invalida las lecturas afectadas; las cargas del portal de un mismo cuadrante se serializan. Hay una prueba React del hook con lectura inicial retardada, primera instantánea tardía, desconexión y desuscripción. No es una prueba integral del navegador ni de todos los componentes del portal.
- La restauración y la aprobación se coordinan mediante un documento transaccional compartido. Las reglas normales y de mantenimiento impiden escrituras cliente en colecciones restaurables durante el bloqueo; los escritores Admin SDK revisados usan el mismo control. El emulador oficial ha probado exclusión entre instancias y recuperación de un fallo parcial real. En caso de interrupción sin resultado verificable el bloqueo no caduca automáticamente; requiere revisión administrativa antes de liberar o recuperar.
- Las reglas locales normales y de mantenimiento se probaron con el emulador oficial. No se han verificado ni publicado las reglas activas de producción ni la identidad real del propietario.

## Pendiente antes de considerar el conjunto listo para producción

1. **Importación y regeneración masiva.** Aunque la restauración se coordina con los escritores revisados, la importación y regeneración siguen usando varias escrituras y no adquieren un cierre distribuido propio frente a la aprobación. El flujo ya no informa de éxito si falla la regeneración, pero puede quedar parcialmente aplicado. Hay que rediseñarlo y comprobar todos los escritores privilegiados antes de afirmar el aislamiento completo; no ejecutar esas operaciones en paralelo ni desplegar suponiendo que están aisladas.
2. **Pruebas históricas de aprobación.** Las cuatro suites se han adaptado: las tres de flujo ejecutan el motor transaccional real con persistencia sintética y constancias de prueba; el caso de diciembre comprueba el plan con fecha fija y rechaza el identificador erróneo. `npm test` pasa. La persistencia, autenticación y reglas reales siguen cubiertas por las suites separadas del emulador oficial; las pruebas sintéticas no las sustituyen.
3. **Integración del portal.** Falta probar en navegador el portal completo con snapshots tardíos, desconexión y recuperación; la prueba React del hook no sustituye esa comprobación.
4. **Comprobaciones de entorno y aceptación.** Verificar con el responsable identidad, variables, reglas activas, acceso, respaldo y las comprobaciones D, una a una, antes de cualquier intervención real. Las constancias antiguas no prueban por sí mismas la aceptación de los términos actuales.

Sin despliegue, fusión ni modificación de datos reales desde este trabajo.
