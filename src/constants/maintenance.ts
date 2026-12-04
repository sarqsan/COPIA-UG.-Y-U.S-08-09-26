/**
 * MODO MANTENIMIENTO — U.G. / U.S.
 *
 * Modalidad 2 (elegida por el propietario):
 * - Los usuarios ordinarios ven un cartel de mantenimiento y no pueden operar.
 * - La administración puede consultar y modificar datos con sus permisos habituales.
 * - El servidor y las reglas Firestore limitan operaciones a ADMIN, incluso
 *   para clientes antiguos; la interfaz por sí sola no garantiza el bloqueo.
 *
 * Activación:
 * - Cliente (build Vite): VITE_MAINTENANCE_MODE=true
 * - Servidor (Vercel):   MAINTENANCE_MODE=true
 *
 * Desactivación: poner ambas variables a false y redesplegar. No hay cambios de
 * datos asociados: no se ejecuta ninguna migración ni escritura por activar o
 * desactivar este modo.
 */

export const MAINTENANCE_TITLE = 'Aplicación en mantenimiento';

export const MAINTENANCE_MESSAGE =
  'Estamos realizando trabajos de recuperación y mejora. Los datos permanecen conservados. Disculpad las molestias; intentadlo de nuevo más tarde.';

export const MAINTENANCE_USER_MESSAGE =
  'El acceso de usuarios está temporalmente deshabilitado mientras completamos los trabajos de mantenimiento.';

export const MAINTENANCE_ADMIN_HINT =
  'Acceso reservado a administración para gestionar y verificar datos.';

export function parseMaintenanceFlag(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

/**
 * Lectura del flag en cliente. En build de producción Vite sustituye
 * `import.meta.env.VITE_MAINTENANCE_MODE`; en Node/tsx se usa process.env.
 */
export function isClientMaintenanceModeEnabled(): boolean {
  try {
    const metaEnv = typeof import.meta !== 'undefined' ? (import.meta as any).env : undefined;
    if (metaEnv && parseMaintenanceFlag(metaEnv.VITE_MAINTENANCE_MODE)) return true;
  } catch {
    // Ignorado: entorno sin import.meta.env
  }
  try {
    if (typeof process !== 'undefined' && process.env) {
      return parseMaintenanceFlag(process.env.VITE_MAINTENANCE_MODE);
    }
  } catch {
    // Ignorado
  }
  return false;
}

export const MAINTENANCE_MODE = isClientMaintenanceModeEnabled();

// Contención temporal: la publicación completa desde la interfaz incluye
// sincronizaciones de personal/cuentas y compensaciones no atómicas con el
// cuadrante. No sustituye a los permisos Firestore ni a una solución integral.
export const MAINTENANCE_PUBLICATION_BLOCK_MESSAGE =
  'La publicación de cuadrantes está temporalmente suspendida durante el mantenimiento: la sincronización de personal, cuentas y compensaciones requiere revisión. No se ha aplicado ningún cambio.';

export function getMaintenancePublicationBlock(enabled = MAINTENANCE_MODE): string | null {
  return enabled ? MAINTENANCE_PUBLICATION_BLOCK_MESSAGE : null;
}

export const MAINTENANCE_IMPORT_BLOCK_MESSAGE =
  'La importación de personal y la carga de plantillas de ejemplo están temporalmente suspendidas durante el mantenimiento mientras se revisa la conservación de identidades y datos. No se ha aplicado ningún cambio.';

export function getMaintenanceImportBlock(enabled = MAINTENANCE_MODE): string | null {
  return enabled ? MAINTENANCE_IMPORT_BLOCK_MESSAGE : null;
}

// La edición U.S. reescribe asignaciones completas desde el estado de la pantalla;
// hasta resolver conflictos y conservación de metadatos se bloquea en mantenimiento.
export const MAINTENANCE_US_EDIT_BLOCK_MESSAGE =
  'La edición manual de asignaciones U.S. está temporalmente suspendida durante el mantenimiento mientras se verifica la conservación de turnos y cambios simultáneos. No se ha aplicado ningún cambio.';

export function getMaintenanceUSEditBlock(enabled = MAINTENANCE_MODE): string | null {
  return enabled ? MAINTENANCE_US_EDIT_BLOCK_MESSAGE : null;
}

export const MAINTENANCE_STATUS_PATH = '/api/maintenance/status';

/** Rutas API que deben seguir disponibles sin sesión durante el mantenimiento. */
export const MAINTENANCE_PUBLIC_API_PATHS: readonly string[] = [
  '/api/health',
  '/api/maintenance/status',
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/invitaciones/validar',
  '/api/proteccion-datos/aviso',
];

/**
 * Lecturas autenticadas imprescindibles para restaurar/verificar la sesión.
 * Para mutaciones, el middleware exige ADMIN y se mantienen los controles de cada ruta.
 */
export const MAINTENANCE_AUTHENTICATED_ALLOWED_PATHS: readonly string[] = [
  '/api/auth/me',
  '/api/proteccion-datos/estado',
  '/api/proteccion-datos/aceptar',
  '/api/proteccion-datos/rechazar',
  '/api/perfil/alias/decision',
  '/api/perfil/alias/propuestas',
];

export function normalizeApiPath(rawPath: string): string {
  const pathOnly = String(rawPath || '').split('?')[0];
  if (pathOnly.length > 1 && pathOnly.endsWith('/')) return pathOnly.replace(/\/+$/, '');
  return pathOnly;
}

export function isMaintenancePublicApiPath(rawPath: string): boolean {
  return MAINTENANCE_PUBLIC_API_PATHS.includes(normalizeApiPath(rawPath));
}

export function isMaintenanceAuthenticatedAllowedPath(rawPath: string): boolean {
  return MAINTENANCE_AUTHENTICATED_ALLOWED_PATHS.includes(normalizeApiPath(rawPath));
}

/**
 * Cambio de contraseña: imprescindible si ADMIN tiene pendiente el cambio
 * inicial. El middleware exige autenticación y rol ADMIN.
 */
export const MAINTENANCE_AUTHENTICATED_WRITE_PATHS: readonly string[] = [
  '/api/auth/change-password',
];

/**
 * Emisión de token Firebase para que ADMIN pueda operar en Firestore bajo
 * las reglas seguras. Nunca se permite a usuarios ordinarios durante el
 * mantenimiento, porque podría eludir el bloqueo de escritura del navegador.
 */
export const MAINTENANCE_ADMIN_WRITE_PATHS: readonly string[] = [
  '/api/auth/firebase-token',
];

export function isMaintenanceAuthenticatedWritePath(rawPath: string): boolean {
  return MAINTENANCE_AUTHENTICATED_WRITE_PATHS.includes(normalizeApiPath(rawPath));
}

export function isMaintenanceAdminWritePath(rawPath: string): boolean {
  return MAINTENANCE_ADMIN_WRITE_PATHS.includes(normalizeApiPath(rawPath));
}

export function isReadOnlyHttpMethod(method: string): boolean {
  const normalized = String(method || 'GET').toUpperCase();
  return normalized === 'GET' || normalized === 'HEAD' || normalized === 'OPTIONS';
}