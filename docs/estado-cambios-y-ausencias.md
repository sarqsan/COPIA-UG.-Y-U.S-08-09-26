# Estado de las aprobaciones y ausencias

Este documento describe los cambios locales de esta rama; no acredita ningún despliegue ni datos o configuración de producción. El objetivo actual es seguir en Starter Tier sin facturación ni claves privadas.

## Comprobado con datos sintéticos

- La aprobación de cambios U.G. y U.S. se planifica y confirma en una transacción Firestore del servidor. Las pruebas del emulador oficial incluyen firmas de aceptación, cambios entre cuadrantes, conflictos, reversión, concurrencia y la API autenticada.
- Las altas de ausencia y avisos se confirman juntos. La ratificación U.G. y la modificación/anulación U.S. se han probado con las reglas normales en el emulador oficial. La sincronización U.S. incompleta queda pendiente de reintento y los registros históricos ambiguos se conservan para revisión.
- La recepción tardía de aprobaciones invalida las lecturas afectadas; las cargas del portal de un mismo cuadrante se serializan. Una prueba Playwright abre el portal real U.G. y U.S. contra el emulador, verifica la solicitud pendiente, desconecta el navegador, simula una aprobación ya confirmada y comprueba la actualización sin recarga tras reconectar. También comprueba la reasignación inversa con conexión y la persistencia al recargar. Además, para cada unidad, otro recorrido confirma los términos con ambas cuentas y llama al endpoint administrativo transaccional real en el emulador mientras el portal está abierto. La prueba específica de desconexión siembra una aprobación ya confirmada directamente con Admin SDK para controlar el momento de recepción. La primera instantánea tardía durante una lectura antigua sigue probada de forma determinista en React, no mediante retardo controlado en navegador.
- La restauración y la aprobación se coordinan mediante un documento transaccional compartido. Las reglas normales y de mantenimiento impiden escrituras cliente en colecciones restaurables durante el bloqueo; los escritores Admin SDK revisados usan el mismo control. El emulador oficial ha probado exclusión entre instancias y recuperación de un fallo parcial real. En caso de interrupción sin resultado verificable el bloqueo no caduca automáticamente; requiere revisión administrativa antes de liberar o recuperar.
- Las reglas locales normales y de mantenimiento se probaron con el emulador oficial. No se han verificado ni publicado las reglas activas de producción ni la identidad real del propietario.

## Adaptación gratuita en curso

- Sin credenciales Admin el servidor puede arrancar con Firebase ID tokens y Firestore REST sujeto a las reglas. La prueba de navegador con emulador verifica el acceso de U.G. y U.S.; no acredita el entorno real.
- En ese modo la confirmación de términos y la aprobación de cambios siguen bloqueadas: el motor actual necesita Admin SDK y las reglas impiden transiciones directas a APROBADA_ADMIN. No debe comunicarse que las permutas aprobadas ya funcionan.
- La restauración REST también está pausada: su implementación anterior no cumple el aislamiento distribuido. El restablecimiento administrativo de contraseña y la revocación inmediata global de tokens no están disponibles sin privilegios Admin.
- Las pruebas del camino Admin no son prueba de que el camino gratuito ejecute esas operaciones. No fusionar ni desplegar hasta completar el rediseño y verificar reglas, acceso real y mantenimiento.

## Pendiente antes de considerar el conjunto listo para producción

1. **Importación y regeneración masiva.** Aunque la restauración se coordina con los escritores revisados, la importación y regeneración siguen usando varias escrituras y no adquieren un cierre distribuido propio frente a la aprobación. El flujo ya no informa de éxito si falla la regeneración, pero puede quedar parcialmente aplicado. Hay que rediseñarlo y comprobar todos los escritores privilegiados antes de afirmar el aislamiento completo; no ejecutar esas operaciones en paralelo ni desplegar suponiendo que están aisladas.
2. **Pruebas históricas de aprobación.** Las cuatro suites se han adaptado: las tres de flujo ejecutan el motor transaccional real con persistencia sintética y constancias de prueba; el caso de diciembre comprueba el plan con fecha fija y rechaza el identificador erróneo. `npm test` pasa. La persistencia, autenticación y reglas reales siguen cubiertas por las suites separadas del emulador oficial; las pruebas sintéticas no las sustituyen.
3. **Cargas simultáneas del portal.** Hay cobertura en navegador de actualización, desconexión, recuperación y recarga; el orden preciso de primera instantánea tardía con lectura antigua en vuelo se comprueba de manera determinista en React, no se fuerza aún en navegador.
4. **Comprobaciones de entorno y aceptación.** Verificar con el responsable identidad, variables, reglas activas, acceso, respaldo y las comprobaciones D, una a una, antes de cualquier intervención real. Las constancias antiguas no prueban por sí mismas la aceptación de los términos actuales.

Sin despliegue, fusión ni modificación de datos reales desde este trabajo.
