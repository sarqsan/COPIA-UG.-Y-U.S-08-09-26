/**
 * INTERRUPTORES DE FUNCIONALIDAD — Aplicación U.G. / U.S.
 *
 * REVERSIÓN TEMPORAL CONTROLADA (orden expresa del propietario, 2026-12):
 *
 *   BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO = false
 *
 * Qué desactiva TEMPORALMENTE este interruptor cuando está en `false`:
 *
 *   1. Elección u obligación de confirmar el alias al acceder a la aplicación
 *      (la pantalla bloqueante `AvisoProteccionDatosModal`, que fusionaba ambas
 *      decisiones en un mismo paso obligatorio). Nadie es bloqueado por no elegir
 *      o no confirmar un alias al entrar.
 *   2. El mecanismo de aceptación/confirmación ("constancia de lectura") del Aviso
 *      de Privacidad y el bloqueo de acceso asociado (código de servidor 451,
 *      middleware `createRequireDataProtectionMiddleware`). La pantalla de acceso
 *      vuelve a comportarse como antes de la implantación del aviso.
 *
 * Qué NO desactiva este interruptor (debe permanecer activo y NO se toca):
 *
 *   - La retirada de fotografías y de funcionalidades asociadas.
 *   - La eliminación de campos personales/identificativos ya ejecutada.
 *   - El resto de reducciones de datos personales.
 *   - Las rutas de gestión U.G. y U.S., cuadrantes, servicios, cambios,
 *     permutas, patrullas, vacaciones y permisos.
 *   - La autenticación (usuario/contraseña Zero-IAM, enlaces /auth_links, UID,
 *     roles y permisos), las constancias históricas ya registradas y los datos
 *     de alias (no se elimina ni modifica ningún alias existente).
 *
 * REACTIVACIÓN FUTURA:
 *   - EXCLUSIVAMENTE por orden expresa mediante la sesión `arena/920833f1-copia-ug-y-u-s-08-09-26`
 *     (o una posterior) y cambio consciente de este valor a `true`.
 *   - Al reactivar: revisar la versión y el texto jurídico del Aviso
 *     (`PROTECCION_DATOS_AVISO_VERSION` / `PROTECCION_DATOS_AVISO_ESTADO` en
 *     `src/constants/proteccionDatosAviso.ts`, actualmente
 *     `PREPARADO_LOCAL_PENDIENTE_REVISION_JURIDICA`) antes de volver a bloquear
 *     accesos, y re-ejecutar la suite completa.
 *   - NO reactivar automáticamente ni por migración de código.
 *
 * El trabajo técnico NO se elimina: el bloqueo, el middleware, los endpoints
 * (`/api/proteccion-datos/*`, `/api/perfil/alias/decision`) y las pantallas
 * siguen en el código y vuelven a estar operativos poniendo este valor en `true`.
 */
export const BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO = false;
