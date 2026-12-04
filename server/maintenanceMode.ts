/**
 * MODO MANTENIMIENTO — capa de servidor (Modalidad 2).
 *
 * Cuando MAINTENANCE_MODE=true:
 * - /api/health, /api/maintenance/status y las rutas de autenticación básica
 *   siguen disponibles para permitir el acceso ADMIN.
 * - Las rutas autenticadas operativas exigen sesión y rol ADMIN.
 * - Las peticiones no GET/HEAD/OPTIONS quedan bloqueadas para cualquier rol,
 *   incluido ADMIN, de modo que el mantenimiento sea temporalmente de sólo lectura.
 *
 * El modo se resuelve por petición. Nunca realiza escrituras sobre Firestore.
 */

import type { NextFunction, Request, Response } from 'express';
import {
  MAINTENANCE_ADMIN_HINT,
  MAINTENANCE_MESSAGE,
  MAINTENANCE_READ_ONLY_MESSAGE,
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
export const MAINTENANCE_READ_ONLY_CODE = 'MAINTENANCE_READ_ONLY';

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
    readOnly: true,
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
      // Cambio de contraseña: autenticación real obligatoria. La propia ruta
      // vuelve a verificar la sesión antes de ejecutar la mutación en Auth.
      // Se permite para no dejar fuera a un ADMIN con cambio inicial pendiente.
      return params.requireAuth(req as AuthenticatedRequest, res, next);
    }

    if (isMaintenanceAdminWritePath(path)) {
      // Token Firebase para lectura ADMIN bajo reglas seguras. Un usuario
      // ordinario no puede obtenerlo durante el mantenimiento.
      return params.requireAuth(req as AuthenticatedRequest, res, () =>
        params.requireAdmin(req as AuthenticatedRequest, res, next)
      );
    }

    if (isMaintenanceAuthenticatedAllowedPath(path)) {
      if (isReadOnlyHttpMethod(req.method)) {
        return params.requireAuth(req as AuthenticatedRequest, res, next);
      }
      // Ninguna mutación operativa durante el mantenimiento, tampoco ADMIN.
      return params.requireAuth(req as AuthenticatedRequest, res, () =>
        res.status(503).json({
          success: false,
          code: MAINTENANCE_READ_ONLY_CODE,
          maintenance: true,
          error: MAINTENANCE_READ_ONLY_MESSAGE,
        })
      );
    }

    if (!isReadOnlyHttpMethod(req.method)) {
      return params.requireAuth(req as AuthenticatedRequest, res, () =>
        params.requireAdmin(req as AuthenticatedRequest, res, () =>
          res.status(503).json({
            success: false,
            code: MAINTENANCE_READ_ONLY_CODE,
            maintenance: true,
            error: MAINTENANCE_READ_ONLY_MESSAGE,
          })
        )
      );
    }

    return params.requireAuth(req as AuthenticatedRequest, res, () =>
      params.requireAdmin(req as AuthenticatedRequest, res, next)
    );
  };
}