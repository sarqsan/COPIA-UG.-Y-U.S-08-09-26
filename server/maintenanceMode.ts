/**
 * MODO MANTENIMIENTO — capa de servidor (Modalidad 2).
 *
 * Cuando MAINTENANCE_MODE=true:
 * - /api/health, /api/maintenance/status y las rutas de autenticación básica
 *   siguen disponibles para permitir el acceso ADMIN.
 * - Las rutas autenticadas operativas exigen sesión y rol ADMIN.
 * - ADMIN puede usar rutas operativas, incluidas las de modificación, con las
 *   autorizaciones y validaciones normales de cada ruta.
 * - Los usuarios ordinarios no pueden acceder a rutas operativas.
 *
 * El modo se resuelve por petición. Nunca realiza escrituras sobre Firestore.
 */

import type { NextFunction, Request, Response } from 'express';
import {
  MAINTENANCE_ADMIN_HINT,
  MAINTENANCE_MESSAGE,
  MAINTENANCE_TITLE,
  isMaintenanceAdminWritePath,
  isMaintenanceAuthenticatedAllowedPath,
  isMaintenanceAuthenticatedWritePath,
  isMaintenancePublicApiPath,
  isReadOnlyHttpMethod,
  parseMaintenanceFlag,
} from '../src/constants/maintenance.js';
import type { AuthenticatedRequest } from './authMiddleware.js';

export const MAINTENANCE_MODE_CODE = 'MAINTENANCE_MODE';

export function isServerMaintenanceModeEnabled(): boolean {
  return parseMaintenanceFlag(process.env.MAINTENANCE_MODE);
}

export interface MaintenanceStatusPayload {
  enabled: boolean;
  title: string;
  message: string;
  adminAccess: boolean;
  readOnly: boolean;
  adminHint: string;
}

export function buildMaintenanceStatus(enabled = isServerMaintenanceModeEnabled()): MaintenanceStatusPayload {
  return {
    enabled,
    title: MAINTENANCE_TITLE,
    message: MAINTENANCE_MESSAGE,
    adminAccess: true,
    readOnly: false,
    adminHint: MAINTENANCE_ADMIN_HINT,
  };
}

/**
 * Middleware de mantenimiento para montar ANTES de las rutas /api protegidas.
 * Los middlewares requireAuth/requireAdmin se inyectan para reutilizar la
 * autenticación real (Zero-IAM o sesión) sin duplicar lógica.
 */
export function createMaintenanceMiddleware(params: {
  requireAuth: (req: AuthenticatedRequest, res: Response, next: NextFunction) => unknown;
  requireAdmin: (req: AuthenticatedRequest, res: Response, next: NextFunction) => unknown;
  isEnabled?: () => boolean;
}) {
  const isEnabled = params.isEnabled ?? isServerMaintenanceModeEnabled;

  return function maintenanceMiddleware(req: Request, res: Response, next: NextFunction) {
    if (!isEnabled()) return next();

    // originalUrl conserva el prefijo /api aunque el middleware se monte en /api.
    const path = req.originalUrl || req.path || '';
    if (isMaintenancePublicApiPath(path)) {
      return next();
    }

    if (isMaintenanceAuthenticatedWritePath(path)) {
      // No dejar fuera a un ADMIN con cambio inicial pendiente, pero impedir
      // mutaciones de cuentas ordinarias con una sesión antigua.
      return params.requireAuth(req as AuthenticatedRequest, res, () =>
        params.requireAdmin(req as AuthenticatedRequest, res, next)
      );
    }

    if (isMaintenanceAdminWritePath(path)) {
      // Token Firebase para lectura ADMIN bajo reglas seguras. Un usuario
      // ordinario no puede obtenerlo durante el mantenimiento.
      return params.requireAuth(req as AuthenticatedRequest, res, () =>
        params.requireAdmin(req as AuthenticatedRequest, res, next)
      );
    }

    if (isMaintenanceAuthenticatedAllowedPath(path)) {
      if (isReadOnlyHttpMethod(req.method) && path.split('?')[0].replace(/\/+$/, '') === '/api/auth/me') {
        return params.requireAuth(req as AuthenticatedRequest, res, next);
      }
      // Las rutas mantienen sus validaciones propias; no ampliar el acceso a
      // usuarios ordinarios sólo porque se encuentren autenticados.
      return params.requireAuth(req as AuthenticatedRequest, res, () =>
        params.requireAdmin(req as AuthenticatedRequest, res, next)
      );
    }

    return params.requireAuth(req as AuthenticatedRequest, res, () =>
      params.requireAdmin(req as AuthenticatedRequest, res, next)
    );
  };
}