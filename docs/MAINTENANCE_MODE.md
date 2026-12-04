# Mantenimiento: usuarios bloqueados y ADMIN operativo

Estado de desarrollo: **no activar ni publicar sin autorización expresa y verificación integral**. Este modo no migra ni borra datos. ADMIN puede efectuar cambios deliberados, por lo que sí puede modificar datos después de activarlo.

## Funcionamiento previsto

- El cliente de mantenimiento presenta el cartel a los usuarios ordinarios; ADMIN accede a sus operaciones habituales, sujetas a sus permisos normales.
- La API exige autenticación y rol ADMIN en rutas operativas, incluidas las escrituras. Hay excepciones mínimas para acceso, renovación/cierre de sesión, estado y consulta de la propia sesión. El cambio de contraseña durante mantenimiento requiere ADMIN.
- `firestore.maintenance.rules` restringe a ADMIN las lecturas y escrituras operativas, sin ampliar las condiciones de las reglas normales. Permite al usuario leer su propia cuenta, vínculo y constancia, actualizar el ciclo técnico de su sesión y leer/crear revocaciones propias; la auditoría se mantiene append-only y validada. Operaciones prohibidas para ADMIN en reglas normales siguen prohibidas.
- Se conserva el escudo de escrituras contra producción en entornos que no son producción. No se impone a ADMIN el antiguo escudo de sólo lectura en producción.
- Las sincronizaciones administrativas y copias automáticas pueden ejecutarse al entrar ADMIN: verificarlas antes de activar y valorar su efecto sobre datos recientes.
- Las lecturas de personal, cuadrantes, servicios y patrullas del cliente de mantenimiento no presentan resultados de caché ni escrituras pendientes como datos confirmados. La caché no se borra.
- La publicación de un cuadrante y las bajas de cuadrantes usan transacciones en mantenimiento. Para evitar resultados parciales, se rechaza la publicación de más de 400 servicios y la baja masiva de más de 400 cuadrantes. La baja es lógica: conserva los servicios históricos. La publicación y baja masiva todavía precisan pruebas específicas de extremo a extremo.
- El restablecimiento individual de contraseñas requiere permisos privilegiados de Firebase correctamente configurados o la alternativa autorizada por el propietario. Las pruebas con servicios simulados no demuestran la configuración real. Si no existen credenciales, el servidor falla cerrado y no informa de un cambio exitoso.
- Las colecciones históricas del módulo retirado quedan sin permisos directos de cliente, incluso para ADMIN, por la denegación predeterminada. Esto no borra los documentos; los accesos privilegiados del servidor no están limitados por las reglas cliente. La retirada de referencias restantes y la actualización versionada del aviso legal siguen pendientes. La propuesta `docs/borrador-aviso-privacidad-v5.md` es solo un borrador sin aprobación y no cambia el aviso de la aplicación ni activa su bloqueo.
- **Riesgo pendiente sobre constancias:** las implementaciones de persistencia pueden sustituir el documento raíz de una constancia anterior sin archivar esa copia anterior si solo existe en raíz. Las reglas actuales de historial no permiten al cliente crear libremente registros de versiones anteriores. No se ha comprobado si existen casos reales ni se ha migrado ninguna constancia. Antes de permitir una actualización del aviso, revisar el inventario con acceso autorizado y diseñar y probar una conservación segura; no se debe asumir que el historial está completo.

Una pestaña con el cliente antiguo **no se recarga por sí sola**: puede seguir mostrando información ya descargada. Al publicar el ruleset de mantenimiento, esas sesiones no ADMIN no podrán leer o modificar datos operativos directamente en Firestore. La API de mantenimiento debe estar activa para bloquear operaciones a través del servidor, que utiliza privilegios independientes de las reglas. Hay que avisar a los usuarios para que cierren o recarguen la aplicación. No se acredita que se hayan bloqueado otros servicios ajenos a los aquí verificados.

## Activación y reversión (pendientes de autorización)

Coordinar, verificar y publicar los tres elementos: variables Vercel `VITE_MAINTENANCE_MODE=true` (en build) y `MAINTENANCE_MODE=true` (servidor), redespliegue y publicación del ruleset `firestore.maintenance.rules`. El workflow manual exige `confirmar=PUBLICAR_REGLAS` y `mantenimiento=MANTENIMIENTO`. Para volver al modo normal: variables false, redespliegue y publicación del `firestore.rules` normal con `mantenimiento=NORMAL`. Verificar el resultado y probar cuentas reales solo con autorización.

Un push a `main` que afecte a los archivos del workflow puede publicar reglas automáticamente si hay credenciales. **No fusionar ni activar sin orden expresa y coordinación.** Un cambio parcial entre aplicación, servidor y reglas no ofrece la garantía completa.

## Pruebas

`npm run lint`, `npm test`, `npm run build`, `npm run test:maintenance:rules` y la suite oficial del emulador y E2E en CI. Los datos de pruebas son sintéticos; no acreditan acceso ni configuración reales. Los E2E usan proveedor de identidad simulado y desactivan el escudo de cliente bajo emulador.
