/**
 * Mantenimiento: únicamente el UID Firebase del propietario, con cuenta
 * ADMIN activa, accede a rutas operativas. Sin configuración se falla cerrado.
 * No modifica datos: Firestore requiere reglas coordinadas por separado.
 */

import type { NextFunction, Request, Response } from 'express';
import {
  MAINTENANCE_ADMIN_HINT,
  MAINTENANCE_MESSAGE,
  MAINTENANCE_TITLE,
  normalizeApiPath,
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

/** UID Firebase confirmado por el propietario; nunca se interpreta un UID de
 * cuenta interna ni un token de sesión no verificado como identidad Firebase. */
export function configuredMaintenanceOwnerUid(): string | null {
  const uid = process.env.MAINTENANCE_OWNER_FIREBASE_UID;
  return typeof uid === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(uid) ? uid : null;
}

/** Mantenimiento falla cerrado si no hay UID o autenticación Firebase verificable. */
export function createMaintenanceMiddleware(params: {
  requireAuth: (req: AuthenticatedRequest, res: Response, next: NextFunction) => unknown;
  requireAdmin: (req: AuthenticatedRequest, res: Response, next: NextFunction) => unknown;
  isZeroIamMode: boolean;
  isEnabled?: () => boolean;
}) {
  const isEnabled = params.isEnabled ?? isServerMaintenanceModeEnabled;
  return function maintenanceMiddleware(req: Request, res: Response, next: NextFunction) {
    if (!isEnabled()) return next();
    const path = normalizeApiPath(req.originalUrl || req.path || '');
    if ((req.method === 'GET' || req.method === 'HEAD') &&
        ['/api/health', '/api/maintenance/status', '/api/proteccion-datos/aviso'].includes(path)) return next();
    // Una sesión antigua puede cerrar sesión, pero no consultar ni modificar datos.
    if (req.method === 'POST' && path === '/api/auth/logout') return next();
    const owner = configuredMaintenanceOwnerUid();
    if (!owner || !params.isZeroIamMode) {
      return res.status(503).json({ success: false, code: 'MAINTENANCE_OWNER_NOT_CONFIGURED', error: 'Acceso de mantenimiento no disponible: configuración pendiente.' });
    }
    // Login verifica la firma del ID token y el UID antes de resolver la cuenta;
    // el refresh opaco no acredita identidad antes del intercambio. El SDK de
    // Firebase del navegador renueva directamente su propio ID token.
    if (req.method === 'POST' && path === '/api/auth/login') return next();
    if (path === '/api/auth/refresh') {
      return res.status(503).json({ success: false, code: 'MAINTENANCE_REFRESH_DISABLED', error: 'Renueva tu sesión mediante Firebase.' });
    }
    return params.requireAuth(req as AuthenticatedRequest, res, () => {
      const user = (req as AuthenticatedRequest).authUser;
      if (!user || user.firebaseUid !== owner) {
        return res.status(403).json({ success: false, code: MAINTENANCE_MODE_CODE, error: 'Acceso reservado durante el mantenimiento.' });
      }
      return params.requireAdmin(req as AuthenticatedRequest, res, next);
    });
  };
}
