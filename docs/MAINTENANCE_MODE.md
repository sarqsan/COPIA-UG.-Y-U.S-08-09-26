# Mantenimiento: usuarios bloqueados y ADMIN operativo

La prueba de mantenimiento descrita aquí cubre principalmente el servidor Admin. El camino gratuito Zero-IAM, todavía en desarrollo, solo se ha comprobado en emulador para el cartel, el bloqueo de usuarios y otros ADMIN y algunas consultas del propietario. La aprobación y restauración no están disponibles en Zero-IAM; los acuerdos se prueban con reglas normales en el emulador y las demás operaciones deben verificarse por separado. No se ha verificado la configuración productiva.

Estado de desarrollo: **no activar ni publicar sin autorización expresa y verificación integral**. Este modo no migra ni borra datos. ADMIN puede efectuar cambios deliberados, por lo que sí puede modificar datos después de activarlo.

## Funcionamiento previsto

- El cliente presenta el cartel a visitantes; la API y las reglas preparadas reservan operaciones al propietario con UID Firebase verificado y cuenta ADMIN activa, no a otros administradores.
- La API exige el UID Firebase del propietario y cuenta ADMIN activa en rutas operativas, incluidas las escrituras. Salud, estado, aviso y cierre de sesión son públicos; el login verifica el UID. El refresh opaco está deshabilitado y el SDK Firebase renueva su token.
- `firestore.maintenance.rules` restringe a ADMIN las lecturas y escrituras operativas, sin ampliar las condiciones de las reglas normales. Permite al usuario leer su propia cuenta, vínculo y constancia, actualizar el ciclo técnico de su sesión y leer/crear revocaciones propias; la auditoría se mantiene append-only y validada. Operaciones prohibidas para ADMIN en reglas normales siguen prohibidas.
- Se conserva el escudo de escrituras contra producción en entornos que no son producción. No se impone a ADMIN el antiguo escudo de sólo lectura en producción.
- Las sincronizaciones administrativas y copias automáticas pueden ejecutarse al entrar ADMIN: verificarlas antes de activar y valorar su efecto sobre datos recientes.
- Las lecturas de personal, cuadrantes, servicios y patrullas del cliente de mantenimiento no presentan resultados de caché ni escrituras pendientes como datos confirmados. La caché no se borra.
- La publicación de U.G. y U.S. en mantenimiento está habilitada en la rama. No sincroniza fichas ni cuentas; crea cuadrante y servicios en una transacción que rechaza identificadores existentes y servicios huérfanos. Las compensaciones U.S. se verifican y actualizan en esa misma transacción. El límite conjunto es de 400 servicios y compensaciones. Una prueba E2E sintética ha confirmado la publicación U.S. de 14 servicios y una compensación; quedan pendientes más casos de concurrencia y fallos. La lectura de imaginarias requiere confirmación del servidor y la recuperación de ausencias no escribe registros reconstruidos durante mantenimiento. Las fuentes de ausencias históricas aún necesitan revisión de frescura y completitud.
- En Excel, durante mantenimiento cada fila exige rol válido y selección explícita de una ficha activa de nombre, rol y unidad coincidentes. Antes de publicar se vuelven a consultar y verificar las selecciones; no se crean ni actualizan fichas o cuentas. Un E2E sintético U.G. comprobó publicación y preservación de esas colecciones. La verificación previa no es una transacción que abarque las fichas: los cambios concurrentes siguen siendo un límite.
- La edición manual U.S. está disponible durante mantenimiento. La transacción compara las asignaciones y ausencias originales con las vigentes y rechaza conflictos; conserva otros campos del servidor y los puestos no cambiados. El E2E sintético comprobó una modificación y preservación de observaciones. Las métricas se calculan sobre la lectura previa de servicios, y la auditoría y diligencia son operaciones posteriores: quedan pendientes ensayos adicionales de concurrencia entre días y de fallos.
- Las bajas de cuadrantes usan transacciones en mantenimiento. La baja masiva rechaza más de 400 cuadrantes y es lógica: conserva los servicios históricos. Un E2E sintético verificó cancelar y confirmar la baja masiva U.G. con dos cuadrantes, conservando sus servicios y un cuadrante U.S. sin cambios; no cubre todos los fallos, límites ni concurrencia.
- **Importación y plantilla base también suspendidas temporalmente en mantenimiento:** los servicios de importación U.G./U.S. y el controlador de carga de plantilla de ejemplo se detienen antes de escribir. La importación histórica U.G. incluye limpieza de cambios y ausencias y regeneración de cuadrante; ambas importaciones pueden alterar fichas/cuentas. La contención no restringe Firestore para otros clientes ADMIN ni sustituye el rediseño y las pruebas de estos flujos. En modo normal no cambia su comportamiento.
- El restablecimiento individual de contraseñas requiere permisos privilegiados de Firebase correctamente configurados o la alternativa autorizada por el propietario. Las pruebas con servicios simulados no demuestran la configuración real. Si no existen credenciales, el servidor falla cerrado y no informa de un cambio exitoso.
- Las colecciones históricas del módulo retirado quedan sin permisos directos de cliente, incluso para ADMIN, por la denegación predeterminada. Esto no borra los documentos; los accesos privilegiados del servidor no están limitados por las reglas cliente. La retirada de referencias restantes y la actualización versionada del aviso legal siguen pendientes. La propuesta `docs/borrador-aviso-privacidad-v5.md` es solo un borrador sin aprobación y no cambia el aviso de la aplicación ni activa su bloqueo.
- **Riesgo pendiente sobre constancias:** las implementaciones de persistencia pueden sustituir el documento raíz de una constancia anterior sin archivar esa copia anterior si solo existe en raíz. Las reglas actuales de historial no permiten al cliente crear libremente registros de versiones anteriores. No se ha comprobado si existen casos reales ni se ha migrado ninguna constancia. Antes de permitir una actualización del aviso, revisar el inventario con acceso autorizado y diseñar y probar una conservación segura; no se debe asumir que el historial está completo.

Una pestaña con el cliente antiguo **no se recarga por sí sola**: puede seguir mostrando información ya descargada. Al publicar el ruleset de mantenimiento, esas sesiones no ADMIN no podrán leer o modificar datos operativos directamente en Firestore. La API de mantenimiento debe estar activa para bloquear operaciones a través del servidor, que utiliza privilegios independientes de las reglas. Hay que avisar a los usuarios para que cierren o recarguen la aplicación. No se acredita que se hayan bloqueado otros servicios ajenos a los aquí verificados.

## Activación y reversión (pendientes de autorización)

Coordinar, verificar y publicar los tres elementos: variables Vercel `VITE_MAINTENANCE_MODE=true` (en build) y `MAINTENANCE_MODE=true` (servidor), redespliegue y la variable `MAINTENANCE_OWNER_FIREBASE_UID` con el mismo UID Firebase verificado y publicación coordinada del ruleset generado `firestore.owner-maintenance.rules`. El ruleset base `firestore.maintenance.rules` por sí solo permite a otros administradores y no satisface la exclusividad. El workflow manual exige `confirmar=PUBLICAR_REGLAS` y `mantenimiento=MANTENIMIENTO`. Para volver al modo normal: variables false, redespliegue y publicación del `firestore.rules` normal con `mantenimiento=NORMAL`. Verificar el resultado y probar cuentas reales solo con autorización.

Un push a `main` que afecte a los archivos del workflow puede publicar reglas automáticamente si hay credenciales. **No fusionar ni activar sin orden expresa y coordinación.** Un cambio parcial entre aplicación, servidor y reglas no ofrece la garantía completa.

## Pruebas

`npm run lint`, `npm test`, `npm run build`, `npm run test:maintenance:rules` y la suite oficial del emulador y E2E en CI. Los datos de pruebas son sintéticos; no acreditan acceso ni configuración reales. Los E2E usan proveedor de identidad simulado y desactivan el escudo de cliente bajo emulador.

## Cambio preparado: acceso de propietario (no desplegado)

La rama prepara un control más estricto que el descrito anteriormente: con
`MAINTENANCE_MODE=true`, la API requiere un ID token Firebase verificado cuyo
UID coincida exactamente con `MAINTENANCE_OWNER_FIREBASE_UID` y una cuenta
ADMIN activa. Sin ese UID o sin autenticación Zero-IAM, el acceso operativo
falla cerrado. El SDK Firebase renueva su token; el endpoint de refresh opaco
se deshabilita durante mantenimiento. La API deja públicos salud, estado,
aviso y cierre de sesión, no los datos de trabajo.

`firestore.owner-maintenance.rules` se ha preparado con el UID facilitado por
el propietario; aún debe verificarse su vínculo real con la cuenta ADMIN activa.
El workflow de reglas exige que la variable de GitHub
`MAINTENANCE_OWNER_FIREBASE_UID` coincida con el archivo preparado. El servidor
necesita la misma variable en Vercel: GitHub y Vercel no se sincronizan entre
sí. Configuración errónea puede bloquear al propio propietario; preparar y
verificar previamente un procedimiento de recuperación. No publicar ni cambiar
variables de producción sin aprobación. Las pruebas emuladas y E2E sintéticas pasan en CI, pero no validan la configuración real y los datos ya descargados en pestañas antiguas no desaparecen.
