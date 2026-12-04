/**
 * MODO MANTENIMIENTO — U.G. / U.S.
 *
 * Modalidad 2 (elegida por el propietario):
 * - Los usuarios ordinarios ven un cartel de mantenimiento y no pueden operar.
 * - La administración puede acceder para verificar datos.
 * - Mientras esté activo, el servidor limita las APIs operativas a ADMIN y
 *   bloquea escrituras mutantes; el navegador instala además una barrera de
 *   escritura sobre Firestore para evitar cambios desde sesiones ya abiertas.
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

export const MAINTENANCE_READ_ONLY_MESSAGE =
  'La aplicación está en mantenimiento y temporalmente es de solo lectura.';

export const MAINTENANCE_ADMIN_HINT =
  'Acceso reservado a administración para verificación de datos.';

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
 * Las mutaciones de protección de datos/alias NO se permiten durante el
 * mantenimiento: se responde 503 aunque la ruta exista.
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
 * Cambio de contraseña: imprescindible si una cuenta ADMIN tiene pendiente el
 * cambio inicial. Requiere autenticación real en el middleware y en la ruta.
 */
export const MAINTENANCE_AUTHENTICATED_WRITE_PATHS: readonly string[] = [
  '/api/auth/change-password',
];

/**
 * Emisión de token Firebase para que ADMIN pueda seguir leyendo Firestore bajo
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