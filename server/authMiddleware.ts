import type { Request, Response, NextFunction } from 'express';
import {
  isTokenBeforeValidAfter,
  verifySessionToken,
  type AuthSessionPayload,
} from './securityConfig.js';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
  PROTECCION_DATOS_MENSAJE_RECHAZO,
  type DataProtectionAcceptanceRecord,
} from '../src/constants/proteccionDatosAviso.js';
import { BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO } from '../src/constants/featureFlags.js';
import { requiresInitialCredentialChange } from '../src/utils/initialCredentialPolicy.js';

import {
  FirebaseIdTokenVerificationError,
  getConfiguredFirebaseProjectId,
  verifyFirebaseIdTokenZeroIam,
  type VerifyFirebaseIdTokenOptions,
  type VerifiedFirebaseIdToken,
} from './firebaseIdTokenVerifier.js';

export interface AuthenticatedRequest extends Request {
  authUser?: AuthSessionPayload & {
    firebaseUid?: string;
    firebaseEmail?: string | null;
    signInProvider?: string | null;
    authTime?: number;
    requiereCambioCredenciales?: boolean;
  };
  rawAuthToken?: string;
}

const ALLOWED_PATHS_BEFORE_PASSWORD_CHANGE = new Set([
  '/api/auth/change-password',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/refresh',
  '/api/proteccion-datos/aviso',
  '/api/proteccion-datos/estado',
]);

const ALLOWED_ADMIN_RECOVERY_PATHS_BEFORE_PASSWORD_CHANGE = new Set([
  '/api/admin/cuentas/activar-acceso',
  '/api/admin/cuentas/estado-auth',
]);

function isPathAllowedBeforePasswordChange(req: Request, rol?: string): boolean {
  const raw = String(req.path || req.originalUrl || '').split('?')[0].replace(/\/+$/, '');
  if (ALLOWED_PATHS_BEFORE_PASSWORD_CHANGE.has(raw)) {
    return true;
  }
  if (rol === 'ADMIN' && ALLOWED_ADMIN_RECOVERY_PATHS_BEFORE_PASSWORD_CHANGE.has(raw)) {
    return true;
  }
  return false;
}

export interface SecurityAuditEntry {
  id: string;
  timestamp: string;
  event: string;
  actorUid: string;
  actorRol: string;
  ip: string;
  path: string;
  method: string;
  outcome: 'SUCCESS' | 'DENIED' | 'ERROR';
  detail: string;
}

const recentSecurityEvents: SecurityAuditEntry[] = [];
const MAX_IN_MEMORY_SECURITY_EVENTS = 500;

export function getClientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function recordSecurityAudit(
  req: Request,
  params: {
    event: string;
    actorUid?: string;
    actorRol?: string;
    outcome: 'SUCCESS' | 'DENIED' | 'ERROR';
    detail: string;
  },
  persistFn?: (entry: SecurityAuditEntry) => Promise<void>
): SecurityAuditEntry {
  const authReq = req as AuthenticatedRequest;
  const entry: SecurityAuditEntry = {
    id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    event: params.event,
    actorUid: params.actorUid || authReq.authUser?.uid || 'anonymous',
    actorRol: params.actorRol || authReq.authUser?.rol || 'ANON',
    ip: getClientIp(req),
    path: req.originalUrl || req.path,
    method: req.method,
    outcome: params.outcome,
    detail: params.detail,
  };

  recentSecurityEvents.unshift(entry);
  if (recentSecurityEvents.length > MAX_IN_MEMORY_SECURITY_EVENTS) {
    recentSecurityEvents.length = MAX_IN_MEMORY_SECURITY_EVENTS;
  }

  // Log estructurado sin contraseñas, tokens ni datos personales sensibles
  console.info(
    JSON.stringify({
      type: 'ACCESS_AUDIT',
      event: entry.event,
      actorUid: entry.actorUid,
      actorRol: entry.actorRol,
      outcome: entry.outcome,
      path: entry.path,
      method: entry.method,
      detail: entry.detail,
      timestamp: entry.timestamp,
    })
  );

  if (persistFn) {
    persistFn(entry).catch(() => {
      // No interrumpir flujo HTTP ante error secundario del sumidero de auditoría
    });
  }

  return entry;
}

export function getRecentSecurityEvents(): SecurityAuditEntry[] {
  return [...recentSecurityEvents];
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    return token || null;
  }
  return null;
}

interface RequestAuthContext {
  firebaseIdToken: string;
  firebaseUid: string;
  cuentaUid?: string;
  rol?: 'ADMIN' | 'USUARIO';
  personaId?: string | null;
  tipoServicio?: 'GUARDIA' | 'US';
}

export interface AuthMiddlewareDeps {
  /** Activa el modo Zero-IAM estricto: exige exclusivamente Firebase ID Token RS256 (sin JWT propio/cookies) */
  zeroIamMode?: boolean;
  /** Adaptador de compatibilidad del almacén legado; Admin no lo necesita. */
  runWithRequestAuthContext?: <T>(ctx: RequestAuthContext, fn: () => T) => T;
  zeroIamVerifyOptions?: VerifyFirebaseIdTokenOptions;
  verifyNativeFirebaseIdToken?: (token: string) => Promise<VerifiedFirebaseIdToken>;
  /** Restringe la identidad verificada antes de cualquier lectura de cuenta. */
  allowVerifiedFirebaseUid?: (uid: string) => boolean;
  resolveZeroIamAccount?: (
    firebaseUid: string
  ) => Promise<{
    uid: string;
    rol: 'ADMIN' | 'USUARIO';
    personaId: string | null;
    tipoServicio?: 'GUARDIA' | 'US';
    nombre: string;
    username?: string;
    email?: string;
    activo: boolean;
    tokenValidAfter?: number;
    requiereCambioCredenciales?: boolean;
    accesoSuspendido?: boolean;
  } | null>;
  verifyFirebaseIdToken?: (token: string) => Promise<AuthSessionPayload | null>;
  isSessionJtiRevoked?: (jti: string) => Promise<boolean>;
  getAccountAuthState?: (
    uid: string
  ) => Promise<{
    activo: boolean;
    tokenValidAfter?: number;
    requiereCambioCredenciales?: boolean;
    accesoSuspendido?: boolean;
  } | null>;
  persistAudit?: (entry: SecurityAuditEntry) => Promise<void>;
}

/**
 * Middleware de autenticación obligatoria para endpoints /api/* protegidos (R-04, NC-11, NC-15, Zero-IAM).
 * - En modo Zero-IAM: exige exclusivamente un Firebase ID Token RS256 verificado criptográficamente
 *   (firma, alg, kid, iss, aud, proyecto, sub, exp, iat, auth_time), NUNCA acepta cookies ni
 *   tokens HMAC propios como sustituto de identidad, y propaga el contexto aislado por petición
 *   para que todas las llamadas a Firestore REST queden sujetas a `firestore.rules`.
 * - En modo Admin SDK / pruebas locales: mantiene compatibilidad con sesiones verificadas y ID Tokens.
 */
export function createRequireAuthMiddleware(deps: AuthMiddlewareDeps = {}) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!token) {
      recordSecurityAudit(
        req,
        {
          event: 'API_ACCESS_DENIED',
          outcome: 'DENIED',
          detail: 'Token Bearer ausente en solicitud a ruta protegida.',
        },
        deps.persistAudit
      );
      return res.status(401).json({
        success: false,
        error: 'Autenticación requerida. Inicia sesión para continuar.',
      });
    }

    // MODO ZERO-IAM ESTRICTO: exclusivamente Firebase ID Token RS256 + verificación real en Firestore REST
    if (deps.zeroIamMode && deps.resolveZeroIamAccount) {
      let verified;
      try {
        verified = deps.verifyNativeFirebaseIdToken
          ? await deps.verifyNativeFirebaseIdToken(token)
          : await verifyFirebaseIdTokenZeroIam(token, {
              projectId: getConfiguredFirebaseProjectId(),
              ...(deps.zeroIamVerifyOptions || {}),
            });
      } catch (err: any) {
        const code =
          err instanceof FirebaseIdTokenVerificationError ? err.code : 'INVALID_TOKEN';
        recordSecurityAudit(
          req,
          {
            event: 'API_ACCESS_DENIED',
            outcome: 'DENIED',
            detail: `Firebase ID Token rechazado (${code}).`,
          },
          deps.persistAudit
        );
        return res.status(code === 'CERTS_UNAVAILABLE' ? 503 : 401).json({
          success: false,
          code,
          error:
            code === 'CERTS_UNAVAILABLE'
              ? 'No se pudo verificar la sesión en este momento.'
              : code === 'TOKEN_EXPIRED'
              ? 'Tu sesión ha expirado. Vuelve a iniciar sesión.'
              : 'Sesión inválida o no verificada. Vuelve a iniciar sesión.',
        });
      }

      if (deps.allowVerifiedFirebaseUid && !deps.allowVerifiedFirebaseUid(verified.uid)) {
        return res.status(403).json({
          success: false, code: 'MAINTENANCE_MODE', error: 'Acceso reservado durante el mantenimiento.',
        });
      }

      const initialCtx: RequestAuthContext = {
        firebaseIdToken: token,
        firebaseUid: verified.uid,
      };

      const run = deps.runWithRequestAuthContext ?? (<T>(_ctx: RequestAuthContext, fn: () => T): T => fn());
      return run(initialCtx, async () => {
        try {
          const account = await deps.resolveZeroIamAccount!(verified.uid);
          if (!account) {
            recordSecurityAudit(
              req,
              {
                event: 'UNAUTHORIZED_FIREBASE_ACCOUNT',
                actorUid: verified.uid,
                outcome: 'DENIED',
                detail: 'Cuenta Firebase Auth sin registro autorizado en /cuentas ni /auth_links.',
              },
              deps.persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'ACCOUNT_NOT_AUTHORIZED',
              error: 'Tu cuenta no está registrada o autorizada en el sistema.',
            });
          }

          if (!account.activo) {
            recordSecurityAudit(
              req,
              {
                event: 'DISABLED_ACCOUNT_BLOCKED',
                actorUid: account.uid,
                actorRol: account.rol,
                outcome: 'DENIED',
                detail: 'Sesión Zero-IAM rechazada: cuenta desactivada.',
              },
              deps.persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'ACCOUNT_DISABLED',
              error: 'Tu cuenta se encuentra desactivada. Contacta con los administradores.',
            });
          }

          if (account.accesoSuspendido === true) {
            recordSecurityAudit(
              req,
              {
                event: 'SUSPENDED_ACCOUNT_BLOCKED',
                actorUid: account.uid,
                actorRol: account.rol,
                outcome: 'DENIED',
                detail:
                  'Sesión Zero-IAM rechazada: acceso suspendido administrativamente (estado de acceso independiente de activo).',
              },
              deps.persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'ACCOUNT_SUSPENDED',
              accesoSuspendido: true,
              error:
                'Tu acceso se encuentra suspendido por decisión administrativa. Contacta con los administradores.',
            });
          }

          const effectiveRol: 'ADMIN' | 'USUARIO' = account.rol === 'ADMIN' ? 'ADMIN' : 'USUARIO';
          const effectiveUnit: 'GUARDIA' | 'US' =
            account.tipoServicio === 'US' ? 'US' : 'GUARDIA';

          initialCtx.cuentaUid = account.uid;
          initialCtx.rol = effectiveRol;
          initialCtx.personaId = account.personaId ?? null;
          initialCtx.tipoServicio = effectiveUnit;

          if (deps.isSessionJtiRevoked && (await deps.isSessionJtiRevoked(verified.tokenHash))) {
            recordSecurityAudit(
              req,
              {
                event: 'REVOKED_SESSION_BLOCKED',
                actorUid: account.uid,
                actorRol: effectiveRol,
                outcome: 'DENIED',
                detail: 'Intento de uso de Firebase ID Token revocado en Firestore.',
              },
              deps.persistAudit
            );
            return res.status(401).json({
              success: false,
              code: 'SESSION_REVOKED',
              error: 'Sesión revocada. Vuelve a iniciar sesión.',
            });
          }

          if (
            isTokenBeforeValidAfter({
              iat: verified.iat,
              authTime: verified.authTime,
              tokenValidAfter: account.tokenValidAfter,
            })
          ) {
            recordSecurityAudit(
              req,
              {
                event: 'STALE_SESSION_AFTER_PASSWORD_CHANGE',
                actorUid: account.uid,
                actorRol: effectiveRol,
                outcome: 'DENIED',
                detail: 'Firebase ID Token anterior a tokenValidAfter (cambio de credenciales o cierre global).',
              },
              deps.persistAudit
            );
            return res.status(401).json({
              success: false,
              code: 'SESSION_STALE',
              error: 'Tus credenciales fueron modificadas. Inicia sesión nuevamente.',
            });
          }

          req.authUser = {
            uid: account.uid,
            firebaseUid: verified.uid,
            firebaseEmail: verified.email ?? null,
            signInProvider: verified.signInProvider ?? null,
            rol: effectiveRol,
            personaId: account.personaId ?? null,
            tipoServicio: effectiveUnit,
            nombre: account.nombre,
            username: account.username || account.email || account.uid,
            jti: verified.tokenHash,
            iat: verified.iat,
            exp: verified.exp,
            authTime: verified.authTime,
            requiereCambioCredenciales: Boolean(account.requiereCambioCredenciales),
          };
          req.rawAuthToken = token;

          if (requiresInitialCredentialChange(account) && !isPathAllowedBeforePasswordChange(req, effectiveRol)) {
            recordSecurityAudit(
              req,
              {
                event: 'PASSWORD_CHANGE_REQUIRED_BLOCKED',
                actorUid: account.uid,
                actorRol: effectiveRol,
                outcome: 'DENIED',
                detail: 'Acceso bloqueado: la cuenta debe completar el cambio obligatorio de contraseña inicial.',
              },
              deps.persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'PASSWORD_CHANGE_REQUIRED',
              passwordChangeRequired: true,
              error: 'Debes establecer una nueva contraseña personal antes de acceder a la aplicación.',
            });
          }

          return next();
        } catch (err: any) {
          if (err?.code === 'RULES_TRANSITION_PENDING') {
            return res.status(503).json({
              success: false,
              code: 'RULES_TRANSITION_PENDING',
              error:
                err.message ||
                'Actualización de reglas de acceso de Firestore en curso. Reintenta en unos segundos.',
            });
          }
          if (err?.code === 'AUTH_LINK_INVALID') {
            recordSecurityAudit(
              req,
              {
                event: 'AUTH_LINK_INVALIDO',
                actorUid: verified.uid,
                outcome: 'DENIED',
                detail: `Vínculo /auth_links inconsistente (${String(err?.reason || 'INVALID')}).`,
              },
              deps.persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'AUTH_LINK_INVALID',
              error:
                err.message ||
                'La vinculación técnica de tu cuenta presenta un formato inconsistente. Contacta con los administradores.',
            });
          }
          console.error('[ZeroIamAuth] Error verificando cuenta en Firestore REST:', err?.message || err);
          return res.status(503).json({
            success: false,
            code: 'AUTH_BACKEND_UNAVAILABLE',
            error: 'No se pudo verificar el estado de la cuenta en este momento.',
          });
        }
      });
    }

    let payload = verifySessionToken(token);
    if (!payload && deps.verifyFirebaseIdToken) {
      try {
        payload = await deps.verifyFirebaseIdToken(token);
      } catch {
        payload = null;
      }
    }

    if (!payload) {
      recordSecurityAudit(
        req,
        {
          event: 'API_ACCESS_DENIED',
          outcome: 'DENIED',
          detail: 'Token de sesión inválido, expirado o revocado.',
        },
        deps.persistAudit
      );
      return res.status(401).json({
        success: false,
        error: 'Sesión inválida o expirada. Vuelve a iniciar sesión.',
      });
    }

    // NC-15: Verificar revocación persistente en servidor/Firestore
    if (deps.isSessionJtiRevoked && (await deps.isSessionJtiRevoked(payload.jti))) {
      recordSecurityAudit(
        req,
        {
          event: 'REVOKED_SESSION_BLOCKED',
          actorUid: payload.uid,
          actorRol: payload.rol,
          outcome: 'DENIED',
          detail: 'Intento de uso de sesión revocada en almacenamiento persistente.',
        },
        deps.persistAudit
      );
      return res.status(401).json({
        success: false,
        error: 'Sesión revocada. Vuelve a iniciar sesión.',
      });
    }

    // NC-11: Verificar estado activo e invalidación de sesiones emitidas antes de tokenValidAfter
    if (deps.getAccountAuthState) {
      const accountState = await deps.getAccountAuthState(payload.uid);
      if (accountState && !accountState.activo) {
        recordSecurityAudit(
          req,
          {
            event: 'DISABLED_ACCOUNT_BLOCKED',
            actorUid: payload.uid,
            actorRol: payload.rol,
            outcome: 'DENIED',
            detail: 'Sesión rechazada: cuenta desactivada.',
          },
          deps.persistAudit
        );
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_DISABLED',
          error: 'Tu cuenta se encuentra desactivada. Contacta con los administradores.',
        });
      }
      if (accountState && accountState.accesoSuspendido === true) {
        recordSecurityAudit(
          req,
          {
            event: 'SUSPENDED_ACCOUNT_BLOCKED',
            actorUid: payload.uid,
            actorRol: payload.rol,
            outcome: 'DENIED',
            detail:
              'Sesión rechazada: acceso suspendido administrativamente (estado de acceso independiente de activo).',
          },
          deps.persistAudit
        );
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          accesoSuspendido: true,
          error:
            'Tu acceso se encuentra suspendido por decisión administrativa. Contacta con los administradores.',
        });
      }
      if (
        accountState &&
        isTokenBeforeValidAfter({
          iat: payload.iat,
          tokenValidAfter: accountState.tokenValidAfter,
        })
      ) {
        recordSecurityAudit(
          req,
          {
            event: 'STALE_SESSION_AFTER_PASSWORD_CHANGE',
            actorUid: payload.uid,
            actorRol: payload.rol,
            outcome: 'DENIED',
            detail: 'Sesión invalidada por cambio posterior de contraseña (tokenValidAfter).',
          },
          deps.persistAudit
        );
        return res.status(401).json({
          success: false,
          error: 'Tus credenciales fueron modificadas. Inicia sesión nuevamente.',
        });
      }
      if (requiresInitialCredentialChange({ rol: payload.rol, requiereCambioCredenciales: accountState?.requiereCambioCredenciales }) && !isPathAllowedBeforePasswordChange(req, payload.rol)) {
        recordSecurityAudit(
          req,
          {
            event: 'PASSWORD_CHANGE_REQUIRED_BLOCKED',
            actorUid: payload.uid,
            actorRol: payload.rol,
            outcome: 'DENIED',
            detail: 'Acceso bloqueado: la cuenta debe completar el cambio obligatorio de contraseña inicial.',
          },
          deps.persistAudit
        );
        return res.status(403).json({
          success: false,
          code: 'PASSWORD_CHANGE_REQUIRED',
          passwordChangeRequired: true,
          error: 'Debes establecer una nueva contraseña personal antes de acceder a la aplicación.',
        });
      }
      if (accountState) {
        (payload as any).requiereCambioCredenciales = Boolean(
          accountState.requiereCambioCredenciales
        );
      }
    }

    req.authUser = payload;
    req.rawAuthToken = token;
    return next();
  };
}

export function createRequireAdminMiddleware(
  persistAudit?: (entry: SecurityAuditEntry) => Promise<void>
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ success: false, error: 'Autenticación requerida.' });
    }
    if (req.authUser.rol !== 'ADMIN') {
      recordSecurityAudit(
        req,
        {
          event: 'PRIVILEGE_ESCALATION_BLOCKED',
          outcome: 'DENIED',
          detail: `Acceso de administrador denegado para rol ${req.authUser.rol}.`,
        },
        persistAudit
      );
      return res.status(403).json({
        success: false,
        error: 'Acceso denegado: se requieren privilegios de Administrador.',
      });
    }
    return next();
  };
}

/**
 * NC-12: Restringe una ruta a ADMIN o a usuarios de una unidad concreta (p. ej. U.S. para cupos de ausencias).
 */
export function createRequireUnitOrAdminMiddleware(
  allowedUnit: 'GUARDIA' | 'US',
  persistAudit?: (entry: SecurityAuditEntry) => Promise<void>
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ success: false, error: 'Autenticación requerida.' });
    }
    if (req.authUser.rol === 'ADMIN' || req.authUser.tipoServicio === allowedUnit) {
      return next();
    }
    recordSecurityAudit(
      req,
      {
        event: 'UNIT_ACCESS_DENIED',
        outcome: 'DENIED',
        detail: `Acceso denegado: la ruta exige unidad ${allowedUnit === 'US' ? 'U.S.' : 'U.G.'} o ADMIN (solicitante: ${req.authUser.tipoServicio}).`,
      },
      persistAudit
    );
    return res.status(403).json({
      success: false,
      error: `Acceso denegado: funcionalidad restringida exclusivamente a personal autorizado de ${allowedUnit === 'US' ? 'U.S.' : 'U.G.'} y Administradores.`,
    });
  };
}

/**
 * BLOQUE 4: Bloqueo estricto en servidor si el usuario no tiene aceptación vigente
 * del Aviso Obligatorio de Protección de Datos.
 * Verifica SIEMPRE contra el almacenamiento persistente del servidor (no eludible desde cliente).
 */
export function createRequireDataProtectionMiddleware(
  getAcceptance: (uid: string) => Promise<DataProtectionAcceptanceRecord | null>,
  persistAudit?: (entry: SecurityAuditEntry) => Promise<void>
) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ success: false, error: 'Autenticación requerida.' });
    }

    // REVERSIÓN TEMPORAL (orden expresa del propietario): mientras el interruptor esté
    // desactivado, el bloqueo 451 por Aviso de Privacidad queda desactivado y el acceso
    // se comporta como antes de la implantación. Reactivación SOLO por orden expresa.
    if (!BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO) {
      return next();
    }

    const acceptance = await getAcceptance(req.authUser.uid);
    const isValid = Boolean(
      acceptance &&
        acceptance.estado === 'ACEPTADO' &&
        acceptance.version === PROTECCION_DATOS_AVISO_VERSION &&
        acceptance.textoId === PROTECCION_DATOS_TEXTO_ID
    );

    if (!isValid) {
      recordSecurityAudit(
        req,
        {
          event: 'DATA_PROTECTION_ACCEPTANCE_REQUIRED',
          outcome: 'DENIED',
          detail: acceptance
            ? `Acceso bloqueado: aceptación obsoleta (${acceptance.version} != ${PROTECCION_DATOS_AVISO_VERSION}).`
            : 'Acceso bloqueado: no existe aceptación registrada del Aviso de Protección de Datos vigente.',
        },
        persistAudit
      );
      return res.status(451).json({
        success: false,
        code: 'DATA_PROTECTION_ACCEPTANCE_REQUIRED',
        requiredVersion: PROTECCION_DATOS_AVISO_VERSION,
        requiredTextoId: PROTECCION_DATOS_TEXTO_ID,
        acceptedVersion: acceptance?.version || null,
        error: PROTECCION_DATOS_MENSAJE_RECHAZO,
      });
    }

    return next();
  };
}

export function rejectIfImpersonating(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  if (req.authUser?.impersonating) {
    return res.status(403).json({
      success: false,
      error: 'Operación denegada: el modo "Ver como usuario" es estrictamente de solo lectura.',
    });
  }
  return next();
}

/**
 * Restringe una operación administrativa sensible a una lista explícita de
 * cuentas ADMIN (`AUTH_DIAGNOSTIC_ADMIN_UIDS`, separada por comas).
 *
 * Es deliberadamente fail-closed: sin lista configurada, o si el UID de la
 * sesión no figura en ella, la operación no se ejecuta. Esto evita que
 * cualquier ADMIN futuro o no previsto use credenciales OAuth privilegiadas.
 */
export function parseExplicitAdminUidAllowlist(rawValue: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of String(rawValue || '').split(',')) {
    const uid = raw.trim();
    if (!uid || uid.length > 128 || /[\s,]/.test(uid)) continue;
    out.add(uid);
  }
  return out;
}

export function createRequireExplicitAdminUidMiddleware(params: {
  allowedUids: ReadonlySet<string>;
  event: string;
  purpose: string;
  persistAudit?: (entry: SecurityAuditEntry) => Promise<void>;
}) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ success: false, error: 'Autenticación requerida.' });
    }
    if (params.allowedUids.size === 0) {
      return res.status(503).json({
        success: false,
        code: 'ADMIN_ALLOWLIST_NOT_CONFIGURED',
        error: `La ${params.purpose} está deshabilitada hasta configurar los administradores autorizados en el servidor.`,
      });
    }
    if (!params.allowedUids.has(req.authUser.uid)) {
      recordSecurityAudit(
        req,
        {
          event: params.event,
          actorUid: req.authUser.uid,
          actorRol: req.authUser.rol,
          outcome: 'DENIED',
          detail: `Intento de ${params.purpose} por un administrador no incluido en la lista explícita del servidor.`,
        },
        params.persistAudit
      );
      return res.status(403).json({
        success: false,
        code: 'ADMIN_NOT_EXPLICITLY_AUTHORIZED',
        error: `Esta cuenta de administrador no está autorizada para ${params.purpose}.`,
      });
    }
    return next();
  };
}
