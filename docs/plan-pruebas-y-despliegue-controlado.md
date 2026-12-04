# Plan pendiente: pruebas y despliegue controlado

**Estado:** propuesta de trabajo; no es autorización de fusión, publicación, activación, prueba sobre datos reales ni modificación de configuración. La PR sigue en borrador. La recuperación funcional no es una restauración literal de un commit antiguo: el commit solicitado en el diagnóstico anterior no se pudo recuperar y la versión histórica inspeccionada tenía reglas públicas inseguras. Se conservan las protecciones y se han incorporado cambios selectivos comprobados con datos sintéticos.

## Condiciones previas

1. Terminar y revisar la CI del commit que se pretenda desplegar; no considerar suficientes ejecuciones de commits anteriores. Revisar también que el resultado de publicación de reglas indica **publicación y verificación reales**, no solo un workflow verde que haya omitido la publicación por falta de credenciales.
2. Completar las pruebas de publicación desde interfaz, edición U.S. y errores/concurrencia, incluidos límites y fallos de baja masiva. La baja masiva U.G. ya tiene un E2E positivo con cancelación, servicios preservados y aislamiento U.S., pero no cubre esos casos. La publicación mediante el servicio de la aplicación está temporalmente suspendida durante mantenimiento: no satisface todavía el requisito ADMIN. La transacción del cuadrante no cubre la sincronización previa de personal y cuentas ni las compensaciones U.S.: consultar `docs/MAINTENANCE_MODE.md`. Diseñar, corregir y verificar el flujo completo antes de retirar la contención o realizar publicaciones reales. La importación U.G./U.S. y la carga de plantilla de ejemplo también están temporalmente suspendidas en mantenimiento; es necesario rediseñarlas y probarlas. Estas contenciones no impiden escrituras de otros clientes ADMIN.
3. Identificar proyecto, base de datos nombrada, entorno y reglas realmente vigentes. Confirmar acceso autorizado, permisos efectivos y cuentas de prueba ADMIN y usuarios de ambas unidades, sin pedir ni exponer contraseñas o secretos en mensajes o logs.
4. Verificar una copia de seguridad reciente, íntegra y recuperable, y ensayar su restauración en un entorno aislado. Identificar responsable, ventana de cambio, canal de comunicación y responsable de ejecutar la reversión. No asumir que una copia existe o es recuperable por el hecho de existir una función de backup.
5. Verificar configuración real del restablecimiento de contraseñas con el procedimiento autorizado y cuentas de prueba controladas; las pruebas actuales utilizan servicios simulados. Comprobar sincronizaciones y copias automáticas que pueden ejecutarse al acceder ADMIN.
6. Decidir el tratamiento del aviso vigente v4, cuyo texto contiene referencias obsoletas. La v5 es únicamente un borrador no aprobado. Antes de actualizar o reactivar el mecanismo, revisar jurídicamente el texto y resolver la conservación de constancias antiguas; no dar por completo el historial sin inventario autorizado. El bloqueo de aviso/alias permanece desactivado.

## Antes de abrir la ventana

- Revisar la diferencia final de la PR, las protecciones de rama, el estado de los despliegues y la configuración de compilación/servidor y reglas. Preparar las versiones exactas de aplicación y ruleset, con huellas verificables, y confirmar que los artefactos corresponden al mismo cambio.
- Advertir a los usuarios y pedir que cierren o recarguen sus pestañas: una pestaña antigua puede conservar datos ya descargados. Acordar la duración y el comportamiento esperado.
- Formular un orden explícito y un criterio de parada para los tres componentes: `VITE_MAINTENANCE_MODE` durante la compilación cliente, `MAINTENANCE_MODE` en servidor y `firestore.maintenance.rules`. Una transición parcial no garantiza el bloqueo completo; tanto la API como las reglas deben quedar efectivas. Comprobar que la identidad y el acceso de ADMIN siguen funcionando.
- Revisar especialmente el workflow `.github/workflows/firestore-rules-deploy.yml`: un push a `main` que afecte a sus rutas vigiladas puede publicar reglas automáticamente. Elegir y verificar previamente el modo del ruleset; no asumir que fusionar es una operación solo de código ni que Vercel publica las reglas.
- Si se prepara una vista previa, comprobar primero su conexión a Firebase y las protecciones de escritura. Una vista previa no es automáticamente un entorno aislado. Usar solo infraestructura y datos sintéticos aislados para ensayos sin autorización productiva.

## Comprobaciones durante la ventana autorizada

1. Confirmar las versiones desplegadas, variables y publicación/verificación efectiva del ruleset en el proyecto y base previstos. Consultar `/api/maintenance/status` y verificar la interfaz.
2. Con cuentas de prueba autorizadas, verificar acceso ADMIN y datos confirmados; usuario ordinario de cada unidad y anónimo no deben operar en API ni Firestore, salvo las excepciones mínimas de sesión documentadas. Verificar también el comportamiento de una sesión anterior y comunicar la necesidad de recargar.
3. Probar por separado las operaciones ADMIN autorizadas, con datos preparados y antes/después verificables. No probar publicación real de cuadrantes mientras esté sin resolver el riesgo de sincronización de personal. Verificar que UID, vínculos, servicios históricos y datos de la otra unidad permanecen intactos cuando proceda.
4. Registrar resultados, incidencias y quién autoriza continuar. Un error de autenticación, datos no confirmados, bloqueo incompleto, escritura inesperada o falta de evidencia de reglas son criterios de parada; no continuar por suposición de éxito.

## Vuelta atrás y salida de mantenimiento

- Preparar de antemano el artefacto de aplicación y las reglas apropiadas para volver al estado seguro previamente verificado, además del método de despliegue y la persona responsable. No utilizar reglas antiguas públicas como alternativa.
- Coordinar el modo de cliente y servidor con el ruleset normal apropiado, confirmar publicación real y probar acceso ADMIN, usuarios U.G./U.S., aislamiento y autenticación. La aplicación de reglas y el despliegue no son atómicos entre sí.
- La reversión de código y reglas **no revierte escrituras reales** realizadas durante las pruebas. Si hubiera que restaurar datos, evaluar alcance y consistencia de la copia y obtener autorización específica antes de hacerlo; no sobrescribir datos posteriores a ciegas.
- Cerrar la intervención solo con verificación explícita y comunicación a los usuarios. Las pruebas sintéticas y los permisos observados en la rama no acreditan por sí solos el estado de producción.
