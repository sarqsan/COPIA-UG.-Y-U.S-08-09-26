# Mantenimiento: usuarios bloqueados y ADMIN operativo

Estado de desarrollo: **no activar ni publicar sin autorización expresa y verificación integral**. Este modo no migra ni borra datos. ADMIN puede efectuar cambios deliberados, por lo que sí puede modificar datos después de activarlo.

## Funcionamiento previsto

- El cliente de mantenimiento presenta el cartel a los usuarios ordinarios; ADMIN accede a sus operaciones habituales, sujetas a sus permisos normales.
- La API exige autenticación y rol ADMIN en rutas operativas, incluidas las escrituras. Hay excepciones mínimas para acceso, renovación/cierre de sesión, estado y consulta de la propia sesión. El cambio de contraseña durante mantenimiento requiere ADMIN.
- `firestore.maintenance.rules` restringe a ADMIN las lecturas y escrituras operativas, sin ampliar las condiciones de las reglas normales. Permite al usuario leer su propia cuenta, vínculo y constancia, actualizar el ciclo técnico de su sesión y leer/crear revocaciones propias; la auditoría se mantiene append-only y validada. Operaciones prohibidas para ADMIN en reglas normales siguen prohibidas.
- Se conserva el escudo de escrituras contra producción en entornos que no son producción. No se impone a ADMIN el antiguo escudo de sólo lectura en producción.
- Las sincronizaciones administrativas y copias automáticas pueden ejecutarse al entrar ADMIN: verificarlas antes de activar y valorar su efecto sobre datos recientes.
- Las lecturas de personal, cuadrantes, servicios y patrullas del cliente de mantenimiento no presentan resultados de caché ni escrituras pendientes como datos confirmados. La caché no se borra.
- **Limitación temporal explícita:** la publicación de cuadrantes en mantenimiento está suspendida en los controladores de la interfaz y en `confirmarCuadrante`, también para el planificador que utiliza ese servicio. Se comunica el motivo antes de sincronizar personal o cuentas. Esto es una contención en el cliente de la aplicación, no una nueva restricción de Firestore ni protección contra otros clientes ADMIN. En modo normal no se modifica el comportamiento. Esta suspensión impide dar por cumplido el requisito de publicación ADMIN y no debe activarse el mantenimiento hasta acordar una solución completa.
- La transacción preparada para publicar el documento y sus servicios no cubre el flujo completo: `handleConfirmarSimulacionUG` y `handleConfirmarSimulacionUS` pueden sincronizar previamente personal y cuentas; con Excel podrían marcar personal como baja lógica, actualizar caché y continuar tras un fallo. La compensación U.S. también se actualiza aparte y puede ocultar fallos. Sigue pendiente diseñar y probar una solución integral con identidad estable, conservación de datos, fallos y concurrencia; no retirar la contención antes de completarla.
- Como preparación, la simulación con Excel en mantenimiento lee las fichas desde el servidor y exige selección explícita de una ficha activa del mismo nombre, rol y unidad por cada fila; no presupone identidad por nombre, no crea fichas, rechaza selecciones duplicadas y no altera cuentas. Durante esta revisión solo se admite una columna `ROL` y otra `APELLIDO` o `NOMBRE`, con roles explícitos y válidos en cada fila: los parsers históricos pueden inferir roles y no son prueba suficiente. Esta restricción no afecta al modo normal. Es solo revisión para simulación, no publicación ni reconciliación persistente; antes de publicar será necesario volver a verificar las fichas y sus vínculos. Un E2E U.G. sintético verifica las selecciones y que el intento bloqueado no altera las colecciones de personas, cuentas ni cuadrantes.
- La generación U.S. aún utiliza lecturas de ausencias e imaginarias que pueden mezclar caché o reconstrucciones. Para reanudar la publicación deben revisarse la frescura y completitud de esas fuentes, la sincronización de compensaciones y los cambios concurrentes; no basta con confirmar el documento del cuadrante.
- **Edición manual U.S. suspendida durante mantenimiento:** el formulario puede reescribir todos los puestos y sus metadatos desde una pantalla antigua aunque solo se cambie uno, y el batch de escritura no detecta modificaciones simultáneas. La auditoría y la diligencia son operaciones posteriores cuyos fallos pueden silenciarse. Hasta rediseñar y probar preservación por puesto, concurrencia, métricas y efectos posteriores, se bloquea esta entrada en el servicio y se ocultan las acciones de edición mensual y diaria; se mantiene la consulta. La restricción se limita a este cliente y a `modificarServicioUSManual`, no a otras rutas ni a otros clientes ADMIN, y no cambia el modo normal. No constituye una corrección integral ni cumple el requisito de edición U.S. ADMIN. Los controles de rol locales no sustituyen autorización del servidor y reglas.
- Las bajas de cuadrantes usan transacciones en mantenimiento. La baja masiva rechaza más de 400 cuadrantes y es lógica: conserva los servicios históricos. Un E2E sintético verificó cancelar y confirmar la baja masiva U.G. con dos cuadrantes, conservando sus servicios y un cuadrante U.S. sin cambios; no cubre todos los fallos, límites ni concurrencia.
- **Importación y plantilla base también suspendidas temporalmente en mantenimiento:** los servicios de importación U.G./U.S. y el controlador de carga de plantilla de ejemplo se detienen antes de escribir. La importación histórica U.G. incluye limpieza de cambios y ausencias y regeneración de cuadrante; ambas importaciones pueden alterar fichas/cuentas. La contención no restringe Firestore para otros clientes ADMIN ni sustituye el rediseño y las pruebas de estos flujos. En modo normal no cambia su comportamiento.
- El restablecimiento individual de contraseñas requiere permisos privilegiados de Firebase correctamente configurados o la alternativa autorizada por el propietario. Las pruebas con servicios simulados no demuestran la configuración real. Si no existen credenciales, el servidor falla cerrado y no informa de un cambio exitoso.
- Las colecciones históricas del módulo retirado quedan sin permisos directos de cliente, incluso para ADMIN, por la denegación predeterminada. Esto no borra los documentos; los accesos privilegiados del servidor no están limitados por las reglas cliente. La retirada de referencias restantes y la actualización versionada del aviso legal siguen pendientes. La propuesta `docs/borrador-aviso-privacidad-v5.md` es solo un borrador sin aprobación y no cambia el aviso de la aplicación ni activa su bloqueo.
- **Riesgo pendiente sobre constancias:** las implementaciones de persistencia pueden sustituir el documento raíz de una constancia anterior sin archivar esa copia anterior si solo existe en raíz. Las reglas actuales de historial no permiten al cliente crear libremente registros de versiones anteriores. No se ha comprobado si existen casos reales ni se ha migrado ninguna constancia. Antes de permitir una actualización del aviso, revisar el inventario con acceso autorizado y diseñar y probar una conservación segura; no se debe asumir que el historial está completo.

Una pestaña con el cliente antiguo **no se recarga por sí sola**: puede seguir mostrando información ya descargada. Al publicar el ruleset de mantenimiento, esas sesiones no ADMIN no podrán leer o modificar datos operativos directamente en Firestore. La API de mantenimiento debe estar activa para bloquear operaciones a través del servidor, que utiliza privilegios independientes de las reglas. Hay que avisar a los usuarios para que cierren o recarguen la aplicación. No se acredita que se hayan bloqueado otros servicios ajenos a los aquí verificados.

## Activación y reversión (pendientes de autorización)

Coordinar, verificar y publicar los tres elementos: variables Vercel `VITE_MAINTENANCE_MODE=true` (en build) y `MAINTENANCE_MODE=true` (servidor), redespliegue y publicación del ruleset `firestore.maintenance.rules`. El workflow manual exige `confirmar=PUBLICAR_REGLAS` y `mantenimiento=MANTENIMIENTO`. Para volver al modo normal: variables false, redespliegue y publicación del `firestore.rules` normal con `mantenimiento=NORMAL`. Verificar el resultado y probar cuentas reales solo con autorización.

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
variables de producción sin aprobación. Las pruebas emuladas y E2E nuevas aún
están pendientes y los datos ya descargados en pestañas antiguas no desaparecen.
