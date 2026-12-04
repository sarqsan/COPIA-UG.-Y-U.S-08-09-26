import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { requiresInitialCredentialChange } from './src/utils/initialCredentialPolicy.js';

import {
  assertProductionSecurityConfig,
  checkLoginLockoutPersistent,
  clearLoginAttemptsPersistent,
  computeNextTokenValidAfterValue,
  computeSha256Utf8,
  generateHighEntropyTemporaryPassword,
  generateInvitationTokenPair,
  generateTotpSecret,
  getAllowedCorsOrigins,
  getConfiguredEmailSender,
  hashInvitationToken,
  hashPasswordScrypt,
  INVITE_DEFAULT_TTL_MS,
  isStrictProductionEnv,
  isTokenBeforeValidAfter,
  isValidEmailAddress,
  normalizeOriginUrl,
  recordFailedLoginAttemptPersistent,
  revokeSessionToken,
  sanitizeEmailHeaderValue,
  sealCambioDocumentServer,
  signSessionToken,
  verifyCambioDocumentIntegrity,
  verifyPasswordServer,
  verifyTotpCode,
  type InvitationRecord,
} from './server/securityConfig.js';
import {
  createRequireAdminMiddleware,
  createRequireAuthMiddleware,
  createRequireDataProtectionMiddleware,
  createRequireExplicitAdminUidMiddleware,
  createRequireUnitOrAdminMiddleware,
  getClientIp,
  parseExplicitAdminUidAllowlist,
  recordSecurityAudit,
  rejectIfImpersonating,
  type AuthenticatedRequest,
} from './server/authMiddleware.js';
import {
  AuthLinkConflictError,
  BackupIntegrityError,
  createDefaultServerStore,
  DistributedRateLimitUnavailableError,
  EmergencyBackupError,
  PartialRestoreError,
  sanitizeAccountForClient,
  type AuthLinkMethod,
  type AuthLinkRecord,
  type ServerDataStore,
  type StoredAccountRecord,
} from './server/firebaseAdminStore.js';
import {
  buildCanonicalTechnicalEmail,
  buildCanonicalTechnicalEmailForAccount,
  buildLoginTechnicalIdentifierCandidates,
  hasLegacyTechnicalEmailFormat,
  isCanonicalTechnicalEmailForAccount,
  isExternalOrGoogleAuthSession,
  isInternalTechnicalEmailForAccount,
  normalizeAccountUsername,
  resolveHistoricalAccountUsername,
} from './src/utils/authIdentifierHelper.js';
import {
  FirebaseAuthRestError,
  refreshFirebaseIdTokenRest,
  signInWithEmailPasswordRest,
  signUpWithEmailPasswordRest,
  updatePasswordWithIdTokenRest,
} from './server/firebaseAuthRestClient.js';
import {
  FirebaseIdTokenVerificationError,
  getConfiguredFirebaseProjectId,
  verifyFirebaseIdTokenZeroIam,
  type VerifyFirebaseIdTokenOptions,
} from './server/firebaseIdTokenVerifier.js';
import {
  getVapidConfig,
  validateWebPushSubscription,
  type WebPushSubscriptionInput,
} from './server/webPushVapidService.js';
import {
  runWithZeroIamAuthContext,
  type ZeroIamRequestAuthContext,
} from './server/firebaseRequestContext.js';
import {
  AdminPasswordResetError,
  createAdminPasswordResetServiceFromEnv,
  deriveInitialCredentialsFromPersona,
  type PrivilegedPasswordResetService,
} from './server/adminPasswordResetService.js';
import {
  classifyAuthLinkForAccess,
  identityHasPasswordCapability,
  normalizeAuthIdentityFromProviderData,
  resolveAccountAuthAccess,
  type AccountAuthAccessResolution,
  type AuthIdentityForLoginResolution,
  type AuthLinkForAccessResolution,
} from './server/authIdentityResolution.js';
import {
  identityFromVerifiedSession,
  resolveAuthIdentityLookup,
  unavailableAuthIdentityLookup,
  type AuthIdentityLookup,
  type AuthIdentityLookupResult,
} from './server/authIdentityLookup.js';
import {
  applyRestorationPlan,
  buildRestorationPlan,
  computePlanSha256,
  fetchAllFirebaseAuthUsers,
  fetchRestauracionInventory,
  resetPasswordForExistingIdentityWithOwnerToken,
  RESTAURACION_PLAN_VERSION,
  type AdminRestoreMode,
  type RestorationPlanEntry,
} from './server/restauracionCredencialesService.js';
import {
  buildReactivationFields,
  buildSuspensionAuditDetail,
  buildSuspensionFields,
  isAccountSuspended,
  validateSuspensionMotivo,
  ACCOUNT_ALREADY_SUSPENDED_MESSAGE,
  ACCOUNT_NOT_SUSPENDED_MESSAGE,
} from './server/suspensionAccesoService.js';
import { readConfiguredFirestoreDatabaseId } from './server/firestoreRestClient.js';
import {
  mapFirestoreReadError,
} from './server/firestoreAccessError.js';
import {
  FIRESTORE_QUOTA_EXHAUSTED_CODE,
  FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
  isFirestoreQuotaExhaustedError,
} from './server/firestoreQuota.js';
import { validateStrongPassword } from './src/utils/passwordPolicy.js';
import {
  findDisallowedProfileFields,
  getApprovedVisibleAlias,
  getNeutralTemporaryAlias,
  resolveApprovedAlias,
  validateFreeAlias,
} from './src/utils/aliasHelper.js';
import {
  countDegradedProjectedIdentities,
  hasUsableProjectedIdentity,
} from './src/utils/projectedIdentity.js';
import {
  DIRECTORY_DEGRADED_CODE,
  DIRECTORY_DEGRADED_MESSAGE,
} from './src/constants/dataIntegrity.js';
import {
  ALIAS_PENDING_REVIEW_MESSAGE,
  ALIAS_POLICY_NEUTRAL_REJECTION_MESSAGE,
  ALIAS_POLICY_VERSION,
  ALIAS_REJECTION_CATEGORIES,
  validateAliasAgainstPolicy,
  type AliasRejectionCategory,
} from './server/aliasPolicyService.js';
import {
  CATEGORIA_AUSENCIA_SOBREVENIDA,
  ETIQUETA_AUSENCIA_SOBREVENIDA,
  detectarCamposMedicosProhibidos,
  validarPayloadAusenciaSobrevenida,
} from './src/utils/ausenciaSobrevenidaValidator.js';
import {
  PROTECCION_DATOS_AVISO_ESTADO,
  PROTECCION_DATOS_AVISO_SECCIONES,
  PROTECCION_DATOS_AVISO_TITULO,
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_MENSAJE_RECHAZO,
  PROTECCION_DATOS_TEXTO_ID,
  PROTECCION_DATOS_VERSIONES_ANTERIORES,
  getProteccionDatosTextoCompleto,
  type AliasDecisionOrigin,
  type AliasDecisionRecord,
  type AliasDecisionType,
  type AliasProposalRecord,
  type AliasProposalStatus,
  type DataProtectionAcceptanceRecord,
  type DataProtectionStatus,
} from './src/constants/proteccionDatosAviso.js';
import type { Grupo, Persona, TipoServicio } from './src/types/index.js';
import {
  buildMaintenanceStatus,
  createMaintenanceMiddleware,
  isServerMaintenanceModeEnabled,
  configuredMaintenanceOwnerUid,
} from './server/maintenanceMode.js';
import { MAINTENANCE_STATUS_PATH } from './src/constants/maintenance.js';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const CURRENT_DIR = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
const DIST_DIR = fs.existsSync(path.join(CURRENT_DIR, 'index.html'))
  ? CURRENT_DIR
  : path.resolve(CURRENT_DIR, 'dist');
const INDEX_HTML_PATH = path.join(DIST_DIR, 'index.html');
const HAS_BUILT_FRONTEND = fs.existsSync(INDEX_HTML_PATH);
const IS_PRODUCTION = isStrictProductionEnv() || HAS_BUILT_FRONTEND;

export interface CreateServerAppOptions {
  store?: ServerDataStore;
  /** Ensayo de acceso Firebase con almacén Admin SDK; no modifica cuentas. */
  firebaseClientAuth?: boolean;
  disableRateLimit?: boolean;
  documentoVerifyMaxRequests?: number;
  allowedOrigins?: string[];
  enableFrontendMiddleware?: boolean;
  /** Exclusivo para pruebas aisladas Zero-IAM (claves públicas de prueba para ID Token RS256) */
  zeroIamVerifyOptions?: VerifyFirebaseIdTokenOptions;
  /** Exclusivo para pruebas aisladas Zero-IAM (inyecta fetch para Identity Toolkit REST) */
  authRestFetchImpl?: typeof fetch;
  /** Inyectable para pruebas: servicio privilegiado de restablecimiento admin (por defecto: Admin SDK si hay credenciales; si no, fail-closed) */
  privilegedPasswordService?: PrivilegedPasswordResetService;
  /** Exclusivo para pruebas aisladas: inyecta fetch para las llamadas de la restauración global con token OAuth del propietario */
  restauracionFetchImpl?: typeof fetch;
}

function projectOwnPersonaSummary(
  persona: Persona | null,
  tipoServicio: TipoServicio
): Record<string, any> | null {
  if (!persona) return null;
  const approvedAlias =
    typeof persona.alias === 'string' && persona.alias.trim().length > 0
      ? persona.alias.trim()
      : undefined;
  return {
    id: persona.id,
    ...(approvedAlias ? { alias: approvedAlias } : {}),
    ...(persona.aliasActualizadoEn ? { aliasActualizadoEn: persona.aliasActualizadoEn } : {}),
    nombre: getApprovedVisibleAlias(persona, tipoServicio),
    empleo: persona.empleo,
    grupo: persona.grupo,
    tipoServicio,
    activo: persona.activo,
    ...(persona.ordenRotacion !== undefined ? { ordenRotacion: persona.ordenRotacion } : {}),
    ...(persona.cicloId ? { cicloId: persona.cicloId } : {}),
    ...(persona.diasVacacionesAsignados !== undefined
      ? { diasVacacionesAsignados: persona.diasVacacionesAsignados }
      : {}),
    ...(persona.diasAsuntosPropiosAsignados !== undefined
      ? { diasAsuntosPropiosAsignados: persona.diasAsuntosPropiosAsignados }
      : {}),
    ...(persona.diasPermisoAsignados !== undefined
      ? { diasPermisoAsignados: persona.diasPermisoAsignados }
      : {}),
  };
}

function buildDataProtectionStatus(
  acceptance: DataProtectionAcceptanceRecord | null
): DataProtectionStatus {
  const aceptadoVigente = Boolean(
    acceptance &&
      acceptance.estado === 'ACEPTADO' &&
      acceptance.version === PROTECCION_DATOS_AVISO_VERSION &&
      acceptance.textoId === PROTECCION_DATOS_TEXTO_ID
  );
  return {
    aceptadoVigente,
    versionVigente: PROTECCION_DATOS_AVISO_VERSION,
    textoIdVigente: PROTECCION_DATOS_TEXTO_ID,
    aceptacionActual: acceptance,
  };
}

export async function createServerApp(options: CreateServerAppOptions = {}) {
  // La configuración de producción debe permitir la conexión real del servidor.
  if (!options.store) {
    assertProductionSecurityConfig({ requireFirebaseAdmin: true });
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const store = options.store || (await createDefaultServerStore());
  const privilegedPasswordService =
    options.privilegedPasswordService ?? createAdminPasswordResetServiceFromEnv();

  // Fuente de identidades Auth para estado/activación/login. Con Admin SDK se
  // verifica la capacidad real de contraseña; sin credenciales queda UNVERIFIED.
  const authIdentityLookup: AuthIdentityLookup =
    privilegedPasswordService.lookupAuthIdentities
      ? {
          source: 'admin-sdk',
          hasProviderData: true,
          lookup: (request) => privilegedPasswordService.lookupAuthIdentities!(request),
        }
      : unavailableAuthIdentityLookup;

  const lookupAuthIdentitiesSafe = async (request: {
    emails?: Array<string | null | undefined>;
    uids?: Array<string | null | undefined>;
  }): Promise<AuthIdentityLookupResult> => {
    try {
      return await authIdentityLookup.lookup({
        emails: (request.emails || []).filter((e): e is string => Boolean(e)),
        uids: (request.uids || []).filter((u): u is string => Boolean(u)),
      });
    } catch {
      return {
        ok: false,
        verified: false,
        source: 'none',
        identities: [],
        hasProviderData: false,
        error: 'AUTH_LOOKUP_FAILED',
      };
    }
  };

  const buildLoginCandidateEmailsForAccount = (account: StoredAccountRecord): string[] => {
    const username = resolveHistoricalAccountUsername(account);
    const candidates = buildLoginTechnicalIdentifierCandidates(username);
    return Array.from(
      new Set(
        [candidates.primaryTechnicalId, ...candidates.fallbackTechnicalIds]
          .map((e) => String(e || '').trim().toLowerCase())
          .filter((e) => isValidEmailAddress(e))
      )
    );
  };

  const lookupIdentitiesForAccounts = async (
    accounts: StoredAccountRecord[],
    extra?: { emails?: string[]; uids?: string[] }
  ): Promise<AuthIdentityLookupResult> => {
    const emails = new Set<string>(extra?.emails || []);
    const uids = new Set<string>(extra?.uids || []);
    for (const account of accounts) {
      for (const email of buildLoginCandidateEmailsForAccount(account)) emails.add(email);
      if (account.uid) uids.add(account.uid);
      const storedEmail = String(account.email || '').trim().toLowerCase();
      if (storedEmail) emails.add(storedEmail);
    }
    return lookupAuthIdentitiesSafe({
      emails: Array.from(emails),
      uids: Array.from(uids),
    });
  };

  /**
   * Error seguro de una consulta de identidad con autorización propietaria.
   * No incluye el token ni detalles internos de Google.
   */
  const mapOwnerIdentityLookupFailure = (
    error?: string
  ): { httpStatus: number; code: string; error: string } => {
    switch (error) {
      case 'OWNER_TOKEN_REJECTED':
        return {
          httpStatus: 401,
          code: 'OWNER_TOKEN_REJECTED',
          error:
            'Google rechazó el token OAuth2 del propietario (caducado, revocado o sin scope). No se ha modificado nada.',
        };
      case 'OWNER_TOKEN_INSUFFICIENT_PERMISSION':
        return {
          httpStatus: 403,
          code: 'OWNER_TOKEN_INSUFFICIENT_PERMISSION',
          error:
            'El token OAuth2 del propietario no tiene permiso firebaseauth.users.get sobre el proyecto. No se ha modificado nada.',
        };
      case 'OWNER_TOKEN_REQUIRED':
        return {
          httpStatus: 400,
          code: 'INVALID_OWNER_TOKEN',
          error: 'Token OAuth2 del propietario no válido. Se usa o se sustituye; no se almacena.',
        };
      case 'AUTH_LOOKUP_FAILED':
        return {
          httpStatus: 502,
          code: 'AUTH_LOOKUP_FAILED',
          error:
            'No se pudo completar la consulta a Firebase Authentication. No se ha modificado nada; reintenta más tarde.',
        };
      default:
        return {
          httpStatus: 503,
          code: 'AUTH_STATE_UNAVAILABLE',
          error:
            'No se pudo verificar el estado real de autenticación en este momento. Operación detenida sin modificar nada.',
        };
    }
  };

  /**
   * Resuelve identidades para una operación de activación.
   *
   * - Sin token propietario: usa la fuente configurada en servidor (Admin SDK
   *   o, si no existe, resultado UNVERIFIED fail-closed).
   * - Con token propietario: usa `accounts:lookup` y, si la consulta falla, la
   *   activación se detiene con un error diferenciado. Un fallo técnico NUNCA
   *   se convierte en «usuario inexistente» ni en `AUTH_STATE_UNVERIFIED`.
   */
  const lookupIdentitiesForActivation = async (params: {
    ownerOauthToken?: string;
    account: StoredAccountRecord;
    canonicalEmail: string;
    links: AuthLinkRecord[];
    /**
     * true (por defecto) para flujos que CREAN una identidad: exige una
     * verificación real de Auth antes de llegar a signUp. La vinculación con
     * contraseña conocida (`LINK_EXISTING_WITH_KNOWN_PASSWORD`) acredita la
     * identidad por autenticación y no crea ninguna: puede conservar el modo
     * de compatibilidad sin Admin SDK.
     */
    requireVerified?: boolean;
  }): Promise<
    | { ok: true; lookup: AuthIdentityLookupResult }
    | { ok: false; httpStatus: number; code: string; error: string }
  > => {
    const extra = {
      emails: params.links
        .map((l) => String(l.technicalEmail || '').trim().toLowerCase())
        .filter(Boolean),
      uids: params.links.map((l) => l.firebaseUid),
    };
    const requireVerified = params.requireVerified !== false;
    const ownerToken = String(params.ownerOauthToken || '').trim();
    if (!ownerToken) {
      const configuredLookup = await lookupIdentitiesForAccounts([params.account], extra);
      if (configuredLookup.ok && configuredLookup.verified) {
        return { ok: true, lookup: configuredLookup };
      }
      if (!requireVerified) {
        return { ok: true, lookup: configuredLookup };
      }
      // FAIL-CLOSED: sin fuente de verificación (o con Admin SDK ausente) no
      // puede afirmarse que una identidad no exista. Un fallo real de consulta
      // se distingue con su código y tampoco permite activar.
      if (!configuredLookup.error || configuredLookup.error === 'ADMIN_SDK_NOT_CONFIGURED') {
        return {
          ok: false,
          httpStatus: 409,
          code: 'AUTH_STATE_UNVERIFIED',
          error:
            'No hay verificación real de Firebase Authentication disponible. Aporta el token OAuth2 del propietario o configura Admin SDK antes de activar; no se ha modificado nada.',
        };
      }
      const failure = mapOwnerIdentityLookupFailure(configuredLookup.error);
      return {
        ok: false,
        httpStatus: failure.httpStatus,
        code: failure.code,
        error: failure.error,
      };
    }
    if (!OWNER_OAUTH_TOKEN_PATTERN.test(ownerToken)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_OWNER_TOKEN',
        error: 'Token OAuth2 del propietario no válido. Se usa o se sustituye; no se almacena.',
      };
    }
    const projectId = getConfiguredFirebaseProjectId();
    if (!projectId) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'AUTH_STATE_UNAVAILABLE',
        error:
          'No hay projectId de Firebase configurado para verificar la identidad. Operación detenida sin modificar nada.',
      };
    }
    const storedEmail = String(params.account.email || '').trim().toLowerCase();
    const lookup = await resolveAuthIdentityLookup({
      ownerToken,
      projectId,
      fetchImpl: options.restauracionFetchImpl,
    }).lookup({
      emails: [params.canonicalEmail, storedEmail, ...extra.emails].filter(Boolean),
      // El UID de la cuenta debe consultarse siempre: una identidad con ese
      // UID y otro correo es un conflicto, no una ausencia.
      uids: [params.account.uid, ...extra.uids].filter(Boolean),
    });
    if (!lookup.ok) {
      return { ok: false, ...mapOwnerIdentityLookupFailure(lookup.error) };
    }
    return { ok: true, lookup };
  };

  const currentSessionIdentityForAccount = (
    req: AuthenticatedRequest,
    account: StoredAccountRecord
  ): AuthIdentityForLoginResolution | null => {
    if (!req.authUser || req.authUser.uid !== account.uid) return null;
    return identityFromVerifiedSession({
      uid: req.authUser.firebaseUid,
      email: req.authUser.firebaseEmail,
      signInProvider: req.authUser.signInProvider,
    });
  };
  // Arranque: un único hecho booleano para los logs PRIVADOS del equipo (nunca por HTTP).
  console.info(
    JSON.stringify({
      type: 'STARTUP_CONFIG',
      component: 'admin-password-reset',
      configured: privilegedPasswordService.mode === 'admin-sdk',
      timestamp: new Date().toISOString(),
    })
  );
  const isZeroIamMode = Boolean(store.isZeroIamMode);
  const firebaseClientAuth = isZeroIamMode || Boolean(
    store.isFirebaseAdminReady && (options.firebaseClientAuth === true || !options.store)
  );
  const allowedOrigins = (options.allowedOrigins ?? getAllowedCorsOrigins()).map((o) =>
    normalizeOriginUrl(o)
  );

  const persistAudit = (entry: Parameters<ServerDataStore['persistSecurityAudit']>[0]) =>
    store.persistSecurityAudit(entry);

  const requireAuth = createRequireAuthMiddleware({
    zeroIamMode: firebaseClientAuth,
    zeroIamVerifyOptions: options.zeroIamVerifyOptions,
    allowVerifiedFirebaseUid: (uid) => !isServerMaintenanceModeEnabled() || uid === configuredMaintenanceOwnerUid(),
    resolveZeroIamAccount: store.resolveAuthenticatedAccountByFirebaseUid
      ? (firebaseUid) => store.resolveAuthenticatedAccountByFirebaseUid!(firebaseUid)
      : undefined,
    verifyFirebaseIdToken: (token) => store.verifyFirebaseIdToken(token),
    isSessionJtiRevoked: (jti) => store.isSessionJtiRevoked(jti),
    getAccountAuthState: async (uid) => {
      const acc = await store.getAccountByUid(uid);
      if (!acc) return null;
      return {
        activo: acc.activo,
        tokenValidAfter: acc.tokenValidAfter,
        requiereCambioCredenciales: Boolean(acc.requiereCambioCredenciales),
        accesoSuspendido: acc.accesoSuspendido === true,
      };
    },
    persistAudit,
  });
  const requireAdmin = createRequireAdminMiddleware(persistAudit);
  const requireUnitUSOrAdmin = createRequireUnitOrAdminMiddleware('US', persistAudit);
  // Operación especialmente sensible: sólo los ADMIN enumerados explícitamente
  // en servidor pueden usar un token OAuth con permiso IAM efectivo de lectura.
  // Fail-closed: sin AUTH_DIAGNOSTIC_ADMIN_UIDS no se habilita el diagnóstico.
  const requireDiagnosticAdmin = createRequireExplicitAdminUidMiddleware({
    allowedUids: parseExplicitAdminUidAllowlist(process.env.AUTH_DIAGNOSTIC_ADMIN_UIDS),
    event: 'ADMIN_AUTH_DIAGNOSTIC_DENIED',
    purpose: 'consulta diagnóstica de identidades Firebase Auth',
    persistAudit,
  });
  const requireDataProtection = createRequireDataProtectionMiddleware(
    (uid) => store.getDataProtectionAcceptance(uid),
    persistAudit
  );

  // =========================================================================
  // 1. CABECERAS HTTP DE PROTECCIÓN (HELMET) Y CORS ESTRICTO
  // =========================================================================
  const allowFramePreview = process.env.ALLOW_PREVIEW_IFRAME === 'true';
  // Orígenes adicionales SOLO para el servidor desechable de pruebas E2E (emulador local).
  // Producción nunca define esta variable; si se define por error, solo abre 127.0.0.1/localhost.
  const localEmulatorOrigins = (process.env.E2E_FIREBASE_EMULATORS_CSP || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(s));
  app.use(
    helmet({
      contentSecurityPolicy: IS_PRODUCTION
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'", 'https://apis.google.com', 'https://accounts.google.com'],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
              connectSrc: [
                "'self'",
                'https://*.googleapis.com',
                'https://*.firebaseio.com',
                'https://*.firebaseapp.com',
                'https://identitytoolkit.googleapis.com',
                'https://securetoken.googleapis.com',
                ...localEmulatorOrigins,
                ...(localEmulatorOrigins.length ? ['ws://127.0.0.1:8080', 'ws://localhost:8080'] : []),
              ],
              frameSrc: ["'self'", 'https://*.firebaseapp.com', 'https://accounts.google.com'],
              objectSrc: ["'none'"],
              baseUri: ["'self'"],
              frameAncestors: allowFramePreview ? ["'self'", 'https:'] : ["'none'"],
            },
          }
        : false,
      frameguard: allowFramePreview ? false : { action: 'deny' },
      referrerPolicy: { policy: 'no-referrer' },
      hsts: IS_PRODUCTION ? { maxAge: 31536000, includeSubDomains: true } : false,
    })
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const normalizedOrigin = normalizeOriginUrl(origin);
        if (allowedOrigins.includes(normalizedOrigin)) {
          return callback(null, true);
        }
        if (
          !IS_PRODUCTION &&
          allowedOrigins.length === 0 &&
          /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalizedOrigin)
        ) {
          return callback(null, true);
        }
        return callback(new Error('CORS_ORIGIN_DENIED'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Gmail-Access-Token'],
    })
  );

  const defaultJsonParser = express.json({ limit: '512kb' });
  const mediaJsonParser = express.json({ limit: '4mb' });

  app.use((req, res, next) => {
    if (req.path === '/api/email/enviar-documento-cambio') {
      return next();
    }
    return defaultJsonParser(req, res, next);
  });

  // =========================================================================
  // 2. RATE LIMITING POR CAPAS
  // =========================================================================
  const noopLimiter = (_req: Request, _res: Response, next: NextFunction) => next();

  const globalApiLimiter = options.disableRateLimit
    ? noopLimiter
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        standardHeaders: true,
        legacyHeaders: false,
        message: { success: false, error: 'Demasiadas solicitudes. Inténtalo de nuevo más tarde.' },
      });

  // Credenciales administrativas (restablecimiento / activación inicial): máx 10 operaciones / 15 min por IP+cuenta admin
  const adminCredentialLimiter = options.disableRateLimit
    ? noopLimiter
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 10,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req: Request) => {
          const authReq = req as AuthenticatedRequest;
          const uid = authReq.authUser?.uid || getClientIp(req);
          return `admincred:${getClientIp(req)}:${uid}`;
        },
        message: {
          success: false,
          error: 'Demasiadas operaciones administrativas de credenciales. Inténtalo de nuevo más tarde.',
        },
      });

  const authLoginLimiter = options.disableRateLimit
    ? noopLimiter
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 15,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
          success: false,
          error: 'Demasiados intentos de inicio de sesión desde esta dirección. Espera 15 minutos.',
        },
      });

  // I-04 + 3.G + 2.1: Limitador distribuido contra enumeración abusiva en verificación de comprobantes CSV.
  // - En producción (y Preview sin ALLOW_PREVIEW_ISOLATED_MODE=true) depende EXCLUSIVAMENTE de Firestore
  //   distribuido (/rate_limits_servidor): si el almacén no está disponible o falla una transacción,
  //   bloquea de forma segura (fail-closed -> HTTP 503 genérico sin detalles internos, nunca llama a next()).
  // - En entornos locales de desarrollo/pruebas (o Preview con modo aislado explícito) usa el almacén local en memoria.
  const DOCUMENTO_VERIFY_WINDOW_MS = 15 * 60 * 1000;
  const documentoVerifyMax = options.documentoVerifyMaxRequests ?? 30;
  const sendRateLimitUnavailable = (res: Response) => {
    res.setHeader('Retry-After', '60');
    return res.status(503).json({
      valido: false,
      code: 'SERVICE_TEMPORARILY_UNAVAILABLE',
      error: 'Servicio de verificación temporalmente no disponible. Inténtalo de nuevo más tarde.',
    });
  };
  const documentoVerifyLimiter = options.disableRateLimit
    ? noopLimiter
    : async (req: Request, res: Response, next: NextFunction) => {
        try {
          const supportsDistributed = Boolean(store.isFirebaseAdminReady || store.isZeroIamMode);
          if (isStrictProductionEnv() && !supportsDistributed) {
            console.error(
              '[DocumentoVerifyLimiter] Almacén distribuido Firestore no disponible en entorno estricto; solicitud bloqueada (fail-closed).'
            );
            return sendRateLimitUnavailable(res);
          }
          const authReq = req as AuthenticatedRequest;
          const clientKey =
            (store.isZeroIamMode && authReq.authUser?.uid) || getClientIp(req) || 'unknown-client';
          const rl = await store.consumeDistributedRateLimit(
            'documentos_verificar',
            clientKey,
            DOCUMENTO_VERIFY_WINDOW_MS,
            documentoVerifyMax
          );
          if (isStrictProductionEnv() && rl.storeMode !== 'firestore-distributed') {
            console.error(
              '[DocumentoVerifyLimiter] Respuesta no distribuida detectada en entorno estricto; solicitud bloqueada (fail-closed).'
            );
            return sendRateLimitUnavailable(res);
          }
          const resetSeconds = Math.max(1, Math.ceil((rl.resetAtMs - Date.now()) / 1000));
          res.setHeader('RateLimit-Limit', String(documentoVerifyMax));
          res.setHeader('RateLimit-Remaining', String(rl.remaining));
          res.setHeader('RateLimit-Reset', String(resetSeconds));
          if (!rl.allowed) {
            res.setHeader('Retry-After', String(resetSeconds));
            return res.status(429).json({
              valido: false,
              code: 'RATE_LIMITED',
              error: 'Demasiadas consultas de verificación desde esta dirección. Espera unos minutos.',
            });
          }
          return next();
        } catch (err: any) {
          const isStoreUnavailable =
            err instanceof DistributedRateLimitUnavailableError ||
            err?.code === 'RATE_LIMIT_STORE_UNAVAILABLE';
          console.error(
            isStoreUnavailable
              ? '[DocumentoVerifyLimiter] Fallo de almacén distribuido Firestore; bloqueando petición (fail-closed).'
              : '[DocumentoVerifyLimiter] Error inesperado evaluando límite; bloqueando petición (fail-closed):',
            err?.message || 'Error interno'
          );
          return sendRateLimitUnavailable(res);
        }
      };

  const emailPushLimiter = options.disableRateLimit
    ? noopLimiter
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 40,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
          success: false,
          error: 'Límite de envíos alcanzado temporalmente. Inténtalo de nuevo más tarde.',
        },
      });

  app.use('/api', globalApiLimiter);

  // =========================================================================
  // 2B. MODO MANTENIMIENTO (MODALIDAD 2: USUARIOS BLOQUEADOS, ADMIN LECTURA)
  // =========================================================================
  // Estado público para diagnóstico. El cliente actual usa el flag de build;
  // este endpoint no actualiza ni fuerza la recarga de pestañas abiertas.
  app.get(MAINTENANCE_STATUS_PATH, (_req: Request, res: Response) => {
    return res.status(200).json(buildMaintenanceStatus());
  });
  app.use(
    '/api',
    createMaintenanceMiddleware({
      requireAuth,
      requireAdmin,
      isZeroIamMode: firebaseClientAuth,
    })
  );

  // =========================================================================
  // 3. RETIRADA DEFINITIVA DE FUNCIONALIDADES Y CATEGORÍAS MÉDICAS (R-04+)
  // =========================================================================
  app.all(['/api/analizar-parte-medico', '/api/partes-medicos', '/api/partes-medicos/*'], (req: Request, res: Response) => {
    recordSecurityAudit(
      req,
      {
        event: 'DEPRECATED_MEDICAL_ENDPOINT_BLOCKED',
        outcome: 'DENIED',
        detail: `Intento de acceso a ruta médica eliminada (${req.path}) bloqueado.`,
      },
      persistAudit
    );
    return res.status(410).json({
      success: false,
      code: 'MEDICAL_ENDPOINT_REMOVED',
      error: 'Endpoint retirado definitivamente tras la eliminación de la funcionalidad de ausencias por motivos médicos.',
    });
  });

  // =========================================================================
  // 3B. RETIRADA DEFINITIVA DEL CHAT INTERNO (GRUPAL, PRIVADO Y ADMIN)
  // =========================================================================
  app.all(
    [
      '/api/chat',
      '/api/chat/*',
      '/api/mensajes',
      '/api/mensajes/*',
      '/api/mensajes-chat',
      '/api/mensajes-chat/*',
    ],
    (req: Request, res: Response) => {
      recordSecurityAudit(
        req,
        {
          event: 'DEPRECATED_CHAT_ENDPOINT_BLOCKED',
          outcome: 'DENIED',
          detail: `Intento de acceso a ruta de chat interno retirada (${req.path}) bloqueado.`,
        },
        persistAudit
      );
      return res.status(410).json({
        success: false,
        code: 'CHAT_ENDPOINT_REMOVED',
        error: 'Funcionalidad de chat interno retirada definitivamente de la aplicación.',
      });
    }
  );

  const PERMITTED_US_LEAVE_TYPES = new Set(['VACACIONES', 'PERMISO', 'ASUNTOS_PROPIOS']);
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method.toUpperCase())) return next();
    if (req.path === '/admin/respaldos/restaurar') return next();
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return next();

    const camposMedicos = detectarCamposMedicosProhibidos(body);
    if (camposMedicos.length > 0) {
      recordSecurityAudit(
        req,
        {
          event: 'MEDICAL_FIELD_BLOCKED',
          outcome: 'DENIED',
          detail: `Intento bloqueado de introducir campos médicos retirados en ${req.path}: ${camposMedicos.join(', ')}`,
        },
        persistAudit
      );
      return res.status(400).json({
        success: false,
        code: 'MEDICAL_FIELD_PROHIBITED',
        prohibitedFields: camposMedicos,
        error: `Campos retirados definitivamente y no admitidos en la aplicación: ${camposMedicos.join(', ')}.`,
      });
    }

    if (Object.prototype.hasOwnProperty.call(body, 'tipoAusencia')) {
      const rawTipo = String((body as Record<string, unknown>).tipoAusencia ?? '').trim().toUpperCase();
      if (!PERMITTED_US_LEAVE_TYPES.has(rawTipo)) {
        const val = validarPayloadAusenciaSobrevenida({ tipoAusencia: (body as Record<string, unknown>).tipoAusencia });
        if (!val.valid) {
          recordSecurityAudit(
            req,
            {
              event: 'MEDICAL_CATEGORY_BLOCKED',
              outcome: 'DENIED',
              detail: `Intento bloqueado de introducir categoría de ausencia no admitida en ${req.path}: ${rawTipo || '(vacío)'}`,
            },
            persistAudit
          );
          return res.status(400).json({
            success: false,
            code: val.code || 'MEDICAL_AUSENCIA_CATEGORY_REMOVED',
            error: val.error,
          });
        }
      }
    }

    return next();
  });

  app.post(
    '/api/ausencias/sobrevenidas',
    requireAuth,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const ALLOWED_KEYS = new Set([
        'cuadranteId',
        'servicioId',
        'fechaServicio',
        'slotTipo',
        'tipoAusencia',
      ]);
      const extraKeys = Object.keys(body).filter((k) => !ALLOWED_KEYS.has(k));
      if (extraKeys.length > 0) {
        recordSecurityAudit(
          req,
          {
            event: 'AUSENCIA_EXTRA_FIELDS_BLOCKED',
            actorUid: req.authUser?.uid,
            actorRol: req.authUser?.rol,
            outcome: 'DENIED',
            detail: `Campos no operativos rechazados en /api/ausencias/sobrevenidas: ${extraKeys.join(', ')}`,
          },
          persistAudit
        );
        return res.status(400).json({
          success: false,
          code: 'NON_OPERATIONAL_FIELD_REJECTED',
          rejectedFields: extraKeys,
          error: `Solo se admiten los campos operativos mínimos de cobertura (campos no admitidos: ${extraKeys.join(', ')}).`,
        });
      }

      const validation = validarPayloadAusenciaSobrevenida(body);
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          code: validation.code || 'MEDICAL_AUSENCIA_CATEGORY_REMOVED',
          error: validation.error,
        });
      }

      const cuadranteId = String(body.cuadranteId || '').trim();
      const servicioId = String(body.servicioId || '').trim();
      const fechaServicio = String(body.fechaServicio || '').trim();
      const slotTipo = String(body.slotTipo || '').trim();
      const validSlots = new Set(['rol1_1', 'rol1_2', 'rol2_1', 'rol2_2']);

      if (!cuadranteId || !servicioId || !/^\d{4}-\d{2}-\d{2}$/.test(fechaServicio) || !validSlots.has(slotTipo)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_OPERATIONAL_FIELDS',
          error: 'Debes indicar cuadranteId, servicioId, fechaServicio (YYYY-MM-DD) y slotTipo válidos.',
        });
      }

      return res.status(200).json({
        success: true,
        validated: true,
        tipoAusencia: CATEGORIA_AUSENCIA_SOBREVENIDA,
        etiqueta: ETIQUETA_AUSENCIA_SOBREVENIDA,
        cuadranteId,
        servicioId,
        fechaServicio,
        slotTipo,
      });
    }
  );

  // =========================================================================
  // 4. AUTENTICACIÓN EN SERVIDOR, BLOQUEO PERSISTENTE, MFA Y MIGRACIÓN (R-02, NC-11, NC-15)
  // =========================================================================

  app.post('/api/auth/login', authLoginLimiter, async (req: Request, res: Response) => {
    try {
      const { identifier, password, totpCode, firebaseIdToken: bodyIdToken } = req.body || {};

      // =====================================================================
      // MODO ZERO-IAM: El navegador autentica con Firebase Client SDK
      //                (signInWithEmailAndPassword) y envía exclusivamente el
      //                Firebase ID Token (sin transmitir contraseñas al servidor).
      //                El servidor verifica RS256, comprueba revocación y resuelve
      //                la cuenta vía /cuentas o /auth_links bajo firestore.rules.
      // =====================================================================
      if (firebaseClientAuth) {
        const authHeader = String(req.headers.authorization || '').trim();
        const headerToken = authHeader.toLowerCase().startsWith('bearer ')
          ? authHeader.slice(7).trim()
          : '';
        const rawIdToken =
          typeof bodyIdToken === 'string' && bodyIdToken.trim()
            ? bodyIdToken.trim()
            : headerToken;

        if (!rawIdToken) {
          return res.status(400).json({
            success: false,
            code: 'CLIENT_ID_TOKEN_REQUIRED',
            error:
              'El inicio de sesión requiere un token de Firebase Authentication obtenido desde el navegador.',
          });
        }

        let verified;
        try {
          verified = await verifyFirebaseIdTokenZeroIam(rawIdToken, {
            projectId: getConfiguredFirebaseProjectId(),
            ...(options.zeroIamVerifyOptions || {}),
          });
        } catch (verifyErr: any) {
          const vCode =
            verifyErr instanceof FirebaseIdTokenVerificationError ? verifyErr.code : 'INVALID_SIGNATURE';
          recordSecurityAudit(
            req,
            {
              event: 'LOGIN_FALLIDO',
              actorUid: 'anonymous',
              outcome: 'DENIED',
              detail: `Verificación RS256 de Firebase ID Token rechazada (${vCode}).`,
            },
            persistAudit
          );
          if (vCode === 'TOKEN_EXPIRED') {
            return res.status(401).json({
              success: false,
              code: 'TOKEN_EXPIRED',
              error: 'El token de autenticación ha expirado. Vuelve a iniciar sesión.',
            });
          }
          if (vCode === 'CERTS_UNAVAILABLE') {
            return res.status(503).json({
              success: false,
              code: 'AUTH_CONFIG_ERROR',
              error:
                'No se pudieron obtener las claves públicas de verificación de Firebase Authentication.',
            });
          }
          return res.status(401).json({
            success: false,
            code: 'TOKEN_INVALID',
            error:
              'El token de autenticación es inválido o no pertenece a este proyecto. Vuelve a iniciar sesión.',
          });
        }

        if (isServerMaintenanceModeEnabled() && verified.uid !== configuredMaintenanceOwnerUid()) {
          return res.status(403).json({ success: false, code: 'MAINTENANCE_MODE', error: 'Acceso reservado durante el mantenimiento.' });
        }

        const loginCtx: ZeroIamRequestAuthContext = {
          firebaseIdToken: rawIdToken,
          firebaseUid: verified.uid,
        };

        return await runWithZeroIamAuthContext(loginCtx, async () => {
            let account;
            try {
              account = await store.resolveAuthenticatedAccountByFirebaseUid!(verified.uid);
            } catch (resolveErr: any) {
              if (isFirestoreQuotaExhaustedError(resolveErr)) {
                return res.status(503).json({
                  success: false,
                  code: FIRESTORE_QUOTA_EXHAUSTED_CODE,
                  error: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
                });
              }
              if (resolveErr?.code === 'RULES_TRANSITION_PENDING') {
                return res.status(503).json({
                  success: false,
                  code: 'RULES_TRANSITION_PENDING',
                  error:
                    resolveErr.message ||
                    'Actualización de reglas de acceso de Firestore en curso. Reintenta en unos segundos.',
                });
              }
              if (resolveErr?.code === 'AUTH_LINK_INVALID') {
                recordSecurityAudit(
                  req,
                  {
                    event: 'AUTH_LINK_INVALIDO',
                    actorUid: verified.uid,
                    outcome: 'DENIED',
                    detail: `Vínculo /auth_links inconsistente en login (${String(resolveErr?.reason || 'INVALID')}).`,
                  },
                  persistAudit
                );
                return res.status(403).json({
                  success: false,
                  code: 'AUTH_LINK_INVALID',
                  error:
                    resolveErr.message ||
                    'La vinculación técnica de tu cuenta presenta un formato inconsistente. Contacta con los administradores.',
                });
              }
              throw resolveErr;
            }
            if (!account) {
              recordSecurityAudit(
                req,
                {
                  event: 'UNAUTHORIZED_FIREBASE_ACCOUNT',
                  actorUid: verified.uid,
                  outcome: 'DENIED',
                  detail: 'Usuario autenticado en Firebase Auth sin vínculo en /cuentas ni /auth_links.',
                },
                persistAudit
              );
              return res.status(403).json({
                success: false,
                code: 'ACCOUNT_NOT_LINKED',
                error:
                  'Tu cuenta de autenticación aún no está vinculada a una ficha operativa. Contacta con los administradores.',
              });
            }

            if (isServerMaintenanceModeEnabled() && account.rol !== 'ADMIN') {
              return res.status(403).json({ success: false, code: 'MAINTENANCE_MODE', error: 'Acceso reservado durante el mantenimiento.' });
            }
            if (!account.activo) {
              recordSecurityAudit(
                req,
                {
                  event: 'LOGIN_FALLIDO',
                  actorUid: account.uid,
                  actorRol: account.rol,
                  outcome: 'DENIED',
                  detail: 'Intento de acceso Zero-IAM sobre cuenta desactivada.',
                },
                persistAudit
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
                  event: 'LOGIN_FALLIDO',
                  actorUid: account.uid,
                  actorRol: account.rol,
                  outcome: 'DENIED',
                  detail:
                    'Intento de acceso Zero-IAM sobre cuenta con acceso suspendido administrativamente.',
                },
                persistAudit
              );
              return res.status(403).json({
                success: false,
                code: 'ACCOUNT_SUSPENDED',
                accesoSuspendido: true,
                error:
                  'Tu acceso se encuentra suspendido por decisión administrativa. Contacta con los administradores.',
              });
            }

            loginCtx.cuentaUid = account.uid;
            loginCtx.rol = account.rol === 'ADMIN' ? 'ADMIN' : 'USUARIO';
            loginCtx.personaId = account.personaId ?? null;
            loginCtx.tipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';

            const revoked = await store.isSessionJtiRevoked(verified.tokenHash).catch(() => false);
            if (
              revoked ||
              isTokenBeforeValidAfter({
                iat: verified.iat,
                authTime: verified.authTime,
                tokenValidAfter: account.tokenValidAfter,
              })
            ) {
              recordSecurityAudit(
                req,
                {
                  event: 'LOGIN_FALLIDO',
                  actorUid: account.uid,
                  actorRol: account.rol,
                  outcome: 'DENIED',
                  detail: 'Firebase ID Token revocado o anterior a tokenValidAfter.',
                },
                persistAudit
              );
              return res.status(401).json({
                success: false,
                code: 'TOKEN_EXPIRED',
                error: 'La sesión anterior fue revocada o expiró. Vuelve a iniciar sesión.',
              });
            }

            if (account.rol === 'ADMIN' && account.mfaEnabled && account.mfaSecret) {
              if (!totpCode) {
                return res.status(200).json({
                  success: false,
                  mfaRequired: true,
                  error: 'Introduce el código de verificación en dos pasos (TOTP de 6 dígitos).',
                });
              }
              if (!verifyTotpCode(account.mfaSecret, String(totpCode))) {
                recordSecurityAudit(
                  req,
                  {
                    event: 'MFA_VERIFICACION_FALLIDA',
                    actorUid: account.uid,
                    actorRol: account.rol,
                    outcome: 'DENIED',
                    detail: 'Código TOTP inválido en inicio de sesión de administrador.',
                  },
                  persistAudit
                );
                return res.status(401).json({
                  success: false,
                  mfaRequired: true,
                  error: 'Código de verificación en dos pasos incorrecto o caducado.',
                });
              }
            }

            const nowIso = new Date().toISOString();
            const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
            const acceptance = await store.getDataProtectionAcceptance(account.uid);
            const proteccionDatos = buildDataProtectionStatus(acceptance);

            // Actualizar ultimoAcceso únicamente cuando el usuario ya tiene el Aviso v4 aceptado
            // (respetando isActiveUser() en firestore.rules)
            if (proteccionDatos.aceptadoVigente) {
              await store.updateAccountFields(account.uid, { ultimoAcceso: nowIso }).catch(() => {});
            }

            const persona =
              proteccionDatos.aceptadoVigente && account.personaId
                ? await store.getPersonaById(account.personaId).catch(() => null)
                : null;
            const ultimaDecisionAlias = await store
              .getLatestAliasDecision(account.uid)
              .catch(() => null);
            const propuestaPendiente = await store
              .getPendingAliasProposalForUser(account.uid)
              .catch(() => null);
            const aliasActual = resolveApprovedAlias(account, persona);
            const aliasVisible = aliasActual || getNeutralTemporaryAlias(tipoServicio);

            recordSecurityAudit(
              req,
              {
                event: 'INICIO_SESION',
                actorUid: account.uid,
                actorRol: account.rol,
                outcome: 'SUCCESS',
                detail:
                  'Inicio de sesión verificado con Firebase ID Token RS256 emitido en cliente (Zero-IAM).',
              },
              persistAudit
            );

            const isGoogleRecoverySession = isExternalOrGoogleAuthSession({
              firebaseEmail: verified.email,
              signInProvider: verified.signInProvider,
              account,
            });
            const isCanonicalPasswordIdentity =
              !isGoogleRecoverySession &&
              isCanonicalTechnicalEmailForAccount(verified.email, account);

            return res.status(200).json({
              success: true,
              authMode: 'firebase-id-token',
              passwordChangeRequired: requiresInitialCredentialChange(account),
              sessionToken: rawIdToken,
              firebaseIdToken: rawIdToken,
              firebaseRefreshToken: null,
              expiresAt: new Date(verified.exp * 1000).toISOString(),
              firebaseCustomToken: null,
              hashUpgraded: false,
              authSessionInfo: {
                signInProvider: verified.signInProvider ?? null,
                isCanonicalPasswordIdentity,
                isGoogleRecoverySession,
              },
              proteccionDatos,
              perfilAlias: {
                aliasActual,
                aliasVisible,
                tieneAlias: Boolean(aliasActual),
                camposEditables: ['alias'],
                propuestaPendiente,
                ultimaDecisionAlias,
              },
              cuenta: sanitizeAccountForClient({ ...account, ultimoAcceso: nowIso }),
            });
          }
        );
      }

      const cleanId = String(identifier || '').trim().toLowerCase();
      const rawPassword = String(password || '');

      if (!cleanId || !rawPassword) {
        return res.status(400).json({
          success: false,
          error: 'Debes introducir identificador de usuario y contraseña.',
        });
      }

      const clientIp = getClientIp(req);
      const accountLockKey = `acct:${cleanId}`;
      const ipLockKey = `ip:${clientIp}`;

      const acctLock = await checkLoginLockoutPersistent(accountLockKey, store);
      const ipLock = await checkLoginLockoutPersistent(ipLockKey, store);
      if (acctLock.locked || ipLock.locked) {
        const retryAfter = Math.max(acctLock.retryAfterSeconds, ipLock.retryAfterSeconds);
        recordSecurityAudit(
          req,
          {
            event: 'CUENTA_BLOQUEADA',
            actorUid: cleanId,
            outcome: 'DENIED',
            detail: `Acceso bloqueado temporalmente por intentos fallidos (${retryAfter}s).`,
          },
          persistAudit
        );
        return res.status(429).json({
          success: false,
          error: `Demasiados intentos fallidos. Cuenta bloqueada temporalmente (${Math.ceil(retryAfter / 60)} min).`,
          retryAfterSeconds: retryAfter,
        });
      }

      const account = await store.findAccountByIdentifier(cleanId);
      if (!account) {
        await recordFailedLoginAttemptPersistent(accountLockKey, store);
        await recordFailedLoginAttemptPersistent(ipLockKey, store);
        recordSecurityAudit(
          req,
          {
            event: 'LOGIN_FALLIDO',
            actorUid: cleanId,
            outcome: 'DENIED',
            detail: 'Credenciales inválidas (cuenta no localizada).',
          },
          persistAudit
        );
        return res.status(401).json({
          success: false,
          error: 'Usuario o contraseña incorrectos.',
        });
      }

      if (!account.activo) {
        recordSecurityAudit(
          req,
          {
            event: 'LOGIN_FALLIDO',
            actorUid: account.uid,
            actorRol: account.rol,
            outcome: 'DENIED',
            detail: 'Intento de acceso sobre cuenta desactivada.',
          },
          persistAudit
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
            event: 'LOGIN_FALLIDO',
            actorUid: account.uid,
            actorRol: account.rol,
            outcome: 'DENIED',
            detail: 'Intento de acceso sobre cuenta con acceso suspendido administrativamente.',
          },
          persistAudit
        );
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          accesoSuspendido: true,
          error:
            'Tu acceso se encuentra suspendido por decisión administrativa. Contacta con los administradores.',
        });
      }

      let passwordOk = false;
      let needsUpgrade = false;
      let hadLegacyPlaintext = false;

      if (account.passwordHash && account.passwordSalt) {
        const check = verifyPasswordServer(rawPassword, account.passwordSalt, account.passwordHash);
        passwordOk = check.valid;
        needsUpgrade = check.needsUpgradeToScrypt;
        hadLegacyPlaintext = Boolean(account.password);
      } else if (account.password && account.requiereCambioCredenciales) {
        const bufA = Buffer.from(rawPassword, 'utf8');
        const bufB = Buffer.from(account.password, 'utf8');
        passwordOk = bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
        needsUpgrade = passwordOk;
        hadLegacyPlaintext = true;
      }

      if (!passwordOk) {
        const failRes = await recordFailedLoginAttemptPersistent(accountLockKey, store);
        await recordFailedLoginAttemptPersistent(ipLockKey, store);
        recordSecurityAudit(
          req,
          {
            event: failRes.locked ? 'CUENTA_BLOQUEADA' : 'LOGIN_FALLIDO',
            actorUid: account.uid,
            actorRol: account.rol,
            outcome: 'DENIED',
            detail: `Contraseña incorrecta (intento ${failRes.attempts}).`,
          },
          persistAudit
        );
        return res.status(failRes.locked ? 429 : 401).json({
          success: false,
          error: failRes.locked
            ? 'Cuenta bloqueada temporalmente tras múltiples intentos fallidos.'
            : 'Usuario o contraseña incorrectos.',
        });
      }

      if (account.rol === 'ADMIN' && account.mfaEnabled && account.mfaSecret) {
        if (!totpCode) {
          return res.status(200).json({
            success: false,
            mfaRequired: true,
            error: 'Introduce el código de verificación en dos pasos (TOTP de 6 dígitos).',
          });
        }
        if (!verifyTotpCode(account.mfaSecret, String(totpCode))) {
          await recordFailedLoginAttemptPersistent(accountLockKey, store);
          recordSecurityAudit(
            req,
            {
              event: 'MFA_VERIFICACION_FALLIDA',
              actorUid: account.uid,
              actorRol: account.rol,
              outcome: 'DENIED',
              detail: 'Código TOTP inválido en inicio de sesión de administrador.',
            },
            persistAudit
          );
          return res.status(401).json({
            success: false,
            mfaRequired: true,
            error: 'Código de verificación en dos pasos incorrecto o caducado.',
          });
        }
      }

      await clearLoginAttemptsPersistent(accountLockKey, store);

      const nowIso = new Date().toISOString();
      const updates: Partial<StoredAccountRecord> = {
        ultimoAcceso: nowIso,
      };
      if (needsUpgrade) {
        const upgraded = hashPasswordScrypt(rawPassword);
        updates.passwordHash = upgraded.hash;
        updates.passwordSalt = upgraded.salt;
        updates.hashAlgorithm = 'scrypt-v1';
      }
      // NC-11: Eliminar explícitamente el campo heredado `password` mediante FieldValue.delete()
      await store.updateAccountFields(account.uid, updates, {
        deleteLegacyPlaintextPassword: needsUpgrade || hadLegacyPlaintext,
      });

      const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
      const acceptance = await store.getDataProtectionAcceptance(account.uid);
      const proteccionDatos = buildDataProtectionStatus(acceptance);

      const { token: sessionToken, payload: sessionPayload } = signSessionToken({
        uid: account.uid,
        rol: account.rol,
        personaId: account.personaId ?? null,
        tipoServicio,
        nombre: account.nombre,
        username: account.username || account.email,
      });

      const firebaseCustomToken = await store.createFirebaseCustomToken(account.uid, {
        rol: account.rol,
        personaId: account.personaId ?? null,
        tipoServicio,
        activo: account.activo,
        pdVersion: proteccionDatos.aceptadoVigente ? PROTECCION_DATOS_AVISO_VERSION : null,
      });

      recordSecurityAudit(
        req,
        {
          event: 'INICIO_SESION',
          actorUid: account.uid,
          actorRol: account.rol,
          outcome: 'SUCCESS',
          detail: needsUpgrade
            ? 'Inicio de sesión verificado en servidor (hash actualizado a scrypt y campo heredado eliminado).'
            : 'Inicio de sesión verificado en servidor.',
        },
        persistAudit
      );

      const persona = account.personaId ? await store.getPersonaById(account.personaId) : null;
      const ultimaDecisionAlias = await store.getLatestAliasDecision(account.uid);
      const propuestaPendiente = await store.getPendingAliasProposalForUser(account.uid);
      const aliasActual = resolveApprovedAlias(account, persona);
      const aliasVisible = aliasActual || getNeutralTemporaryAlias(tipoServicio);

      return res.status(200).json({
        success: true,
        sessionToken,
        expiresAt: new Date(sessionPayload.exp * 1000).toISOString(),
        firebaseCustomToken,
        hashUpgraded: needsUpgrade,
        proteccionDatos,
        perfilAlias: {
          aliasActual,
          aliasVisible,
          tieneAlias: Boolean(aliasActual),
          camposEditables: ['alias'],
          propuestaPendiente,
          ultimaDecisionAlias,
        },
        cuenta: sanitizeAccountForClient({ ...account, ...updates }),
      });
    } catch (err: any) {
      console.error('[Auth Login] Error interno:', err?.message || err);
      if (isFirestoreQuotaExhaustedError(err)) {
        return res.status(503).json({
          success: false,
          code: FIRESTORE_QUOTA_EXHAUSTED_CODE,
          error: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
        });
      }
      return res.status(500).json({
        success: false,
        error: 'Error interno durante la verificación de credenciales.',
      });
    }
  });

  app.post('/api/auth/logout', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (req.rawAuthToken && req.authUser) {
      revokeSessionToken(req.rawAuthToken);
      await store.revokeSessionJti(req.authUser.jti, req.authUser.exp);
    }
    recordSecurityAudit(
      req,
      {
        event: 'CIERRE_SESION',
        outcome: 'SUCCESS',
        detail: 'Sesión revocada explícitamente en servidor y almacenamiento persistente.',
      },
      persistAudit
    );
    return res.status(200).json({ success: true });
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const account = await store.getAccountByUid(req.authUser!.uid);
      if (!account) {
        return res.status(404).json({ success: false, error: 'Cuenta no encontrada.' });
      }
      // Una sesión ordinaria sólo necesita su identidad para mostrar el cartel.
      // No intentar cargar ficha, decisiones o propuestas: las reglas de
      // mantenimiento las bloquean y no son necesarias para restaurar sesión.
      if (isServerMaintenanceModeEnabled() && account.rol !== 'ADMIN') {
        return res.status(200).json({
          success: true,
          cuenta: sanitizeAccountForClient(account),
          persona: null,
          proteccionDatos: buildDataProtectionStatus(null),
          perfilAlias: null,
          firebaseCustomToken: null,
        });
      }
      const acceptance = await store.getDataProtectionAcceptance(account.uid);
      const proteccionDatos = buildDataProtectionStatus(acceptance);
      const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';

      // NC-11: Emitir Custom Token renovado si se solicita o al recargar para evitar bloqueos por expiración
      const firebaseCustomToken = await store.createFirebaseCustomToken(account.uid, {
        rol: account.rol,
        personaId: account.personaId ?? null,
        tipoServicio,
        activo: account.activo,
        pdVersion: proteccionDatos.aceptadoVigente ? PROTECCION_DATOS_AVISO_VERSION : null,
      });

      const persona = account.personaId
        ? await store.getPersonaById(account.personaId).catch(() => null)
        : null;
      const ultimaDecisionAlias = await store.getLatestAliasDecision(account.uid);
      const propuestaPendiente = await store.getPendingAliasProposalForUser(account.uid);
      const aliasActual = resolveApprovedAlias(account, persona);
      const aliasVisible = aliasActual || getNeutralTemporaryAlias(tipoServicio);

      const isGoogleRecoverySession = isExternalOrGoogleAuthSession({
        firebaseEmail: req.authUser?.firebaseEmail ?? null,
        signInProvider: req.authUser?.signInProvider ?? null,
        account,
      });
      const isCanonicalPasswordIdentity =
        !isGoogleRecoverySession &&
        (Boolean(req.authUser?.firebaseEmail)
          ? isCanonicalTechnicalEmailForAccount(req.authUser?.firebaseEmail, account)
          : true);

      return res.status(200).json({
        success: true,
        cuenta: sanitizeAccountForClient(account),
        persona: projectOwnPersonaSummary(persona, tipoServicio),
        authSessionInfo: {
          signInProvider: req.authUser?.signInProvider ?? null,
          isCanonicalPasswordIdentity,
          isGoogleRecoverySession,
        },
        proteccionDatos,
        perfilAlias: {
          aliasActual,
          aliasVisible,
          tieneAlias: Boolean(aliasActual),
          camposEditables: ['alias'],
          propuestaPendiente,
          ultimaDecisionAlias,
        },
        firebaseCustomToken,
      });
    } catch (err: any) {
      if (isFirestoreQuotaExhaustedError(err)) {
        return res.status(503).json({
          success: false,
          code: FIRESTORE_QUOTA_EXHAUSTED_CODE,
          error: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
        });
      }
      console.error('[Auth Me] No se pudo cargar la sesión:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'No se pudo cargar la sesión. Vuelve a intentarlo.',
      });
    }
  });

  // Renovación nativa de Firebase ID Token en modo Zero-IAM
  app.post('/api/auth/refresh', authLoginLimiter, async (req: Request, res: Response) => {
    const refreshToken = String(req.body?.refreshToken || '').trim();
    if (!refreshToken) {
      return res.status(400).json({ success: false, error: 'Se requiere refreshToken.' });
    }
    try {
      const refreshed = await refreshFirebaseIdTokenRest(refreshToken, {
        fetchImpl: options.authRestFetchImpl,
      });
      return res.status(200).json({
        success: true,
        sessionToken: refreshed.idToken,
        firebaseIdToken: refreshed.idToken,
        firebaseRefreshToken: refreshed.refreshToken,
        expiresIn: refreshed.expiresIn,
      });
    } catch (err: any) {
      const status = err instanceof FirebaseAuthRestError ? err.httpStatus : 401;
      return res.status(status).json({
        success: false,
        error: err instanceof FirebaseAuthRestError ? err.message : 'No se pudo renovar la sesión.',
      });
    }
  });

  // NC-11: Renovación dedicada de Firebase Custom Token para evitar bloqueos tras recarga/expiración
  app.post('/api/auth/firebase-token', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const account = await store.getAccountByUid(req.authUser!.uid);
      if (!account || !account.activo) {
        return res.status(403).json({ success: false, error: 'Cuenta inactiva o no encontrada.' });
      }
      const acceptance = await store.getDataProtectionAcceptance(account.uid);
      const proteccionDatos = buildDataProtectionStatus(acceptance);
      const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
      const firebaseCustomToken = await store.createFirebaseCustomToken(account.uid, {
        rol: account.rol,
        personaId: account.personaId ?? null,
        tipoServicio,
        activo: account.activo,
        pdVersion: proteccionDatos.aceptadoVigente ? PROTECCION_DATOS_AVISO_VERSION : null,
      });
      return res.status(200).json({
        success: true,
        firebaseCustomToken,
        proteccionDatos,
      });
    } catch (err: any) {
      if (isFirestoreQuotaExhaustedError(err)) {
        return res.status(503).json({
          success: false,
          code: FIRESTORE_QUOTA_EXHAUSTED_CODE,
          error: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
        });
      }
      throw err;
    }
  });

  app.post(
    '/api/auth/change-password',
    requireAuth,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const disallowed = findDisallowedProfileFields(body, [
          'currentPassword',
          'newPassword',
          'newUsername',
          'passwordUpdatedInClient',
          'previousSessionTokenHash',
        ]);
        if (disallowed.length > 0) {
          recordSecurityAudit(
            req,
            {
              event: 'PERFIL_MODIFICACION_BLOQUEADA',
              outcome: 'DENIED',
              detail: `Intento bloqueado de modificar campos no autorizados en /api/auth/change-password: ${disallowed.join(', ')}`,
            },
            persistAudit
          );
          return res.status(403).json({
            success: false,
            code: 'PERSONAL_FIELD_MODIFICATION_FORBIDDEN',
            error: `Campos no modificables desde esta ruta: ${disallowed.join(', ')}.`,
            blockedFields: disallowed,
          });
        }
        const {
          currentPassword,
          newPassword,
          newUsername,
          passwordUpdatedInClient,
          previousSessionTokenHash,
        } = body;
        const account = await store.getAccountByUid(req.authUser!.uid);
        if (!account) {
          return res.status(404).json({ success: false, error: 'Cuenta no encontrada.' });
        }

        // MODO ZERO-IAM:
        // - Flujo preferente (navegador): Firebase Client SDK ya actualizó la contraseña
        //   con updatePassword + re-autenticación (sin enviar contraseñas al servidor),
        //   y el servidor recibe el Firebase ID Token RS256 renovado con passwordUpdatedInClient=true.
        // - Compatibilidad controlada: llamadas directas con newPassword (p. ej. pruebas REST).
        // - BLINDAJE ANTI-FALSO POSITIVO: jamás confirmar cambio de contraseña si la sesión
        //   pertenece a Google o a un identificador distinto del técnico canónico `<username>@grupo.local`.
        if (firebaseClientAuth) {
          const requestedNewUsername =
            typeof newUsername === 'string' ? normalizeAccountUsername(newUsername) : '';
          const currentHistoricalUsername = resolveHistoricalAccountUsername(account);
          if (requestedNewUsername && requestedNewUsername !== currentHistoricalUsername) {
            return res.status(400).json({
              success: false,
              code: 'USERNAME_CHANGE_NOT_SUPPORTED_IN_ZERO_IAM',
              error:
                'El nombre de usuario histórico no puede modificarse durante el cambio de contraseña para mantener la sincronización con el sistema de acceso.',
            });
          }

          const isExternalSession = isExternalOrGoogleAuthSession({
            firebaseEmail: req.authUser?.firebaseEmail ?? null,
            signInProvider: req.authUser?.signInProvider ?? null,
            account,
          });
          if (isExternalSession) {
            recordSecurityAudit(
              req,
              {
                event: 'CAMBIO_PASSWORD_BLOQUEADO_IDENTIDAD_EXTERNA',
                actorUid: account.uid,
                actorRol: account.rol,
                outcome: 'DENIED',
                detail:
                  'Bloqueado intento de cambiar contraseña sobre sesión Google/externa para impedir falso positivo sobre el acceso por usuario y contraseña.',
              },
              persistAudit
            );
            return res.status(409).json({
              success: false,
              code: 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH',
              error:
                account.rol === 'ADMIN'
                  ? 'Has iniciado sesión con Google (recuperación administrativa). Para establecer tu contraseña ordinaria de usuario sin modificar tu cuenta de Google, utiliza la activación de credencial ordinaria desde Gestión de Cuentas o el panel de cambio de contraseña.'
                  : 'Tu sesión actual no corresponde a la identidad ordinaria de usuario y contraseña. Contacta con Administración para activar tu acceso.',
            });
          }

          if (passwordUpdatedInClient === true) {
            const nowSec = Math.floor(Date.now() / 1000);
            const authTimeSec = req.authUser!.authTime ?? req.authUser!.iat;
            if (nowSec - authTimeSec > 300) {
              return res.status(401).json({
                success: false,
                code: 'RECENT_AUTH_REQUIRED',
                error:
                  'Debes reautenticar tu sesión recientemente antes de confirmar el cambio de contraseña.',
              });
            }

            if (
              typeof previousSessionTokenHash === 'string' &&
              previousSessionTokenHash.trim() &&
              previousSessionTokenHash.trim() !== req.authUser!.jti
            ) {
              await store
                .revokeSessionJti(previousSessionTokenHash.trim(), req.authUser!.exp)
                .catch(() => {});
            }

            const nowIso = new Date().toISOString();
            const tokenAnchorSec = Math.min(req.authUser!.iat, authTimeSec);
            const newValidAfterSec = computeNextTokenValidAfterValue(
              account.tokenValidAfter,
              tokenAnchorSec
            );

            await store.updateAccountFields(account.uid, {
              ultimoAcceso: nowIso,
              tokenValidAfter: newValidAfterSec,
              requiereCambioCredenciales: false,
            });

            const acceptance = await store.getDataProtectionAcceptance(account.uid);
            const proteccionDatos = buildDataProtectionStatus(acceptance);

            recordSecurityAudit(
              req,
              {
                event: 'CAMBIO_PASSWORD',
                outcome: 'SUCCESS',
                detail:
                  'Contraseña actualizada mediante Firebase Client SDK sobre identidad técnica canónica; requiereCambioCredenciales=false y sesiones previas invalidadas.',
              },
              persistAudit
            );

            return res.status(200).json({
              success: true,
              message: 'Contraseña actualizada correctamente.',
              sessionToken: req.rawAuthToken!,
              firebaseIdToken: req.rawAuthToken!,
              firebaseRefreshToken: null,
              firebaseCustomToken: null,
              proteccionDatos,
              cuenta: sanitizeAccountForClient({
                ...account,
                tokenValidAfter: newValidAfterSec,
                requiereCambioCredenciales: false,
                ultimoAcceso: nowIso,
              }),
            });
          }

          const policy = validateStrongPassword(String(newPassword || ''), {
            username: account.username || account.uid,
            nombre: account.nombre,
          });
          if (!policy.valid) {
            return res.status(400).json({
              success: false,
              error: `Contraseña insuficiente: ${policy.errors.join(' ')}`,
              validationErrors: policy.errors,
            });
          }

          if (!account.requiereCambioCredenciales) {
            if (!currentPassword) {
              return res.status(400).json({
                success: false,
                error: 'Debes introducir tu contraseña actual para autorizar el cambio.',
              });
            }
            const verifyEmail =
              (req.authUser?.firebaseEmail &&
              isInternalTechnicalEmailForAccount(req.authUser.firebaseEmail, account)
                ? req.authUser.firebaseEmail.trim().toLowerCase()
                : null) ||
              buildCanonicalTechnicalEmailForAccount(account) ||
              (account.email && account.email.includes('@') ? account.email : null) ||
              `${account.username || account.uid}@grupo.local`;
            try {
              await signInWithEmailPasswordRest(verifyEmail, String(currentPassword), {
                fetchImpl: options.authRestFetchImpl,
              });
            } catch {
              recordSecurityAudit(
                req,
                {
                  event: 'CAMBIO_PASSWORD_FALLIDO',
                  outcome: 'DENIED',
                  detail: 'Contraseña actual incorrecta al intentar cambiar contraseña (Zero-IAM).',
                },
                persistAudit
              );
              return res.status(401).json({
                success: false,
                error: 'La contraseña actual introducida no es correcta.',
              });
            }
          }

          let updatedAuth;
          try {
            updatedAuth = await updatePasswordWithIdTokenRest(
              req.rawAuthToken!,
              String(newPassword),
              { fetchImpl: options.authRestFetchImpl }
            );
          } catch (authErr: any) {
            const status = authErr instanceof FirebaseAuthRestError ? authErr.httpStatus : 400;
            return res.status(status).json({
              success: false,
              error:
                authErr instanceof FirebaseAuthRestError
                  ? authErr.message
                  : 'No se pudo actualizar la contraseña en el sistema de autenticación.',
            });
          }

          const nowIso = new Date().toISOString();
          const newValidAfterSec = computeNextTokenValidAfterValue(
            account.tokenValidAfter,
            Math.floor(Date.now() / 1000)
          );
          if (req.rawAuthToken && req.authUser) {
            await store.revokeSessionJti(req.authUser.jti, req.authUser.exp).catch(() => {});
          }
          await store
            .updateAccountFields(account.uid, {
              ultimoAcceso: nowIso,
              tokenValidAfter: newValidAfterSec,
              requiereCambioCredenciales: false,
            })
            .catch(() => {});

          const acceptance = await store.getDataProtectionAcceptance(account.uid);
          const proteccionDatos = buildDataProtectionStatus(acceptance);

          recordSecurityAudit(
            req,
            {
              event: 'CAMBIO_PASSWORD',
              outcome: 'SUCCESS',
              detail: 'Contraseña actualizada en Firebase Auth (Zero-IAM) y sesión anterior revocada.',
            },
            persistAudit
          );

          return res.status(200).json({
            success: true,
            message: 'Contraseña actualizada correctamente.',
            sessionToken: updatedAuth.idToken,
            firebaseIdToken: updatedAuth.idToken,
            firebaseRefreshToken: updatedAuth.refreshToken,
            firebaseCustomToken: null,
            proteccionDatos,
            cuenta: sanitizeAccountForClient({
              ...account,
              tokenValidAfter: newValidAfterSec,
              requiereCambioCredenciales: false,
              ultimoAcceso: nowIso,
            }),
          });
        }

        if (!account.requiereCambioCredenciales) {
          if (!currentPassword) {
            return res.status(400).json({
              success: false,
              error: 'Debes introducir tu contraseña actual para autorizar el cambio.',
            });
          }
          const verified = verifyPasswordServer(
            String(currentPassword),
            account.passwordSalt,
            account.passwordHash
          );
          if (!verified.valid) {
            recordSecurityAudit(
              req,
              {
                event: 'CAMBIO_PASSWORD_FALLIDO',
                outcome: 'DENIED',
                detail: 'Contraseña actual incorrecta al intentar cambiar contraseña.',
              },
              persistAudit
            );
            return res.status(401).json({
              success: false,
              error: 'La contraseña actual introducida no es correcta.',
            });
          }
        }

        const candidateUsername =
          account.rol !== 'ADMIN' && typeof newUsername === 'string' && newUsername.trim()
            ? newUsername.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '')
            : account.username || account.uid;

        const policy = validateStrongPassword(String(newPassword || ''), {
          username: candidateUsername,
          nombre: account.nombre,
        });
        if (!policy.valid) {
          return res.status(400).json({
            success: false,
            error: `Contraseña insuficiente: ${policy.errors.join(' ')}`,
            validationErrors: policy.errors,
          });
        }

        const scryptResult = hashPasswordScrypt(String(newPassword));
        const nowIso = new Date().toISOString();
        // NC-11: Establecer tokenValidAfter para invalidar todas las sesiones previas
        const newValidAfterSec = Math.floor(Date.now() / 1000) + 1;

        const updates: Partial<StoredAccountRecord> = {
          username: candidateUsername,
          passwordHash: scryptResult.hash,
          passwordSalt: scryptResult.salt,
          hashAlgorithm: 'scrypt-v1',
          passwordChangedAt: nowIso,
          tokenValidAfter: newValidAfterSec,
          requiereCambioCredenciales: false,
          ultimoAcceso: nowIso,
        };

        await store.updateAccountFields(account.uid, updates, {
          deleteLegacyPlaintextPassword: true,
        });

        // Revocar explícitamente el token actual utilizado en la petición
        if (req.rawAuthToken && req.authUser) {
          revokeSessionToken(req.rawAuthToken);
          await store.revokeSessionJti(req.authUser.jti, req.authUser.exp);
        }

        // Emitir nueva sesión válida posterior a tokenValidAfter para el cliente que realizó el cambio
        const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
        const acceptance = await store.getDataProtectionAcceptance(account.uid);
        const proteccionDatos = buildDataProtectionStatus(acceptance);

        const { token: freshToken, payload: freshPayload } = signSessionToken({
          uid: account.uid,
          rol: account.rol,
          personaId: account.personaId ?? null,
          tipoServicio,
          nombre: account.nombre,
          username: candidateUsername,
        });
        // Asegurar que la nueva sesión cumple iat >= tokenValidAfter
        await store.updateAccountFields(account.uid, { tokenValidAfter: freshPayload.iat });

        const firebaseCustomToken = await store.createFirebaseCustomToken(account.uid, {
          rol: account.rol,
          personaId: account.personaId ?? null,
          tipoServicio,
          activo: account.activo,
          pdVersion: proteccionDatos.aceptadoVigente ? PROTECCION_DATOS_AVISO_VERSION : null,
        });

        recordSecurityAudit(
          req,
          {
            event: 'CAMBIO_PASSWORD',
            outcome: 'SUCCESS',
            detail: 'Contraseña actualizada con scrypt, campo heredado eliminado y sesiones previas invalidadas.',
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          message: 'Credenciales actualizadas con éxito. Las sesiones anteriores han sido invalidadas.',
          sessionToken: freshToken,
          firebaseCustomToken,
          proteccionDatos,
          cuenta: sanitizeAccountForClient({ ...account, ...updates }),
        });
      } catch (err: any) {
        console.error('[Auth ChangePassword] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo actualizar la contraseña.',
        });
      }
    }
  );

  // =========================================================================
  // 4B. BLOQUE 4: AVISO OBLIGATORIO DE PROTECCIÓN DE DATOS Y CONSTANCIA
  // =========================================================================

  app.get('/api/proteccion-datos/aviso', (_req: Request, res: Response) => {
    const textoCompleto = getProteccionDatosTextoCompleto();
    return res.status(200).json({
      success: true,
      version: PROTECCION_DATOS_AVISO_VERSION,
      textoId: PROTECCION_DATOS_TEXTO_ID,
      estadoAviso: PROTECCION_DATOS_AVISO_ESTADO,
      versionesAnteriores: PROTECCION_DATOS_VERSIONES_ANTERIORES,
      titulo: PROTECCION_DATOS_AVISO_TITULO,
      secciones: PROTECCION_DATOS_AVISO_SECCIONES,
      textoCompleto,
      textoSha256: computeSha256Utf8(textoCompleto),
      mensajeRechazo: PROTECCION_DATOS_MENSAJE_RECHAZO,
    });
  });

  app.get('/api/proteccion-datos/estado', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const acceptance = await store.getDataProtectionAcceptance(req.authUser!.uid);
      let historialAceptaciones: DataProtectionAcceptanceRecord[] = acceptance ? [acceptance] : [];
      try {
        const fetchedHistory = await store.listDataProtectionHistory(req.authUser!.uid);
        if (Array.isArray(fetchedHistory) && (fetchedHistory.length > 0 || !acceptance)) {
          historialAceptaciones = fetchedHistory;
        }
      } catch (histErr: any) {
        console.warn(
          '[Protección de Datos] Fallo no bloqueante listando historial en /estado:',
          histErr?.message || histErr
        );
      }
      const status = buildDataProtectionStatus(acceptance);
      return res.status(200).json({
        success: true,
        ...status,
        historialAceptaciones,
      });
    } catch (err: any) {
      console.error('[Protección de Datos] Error consultando estado:', err?.message || err);
      if (isFirestoreQuotaExhaustedError(err)) {
        return res.status(503).json({
          success: false,
          code: FIRESTORE_QUOTA_EXHAUSTED_CODE,
          error: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
        });
      }
      return res.status(500).json({
        success: false,
        error: 'No se pudo consultar el estado de protección de datos.',
      });
    }
  });

  app.post(
    '/api/proteccion-datos/aceptar',
    requireAuth,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      if (isServerMaintenanceModeEnabled()) {
        return res.status(409).json({ success: false, code: 'MAINTENANCE_ACCEPTANCE_PAUSED', error: 'El registro de nuevas constancias está suspendido durante el mantenimiento para preservar el historial existente.' });
      }
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const disallowed = findDisallowedProfileFields(body, ['aceptado', 'version', 'textoId']);
        if (disallowed.length > 0) {
          return res.status(403).json({
            success: false,
            code: 'PERSONAL_FIELD_MODIFICATION_FORBIDDEN',
            error: `La constancia de lectura del Aviso de Privacidad se registra de forma independiente y no admite otros campos (${disallowed.join(', ')}).`,
            blockedFields: disallowed,
          });
        }
        const { aceptado, version, textoId } = body;
        if (aceptado !== true) {
          return res.status(400).json({
            success: false,
            error: PROTECCION_DATOS_MENSAJE_RECHAZO,
          });
        }
        if (
          String(version || '') !== PROTECCION_DATOS_AVISO_VERSION ||
          String(textoId || '') !== PROTECCION_DATOS_TEXTO_ID
        ) {
          return res.status(409).json({
            success: false,
            error: 'La versión del Aviso de Privacidad ha cambiado. Recarga y lee la versión vigente.',
            requiredVersion: PROTECCION_DATOS_AVISO_VERSION,
            requiredTextoId: PROTECCION_DATOS_TEXTO_ID,
          });
        }

        let account: StoredAccountRecord | null;
        try {
          account = await store.getAccountByUid(req.authUser!.uid);
        } catch (accErr: any) {
          if (accErr && typeof accErr === 'object' && !accErr.dpStage) {
            accErr.dpStage = 'get_account';
          }
          throw accErr;
        }
        if (!account || !account.activo) {
          return res.status(403).json({ success: false, error: 'Cuenta inactiva o no localizada.' });
        }

        const textoCompleto = getProteccionDatosTextoCompleto();
        const record: DataProtectionAcceptanceRecord = {
          uid: account.uid,
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          textoSha256: computeSha256Utf8(textoCompleto),
          estado: 'ACEPTADO',
          fechaHoraAceptacion: new Date().toISOString(),
          ipOrigen: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 180),
        };

        await store.saveDataProtectionAcceptance(record);

        let historialAceptaciones: DataProtectionAcceptanceRecord[] = [record];
        try {
          const fetchedHistory = await store.listDataProtectionHistory(account.uid);
          if (Array.isArray(fetchedHistory) && fetchedHistory.length > 0) {
            historialAceptaciones = fetchedHistory;
          }
        } catch (histErr: any) {
          console.warn(
            '[Protección de Datos] Constancia guardada; fallo no bloqueante listando historial:',
            histErr?.message || histErr
          );
          historialAceptaciones = [record];
        }

        const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
        const firebaseCustomToken = await store.createFirebaseCustomToken(account.uid, {
          rol: account.rol,
          personaId: account.personaId ?? null,
          tipoServicio,
          activo: account.activo,
          pdVersion: PROTECCION_DATOS_AVISO_VERSION,
        });

        recordSecurityAudit(
          req,
          {
            event: 'ACEPTACION_PROTECCION_DATOS',
            actorUid: account.uid,
            actorRol: account.rol,
            outcome: 'SUCCESS',
            detail: `Constancia de lectura registrada para versión ${record.version} (${record.textoId}).`,
          },
          persistAudit
        );

        return res.status(201).json({
          success: true,
          proteccionDatos: {
            ...buildDataProtectionStatus(record),
            historialAceptaciones,
          },
          firebaseCustomToken,
        });
      } catch (err: any) {
        const dpStage =
          typeof err?.dpStage === 'string' && /^[a-z0-9_]{2,40}$/i.test(err.dpStage)
            ? err.dpStage
            : 'unknown';
        const rawFsCode =
          typeof err?.firestoreCode === 'string'
            ? err.firestoreCode
            : typeof err?.code === 'string'
              ? err.code
              : '';
        const firestoreCode = /^[A-Z0-9_]{2,40}$/.test(rawFsCode) ? rawFsCode : 'UNKNOWN';
        const fsStatus = typeof err?.status === 'number' ? err.status : null;
        const code =
          firestoreCode === 'PERMISSION_DENIED' || fsStatus === 403
            ? 'DP_ACCEPT_PERMISSION_DENIED'
            : firestoreCode === 'UNAUTHENTICATED' || fsStatus === 401
              ? 'DP_ACCEPT_UNAUTHENTICATED'
              : firestoreCode === 'INVALID_ARGUMENT' || fsStatus === 400
                ? 'DP_ACCEPT_INVALID_ARGUMENT'
                : 'DP_ACCEPT_PERSISTENCE_ERROR';

        console.error(
          `[Protección de Datos] Error registrando aceptación (code=${code}, stage=${dpStage}, firestoreCode=${firestoreCode}, status=${fsStatus ?? 'n/a'}):`,
          err?.message || err
        );
        return res.status(500).json({
          success: false,
          code,
          stage: dpStage,
          firestoreCode,
          error: 'No se pudo registrar la constancia de aceptación.',
        });
      }
    }
  );

  app.get(
    '/api/proteccion-datos/constancias',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    async (_req: AuthenticatedRequest, res: Response) => {
      const constancias = await store.listDataProtectionAcceptances();
      return res.status(200).json({
        success: true,
        versionVigente: PROTECCION_DATOS_AVISO_VERSION,
        total: constancias.length,
        constancias,
      });
    }
  );

  // =========================================================================
  // 4C. PERFIL CON ALIAS LIBRE, RESTRICCIONES TERMINOLÓGICAS Y REVISIÓN
  //     ADMINISTRATIVA OBLIGATORIA (AMPLIACIÓN DE AUDITORÍA)
  //     - El alias libre es el ÚNICO dato identificativo visible editable.
  //     - Validación centralizada y normalizada en servidor (nunca se expone
  //       la lista interna de términos prohibidos al usuario).
  //     - Ningún alias nuevo o modificado se hace visible hasta aprobación ADMIN.
  //     - Mientras dura la revisión (o tras rechazo) se conserva intacto el alias
  //       anterior aprobado, o denominación neutra temporal si no existía.
  //     - Cualquier intento de modificar otros campos personales, auto-aprobarse
  //       o alterar estado/revisor devuelve HTTP 403 y se audita.
  // =========================================================================

  /**
   * Directorio operativo minimizado de personal por unidad.
   * - ADMIN recibe las fichas completas de la unidad solicitada (o todas).
   * - Usuario ordinario recibe ÚNICAMENTE proyección operativa de su unidad:
   *   sin teléfonos, sin notas internas, sin saldos de terceros y sin el campo
   *   histórico `nombre` de otros usuarios (solo alias aprobado o denominación neutra).
   */
  app.get(
    '/api/personas/directorio-operativo',
    requireAuth,
    requireDataProtection,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const isAdminReq = req.authUser!.rol === 'ADMIN';
        const requestedUnitRaw =
          typeof req.query.tipoServicio === 'string'
            ? req.query.tipoServicio.trim().toUpperCase()
            : '';
        const ownUnit: TipoServicio = req.authUser!.tipoServicio === 'US' ? 'US' : 'GUARDIA';

        const effectiveUnit: TipoServicio | undefined = isAdminReq
          ? requestedUnitRaw === 'US' || requestedUnitRaw === 'GUARDIA'
            ? (requestedUnitRaw as TipoServicio)
            : undefined
          : ownUnit;

        const activoOnly = req.query.activoOnly === 'true';
        const lista = await store.listPersonasByUnit(effectiveUnit);
        const filtrada = activoOnly ? lista.filter((p) => p.activo) : lista;

        if (isAdminReq) {
          return res.status(200).json({
            success: true,
            proyeccionMinima: false,
            personas: filtrada,
          });
        }

        const ownPersonaId = req.authUser!.personaId || null;
        const ownAccount = ownPersonaId
          ? await store.getAccountByUid(req.authUser!.uid).catch(() => null)
          : null;
        const ownAccountApprovedAlias = resolveApprovedAlias(ownAccount);

        const proyectadas = filtrada
          .filter((p) => {
            const pUnit: TipoServicio =
              p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
            return pUnit === ownUnit;
          })
          .map((p) => {
            const pUnit: TipoServicio =
              p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
            const isSelf = Boolean(ownPersonaId && p.id === ownPersonaId);
            const approvedAlias =
              resolveApprovedAlias(
                p,
                isSelf && ownAccountApprovedAlias ? { alias: ownAccountApprovedAlias } : null
              ) || undefined;
            // En Zero-IAM `listPersonasByUnit` ya devuelve la proyección mínima
            // segura (alias o nombre enmascarado): hay que conservarla. En el
            // resto de stores se reciben fichas completas y corresponde
            // enmascarar aquí. En ambos casos se mantiene el alias aprobado.
            const projectedLabel =
              typeof p.nombre === 'string' && p.nombre.trim() ? p.nombre.trim() : '';
            const visibleLabel = approvedAlias
              ? getApprovedVisibleAlias({ alias: approvedAlias }, pUnit)
              : isZeroIamMode
                ? projectedLabel || getNeutralTemporaryAlias(pUnit)
                : getApprovedVisibleAlias(p, pUnit);

            const projectedIdentityState =
              (p as any).identidadEstado === 'ok' ||
              (p as any).identidadEstado === 'sin_datos'
                ? (p as any).identidadEstado
                : undefined;
            const visibleAlias = approvedAlias
              ? getApprovedVisibleAlias({ alias: approvedAlias }, pUnit)
              : typeof (p as any).aliasVisible === 'string' &&
                  (p as any).aliasVisible.trim()
                ? (p as any).aliasVisible.trim()
                : visibleLabel;
            return {
              id: p.id,
              ...(approvedAlias ? { alias: approvedAlias } : {}),
              nombre: visibleLabel,
              aliasVisible: visibleAlias,
              ...(projectedIdentityState
                ? { identidadEstado: projectedIdentityState }
                : {}),
              empleo: p.empleo,
              grupo: p.grupo,
              tipoServicio: pUnit,
              activo: p.activo,
              ...(p.ordenRotacion !== undefined ? { ordenRotacion: p.ordenRotacion } : {}),
              ...(p.cicloId ? { cicloId: p.cicloId } : {}),
              ...(isSelf && p.diasVacacionesAsignados !== undefined
                ? { diasVacacionesAsignados: p.diasVacacionesAsignados }
                : {}),
              ...(isSelf && p.diasAsuntosPropiosAsignados !== undefined
                ? { diasAsuntosPropiosAsignados: p.diasAsuntosPropiosAsignados }
                : {}),
              ...(isSelf && p.diasPermisoAsignados !== undefined
                ? { diasPermisoAsignados: p.diasPermisoAsignados }
                : {}),
              telefono: '',
              notas: '',
              fechaCreacion: '',
              fechaActualizacion: '',
            };
          });

        const directorioDegradadoCount = countDegradedProjectedIdentities(proyectadas);
        return res.status(200).json({
          success: true,
          proyeccionMinima: true,
          personas: proyectadas,
          directorioDegradadoCount,
          ...(directorioDegradadoCount > 0
            ? {
                code: DIRECTORY_DEGRADED_CODE,
                warning: DIRECTORY_DEGRADED_MESSAGE,
              }
            : {}),
        });
      } catch (err: any) {
        const failure = mapFirestoreReadError(
          err,
          'No se pudo obtener el directorio operativo.'
        );
        if (failure.httpStatus !== 403) {
          console.error('[Directorio operativo] Error de lectura:', err?.message || err);
        }
        return res.status(failure.httpStatus).json({
          success: false,
          code: failure.code,
          error: failure.error,
        });
      }
    }
  );

  /**
   * C-02: Resumen operativo proyectado de ausencias U.S. (vacaciones, permisos y asuntos propios).
   * Permite a usuarios ordinarios U.S. consultar sus propias solicitudes y calcular cupos diarios
   * compartidos SIN leer solicitudes completas de terceros desde Firestore y SIN exponer motivos
   * ni nombres históricos ajenos.
   */
  app.get(
    '/api/ausencias-us/resumen-operativo',
    requireAuth,
    requireDataProtection,
    requireUnitUSOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const isAdminReq = req.authUser!.rol === 'ADMIN';
        const requesterPersonaId = req.authUser!.personaId || null;

        const [ausenciasRaw, personasUS] = await Promise.all([
          store.listAusenciasUSOperativas(),
          store.listPersonasByUnit('US'),
        ]);

        const personaById = new Map<string, Persona>();
        for (const p of personasUS) {
          personaById.set(p.id, p);
        }

        const solicitudes = ausenciasRaw
          .filter((a: any) => a && !a.eliminadoLogico)
          .map((a: any) => {
            const pid = String(a.personaId || '');
            const personaObj = personaById.get(pid) || null;
            const visibleLabel = personaObj
              ? getApprovedVisibleAlias(personaObj, 'US')
              : 'Usuario U.S.';
            const isOwn = Boolean(requesterPersonaId && pid === requesterPersonaId);

            if (isAdminReq) {
              return { ...a };
            }

            if (isOwn) {
              return {
                id: a.id,
                personaId: pid,
                personaNombre: visibleLabel,
                tipoAusencia: a.tipoAusencia,
                fechaInicio: a.fechaInicio,
                fechaFin: a.fechaFin,
                fechasAfectadas: Array.isArray(a.fechasAfectadas) ? a.fechasAfectadas : [],
                diasConsumibles: a.diasConsumibles,
                diasTotales: a.diasTotales,
                diasNoConsumibles: a.diasNoConsumibles,
                festivosExcluidos: Array.isArray(a.festivosExcluidos) ? a.festivosExcluidos : [],
                finesSemanaExcluidos: Array.isArray(a.finesSemanaExcluidos)
                  ? a.finesSemanaExcluidos
                  : [],
                motivo: a.motivo || '',
                estado: a.estado,
                fechaSolicitud: a.fechaSolicitud,
                fechaResolucion: a.fechaResolucion,
                documentoJustificativoEntregado: Boolean(a.documentoJustificativoEntregado),
              };
            }

            // Terceros de U.S.: solo se exponen ausencias activas/pendientes que computan cupo diario
            // (se omiten solicitudes rechazadas o canceladas de terceros) y con proyección mínima
            // (sin motivo, sin nombre histórico, sin metadatos administrativos ni observaciones)
            const estadoNorm = String(a.estado || '').toUpperCase();
            if (
              estadoNorm !== 'APROBADA' &&
              estadoNorm !== 'PENDIENTE_ADMIN' &&
              estadoNorm !== 'PENDIENTE'
            ) {
              return null;
            }
            return {
              id: a.id,
              personaId: pid,
              personaNombre: visibleLabel,
              tipoAusencia: a.tipoAusencia,
              fechaInicio: a.fechaInicio,
              fechaFin: a.fechaFin,
              fechasAfectadas: Array.isArray(a.fechasAfectadas) ? a.fechasAfectadas : [],
              estado: a.estado,
              fechaSolicitud: a.fechaSolicitud,
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);

        return res.status(200).json({
          success: true,
          proyeccionMinima: !isAdminReq,
          total: solicitudes.length,
          solicitudes,
        });
      } catch (err: any) {
        console.error('[Ausencias US Resumen Operativo] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo cargar el resumen operativo de ausencias U.S.',
        });
      }
    }
  );

  app.get('/api/perfil', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const account = await store.getAccountByUid(req.authUser!.uid);
    if (!account || !account.activo) {
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada o inactiva.' });
    }
    const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
    const persona = account.personaId
      ? await store.getPersonaById(account.personaId).catch(() => null)
      : null;
    const ultimaDecisionAlias = await store.getLatestAliasDecision(account.uid);
    const propuestasPropias = await store.listAliasProposals({ uid: account.uid });
    const propuestaPendiente =
      propuestasPropias.find((p) => p.estado === 'PENDIENTE_REVISION') || null;
    const ultimaPropuesta = propuestasPropias[0] || null;
    const aliasActual = resolveApprovedAlias(account, persona);
    const aliasVisible = aliasActual || getNeutralTemporaryAlias(tipoServicio);

    return res.status(200).json({
      success: true,
      perfil: {
        uid: account.uid,
        personaId: account.personaId ?? null,
        rol: account.rol,
        tipoServicio,
        empleo: persona?.empleo ?? null,
        aliasActual,
        aliasVisible,
        tieneAlias: Boolean(aliasActual),
        aliasActualizadoEn: account.aliasActualizadoEn || persona?.aliasActualizadoEn || null,
        camposEditables: ['alias'],
        propuestaPendiente,
        ultimaPropuesta,
        ultimaDecisionAlias,
      },
    });
  });

  /**
   * Auxiliar interno de creación de propuesta de alias sujeta a validación de política
   * y revisión administrativa obligatoria. NUNCA modifica el alias aprobado vigente.
   */
  const submitAliasProposalForUser = async (
    req: AuthenticatedRequest,
    account: StoredAccountRecord,
    persona: Persona | null,
    rawAlias: unknown,
    origen: AliasDecisionOrigin
  ): Promise<
    | { ok: false; status: number; code: string; error: string }
    | {
        ok: true;
        proposal: AliasProposalRecord;
        decision: AliasDecisionRecord;
        aliasAnterior: string | null;
        aliasVisible: string;
      }
  > => {
    const customPolicy = await store.getCustomAliasPolicy();
    const policyCheck = validateAliasAgainstPolicy(rawAlias, customPolicy);
    if (!policyCheck.allowed) {
      recordSecurityAudit(
        req,
        {
          event: 'ALIAS_PROPUESTA_RECHAZADA_POLITICA',
          actorUid: account.uid,
          actorRol: account.rol,
          outcome: 'DENIED',
          detail: `Propuesta rechazada por política (${policyCheck.internalCategory || 'POLITICA'}, v=${policyCheck.policyVersion}) desde ${origen}.`,
        },
        persistAudit
      );
      return {
        ok: false,
        status: 400,
        code: 'ALIAS_POLICY_VIOLATION',
        error: policyCheck.userMessage || ALIAS_POLICY_NEUTRAL_REJECTION_MESSAGE,
      };
    }

    const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
    const aliasAnterior = resolveApprovedAlias(account, persona);
    const aliasVisible = aliasAnterior || getNeutralTemporaryAlias(tipoServicio);
    const nowIso = new Date().toISOString();
    const proposalId = `prop-alias-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    const proposal: AliasProposalRecord = {
      id: proposalId,
      uid: account.uid,
      personaId: account.personaId ?? null,
      tipoServicio,
      empleo: persona?.empleo ?? null,
      aliasAnteriorAprobado: aliasAnterior,
      aliasPropuesto: policyCheck.normalizedAlias,
      estado: 'PENDIENTE_REVISION',
      origen,
      versionPolitica: policyCheck.policyVersion,
      fechaSolicitud: nowIso,
      fechaRevision: null,
      revisadoPorUid: null,
      revisadoPorNombre: null,
      motivoRechazoCategoria: null,
      motivoRechazoTextoNeutro: null,
      versionRevision: 1,
    };

    await store.createAliasProposal(proposal);

    const decision: AliasDecisionRecord = {
      id: `alias-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      uid: account.uid,
      personaId: account.personaId ?? null,
      decision: 'PROPUESTA_ENVIADA',
      aliasAnterior,
      aliasElegido: policyCheck.normalizedAlias,
      origen,
      fechaHora: nowIso,
      propuestaId: proposalId,
      versionPolitica: policyCheck.policyVersion,
      ipOrigen: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 180),
    };

    await store.saveAliasDecision(decision);

    recordSecurityAudit(
      req,
      {
        event: 'ALIAS_PROPUESTA_ENVIADA',
        actorUid: account.uid,
        actorRol: account.rol,
        outcome: 'SUCCESS',
        detail: `Propuesta ${proposalId} registrada en estado PENDIENTE_REVISION desde ${origen}. Alias visible anterior conservado.`,
      },
      persistAudit
    );

    return { ok: true, proposal, decision, aliasAnterior, aliasVisible };
  };

  /**
   * Registro independiente de decisión sobre el alias durante el consentimiento
   * o elección inicial:
   * - MANTENER: conserva el alias aprobado existente sin modificarlo y registra la decisión.
   * - MODIFICAR / ELEGIR_INICIAL: valida frente a la política y crea propuesta PENDIENTE_REVISION
   *   (conservando intacto el alias anterior aprobado hasta aprobación administrativa).
   */
  app.post(
    '/api/perfil/alias/decision',
    requireAuth,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const disallowed = findDisallowedProfileFields(body, ['decision', 'nuevoAlias', 'origen']);
        if (disallowed.length > 0) {
          recordSecurityAudit(
            req,
            {
              event: 'PERFIL_MODIFICACION_BLOQUEADA',
              outcome: 'DENIED',
              detail: `Intento bloqueado de modificar campos no autorizados en /api/perfil/alias/decision: ${disallowed.join(', ')}`,
            },
            persistAudit
          );
          return res.status(403).json({
            success: false,
            code: 'PERSONAL_FIELD_MODIFICATION_FORBIDDEN',
            error: `Solo se permite gestionar el alias libre. Campos bloqueados: ${disallowed.join(', ')}.`,
            blockedFields: disallowed,
          });
        }

        const account = await store.getAccountByUid(req.authUser!.uid);
        if (!account || !account.activo) {
          return res.status(403).json({ success: false, error: 'Cuenta inactiva o no localizada.' });
        }

        const tipoServicio: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
        const persona = account.personaId
          ? await store.getPersonaById(account.personaId).catch(() => null)
          : null;
        const aliasAnterior = resolveApprovedAlias(account, persona);

        const rawDecision = String(body.decision || '').trim().toUpperCase() as AliasDecisionType;
        if (!['MANTENER', 'MODIFICAR', 'ELEGIR_INICIAL'].includes(rawDecision)) {
          return res.status(400).json({
            success: false,
            error: 'Debes indicar una decisión válida sobre el alias: MANTENER, MODIFICAR o ELEGIR_INICIAL.',
          });
        }

        const origen: AliasDecisionOrigin =
          body.origen === 'PERFIL_USUARIO' ? 'PERFIL_USUARIO' : 'CONSENTIMIENTO_ACCESO';

        if (rawDecision === 'MANTENER') {
          if (!aliasAnterior) {
            return res.status(400).json({
              success: false,
              error: 'Todavía no dispones de un alias aprobado. Propón un alias para revisión administrativa.',
            });
          }
          const nowIso = new Date().toISOString();
          const decisionRecord: AliasDecisionRecord = {
            id: `alias-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
            uid: account.uid,
            personaId: account.personaId ?? null,
            decision: 'MANTENER',
            aliasAnterior,
            aliasElegido: aliasAnterior,
            origen,
            fechaHora: nowIso,
            ipOrigen: getClientIp(req),
            userAgent: String(req.headers['user-agent'] || '').slice(0, 180),
          };
          await store.saveAliasDecision(decisionRecord);

          recordSecurityAudit(
            req,
            {
              event: 'DECISION_ALIAS_REGISTRADA',
              actorUid: account.uid,
              actorRol: account.rol,
              outcome: 'SUCCESS',
              detail: `Decisión independiente MANTENER alias aprobado desde ${origen}. Registro ${decisionRecord.id}.`,
            },
            persistAudit
          );

          const tipoServicioAcc: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
          return res.status(201).json({
            success: true,
            estado: 'MANTENIDO',
            aliasActual: aliasAnterior,
            aliasVisible: aliasAnterior,
            propuestaPendiente: await store.getPendingAliasProposalForUser(account.uid),
            decisionAlias: decisionRecord,
            cuenta: sanitizeAccountForClient(account),
            persona: projectOwnPersonaSummary(persona, tipoServicioAcc),
          });
        }

        // MODIFICAR o ELEGIR_INICIAL -> pasa obligatoriamente por validación + cola de revisión ADMIN
        const result = await submitAliasProposalForUser(req, account, persona, body.nuevoAlias, origen);
        if (result.ok === false) {
          return res.status(result.status).json({
            success: false,
            code: result.code,
            error: result.error,
          });
        }

        const tipoServicioAcc: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
        return res.status(202).json({
          success: true,
          estado: 'PENDIENTE_REVISION',
          message: ALIAS_PENDING_REVIEW_MESSAGE,
          aliasActual: result.aliasAnterior,
          aliasVisible: result.aliasVisible,
          propuesta: result.proposal,
          propuestaPendiente: result.proposal,
          decisionAlias: result.decision,
          cuenta: sanitizeAccountForClient(account),
          persona: projectOwnPersonaSummary(persona, tipoServicioAcc),
        });
      } catch (err: any) {
        console.error('[Perfil Alias Decision] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo registrar la decisión sobre el alias.',
        });
      }
    }
  );

  const handleProposeProfileAliasOnly = async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const disallowed = findDisallowedProfileFields(body, ['alias']);
      if (disallowed.length > 0) {
        recordSecurityAudit(
          req,
          {
            event: 'PERFIL_MODIFICACION_BLOQUEADA',
            outcome: 'DENIED',
            detail: `Intento bloqueado de modificar campos no autorizados desde perfil: ${disallowed.join(', ')}`,
          },
          persistAudit
        );
        return res.status(403).json({
          success: false,
          code: 'PERSONAL_FIELD_MODIFICATION_FORBIDDEN',
          error: `Los campos personales retirados y estados de revisión no son modificables desde el perfil (${disallowed.join(', ')}). El único dato editable es proponer un alias.`,
          blockedFields: disallowed,
        });
      }

      const account = await store.getAccountByUid(req.authUser!.uid);
      if (!account || !account.activo) {
        return res.status(403).json({ success: false, error: 'Cuenta inactiva o no localizada.' });
      }

      const persona = account.personaId ? await store.getPersonaById(account.personaId) : null;
      const result = await submitAliasProposalForUser(
        req,
        account,
        persona,
        body.alias,
        'PERFIL_USUARIO'
      );

      if (result.ok === false) {
        return res.status(result.status).json({
          success: false,
          code: result.code,
          error: result.error,
        });
      }

      const tipoServicioAcc: TipoServicio = account.tipoServicio === 'US' ? 'US' : 'GUARDIA';
      return res.status(202).json({
        success: true,
        estado: 'PENDIENTE_REVISION',
        message: ALIAS_PENDING_REVIEW_MESSAGE,
        aliasActual: result.aliasAnterior,
        aliasVisible: result.aliasVisible,
        camposEditables: ['alias'],
        propuesta: result.proposal,
        propuestaPendiente: result.proposal,
        decisionAlias: result.decision,
        cuenta: sanitizeAccountForClient(account),
        persona: projectOwnPersonaSummary(persona, tipoServicioAcc),
      });
    } catch (err: any) {
      console.error('[Perfil Alias Propose] Error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'No se pudo registrar la propuesta de alias.',
      });
    }
  };

  app.post(
    '/api/perfil/alias/propuesta',
    requireAuth,
    requireDataProtection,
    rejectIfImpersonating,
    handleProposeProfileAliasOnly
  );

  app.put(
    '/api/perfil/alias',
    requireAuth,
    requireDataProtection,
    rejectIfImpersonating,
    handleProposeProfileAliasOnly
  );

  app.patch(
    '/api/perfil',
    requireAuth,
    requireDataProtection,
    rejectIfImpersonating,
    handleProposeProfileAliasOnly
  );

  app.get(
    '/api/perfil/alias/decisiones',
    requireAuth,
    requireDataProtection,
    async (req: AuthenticatedRequest, res: Response) => {
      const isUserAdmin = req.authUser?.rol === 'ADMIN';
      const scope = String(req.query.scope || '').toLowerCase();
      if (scope === 'all') {
        if (!isUserAdmin) {
          return res.status(403).json({
            success: false,
            error: 'Solo los administradores pueden consultar el registro global de decisiones de alias.',
          });
        }
        const decisiones = await store.listAliasDecisions();
        return res.status(200).json({
          success: true,
          total: decisiones.length,
          decisiones,
        });
      }

      const historial = await store.listAliasDecisions(req.authUser!.uid);
      const actual = await store.getLatestAliasDecision(req.authUser!.uid);
      const propuestas = await store.listAliasProposals({ uid: req.authUser!.uid });
      return res.status(200).json({
        success: true,
        decisionActual: actual,
        historial,
        propuestas,
      });
    }
  );

  // =========================================================================
  // 4D. PANEL ADMINISTRATIVO DE REVISIÓN, APROBACIÓN Y RECHAZO DE ALIAS
  //     (ACCESO ESTRICTAMENTE LIMITADO A ROL ADMIN)
  // =========================================================================

  app.get(
    '/api/admin/alias/propuestas',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    async (req: AuthenticatedRequest, res: Response) => {
      const estadoParam = String(req.query.estado || '').trim().toUpperCase();
      const validEstados: AliasProposalStatus[] = [
        'PENDIENTE_REVISION',
        'APROBADA',
        'RECHAZADA',
        'SUSTITUIDA',
      ];
      const filterEstado = validEstados.includes(estadoParam as AliasProposalStatus)
        ? (estadoParam as AliasProposalStatus)
        : undefined;

      const todas = await store.listAliasProposals(filterEstado ? { estado: filterEstado } : undefined);
      const pendientes = todas.filter((p) => p.estado === 'PENDIENTE_REVISION');
      const historial = todas.filter((p) => p.estado !== 'PENDIENTE_REVISION');

      return res.status(200).json({
        success: true,
        policyVersion: ALIAS_POLICY_VERSION,
        totalPendientes: pendientes.length,
        totalHistorial: historial.length,
        pendientes,
        historial,
        propuestas: todas,
        categoriasRechazo: ALIAS_REJECTION_CATEGORIES,
      });
    }
  );

  app.post(
    '/api/admin/alias/propuestas/:id/aprobar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const disallowed = findDisallowedProfileFields(body, []);
        if (disallowed.length > 0) {
          recordSecurityAudit(
            req,
            {
              event: 'ALIAS_REVISION_MANIPULACION_BLOQUEADA',
              outcome: 'DENIED',
              detail: `Campos no permitidos en aprobación de alias: ${disallowed.join(', ')}`,
            },
            persistAudit
          );
          return res.status(403).json({
            success: false,
            code: 'PROTECTED_AUDIT_FIELD',
            error: `No se permite inyectar campos manuales en la aprobación (${disallowed.join(', ')}).`,
          });
        }

        const proposalId = String(req.params.id || '').trim();
        const proposal = await store.getAliasProposalById(proposalId);
        if (!proposal) {
          return res.status(404).json({ success: false, error: 'Propuesta de alias no encontrada.' });
        }
        if (proposal.estado !== 'PENDIENTE_REVISION') {
          return res.status(409).json({
            success: false,
            error: `La propuesta ya fue procesada (estado actual: ${proposal.estado}).`,
          });
        }

        // Impedir auto-aprobación (ningún usuario, ni siquiera administrador, puede aprobar su propia propuesta)
        if (proposal.uid === req.authUser!.uid) {
          recordSecurityAudit(
            req,
            {
              event: 'ALIAS_AUTOAPROBACION_BLOQUEADA',
              actorUid: req.authUser!.uid,
              actorRol: req.authUser!.rol,
              outcome: 'DENIED',
              detail: `Intento bloqueado de auto-aprobar la propuesta ${proposalId}.`,
            },
            persistAudit
          );
          return res.status(403).json({
            success: false,
            code: 'SELF_APPROVAL_FORBIDDEN',
            error: 'No está permitido aprobar tu propia propuesta de alias.',
          });
        }

        // Re-validación frente a la política vigente antes de hacer efectivo el alias
        const customPolicy = await store.getCustomAliasPolicy();
        const recheck = validateAliasAgainstPolicy(proposal.aliasPropuesto, customPolicy);
        if (!recheck.allowed) {
          return res.status(400).json({
            success: false,
            code: 'ALIAS_POLICY_VIOLATION',
            error: recheck.userMessage || ALIAS_POLICY_NEUTRAL_REJECTION_MESSAGE,
          });
        }

        const nowIso = new Date().toISOString();
        const { cuenta: updatedCuenta, persona: updatedPersona } = await store.updateUserAliasOnly(
          proposal.uid,
          proposal.personaId ?? null,
          recheck.normalizedAlias,
          nowIso
        );

        const resolved = await store.resolveAliasProposal(proposalId, {
          estado: 'APROBADA',
          revisadoPorUid: req.authUser!.uid,
          revisadoPorNombre: req.authUser!.nombre,
          fechaRevision: nowIso,
          motivoRechazoCategoria: null,
          motivoRechazoTextoNeutro: null,
        });

        const decisionRecord: AliasDecisionRecord = {
          id: `alias-aprob-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
          uid: proposal.uid,
          personaId: proposal.personaId ?? null,
          decision: 'APROBACION_ADMIN',
          aliasAnterior: proposal.aliasAnteriorAprobado,
          aliasElegido: recheck.normalizedAlias,
          origen: 'PANEL_ADMINISTRACION',
          fechaHora: nowIso,
          propuestaId: proposalId,
          versionPolitica: recheck.policyVersion,
          revisadoPorUid: req.authUser!.uid,
          revisadoPorNombre: req.authUser!.nombre,
          ipOrigen: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 180),
        };
        await store.saveAliasDecision(decisionRecord);

        await store.createUserNotificationAdmin({
          destinatarioUid: proposal.uid,
          destinatarioPersonaId: proposal.personaId ?? null,
          tipoServicio: proposal.tipoServicio,
          titulo: 'Alias aprobado',
          mensaje: 'Tu nuevo alias ha sido aprobado por el administrador y ya está visible en la aplicación.',
          tipo: 'ALIAS_APROBADO',
          referenciaId: proposalId,
        });

        recordSecurityAudit(
          req,
          {
            event: 'ALIAS_PROPUESTA_APROBADA',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Propuesta ${proposalId} aprobada para UID ${proposal.uid} (vRevision=${resolved?.versionRevision || 2}).`,
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          message: 'Alias aprobado y aplicado correctamente.',
          propuesta: resolved,
          decision: decisionRecord,
          cuenta: updatedCuenta ? sanitizeAccountForClient(updatedCuenta) : null,
          persona: updatedPersona,
        });
      } catch (err: any) {
        console.error('[Admin Alias Approve] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo aprobar la propuesta de alias.',
        });
      }
    }
  );

  app.post(
    '/api/admin/alias/propuestas/:id/rechazar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const disallowed = findDisallowedProfileFields(body, ['motivoCategoria']);
        if (disallowed.length > 0) {
          recordSecurityAudit(
            req,
            {
              event: 'ALIAS_REVISION_MANIPULACION_BLOQUEADA',
              outcome: 'DENIED',
              detail: `Campos no permitidos en rechazo de alias: ${disallowed.join(', ')}`,
            },
            persistAudit
          );
          return res.status(403).json({
            success: false,
            code: 'PROTECTED_AUDIT_FIELD',
            error: `Solo se admite la categoría neutra de rechazo (${disallowed.join(', ')} bloqueados).`,
          });
        }

        const categoriaRaw = String(body.motivoCategoria || '').trim().toUpperCase() as AliasRejectionCategory;
        if (!Object.prototype.hasOwnProperty.call(ALIAS_REJECTION_CATEGORIES, categoriaRaw)) {
          return res.status(400).json({
            success: false,
            error: 'Debes seleccionar una categoría neutra válida para el rechazo.',
            categoriasValidas: Object.keys(ALIAS_REJECTION_CATEGORIES),
          });
        }

        const proposalId = String(req.params.id || '').trim();
        const proposal = await store.getAliasProposalById(proposalId);
        if (!proposal) {
          return res.status(404).json({ success: false, error: 'Propuesta de alias no encontrada.' });
        }
        if (proposal.estado !== 'PENDIENTE_REVISION') {
          return res.status(409).json({
            success: false,
            error: `La propuesta ya fue procesada (estado actual: ${proposal.estado}).`,
          });
        }

        // M-01: Impedir auto-resolución (ningún usuario/admin puede aprobar ni rechazar su propia propuesta)
        if (proposal.uid === req.authUser!.uid) {
          recordSecurityAudit(
            req,
            {
              event: 'ALIAS_AUTOREVISION_BLOQUEADA',
              actorUid: req.authUser!.uid,
              actorRol: req.authUser!.rol,
              outcome: 'DENIED',
              detail: `Intento bloqueado de auto-rechazar la propuesta ${proposalId}.`,
            },
            persistAudit
          );
          return res.status(403).json({
            success: false,
            code: 'SELF_REVIEW_FORBIDDEN',
            error: 'No está permitido resolver tu propia propuesta de alias.',
          });
        }

        const nowIso = new Date().toISOString();
        const motivoTextoNeutro = ALIAS_REJECTION_CATEGORIES[categoriaRaw];
        const resolved = await store.resolveAliasProposal(proposalId, {
          estado: 'RECHAZADA',
          revisadoPorUid: req.authUser!.uid,
          revisadoPorNombre: req.authUser!.nombre,
          fechaRevision: nowIso,
          motivoRechazoCategoria: categoriaRaw,
          motivoRechazoTextoNeutro: motivoTextoNeutro,
        });

        const decisionRecord: AliasDecisionRecord = {
          id: `alias-rech-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
          uid: proposal.uid,
          personaId: proposal.personaId ?? null,
          decision: 'RECHAZO_ADMIN',
          aliasAnterior: proposal.aliasAnteriorAprobado,
          aliasElegido: proposal.aliasPropuesto,
          origen: 'PANEL_ADMINISTRACION',
          fechaHora: nowIso,
          propuestaId: proposalId,
          versionPolitica: proposal.versionPolitica,
          revisadoPorUid: req.authUser!.uid,
          revisadoPorNombre: req.authUser!.nombre,
          motivoRechazoCategoria: categoriaRaw,
          ipOrigen: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 180),
        };
        await store.saveAliasDecision(decisionRecord);

        await store.createUserNotificationAdmin({
          destinatarioUid: proposal.uid,
          destinatarioPersonaId: proposal.personaId ?? null,
          tipoServicio: proposal.tipoServicio,
          titulo: 'Propuesta de alias no aprobada',
          mensaje:
            'Tu propuesta de alias no ha sido aprobada. Conservas tu alias anterior y puedes proponer otro alias desde tu perfil.',
          tipo: 'ALIAS_RECHAZADO',
          referenciaId: proposalId,
        });

        recordSecurityAudit(
          req,
          {
            event: 'ALIAS_PROPUESTA_RECHAZADA',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Propuesta ${proposalId} rechazada (${categoriaRaw}) para UID ${proposal.uid}. Alias anterior conservado.`,
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          message: 'Propuesta rechazada. El alias anterior aprobado se mantiene sin cambios.',
          propuesta: resolved,
          decision: decisionRecord,
        });
      } catch (err: any) {
        console.error('[Admin Alias Reject] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo rechazar la propuesta de alias.',
        });
      }
    }
  );

  app.get(
    '/api/admin/alias/politica',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    async (_req: AuthenticatedRequest, res: Response) => {
      const custom = await store.getCustomAliasPolicy();
      return res.status(200).json({
        success: true,
        policyVersion: custom?.version || ALIAS_POLICY_VERSION,
        extraBlockedTermsCount: custom?.extraBlockedTerms.length || 0,
        extraBlockedAcronymsCount: custom?.extraBlockedAcronyms.length || 0,
        updatedAt: custom?.updatedAt || null,
        updatedByUid: custom?.updatedByUid || null,
      });
    }
  );

  app.put(
    '/api/admin/alias/politica',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const disallowed = findDisallowedProfileFields(body, [
        'extraBlockedTerms',
        'extraBlockedAcronyms',
      ]);
      if (disallowed.length > 0) {
        return res.status(403).json({
          success: false,
          error: `Campos no permitidos en configuración de política: ${disallowed.join(', ')}`,
        });
      }

      const extraBlockedTerms = Array.isArray(body.extraBlockedTerms)
        ? body.extraBlockedTerms
            .map((t) => String(t || '').trim())
            .filter((t) => t.length >= 3 && t.length <= 40)
            .slice(0, 200)
        : [];
      const extraBlockedAcronyms = Array.isArray(body.extraBlockedAcronyms)
        ? body.extraBlockedAcronyms
            .map((t) => String(t || '').trim())
            .filter((t) => t.length >= 2 && t.length <= 12)
            .slice(0, 200)
        : [];

      const nowIso = new Date().toISOString();
      const nextConfig = {
        version: `${ALIAS_POLICY_VERSION}-custom-${Date.now()}`,
        extraBlockedTerms,
        extraBlockedAcronyms,
        updatedAt: nowIso,
        updatedByUid: req.authUser!.uid,
      };
      await store.saveCustomAliasPolicy(nextConfig);

      recordSecurityAudit(
        req,
        {
          event: 'ALIAS_POLITICA_ACTUALIZADA',
          actorUid: req.authUser!.uid,
          actorRol: req.authUser!.rol,
          outcome: 'SUCCESS',
          detail: `Política centralizada actualizada (${extraBlockedTerms.length} términos extra, ${extraBlockedAcronyms.length} siglas extra).`,
        },
        persistAudit
      );

      return res.status(200).json({
        success: true,
        policyVersion: nextConfig.version,
        extraBlockedTermsCount: extraBlockedTerms.length,
        extraBlockedAcronymsCount: extraBlockedAcronyms.length,
        updatedAt: nowIso,
      });
    }
  );

  // MFA TOTP opcional para Administradores (R-02)
  app.post(
    '/api/auth/mfa/setup',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      const account = await store.getAccountByUid(req.authUser!.uid);
      if (!account) return res.status(404).json({ success: false, error: 'Cuenta no encontrada.' });

      const secret = generateTotpSecret();
      await store.updateAccountFields(account.uid, { mfaSecret: secret, mfaEnabled: false });

      const label = encodeURIComponent(`GestorCuadrantes:${account.username || account.uid}`);
      const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=GestorCuadrantes&digits=6&period=30`;

      return res.status(200).json({
        success: true,
        secret,
        otpauthUrl,
        message: 'Escanea el código en tu app autenticadora y confirma con un código de 6 dígitos.',
      });
    }
  );

  app.post(
    '/api/auth/mfa/verify',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      const { code } = req.body || {};
      const account = await store.getAccountByUid(req.authUser!.uid);
      if (!account || !account.mfaSecret) {
        return res.status(400).json({ success: false, error: 'No hay configuración MFA pendiente.' });
      }
      if (!verifyTotpCode(account.mfaSecret, String(code || ''))) {
        return res.status(400).json({ success: false, error: 'Código TOTP inválido.' });
      }
      await store.updateAccountFields(account.uid, { mfaEnabled: true });
      recordSecurityAudit(
        req,
        {
          event: 'MFA_ACTIVADO',
          outcome: 'SUCCESS',
          detail: 'Verificación en dos pasos TOTP activada para administrador.',
        },
        persistAudit
      );
      return res.status(200).json({ success: true, mfaEnabled: true });
    }
  );

  // =========================================================================
  // 5. INVITACIONES DE ALTA DE UN SOLO USO CON EXPIRACIÓN (R-03 / R-13)
  // =========================================================================

  app.post(
    '/api/auth/invitaciones',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const { grupo = 'U.G.', personaId = null, ttlHours = 24 } = req.body || {};
        // Compatibilidad histórica con 'US_SEGURIDAD' en base de datos
        const validGrupo: Grupo =
          grupo === 'US_SEGURIDAD' || grupo === 'U.S.' ? 'US_SEGURIDAD' : 'U.G.';
        const tipoServicio: TipoServicio = validGrupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
        const boundedHours = Math.min(Math.max(Number(ttlHours) || 24, 1), 168);

        let personaNombreSugerido: string | null = null;
        if (personaId) {
          const p = await store.getPersonaById(String(personaId));
          if (!p) {
            return res.status(404).json({
              success: false,
              error: 'La ficha de personal indicada no existe.',
            });
          }
          personaNombreSugerido = p.nombre;
        }

        const { rawToken, tokenId, tokenHash } = generateInvitationTokenPair();
        const now = Date.now();
        const invite: InvitationRecord = {
          tokenId,
          tokenHash,
          grupo: validGrupo,
          tipoServicio,
          personaId: personaId ? String(personaId) : null,
          personaNombreSugerido,
          creadoPorUid: req.authUser!.uid,
          creadoPorNombre: req.authUser!.nombre,
          fechaCreacion: new Date(now).toISOString(),
          fechaExpiracion: new Date(
            now + Math.min(boundedHours * 3600 * 1000, INVITE_DEFAULT_TTL_MS * 7)
          ).toISOString(),
          usado: false,
        };

        await store.saveInvitation(invite);

        recordSecurityAudit(
          req,
          {
            event: 'GENERAR_INVITACION',
            outcome: 'SUCCESS',
            detail: `Invitación de un solo uso ${tokenId} generada para unidad ${tipoServicio === 'US' ? 'U.S.' : 'U.G.'} (expira ${invite.fechaExpiracion}).`,
          },
          persistAudit
        );

        return res.status(201).json({
          success: true,
          token: rawToken,
          tokenId,
          grupo: validGrupo,
          unidadVisible: tipoServicio === 'US' ? 'U.S.' : 'U.G.',
          fechaExpiracion: invite.fechaExpiracion,
        });
      } catch (err: any) {
        console.error('[Auth Invitaciones] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo generar la invitación.',
        });
      }
    }
  );

  app.get('/api/auth/invitaciones/validar', async (req: Request, res: Response) => {
    if (isZeroIamMode) {
      return res.status(410).json({
        valid: false,
        code: 'ZERO_IAM_ADMIN_ACTIVATION_FLOW',
        procedimientoAlternativo: 'ACTIVACION_ADMINISTRATIVA_ZERO_IAM',
        error:
          'Los enlaces antiguos de invitación han sido sustituidos por la activación directa con nombre de usuario y contraseña temporal facilitada por Administración. Accede directamente desde la pantalla de inicio de sesión.',
      });
    }

    const rawToken = String(req.query.token || '').trim();
    if (!rawToken || !rawToken.includes('.')) {
      return res.status(400).json({
        valid: false,
        error: 'Enlace de invitación ausente o con formato inválido. Solicita una invitación al Administrador.',
      });
    }

    const tokenId = rawToken.split('.')[0];
    const invite = await store.getInvitationByTokenId(tokenId);
    if (!invite) {
      return res.status(404).json({
        valid: false,
        error: 'Invitación no reconocida o revocada.',
      });
    }

    const providedHash = hashInvitationToken(rawToken);
    const hashBufA = Buffer.from(providedHash, 'utf8');
    const hashBufB = Buffer.from(invite.tokenHash, 'utf8');
    if (hashBufA.length !== hashBufB.length || !crypto.timingSafeEqual(hashBufA, hashBufB)) {
      return res.status(403).json({
        valid: false,
        error: 'Firma criptográfica de invitación inválida.',
      });
    }

    if (invite.usado) {
      return res.status(410).json({
        valid: false,
        error: 'Esta invitación de un solo uso ya ha sido utilizada.',
      });
    }

    if (Date.now() > new Date(invite.fechaExpiracion).getTime()) {
      return res.status(410).json({
        valid: false,
        error: 'Esta invitación ha caducado. Solicita un nuevo enlace al Administrador.',
      });
    }

    return res.status(200).json({
      valid: true,
      grupo: invite.grupo,
      tipoServicio: invite.tipoServicio,
      unidadVisible: invite.tipoServicio === 'US' ? 'U.S.' : 'U.G.',
      personaVinculada: Boolean(invite.personaId),
      fechaExpiracion: invite.fechaExpiracion,
    });
  });

  app.post('/api/auth/invitaciones/completar', authLoginLimiter, async (req: Request, res: Response) => {
    try {
      if (isZeroIamMode) {
        return res.status(501).json({
          success: false,
          code: 'ZERO_IAM_ADMIN_PROVISIONING_REQUIRED',
          procedimientoAlternativo: 'ACTIVACION_ADMINISTRATIVA_ZERO_IAM',
          error:
            'El alta mediante enlaces de invitación antiguos ya no se utiliza en modo Zero-IAM. Administración activa tu acceso directamente y te facilita tu usuario y una contraseña temporal de primer acceso para entrar en la pantalla de inicio de sesión.',
        });
      }

      const { token, alias, nombre, empleo, username, password } = req.body || {};
      const rawToken = String(token || '').trim();
      if (!rawToken || !rawToken.includes('.')) {
        return res.status(400).json({
          success: false,
          error: 'Se requiere un token de invitación válido emitido por Administración.',
        });
      }

      const tokenId = rawToken.split('.')[0];
      const invite = await store.getInvitationByTokenId(tokenId);
      if (!invite) {
        return res.status(404).json({ success: false, error: 'Invitación no válida.' });
      }

      const providedHash = hashInvitationToken(rawToken);
      if (
        providedHash.length !== invite.tokenHash.length ||
        !crypto.timingSafeEqual(Buffer.from(providedHash), Buffer.from(invite.tokenHash))
      ) {
        return res.status(403).json({ success: false, error: 'Token de invitación inválido.' });
      }

      if (invite.usado || Date.now() > new Date(invite.fechaExpiracion).getTime()) {
        return res.status(410).json({
          success: false,
          error: 'Esta invitación ya ha sido utilizada o ha caducado.',
        });
      }

      const rawAliasInput = typeof alias === 'string' && alias.trim() ? alias : nombre;
      const customPolicy = await store.getCustomAliasPolicy();
      const aliasPolicyCheck = validateAliasAgainstPolicy(rawAliasInput, customPolicy);
      const cleanAlias = aliasPolicyCheck.allowed ? aliasPolicyCheck.normalizedAlias : '';
      const cleanEmpleo = empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2';
      const cleanUsername = String(username || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '');

      if (!cleanAlias) {
        return res.status(400).json({
          success: false,
          code: 'ALIAS_POLICY_VIOLATION',
          error: aliasPolicyCheck.userMessage || ALIAS_POLICY_NEUTRAL_REJECTION_MESSAGE,
        });
      }
      if (!cleanUsername || cleanUsername.length < 4) {
        return res.status(400).json({
          success: false,
          error: 'El nombre de usuario debe tener al menos 4 caracteres alfanuméricos.',
        });
      }

      const policy = validateStrongPassword(String(password || ''), {
        username: cleanUsername,
        nombre: cleanAlias,
      });
      if (!policy.valid) {
        return res.status(400).json({
          success: false,
          error: `Contraseña no permitida: ${policy.errors.join(' ')}`,
          validationErrors: policy.errors,
        });
      }

      const existingUser = await store.findAccountByIdentifier(cleanUsername);
      if (existingUser) {
        return res.status(409).json({
          success: false,
          error: 'Ese nombre de usuario ya está registrado. Elige otro.',
        });
      }

      const nowIso = new Date().toISOString();
      const neutralTempLabel = getNeutralTemporaryAlias(invite.tipoServicio);
      let persona: Persona | null = null;
      let existingApprovedAlias: string | null = null;
      if (invite.personaId) {
        persona = await store.getPersonaById(invite.personaId);
        if (persona) {
          existingApprovedAlias = resolveApprovedAlias(null, persona);
        }
      }
      if (!persona) {
        const personaId = `persona-${invite.tipoServicio === 'US' ? 'us-' : ''}${crypto.randomBytes(6).toString('hex')}`;
        // Ningún alias nuevo queda aprobado hasta revisión administrativa:
        // se conserva denominación neutra temporal hasta aprobación de ADMIN.
        persona = {
          id: personaId,
          nombre: neutralTempLabel,
          alias: '',
          empleo: cleanEmpleo,
          grupo: invite.grupo,
          tipoServicio: invite.tipoServicio,
          telefono: '',
          activo: true,
          fechaCreacion: nowIso,
          fechaActualizacion: nowIso,
        };
        await store.savePersona(persona);
      }

      const newUid = `user-${persona.id}`;
      const consumed = await store.markInvitationUsed(tokenId, newUid);
      if (!consumed) {
        return res.status(410).json({
          success: false,
          error: 'Esta invitación acaba de ser utilizada. Solicita una nueva al Administrador.',
        });
      }

      const { hash, salt } = hashPasswordScrypt(String(password));
      const newAccount: StoredAccountRecord = {
        id: newUid,
        uid: newUid,
        personaId: persona.id,
        username: cleanUsername,
        alias: existingApprovedAlias || '',
        email: buildCanonicalTechnicalEmail(cleanUsername),
        nombre: existingApprovedAlias || persona.nombre || neutralTempLabel,
        rol: 'USUARIO',
        activo: true,
        tipoServicio: invite.tipoServicio,
        passwordHash: hash,
        passwordSalt: salt,
        hashAlgorithm: 'scrypt-v1',
        requiereCambioCredenciales: false,
        fechaCreacion: nowIso,
        ultimoAcceso: nowIso,
      };
      await store.saveAccount(newAccount);

      // Registrar propuesta de alias en revisión administrativa obligatoria
      const proposalId = `prop-alias-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const initialProposal: AliasProposalRecord = {
        id: proposalId,
        uid: newUid,
        personaId: persona.id,
        tipoServicio: invite.tipoServicio,
        empleo: cleanEmpleo,
        aliasAnteriorAprobado: existingApprovedAlias,
        aliasPropuesto: cleanAlias,
        estado: 'PENDIENTE_REVISION',
        origen: 'ALTA_INVITACION',
        versionPolitica: aliasPolicyCheck.policyVersion,
        fechaSolicitud: nowIso,
        fechaRevision: null,
        revisadoPorUid: null,
        revisadoPorNombre: null,
        motivoRechazoCategoria: null,
        motivoRechazoTextoNeutro: null,
        versionRevision: 1,
      };
      await store.createAliasProposal(initialProposal);

      await store.saveAliasDecision({
        id: `alias-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        uid: newUid,
        personaId: persona.id,
        decision: 'PROPUESTA_ENVIADA',
        aliasAnterior: existingApprovedAlias,
        aliasElegido: cleanAlias,
        origen: 'ALTA_INVITACION',
        fechaHora: nowIso,
        propuestaId: proposalId,
        versionPolitica: aliasPolicyCheck.policyVersion,
      });

      const { token: sessionToken, payload: sessionPayload } = signSessionToken({
        uid: newAccount.uid,
        rol: 'USUARIO',
        personaId: persona.id,
        tipoServicio: invite.tipoServicio,
        nombre: newAccount.nombre,
        username: cleanUsername,
      });

      const firebaseCustomToken = await store.createFirebaseCustomToken(newAccount.uid, {
        rol: 'USUARIO',
        personaId: persona.id,
        tipoServicio: invite.tipoServicio,
        activo: true,
        pdVersion: null,
      });

      recordSecurityAudit(
        req,
        {
          event: 'INVITACION_CONSUMIDA',
          actorUid: newAccount.uid,
          actorRol: 'USUARIO',
          outcome: 'SUCCESS',
          detail: `Alta completada con token de un solo uso ${tokenId} en unidad ${invite.tipoServicio === 'US' ? 'U.S.' : 'U.G.'}.`,
        },
        persistAudit
      );

      return res.status(201).json({
        success: true,
        sessionToken,
        expiresAt: new Date(sessionPayload.exp * 1000).toISOString(),
        firebaseCustomToken,
        proteccionDatos: buildDataProtectionStatus(null),
        aliasPendienteRevision: true,
        aliasMessage: ALIAS_PENDING_REVIEW_MESSAGE,
        propuestaPendiente: initialProposal,
        cuenta: sanitizeAccountForClient(newAccount),
        persona: projectOwnPersonaSummary(persona, invite.tipoServicio),
      });
    } catch (err: any) {
      console.error('[Auth Invitaciones Completar] Error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Error procesando el alta.',
      });
    }
  });

  // =========================================================================
  // 5B. GESTIÓN ADMINISTRATIVA ZERO-IAM DE CUENTAS HEREDADAS Y PROYECCIONES
  //     (Exclusivo ADMIN verificado + Aviso v4 + sin suplantación)
  // =========================================================================

  const setNoStoreSensitiveHeaders = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  };

  type AccountAuthGroup = 'ADMIN' | 'ROL_1' | 'ROL_2' | 'OTRO';
  type AccountPasswordAuthStatus =
    | 'ACTIVE'
    | 'LEGACY_UNVERIFIED'
    | 'PENDING'
    | 'DISABLED';

  function classifyAccountAuthLink(
    link: AuthLinkRecord,
    canonicalEmail: string,
    currentAdminContext?: { firebaseUid?: string; signInProvider?: string | null; firebaseEmail?: string | null }
  ): AuthLinkMethod {
    if (link.authMethod === 'PASSWORD_LOCAL') return 'PASSWORD_LOCAL';
    if (link.authMethod === 'GOOGLE_RECOVERY') return 'GOOGLE_RECOVERY';
    if (link.authMethod === 'EXTERNAL_EMAIL') return 'EXTERNAL_EMAIL';

    const linkEmail = String(link.technicalEmail || '').trim().toLowerCase();
    if (linkEmail && canonicalEmail && linkEmail === canonicalEmail) {
      return 'PASSWORD_LOCAL';
    }
    if (linkEmail && !linkEmail.endsWith('@grupo.local')) {
      return 'GOOGLE_RECOVERY';
    }
    if (
      currentAdminContext?.firebaseUid &&
      link.firebaseUid === currentAdminContext.firebaseUid
    ) {
      if (
        currentAdminContext.signInProvider === 'google.com' ||
        (currentAdminContext.firebaseEmail &&
          !currentAdminContext.firebaseEmail.toLowerCase().endsWith('@grupo.local'))
      ) {
        return 'GOOGLE_RECOVERY';
      }
      if (
        currentAdminContext.firebaseEmail &&
        canonicalEmail &&
        currentAdminContext.firebaseEmail.toLowerCase() === canonicalEmail
      ) {
        return 'PASSWORD_LOCAL';
      }
    }
    return 'LEGACY_UNCLASSIFIED';
  }

  function resolveAccountAuthGroup(
    account: StoredAccountRecord,
    persona: Persona | null
  ): { grupoAcceso: AccountAuthGroup; empleo: string | null } {
    if (account.rol === 'ADMIN') {
      return { grupoAcceso: 'ADMIN', empleo: null };
    }
    const empleoRaw = String(persona?.empleo || '').trim().toUpperCase();
    if (empleoRaw === 'ROL 1') {
      return { grupoAcceso: 'ROL_1', empleo: 'ROL 1' };
    }
    if (empleoRaw === 'ROL 2') {
      return { grupoAcceso: 'ROL_2', empleo: 'ROL 2' };
    }
    const uNorm = normalizeAccountUsername(account.username);
    if (uNorm.endsWith('rol1')) {
      return { grupoAcceso: 'ROL_1', empleo: 'ROL 1' };
    }
    if (uNorm.endsWith('rol2')) {
      return { grupoAcceso: 'ROL_2', empleo: 'ROL 2' };
    }
    return { grupoAcceso: 'OTRO', empleo: persona?.empleo || null };
  }

  /**
   * Calcula el estado Zero-IAM de UNA cuenta (misma semántica que /estado-auth) usando
   * exclusivamente los vínculos ya leídos para esa cuenta. Evita releer /cuentas, /personas
   * y /auth_links completos tras una operación de credenciales.
   */
  function buildSingleAccountAuthState(params: {
    account: StoredAccountRecord;
    persona: Persona | null;
    links: AuthLinkRecord[];
    adminCtx: {
      firebaseUid?: string;
      signInProvider?: string | null;
      firebaseEmail?: string | null;
    };
    currentAuthUid?: string;
    /**
     * Identidades Auth reales (Admin SDK / token propietario). Si se aportan,
     * sustituyen la inferencia por vínculos por una verificación de proveedor.
     */
    authLookup?: AuthIdentityLookupResult | null;
    /** Evidencia de la sesión actual (login que acaba de autenticarse). */
    sessionIdentity?: AuthIdentityForLoginResolution | null;
  }) {
    const { account: acc, persona, links, adminCtx, currentAuthUid } = params;
    const { grupoAcceso, empleo } = resolveAccountAuthGroup(acc, persona);
    const cleanUsername = resolveHistoricalAccountUsername(acc);
    const canonicalTechnicalEmail = buildCanonicalTechnicalEmail(cleanUsername);
    const legacyEmailFormat = hasLegacyTechnicalEmailFormat(acc);

    const passwordLinks: Array<{
      firebaseUid: string;
      technicalEmail: string | null;
      fechaVinculacion: string | null;
    }> = [];
    const googleLinks: Array<{
      firebaseUid: string;
      fechaVinculacion: string | null;
    }> = [];
    const legacyUnclassifiedLinks: Array<{
      firebaseUid: string;
      fechaVinculacion: string | null;
    }> = [];

    for (const link of links) {
      const kind = classifyAccountAuthLink(link, canonicalTechnicalEmail, adminCtx);
      if (kind === 'PASSWORD_LOCAL') {
        passwordLinks.push({
          firebaseUid: link.firebaseUid,
          technicalEmail: link.technicalEmail ?? canonicalTechnicalEmail,
          fechaVinculacion: link.fechaVinculacion ?? null,
        });
      } else if (kind === 'GOOGLE_RECOVERY' || kind === 'EXTERNAL_EMAIL') {
        googleLinks.push({
          firebaseUid: link.firebaseUid,
          fechaVinculacion: link.fechaVinculacion ?? null,
        });
      } else {
        legacyUnclassifiedLinks.push({
          firebaseUid: link.firebaseUid,
          fechaVinculacion: link.fechaVinculacion ?? null,
        });
      }
    }

    if (
      acc.uid === currentAuthUid &&
      adminCtx.signInProvider === 'google.com' &&
      googleLinks.length === 0
    ) {
      googleLinks.push({
        firebaseUid: adminCtx.firebaseUid || acc.uid,
        fechaVinculacion: null,
      });
    }
    if (
      acc.uid === currentAuthUid &&
      adminCtx.signInProvider === 'password' &&
      isInternalTechnicalEmailForAccount(adminCtx.firebaseEmail, acc) &&
      passwordLinks.length === 0
    ) {
      passwordLinks.push({
        firebaseUid: adminCtx.firebaseUid || acc.uid,
        technicalEmail: adminCtx.firebaseEmail ?? canonicalTechnicalEmail,
        fechaVinculacion: null,
      });
    }

    const loginCandidates = buildLoginCandidateEmailsForAccount(acc);
    const lookupVerified = params.authLookup?.verified === true;
    // El diagnóstico global puede traer identidades de OTRAS cuentas. Cada
    // cuenta sólo puede razonar sobre las suyas: candidatos de login, correo
    // almacenado, UID de cuenta y UIDs/correos de sus propios vínculos. Sin
    // este filtro una identidad ajena parecería «UNLINKED_AUTH_IDENTITY» para
    // todas las demás cuentas (falso conflicto y B-3 en la lectura por cuenta).
    const relevantEmails = new Set<string>([
      ...loginCandidates,
      canonicalTechnicalEmail,
      String(acc.email || '').trim().toLowerCase(),
      ...links.map((l) => String(l.technicalEmail || '').trim().toLowerCase()),
    ].filter(Boolean));
    const relevantUids = new Set<string>([
      String(acc.uid || '').trim(),
      ...links.map((l) => String(l.firebaseUid || '').trim()),
    ].filter(Boolean));
    const scopedLookupIdentities = (params.authLookup?.identities || []).filter(
      (identity) =>
        relevantEmails.has(String(identity.email || '').trim().toLowerCase()) ||
        relevantUids.has(String(identity.uid || '').trim())
    );
    const identitySources: AuthIdentityForLoginResolution[] = [];
    if (lookupVerified) {
      identitySources.push(...scopedLookupIdentities);
    }
    if (params.sessionIdentity) {
      identitySources.push(params.sessionIdentity);
    }
    const hasAuthoritativeIdentityEvidence = lookupVerified || Boolean(params.sessionIdentity);
    const accessResolution = resolveAccountAuthAccess({
      cuentaUid: acc.uid,
      loginCandidateEmails: loginCandidates,
      identities: identitySources,
      links: links as AuthLinkForAccessResolution[],
      verification: hasAuthoritativeIdentityEvidence ? 'VERIFIED' : 'UNVERIFIED',
    });

    let passwordAuthStatus: AccountPasswordAuthStatus;
    if (!acc.activo) {
      passwordAuthStatus = 'DISABLED';
    } else if (accessResolution.state === 'ACTIVATED') {
      passwordAuthStatus = 'ACTIVE';
    } else if (accessResolution.state === 'CONFLICT') {
      // Un vínculo histórico sin verificación real no demuestra contraseña.
      passwordAuthStatus = 'LEGACY_UNVERIFIED';
    } else if (accessResolution.state === 'PENDING_ACTIVATION') {
      passwordAuthStatus = 'PENDING';
    } else {
      passwordAuthStatus = 'PENDING';
    }

    return {
      cuentaUid: acc.uid,
      username: cleanUsername,
      nombre: acc.nombre,
      alias: acc.alias || persona?.alias || null,
      rol: acc.rol,
      grupoAcceso,
      empleo,
      tipoServicio: (acc.tipoServicio === 'US' ? 'US' : 'GUARDIA') as 'GUARDIA' | 'US',
      personaId: acc.personaId ?? null,
      activo: Boolean(acc.activo),
      requiereCambioCredenciales: Boolean(acc.requiereCambioCredenciales),
      emailAlmacenado: acc.email || '',
      canonicalTechnicalEmail,
      hasLegacyEmailFormat: legacyEmailFormat,
      passwordAuthStatus,
      hasGoogleRecoveryLink: googleLinks.length > 0,
      linksCount: links.length,
      passwordLinks,
      googleLinks,
      legacyUnclassifiedLinks,
      accesoSuspendido: acc.accesoSuspendido === true,
      accesoSuspensionMotivo: acc.accesoSuspensionMotivo ?? null,
      accesoSuspensionFecha: acc.accesoSuspensionFecha ?? null,
      accesoSuspensionAdminUid: acc.accesoSuspensionAdminUid ?? null,
      accesoReactivacionFecha: acc.accesoReactivacionFecha ?? null,
      /** VERIFIED sólo si se contrastó con Firebase Auth (no solo auth_links). */
      authAccessState: accessResolution.state,
      authAccessCode: accessResolution.code,
      authAccessVerified: accessResolution.verification === 'VERIFIED',
      authAccessMessage: accessResolution.message,
      authAccessCanActivateInitial: accessResolution.canActivateInitial,
      authAccessCanResetPassword: accessResolution.canResetPassword,
    };
  }

  /** Lectura puntual de la persona vinculada (1 documento) para estado fiel. */
  async function readAccountPersona(account: StoredAccountRecord): Promise<Persona | null> {
    if (!account.personaId) return null;
    return store.getPersonaById(account.personaId).catch(() => null);
  }

  /** Lectura dirigida de vínculos de una cuenta con fallback compatible. */
  async function readAccountAuthLinks(cuentaUid: string): Promise<AuthLinkRecord[]> {
    if (store.listAuthLinksByCuentaUid) {
      const targeted = await store.listAuthLinksByCuentaUid(cuentaUid);
      return targeted.filter((l) => l.cuentaUid === cuentaUid);
    }
    if (store.listAuthLinksAdmin) {
      const all = await store.listAuthLinksAdmin();
      return all.filter((l) => l.cuentaUid === cuentaUid);
    }
    return [];
  }

  // Serializa la activación de UNA misma cuenta dentro de este proceso. Evita
  // que dos peticiones concurrentes superen ambas la comprobación de identidad
  // y creen identidades duplicadas. No sustituye las garantías de Firebase
  // (EMAIL_EXISTS sigue siendo la barrera final), pero cierra la carrera local.
  const accountActivationLocks = new Map<string, Promise<void>>();
  const withAccountActivationLock = async <T>(cuentaUid: string, fn: () => Promise<T>): Promise<T> => {
    const key = String(cuentaUid || '').trim();
    const previous = accountActivationLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    accountActivationLocks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (accountActivationLocks.get(key) === tail) {
        accountActivationLocks.delete(key);
      }
    }
  };

  interface SingleAccountActivationResult {
    ok: boolean;
    httpStatus: number;
    status:
      | 'ACTIVATED'
      | 'LINKED_EXISTING'
      | 'SKIPPED_ALREADY_ACTIVE'
      | 'SKIPPED_DISABLED'
      | 'COLLISION_EMAIL_EXISTS'
      | 'COLLISION_LINK_OTHER_ACCOUNT'
      | 'ERROR';
    code?: string;
    cuentaUid: string;
    username: string;
    nombre: string;
    rol: 'ADMIN' | 'USUARIO';
    canonicalEmail: string;
    firebaseUid?: string;
    requiereCambioCredenciales?: boolean;
    preservedGoogleRecovery?: boolean;
    normalizedLegacyEmail?: boolean;
    temporaryPassword?: string;
    error?: string;
    guidance?: string;
    /** Estado Zero-IAM ya calculado de la cuenta afectada (evita releer todo el estado). */
    accountState?: Record<string, unknown>;
    /** Cuenta histórica actualizada y saneada para refresco local O(1). */
    cuenta?: ReturnType<typeof sanitizeAccountForClient>;
  }

  async function activateSingleAccountZeroIamUnlocked(params: {
    req: AuthenticatedRequest;
    cuentaUid: string;
    mode: 'GENERATE_TEMP' | 'MANUAL_TEMP' | 'ADMIN_SELF_PASSWORD' | 'LINK_EXISTING_WITH_KNOWN_PASSWORD';
    temporaryPassword?: string;
    existingPassword?: string;
    newPassword?: string;
    allLinks?: AuthLinkRecord[];
    /** Token OAuth2 de corta duración aportado por el propietario, sólo en memoria. */
    ownerOauthToken?: string;
  }): Promise<SingleAccountActivationResult> {
    const { req, cuentaUid, mode } = params;
    const actorUid = req.authUser!.uid;
    const account = await store.getAccountByUid(cuentaUid);
    if (!account) {
      return {
        ok: false,
        httpStatus: 404,
        status: 'ERROR',
        code: 'ACCOUNT_NOT_FOUND',
        cuentaUid,
        username: '',
        nombre: '',
        rol: 'USUARIO',
        canonicalEmail: '',
        error: 'La cuenta histórica indicada no existe en Firestore.',
      };
    }

    const cleanUsername = resolveHistoricalAccountUsername(account);
    const canonicalEmail = buildCanonicalTechnicalEmail(cleanUsername);
    if (!cleanUsername || !canonicalEmail || !isValidEmailAddress(canonicalEmail)) {
      return {
        ok: false,
        httpStatus: 400,
        status: 'ERROR',
        code: 'INVALID_ACCOUNT_USERNAME',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        error: 'La cuenta no dispone de un nombre de usuario válido para construir su identificador técnico.',
      };
    }

    if (!account.activo) {
      return {
        ok: false,
        httpStatus: 409,
        status: 'SKIPPED_DISABLED',
        code: 'ACCOUNT_DISABLED',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        error: 'La cuenta está desactivada. Reactívala conscientemente antes de activar sus credenciales.',
      };
    }

    if (mode === 'ADMIN_SELF_PASSWORD' && (account.uid !== actorUid || account.rol !== 'ADMIN')) {
      return {
        ok: false,
        httpStatus: 403,
        status: 'ERROR',
        code: 'ADMIN_SELF_ONLY',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        error: 'El modo de contraseña definitiva propia solo está permitido sobre tu propia cuenta de Administrador.',
      };
    }

    let accountLinks: AuthLinkRecord[];
    if (params.allLinks) {
      accountLinks = params.allLinks.filter((l) => l.cuentaUid === account.uid);
    } else {
      try {
        // FAIL-CLOSED: si no se pueden verificar los vínculos, NO se activa. Un error
        // de lectura jamás puede interpretarse como «cuenta sin acceso previo».
        accountLinks = await readAccountAuthLinks(account.uid);
      } catch {
        return {
          ok: false,
          httpStatus: 503,
          status: 'ERROR',
          code: 'AUTH_STATE_UNAVAILABLE',
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          error:
            'No se pudo verificar el estado de los vínculos en este momento. Activación detenida sin modificar nada.',
        };
      }
    }
    const adminCtx = {
      firebaseUid: req.authUser?.firebaseUid,
      signInProvider: req.authUser?.signInProvider,
      firebaseEmail: req.authUser?.firebaseEmail,
    };

    let hasPasswordLocalLink = false;
    let hasGoogleRecoveryLink = false;
    for (const l of accountLinks) {
      const kind = classifyAccountAuthLink(l, canonicalEmail, adminCtx);
      if (kind === 'PASSWORD_LOCAL') hasPasswordLocalLink = true;
      if (kind === 'GOOGLE_RECOVERY' || kind === 'EXTERNAL_EMAIL') hasGoogleRecoveryLink = true;
    }

    // Resolución compartida: no se afirma contraseña por la sola existencia de
    // un vínculo. Se contrasta con Firebase Auth mediante Admin SDK o con el
    // token OAuth2 propietario aportado para esta operación (nunca persistido).
    const activationLookupResult = await lookupIdentitiesForActivation({
      ownerOauthToken: params.ownerOauthToken,
      account,
      canonicalEmail,
      links: accountLinks,
      // La vinculación con contraseña conocida demuestra la identidad por
      // autenticación y no crea ninguna; el resto de modos exige verificación
      // real previa antes de cualquier alta.
      requireVerified: mode !== 'LINK_EXISTING_WITH_KNOWN_PASSWORD',
    });
    if (!('lookup' in activationLookupResult)) {
      return {
        ok: false,
        httpStatus: activationLookupResult.httpStatus,
        status: 'ERROR',
        code: activationLookupResult.code,
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        error: activationLookupResult.error,
      };
    }
    const activationLookup = activationLookupResult.lookup;
    const activationAccess = resolveAccountAuthAccess({
      cuentaUid: account.uid,
      loginCandidateEmails: buildLoginCandidateEmailsForAccount(account),
      identities: activationLookup.verified ? activationLookup.identities : [],
      links: accountLinks as AuthLinkForAccessResolution[],
      verification: activationLookup.verified ? 'VERIFIED' : 'UNVERIFIED',
    });

    if (activationAccess.state === 'ACTIVATED') {
      return {
        ok: false,
        httpStatus: 409,
        status: 'SKIPPED_ALREADY_ACTIVE',
        code: 'ALREADY_ACTIVATED_PASSWORD',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        preservedGoogleRecovery: hasGoogleRecoveryLink,
        error:
          activationAccess.verification === 'VERIFIED'
            ? 'Esta cuenta ya tiene una identidad con contraseña verificada y utilizable por el login. Usa «Restablecer contraseña» si el usuario olvidó sus credenciales.'
            : 'Esta cuenta ya consta como activada por el flujo de acceso. Verifica su estado real antes de actuar.',
      };
    }
    if (
      activationAccess.state === 'CONFLICT' &&
      mode !== 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
    ) {
      // Ningún modo que CREA una identidad (incluida la activación propia de
      // administración) puede continuar con un conflicto verificado: identidad
      // ajena/sin vínculo, vínculo obsoleto, canónico ocupado, etc.
      // La identidad que usaría el login pertenece a otra cuenta: crear la
      // identidad canónica colisionaría (EMAIL_EXISTS) y no es activable.
      const collisionWithForeignIdentity =
        activationAccess.code === 'IDENTITY_ACCOUNT_MISMATCH' &&
        Boolean(activationAccess.passwordIdentity);
      return {
        ok: false,
        httpStatus: 409,
        status: collisionWithForeignIdentity ? 'COLLISION_EMAIL_EXISTS' : 'ERROR',
        code: collisionWithForeignIdentity
          ? 'EMAIL_EXISTS'
          : activationAccess.code === 'AUTH_LINK_UNVERIFIED' ||
              activationAccess.code === 'AUTH_IDENTITY_UNVERIFIED'
            ? 'AUTH_STATE_UNVERIFIED'
            : activationAccess.code,
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        preservedGoogleRecovery: hasGoogleRecoveryLink,
        error: collisionWithForeignIdentity
          ? `Ya existe un registro previo en Firebase Authentication para ${activationAccess.matchedCandidate || canonicalEmail}. No se ha borrado ni sobrescrito nada.`
          : activationAccess.message,
      };
    }
    if (
      hasPasswordLocalLink &&
      activationAccess.verification === 'UNVERIFIED' &&
      mode !== 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
    ) {
      // Defensa conservadora adicional: nunca activar sobre un vínculo de
      // contraseña que no se haya podido contrastar con Firebase Auth.
      return {
        ok: false,
        httpStatus: 409,
        // Se omite la activación por protección (no se crea ni se modifica nada).
        // El código y el mensaje dejan claro que el vínculo NO acredita por sí
        // solo una contraseña verificada.
        status: 'SKIPPED_ALREADY_ACTIVE',
        code: 'AUTH_STATE_UNVERIFIED',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        preservedGoogleRecovery: hasGoogleRecoveryLink,
        error:
          'El acceso por contraseña consta solo en un vínculo histórico no verificado. No se activa ni se restablece hasta comprobar la identidad real; no se ha modificado nada.',
      };
    }

    if (!store.linkLegacyAccountToFirebaseAuth) {
      return {
        ok: false,
        httpStatus: 501,
        status: 'ERROR',
        code: 'AUTH_LINKS_UNSUPPORTED',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        error: 'El almacén actual no implementa vinculación /auth_links.',
      };
    }

    const hadLegacyEmail = hasLegacyTechnicalEmailFormat(account);

    // MODO RESOLUCIÓN SEGURA DE COLISIÓN (EMAIL_EXISTS) CON CONTRASEÑA ANTERIOR CONOCIDA
    if (mode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD') {
      const existingPwd = String(params.existingPassword || '');
      const desiredNewPwd = String(params.newPassword || '');
      if (!existingPwd) {
        return {
          ok: false,
          httpStatus: 400,
          status: 'ERROR',
          code: 'EXISTING_PASSWORD_REQUIRED',
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          error: 'Debes introducir la contraseña actual existente para verificar y vincular esta identidad.',
        };
      }
      if (desiredNewPwd) {
        const policy = validateStrongPassword(desiredNewPwd, {
          username: cleanUsername,
          nombre: account.nombre,
        });
        if (!policy.valid) {
          return {
            ok: false,
            httpStatus: 400,
            status: 'ERROR',
            code: 'WEAK_PASSWORD',
            cuentaUid: account.uid,
            username: cleanUsername,
            nombre: account.nombre,
            rol: account.rol,
            canonicalEmail,
            error: `La nueva contraseña no cumple la política: ${policy.errors.join(' ')}`,
          };
        }
      }

      let signedIn;
      try {
        signedIn = await signInWithEmailPasswordRest(canonicalEmail, existingPwd, {
          fetchImpl: options.authRestFetchImpl,
        });
      } catch (err: any) {
        return {
          ok: false,
          httpStatus: 401,
          status: 'ERROR',
          code: 'EXISTING_PASSWORD_INVALID',
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          error:
            err instanceof FirebaseAuthRestError
              ? err.message
              : 'La contraseña existente no coincide con el registro de Firebase Authentication.',
        };
      }

      // Verificar conflicto de vínculo antes de escribir ni actualizar contraseña
      const existingLink = store.getAuthLinkByFirebaseUid
        ? await store.getAuthLinkByFirebaseUid(signedIn.localId).catch(() => null)
        : accountLinks.find((l) => l.firebaseUid === signedIn.localId) || null;
      if (existingLink && existingLink.cuentaUid && existingLink.cuentaUid !== account.uid) {
        return {
          ok: false,
          httpStatus: 409,
          status: 'COLLISION_LINK_OTHER_ACCOUNT',
          code: 'LINK_CONFLICT_OTHER_ACCOUNT',
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          error: `Colisión detectada: esa identidad de autenticación ya está vinculada a otra cuenta (${existingLink.cuentaUid}). Operación detenida sin modificar ningún vínculo.`,
        };
      }

      if (desiredNewPwd && desiredNewPwd !== existingPwd) {
        await updatePasswordWithIdTokenRest(signedIn.idToken, desiredNewPwd, {
          fetchImpl: options.authRestFetchImpl,
        });
        // Verificación real de persistencia en Firebase Auth
        await signInWithEmailPasswordRest(canonicalEmail, desiredNewPwd, {
          fetchImpl: options.authRestFetchImpl,
        });
      }

      let linkedFechaVinculacion: string | null = null;
      try {
        const linked = await store.linkLegacyAccountToFirebaseAuth({
          firebaseUid: signedIn.localId,
          cuentaUid: account.uid,
          linkedByAdminUid: actorUid,
          authMethod: 'PASSWORD_LOCAL',
          technicalEmail: canonicalEmail,
        });
        linkedFechaVinculacion = linked?.fechaVinculacion ?? null;
      } catch (err: any) {
        if (err instanceof AuthLinkConflictError) {
          return {
            ok: false,
            httpStatus: 409,
            status: 'COLLISION_LINK_OTHER_ACCOUNT',
            code: 'LINK_CONFLICT_OTHER_ACCOUNT',
            cuentaUid: account.uid,
            username: cleanUsername,
            nombre: account.nombre,
            rol: account.rol,
            canonicalEmail,
            error: err.message,
          };
        }
        throw err;
      }

      const requireChangeAfter = account.uid === actorUid && Boolean(desiredNewPwd)
        ? false
        : account.uid === actorUid
          ? false
          : true;

      await store.updateAccountFields(account.uid, {
        email: canonicalEmail,
        requiereCambioCredenciales: requireChangeAfter,
      });

      const linkedAccount = {
        ...account,
        email: canonicalEmail,
        requiereCambioCredenciales: requireChangeAfter,
      };
      const accountState = buildSingleAccountAuthState({
        account: linkedAccount,
        persona: await readAccountPersona(linkedAccount),
        links: [
          ...accountLinks.filter((l) => l.firebaseUid !== signedIn.localId),
          {
            firebaseUid: signedIn.localId,
            cuentaUid: account.uid,
            personaId: account.personaId ?? null,
            authMethod: 'PASSWORD_LOCAL',
            technicalEmail: canonicalEmail,
            fechaVinculacion: linkedFechaVinculacion ?? new Date().toISOString(),
          },
        ],
        adminCtx,
        currentAuthUid: actorUid,
        authLookup: {
          ok: true,
          verified: true,
          source: 'admin-sdk',
          identities: [
            {
              uid: signedIn.localId,
              email: canonicalEmail,
              disabled: false,
              providerIds: ['password'],
              hasPassword: true,
            },
          ],
          hasProviderData: true,
        },
      });

      recordSecurityAudit(
        req,
        {
          event: 'VINCULAR_IDENTIDAD_PASSWORD_EXISTENTE',
          actorUid,
          actorRol: req.authUser!.rol,
          outcome: 'SUCCESS',
          detail: `Identidad técnica canónica verificada y vinculada para cuenta histórica ${account.uid} (rol=${account.rol}, googlePreservado=${hasGoogleRecoveryLink}).`,
        },
        persistAudit
      );

      return {
        ok: true,
        httpStatus: 200,
        status: 'LINKED_EXISTING',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        firebaseUid: signedIn.localId,
        requiereCambioCredenciales: requireChangeAfter,
        preservedGoogleRecovery: hasGoogleRecoveryLink,
        normalizedLegacyEmail: hadLegacyEmail,
        accountState,
        cuenta: sanitizeAccountForClient(linkedAccount),
      };
    }

    // MODOS DE CREACIÓN DE IDENTIDAD TÉCNICA CANÓNICA (GENERATE_TEMP | MANUAL_TEMP | ADMIN_SELF_PASSWORD)
    let passwordToProvision = '';
    let isGeneratedTemp = false;

    if (mode === 'ADMIN_SELF_PASSWORD') {
      passwordToProvision = String(params.newPassword || '');
    } else if (mode === 'MANUAL_TEMP') {
      passwordToProvision = String(params.temporaryPassword || '');
    } else {
      passwordToProvision = generateHighEntropyTemporaryPassword(16);
      isGeneratedTemp = true;
    }

    const policy = validateStrongPassword(passwordToProvision, {
      username: cleanUsername,
      nombre: account.nombre,
    });
    if (!policy.valid) {
      return {
        ok: false,
        httpStatus: 400,
        status: 'ERROR',
        code: 'WEAK_PASSWORD',
        cuentaUid: account.uid,
        username: cleanUsername,
        nombre: account.nombre,
        rol: account.rol,
        canonicalEmail,
        error: `Contraseña insuficiente: ${policy.errors.join(' ')}`,
      };
    }

    let createdAuth;
    try {
      createdAuth = await signUpWithEmailPasswordRest(canonicalEmail, passwordToProvision, {
        fetchImpl: options.authRestFetchImpl,
      });
    } catch (err: any) {
      if (err instanceof FirebaseAuthRestError && err.code === 'EMAIL_EXISTS') {
        recordSecurityAudit(
          req,
          {
            event: 'ACTIVACION_COLISION_EMAIL_EXISTS',
            actorUid,
            actorRol: req.authUser!.rol,
            outcome: 'DENIED',
            detail: `Colisión EMAIL_EXISTS al activar cuenta histórica ${account.uid}. No se borró ni sobrescribió ningún registro.`,
          },
          persistAudit
        );
        return {
          ok: false,
          httpStatus: 409,
          status: 'COLLISION_EMAIL_EXISTS',
          code: 'EMAIL_EXISTS',
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          preservedGoogleRecovery: hasGoogleRecoveryLink,
          error: `Ya existe un registro previo en Firebase Authentication para este usuario (${canonicalEmail}). No se ha borrado ni sobrescrito nada automáticamente.`,
          guidance:
            'Opciones seguras: (1) Si conoces la contraseña anterior de esa identidad, usa «Vincular con contraseña existente» para asociarla y actualizarla sin salir de la app; (2) Si la contraseña anterior se desconoce, elimina exclusivamente la entrada ' +
            canonicalEmail +
            ' en Firebase Console → Authentication → Users (sin tocar Firestore ni el vínculo Google) y vuelve a pulsar «Activar acceso».',
        };
      }
      throw err;
    }

    // Verificación real inmediata en Firebase Auth para ADMIN_SELF_PASSWORD (cero falsos positivos)
    if (mode === 'ADMIN_SELF_PASSWORD') {
      await signInWithEmailPasswordRest(canonicalEmail, passwordToProvision, {
        fetchImpl: options.authRestFetchImpl,
      });
    }

    let linkedFechaVinculacion: string | null = null;
    try {
      const linked = await store.linkLegacyAccountToFirebaseAuth({
        firebaseUid: createdAuth.localId,
        cuentaUid: account.uid,
        linkedByAdminUid: actorUid,
        authMethod: 'PASSWORD_LOCAL',
        technicalEmail: canonicalEmail,
      });
      linkedFechaVinculacion = linked?.fechaVinculacion ?? null;
    } catch (err: any) {
      if (err instanceof AuthLinkConflictError) {
        return {
          ok: false,
          httpStatus: 409,
          status: 'COLLISION_LINK_OTHER_ACCOUNT',
          code: 'LINK_CONFLICT_OTHER_ACCOUNT',
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          error: err.message,
        };
      }
      throw err;
    }

    const requiereCambio = mode !== 'ADMIN_SELF_PASSWORD';
    const fieldsToUpdate: Partial<StoredAccountRecord> = {
      email: canonicalEmail,
      requiereCambioCredenciales: requiereCambio,
    };
    // Si activamos la cuenta de un tercero (no la propia sesión en curso del admin),
    // invalidamos tokens previos anteriores a esta activación preservando compatibilidad ms/s.
    if (account.uid !== actorUid) {
      fieldsToUpdate.tokenValidAfter = computeNextTokenValidAfterValue(
        account.tokenValidAfter,
        Math.floor(Date.now() / 1000)
      );
    }

    await store.updateAccountFields(account.uid, fieldsToUpdate, {
      deleteLegacyPlaintextPassword: true,
    });

    const activatedAccount = { ...account, ...fieldsToUpdate };
    const accountState = buildSingleAccountAuthState({
      account: activatedAccount,
      persona: await readAccountPersona(activatedAccount),
      links: [
        ...accountLinks.filter((l) => l.firebaseUid !== createdAuth.localId),
        {
          firebaseUid: createdAuth.localId,
          cuentaUid: account.uid,
          personaId: account.personaId ?? null,
          authMethod: 'PASSWORD_LOCAL',
          technicalEmail: canonicalEmail,
          fechaVinculacion: linkedFechaVinculacion ?? new Date().toISOString(),
        },
      ],
      adminCtx,
      currentAuthUid: actorUid,
      authLookup: {
        ok: true,
        verified: true,
        source: 'admin-sdk',
        identities: [
          {
            uid: createdAuth.localId,
            email: canonicalEmail,
            disabled: false,
            providerIds: ['password'],
            hasPassword: true,
          },
        ],
        hasProviderData: true,
      },
    });

    recordSecurityAudit(
      req,
      {
        event: 'ACTIVAR_ACCESO_PASSWORD_ZERO_IAM',
        actorUid,
        actorRol: req.authUser!.rol,
        outcome: 'SUCCESS',
        detail: `Acceso usuario+contraseña activado para cuenta histórica ${account.uid} (rol=${account.rol}, personaId=${account.personaId || 'null'}, modo=${mode}, cambioObligatorio=${requiereCambio}, googlePreservado=${hasGoogleRecoveryLink}).`,
      },
      persistAudit
    );

    return {
      ok: true,
      httpStatus: 200,
      status: 'ACTIVATED',
      cuentaUid: account.uid,
      username: cleanUsername,
      nombre: account.nombre,
      rol: account.rol,
      canonicalEmail,
      firebaseUid: createdAuth.localId,
      requiereCambioCredenciales: requiereCambio,
      preservedGoogleRecovery: hasGoogleRecoveryLink,
      normalizedLegacyEmail: hadLegacyEmail,
      accountState,
      cuenta: sanitizeAccountForClient(activatedAccount),
      ...(mode === 'GENERATE_TEMP' || mode === 'MANUAL_TEMP'
        ? { temporaryPassword: passwordToProvision }
        : {}),
    };
  }

  const activateSingleAccountZeroIam = (
    params: Parameters<typeof activateSingleAccountZeroIamUnlocked>[0]
  ): Promise<SingleAccountActivationResult> =>
    withAccountActivationLock(params.cuentaUid, () =>
      activateSingleAccountZeroIamUnlocked(params)
    );

  /**
   * Estado real de acceso Zero-IAM de UNA cuenta. Se usa tras mutaciones para
   * evitar releer `/cuentas`, `/personas` y `/auth_links` completos.
   */
  app.get(
    '/api/admin/cuentas/estado-auth/:cuentaUid',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        setNoStoreSensitiveHeaders(res);
        const cuentaUid = String(req.params.cuentaUid || '').trim();
        if (!cuentaUid) {
          return res.status(400).json({ success: false, error: 'Cuenta no válida.' });
        }
        const account = await store.getAccountByUid(cuentaUid);
        if (!account) {
          return res.status(404).json({ success: false, error: 'Cuenta no encontrada.' });
        }
        const [persona, links] = await Promise.all([
          readAccountPersona(account),
          readAccountAuthLinks(account.uid),
        ]);
        const authLookup = await lookupIdentitiesForAccounts([account]);
        const accountState = buildSingleAccountAuthState({
          account,
          persona,
          links,
          adminCtx: {
            firebaseUid: req.authUser?.firebaseUid,
            signInProvider: req.authUser?.signInProvider,
            firebaseEmail: req.authUser?.firebaseEmail,
          },
          currentAuthUid: req.authUser?.uid,
          authLookup,
          sessionIdentity: currentSessionIdentityForAccount(req, account),
        });
        return res.status(200).json({
          success: true,
          currentAdminSession: {
            cuentaUid: req.authUser!.uid,
            signInProvider: req.authUser?.signInProvider ?? null,
            isGoogleRecoverySession: isExternalOrGoogleAuthSession({
              firebaseEmail: req.authUser?.firebaseEmail ?? null,
              signInProvider: req.authUser?.signInProvider ?? null,
            }),
          },
          cuenta: accountState,
        });
      } catch (err: any) {
        console.error('[Admin Estado Auth Cuenta] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo consultar el estado de acceso de la cuenta.',
        });
      }
    }
  );

  /**
   * Estado real de acceso Zero-IAM de todas las cuentas históricas (ADMIN, Rol 1, Rol 2),
   * cruzando `/cuentas`, `/personas` y `/auth_links` sin exponer secretos ni contraseñas.
   */
  app.get(
    '/api/admin/cuentas/estado-auth',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        setNoStoreSensitiveHeaders(res);
        if (!store.listAccountsAdmin || !store.listAuthLinksAdmin) {
          return res.status(501).json({
            success: false,
            error: 'El almacén actual no soporta consulta administrativa de estado de acceso.',
          });
        }

        const [accounts, authLinks, personas] = await Promise.all([
          store.listAccountsAdmin(),
          store.listAuthLinksAdmin().catch(() => [] as AuthLinkRecord[]),
          store.listPersonasByUnit().catch(() => [] as Persona[]),
        ]);

        const personaById = new Map<string, Persona>();
        personas.forEach((p) => personaById.set(p.id, p));

        const linksByCuentaUid = new Map<string, AuthLinkRecord[]>();
        for (const link of authLinks) {
          if (!link.cuentaUid) continue;
          const bucket = linksByCuentaUid.get(link.cuentaUid) || [];
          bucket.push(link);
          linksByCuentaUid.set(link.cuentaUid, bucket);
        }

        const adminCtx = {
          firebaseUid: req.authUser?.firebaseUid,
          signInProvider: req.authUser?.signInProvider,
          firebaseEmail: req.authUser?.firebaseEmail,
        };

        const resumen = {
          TOTAL: { total: 0, activasPassword: 0, pendientes: 0, sinClasificar: 0, deshabilitadas: 0, conGoogle: 0, conFormatoAntiguo: 0 },
          ADMIN: { total: 0, activasPassword: 0, pendientes: 0, sinClasificar: 0, deshabilitadas: 0, conGoogle: 0, conFormatoAntiguo: 0 },
          ROL_1: { total: 0, activasPassword: 0, pendientes: 0, sinClasificar: 0, deshabilitadas: 0, conGoogle: 0, conFormatoAntiguo: 0 },
          ROL_2: { total: 0, activasPassword: 0, pendientes: 0, sinClasificar: 0, deshabilitadas: 0, conGoogle: 0, conFormatoAntiguo: 0 },
          OTRO: { total: 0, activasPassword: 0, pendientes: 0, sinClasificar: 0, deshabilitadas: 0, conGoogle: 0, conFormatoAntiguo: 0 },
        };

        // Lectura puntual de identidades reales si hay Admin SDK. Sin ella, el
        // estado es explícitamente UNVERIFIED: un auth_link no acredita contraseña.
        const authLookup = await lookupIdentitiesForAccounts(accounts);
        const cuentasEstado = accounts.map((acc) => {
          const persona = acc.personaId ? personaById.get(acc.personaId) || null : null;
          const accountLinks = linksByCuentaUid.get(acc.uid) || [];
          const accountState = buildSingleAccountAuthState({
            account: acc,
            persona,
            links: accountLinks,
            adminCtx,
            currentAuthUid: req.authUser?.uid,
            authLookup,
            sessionIdentity: currentSessionIdentityForAccount(req, acc),
          });

          const buckets = [resumen.TOTAL, resumen[accountState.grupoAcceso]];
          for (const b of buckets) {
            b.total += 1;
            if (accountState.passwordAuthStatus === 'ACTIVE') b.activasPassword += 1;
            else if (accountState.passwordAuthStatus === 'PENDING') b.pendientes += 1;
            else if (accountState.passwordAuthStatus === 'LEGACY_UNVERIFIED') b.sinClasificar += 1;
            else if (accountState.passwordAuthStatus === 'DISABLED') b.deshabilitadas += 1;
            if (accountState.hasGoogleRecoveryLink) b.conGoogle += 1;
            if (accountState.hasLegacyEmailFormat) b.conFormatoAntiguo += 1;
          }

          return accountState;
        });

        return res.status(200).json({
          success: true,
          currentAdminSession: {
            cuentaUid: req.authUser!.uid,
            signInProvider: req.authUser?.signInProvider ?? null,
            isGoogleRecoverySession: isExternalOrGoogleAuthSession({
              firebaseEmail: req.authUser?.firebaseEmail ?? null,
              signInProvider: req.authUser?.signInProvider ?? null,
            }),
          },
          resumen,
          cuentas: cuentasEstado,
        });
      } catch (err: any) {
        console.error('[Admin Estado Auth] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo consultar el estado real de acceso de las cuentas.',
        });
      }
    }
  );

  /**
   * Diagnóstico puntual del estado real de Firebase Auth.
   *
   * AUTORIZACIÓN:
   *   1) sesión administrativa válida + ADMIN explícitamente incluido en
   *      AUTH_DIAGNOSTIC_ADMIN_UIDS (fail-closed si no está configurada);
   *   2) token OAuth2 de corta duración cuyo principal tenga el permiso IAM
   *      efectivo `firebaseauth.users.get` sobre el proyecto Firebase que
   *      configura el servidor. El servidor NO verifica criptográficamente
   *      ese access token ni una propiedad nominal: delega en Google el
   *      control de permiso al ejecutar accounts:lookup.
   *
   * SÓLO LECTURA de negocio y Auth: no crea/modifica/elimina cuentas, no
   * cambia contraseñas/proveedores/UID/vínculos ni estados de activación.
   * SÍ puede persistir un único registro mínimo de auditoría en auditLogs.
   * El token nunca se devuelve, audita, persiste ni registra; no se devuelven
   * hashes ni datos personales innecesarios.
   */
  app.post(
    '/api/admin/cuentas/estado-auth/diagnostico',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    requireDiagnosticAdmin,
    adminCredentialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      const body = (req.body || {}) as Record<string, unknown>;
      const ownerOauthToken = validateOwnerOauthToken(body.ownerOauthToken);
      if (!ownerOauthToken) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_OWNER_TOKEN',
          error:
            'Indica un token OAuth2 de corta duración del propietario (scope identitytoolkit). Se usa solo en memoria para esta consulta.',
        });
      }
      const cuentaUidsRaw = Array.isArray(body.cuentaUids)
        ? body.cuentaUids
        : body.cuentaUid
          ? [body.cuentaUid]
          : [];
      const cuentaUids = Array.from(
        new Set(
          cuentaUidsRaw
            .map((v) => String(v || '').trim())
            .filter((v) => /^[A-Za-z0-9._-]{1,128}$/.test(v))
        )
      ).slice(0, 25);
      if (cuentaUids.length === 0) {
        return res.status(400).json({
          success: false,
          code: 'CUENTA_UID_REQUIRED',
          error: 'Indica cuentaUid o cuentaUids (máximo 25) para el diagnóstico.',
        });
      }
      try {
        const accounts = [];
        for (const uid of cuentaUids) {
          const account = await store.getAccountByUid(uid);
          if (account) accounts.push(account);
        }
        if (accounts.length === 0) {
          return res.status(404).json({
            success: false,
            code: 'ACCOUNT_NOT_FOUND',
            error: 'No se encontró ninguna de las cuentas indicadas.',
          });
        }

        const projectId = getConfiguredFirebaseProjectId();
        if (!projectId) {
          return res.status(503).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'No hay projectId de Firebase configurado para la consulta.',
          });
        }
        const ownerLookup = resolveAuthIdentityLookup({
          ownerToken: ownerOauthToken,
          projectId,
          fetchImpl: options.restauracionFetchImpl,
        });
        const emails = new Set<string>();
        const uids = new Set<string>();
        const linksByCuenta = new Map<string, AuthLinkRecord[]>();
        for (const account of accounts) {
          for (const email of buildLoginCandidateEmailsForAccount(account)) emails.add(email);
          if (account.uid) uids.add(account.uid);
          const storedEmail = String(account.email || '').trim().toLowerCase();
          if (storedEmail) emails.add(storedEmail);
        }
        for (const account of accounts) {
          const links = await readAccountAuthLinks(account.uid).catch(() => [] as AuthLinkRecord[]);
          linksByCuenta.set(account.uid, links);
          for (const link of links) {
            const email = String(link.technicalEmail || '').trim().toLowerCase();
            if (email) emails.add(email);
            if (link.firebaseUid) uids.add(link.firebaseUid);
          }
        }
        const lookup = await ownerLookup.lookup({
          emails: Array.from(emails),
          uids: Array.from(uids),
        });
        if (!lookup.ok) {
          // Mismo contrato tipado que la activación: token rechazado/caducado,
          // permiso IAM insuficiente y fallo de consulta son estados distintos.
          const failure = mapOwnerIdentityLookupFailure(lookup.error);
          return res.status(failure.httpStatus).json({
            success: false,
            code: failure.code,
            error: failure.error,
          });
        }

        const adminCtx = {
          firebaseUid: req.authUser?.firebaseUid,
          signInProvider: req.authUser?.signInProvider,
          firebaseEmail: req.authUser?.firebaseEmail,
        };
        const cuentas = accounts.map((account) => {
          const links = linksByCuenta.get(account.uid) || [];
          const loginCandidates = buildLoginCandidateEmailsForAccount(account);
          // La consulta puede ser conjunta (hasta 25 cuentas). Cada afectado
          // sólo se resuelve y se cuenta con SUS identidades: las de otra
          // cuenta no pueden producir un falso UNLINKED_AUTH_IDENTITY ni
          // inflar identityCount (B-3).
          const accountEmails = new Set<string>([
            ...loginCandidates.map((e) => e.toLowerCase()),
            ...links
              .map((l) => String(l.technicalEmail || '').trim().toLowerCase())
              .filter(Boolean),
          ]);
          const storedEmail = String(account.email || '').trim().toLowerCase();
          if (storedEmail) accountEmails.add(storedEmail);
          const accountUids = new Set<string>([
            account.uid,
            ...links.map((l) => String(l.firebaseUid || '').trim()).filter(Boolean),
          ]);
          const scopedIdentities = lookup.identities.filter(
            (identity) =>
              accountEmails.has(String(identity.email || '').trim().toLowerCase()) ||
              accountUids.has(String(identity.uid || '').trim())
          );
          const access = resolveAccountAuthAccess({
            cuentaUid: account.uid,
            loginCandidateEmails: loginCandidates,
            identities: scopedIdentities,
            links: links as AuthLinkForAccessResolution[],
            verification: 'VERIFIED',
          });
          const identityCount = scopedIdentities.length;
          // Sólo proyección segura: nada de passwordHash, tokens ni datos de terceros.
          return {
            cuentaUid: account.uid,
            username: resolveHistoricalAccountUsername(account),
            verification: 'VERIFIED' as const,
            state: access.state,
            code: access.code,
            message: access.message,
            canActivateInitial: access.canActivateInitial,
            canResetPassword: access.canResetPassword,
            loginCandidates,
            matchedIdentity: access.passwordIdentity
              ? {
                  uid: access.passwordIdentity.uid,
                  email: access.passwordIdentity.email,
                  providerIds: access.passwordIdentity.providerIds || [],
                  disabled: access.passwordIdentity.disabled === true,
                }
              : null,
            identityCount,
            linksCount: links.length,
          };
        });

        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_CONSULTA_IDENTIDAD_AUTH',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Diagnóstico de identidad Auth de sólo lectura para ${cuentas.length} cuenta(s). Sin escrituras ni exposición de secretos.`,
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          verified: true,
          source: 'owner-oauth',
          authorization: {
            actor: 'ADMIN_EXPLICITAMENTE_AUTORIZADO',
            requiredPermission: 'firebaseauth.users.get',
            projectId,
            auditPersisted: true,
            businessWrites: false,
            authWrites: false,
          },
          cuentas,
        });
      } catch (err: any) {
        const safe = String(err?.message || 'error')
          .split(ownerOauthToken)
          .join('[redactado]');
        console.error('[Diagnóstico Auth] Error:', safe);
        return res.status(500).json({
          success: false,
          code: 'AUTH_STATE_UNAVAILABLE',
          error: 'No se pudo completar el diagnóstico. No se ha modificado nada.',
        });
      }
    }
  );

  /**
   * Activación individual controlada (Zero-IAM) del acceso ordinario por usuario y contraseña
   * para cuentas históricas (ADMIN 1, ADMIN 2, Rol 1 y Rol 2), conservando íntegros el
   * `/cuentas/{uid}` original, `personaId` y cualquier vínculo Google de recuperación.
   */
  app.post(
    '/api/admin/cuentas/activar-acceso',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const cuentaUid = String(body.cuentaUid || '').trim();
        const modeRaw = String(body.mode || 'GENERATE_TEMP').trim().toUpperCase();
        const validModes = new Set([
          'GENERATE_TEMP',
          'MANUAL_TEMP',
          'ADMIN_SELF_PASSWORD',
          'LINK_EXISTING_WITH_KNOWN_PASSWORD',
        ]);

        if (!cuentaUid) {
          return res.status(400).json({
            success: false,
            error: 'Debes indicar cuentaUid de la cuenta histórica a activar.',
          });
        }
        if (!validModes.has(modeRaw)) {
          return res.status(400).json({
            success: false,
            error: 'Modo de activación no válido.',
          });
        }

        const ownerOauthToken = String((body as any).ownerOauthToken || '').trim();
        if (ownerOauthToken && !OWNER_OAUTH_TOKEN_PATTERN.test(ownerOauthToken)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OWNER_TOKEN',
            error: 'Token OAuth2 del propietario no válido. Se usa o se sustituye; no se almacena.',
          });
        }
        const result = await activateSingleAccountZeroIam({
          req,
          cuentaUid,
          mode: modeRaw as
            | 'GENERATE_TEMP'
            | 'MANUAL_TEMP'
            | 'ADMIN_SELF_PASSWORD'
            | 'LINK_EXISTING_WITH_KNOWN_PASSWORD',
          temporaryPassword:
            typeof body.temporaryPassword === 'string' ? body.temporaryPassword : undefined,
          existingPassword:
            typeof body.existingPassword === 'string' ? body.existingPassword : undefined,
          newPassword: typeof body.newPassword === 'string' ? body.newPassword : undefined,
          ownerOauthToken: ownerOauthToken || undefined,
        });

        return res.status(result.httpStatus).json({
          success: result.ok,
          ...result,
        });
      } catch (err: any) {
        const status =
          err instanceof FirebaseAuthRestError
            ? err.httpStatus
            : err instanceof AuthLinkConflictError
              ? err.httpStatus
              : 500;
        return res.status(status).json({
          success: false,
          code: err?.code || 'ACTIVATION_ERROR',
          error:
            err instanceof FirebaseAuthRestError || err instanceof AuthLinkConflictError
              ? err.message
              : 'No se pudo completar la activación de acceso para la cuenta indicada.',
        });
      }
    }
  );

  /**
   * A) Restablecimiento administrativo individual de contraseña (Zero-IAM + Admin SDK)
   * ------------------------------------------------------------------
   * Sobrescribe la contraseña de una identidad Firebase Authentication YA EXISTENTE,
   * exclusivamente si el servicio privilegiado verifica la correspondencia inequívoca
   * cuenta histórica ↔ identidad (uid de Auth === cuenta.uid ó vínculo PASSWORD_LOCAL
   * verificado en /auth_links). NUNCA crea, borra ni recrea identidades; nunca toca
   * /auth_links, /cuentas (salvo marca de cambio obligatorio + tokenValidAfter),
   * roles, unidades, personaId ni históricos.
   * Sin credenciales privilegiadas (FIREBASE_SERVICE_ACCOUNT_JSON /
   * GOOGLE_APPLICATION_CREDENTIALS) la operación es fail-closed (503) e informa al admin.
   */
  app.post(
    '/api/admin/cuentas/restablecer-password',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    adminCredentialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const cuentaUid = String(body.cuentaUid || '').trim();
        const modeRaw = String(body.mode || 'GENERATE').trim().toUpperCase();
        const confirmed = body.confirm === true || body.confirmacion === true;
        const requiereCambio = !(modeRaw === 'MANUAL' && body.passwordPermanente === true);

        if (!cuentaUid) {
          return res.status(400).json({
            success: false,
            error: 'Debes indicar cuentaUid de la cuenta a restablecer.',
          });
        }
        if (modeRaw !== 'GENERATE' && modeRaw !== 'MANUAL') {
          return res.status(400).json({
            success: false,
            error: 'Modo no válido. Usa GENERATE (generar temporal) o MANUAL (escribir temporal).',
          });
        }
        if (!confirmed) {
          return res.status(400).json({
            success: false,
            code: 'CONFIRMATION_REQUIRED',
            error: 'Confirmación expresa requerida: restablecer una contraseña invalida el acceso actual del usuario.',
          });
        }

        const account = await store.getAccountByUid(cuentaUid);
        if (!account) {
          return res.status(404).json({
            success: false,
            code: 'ACCOUNT_NOT_FOUND',
            error: 'La cuenta indicada no existe en /cuentas.',
          });
        }
        if (!account.activo) {
          return res.status(409).json({
            success: false,
            code: 'ACCOUNT_DISABLED',
            error: 'La cuenta está desactivada. Reactívala conscientemente antes de restablecer sus credenciales.',
          });
        }

        const cleanUsername = resolveHistoricalAccountUsername(account);
        const canonicalEmail = buildCanonicalTechnicalEmail(cleanUsername);
        if (!cleanUsername || !canonicalEmail || !isValidEmailAddress(canonicalEmail)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_ACCOUNT_USERNAME',
            error: 'La cuenta no dispone de un nombre de usuario válido para construir su identificador técnico.',
          });
        }

        const newPassword =
          modeRaw === 'GENERATE'
            ? generateHighEntropyTemporaryPassword(16)
            : String(body.temporaryPassword || '');
        const policy = validateStrongPassword(newPassword, {
          username: cleanUsername,
          nombre: account.nombre,
        });
        if (!policy.valid) {
          return res.status(400).json({
            success: false,
            code: 'WEAK_PASSWORD',
            error: `La contraseña temporal no cumple la política del portal: ${policy.errors.join(' ')}`,
          });
        }

        // Vínculo verificado existente (si lo hay) para la correspondencia cuenta↔identidad,
        // más candidatos canónicos e heredados en orden de confianza.
        // FAIL-CLOSED: si no se pueden leer los vínculos, la operación se detiene sin escribir nada.
        // Lectura dirigida por cuenta cuando el almacén la soporta; ya no descarga /auth_links entero.
        if (!store.listAuthLinksByCuentaUid && !store.listAuthLinksAdmin) {
          return res.status(501).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'El almacén actual no implementa lectura administrativa de vínculos. Operación detenida sin modificar nada.',
          });
        }
        let links: AuthLinkRecord[];
        try {
          links = await readAccountAuthLinks(account.uid);
        } catch {
          return res.status(503).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'No se pudo verificar el estado de los vínculos en este momento. Operación detenida sin modificar nada.',
          });
        }
        const adminCtx = {
          firebaseUid: req.authUser?.firebaseUid,
          signInProvider: req.authUser?.signInProvider,
          firebaseEmail: req.authUser?.firebaseEmail,
        };
        const passwordLocalLink = links.find(
          (l) => classifyAccountAuthLink(l, canonicalEmail, adminCtx) === 'PASSWORD_LOCAL'
        );
        // ORDEN CRÍTICO: el login del portal prueba PRIMERO el canónico y después
        // los candidatos heredados. El restablecimiento debe seguir exactamente
        // ese orden; el `technicalEmail` del vínculo sólo aporta el UID verificado
        // de correspondencia, NUNCA prioridad sobre la identidad que usa el usuario.
        // Si la primera identidad con contraseña no corresponde a esta cuenta, la
        // operación se detiene sin escribir (no se «salta» a otra identidad).
        const candidateEmails = Array.from(
          new Set(
            [
              canonicalEmail,
              ...buildLoginTechnicalIdentifierCandidates(cleanUsername).fallbackTechnicalIds,
            ]
              .map((e) => String(e || '').trim().toLowerCase())
              .filter((e) => isValidEmailAddress(e))
          )
        );

        // Ruta ALTERNATIVA (sin configuración del servidor): token OAuth2 del PROPIETARIO.
        // Se usa una sola vez en memoria; jamás se persiste, registra ni devuelve.
        const ownerOauthTokenRaw = String((body as any).ownerOauthToken || '').trim();
        if (ownerOauthTokenRaw && !OWNER_OAUTH_TOKEN_PATTERN.test(ownerOauthTokenRaw)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OWNER_TOKEN',
            error: 'Token OAuth2 del propietario no válido. Se usa o se sustituye; no se almacena.',
          });
        }

        let result;
        let via: 'owner-oauth' | 'admin-sdk' = 'admin-sdk';
        if (ownerOauthTokenRaw) {
          via = 'owner-oauth';
          try {
            result = await resetPasswordForExistingIdentityWithOwnerToken({
              cfg: buildRestauracionCfg(),
              accessToken: ownerOauthTokenRaw,
              cuentaUid: account.uid,
              candidateEmails,
              newPassword,
              authLinkFirebaseUid: passwordLocalLink?.firebaseUid ?? null,
            });
          } catch (err: any) {
            if (err?.name === 'OwnerOauthTokenRejectedError') {
              recordSecurityAudit(
                req,
                {
                  event: 'ADMIN_RESTABLECER_PASSWORD',
                  actorUid: req.authUser!.uid,
                  actorRol: req.authUser!.rol,
                  outcome: 'ERROR',
                  detail: `Restablecimiento no aplicado para la cuenta ${account.uid} (vía=owner-oauth; Google rechazó el token del propietario). Cero escrituras realizadas.`,
                },
                persistAudit
              );
              return res.status(401).json({
                success: false,
                code: 'OWNER_TOKEN_REJECTED',
                error: err.message,
              });
            }
            if (err instanceof AdminPasswordResetError) {
              const statusMap: Record<string, number> = {
                ADMIN_SDK_NOT_CONFIGURED: 503,
                AUTH_IDENTITY_NOT_FOUND: 409,
                AUTH_IDENTITY_DISABLED: 409,
                IDENTITY_ACCOUNT_MISMATCH: 409,
                IDENTITY_LINK_CONFLICT: 409,
                AUTH_OPERATION_FAILED: 502,
              };
              recordSecurityAudit(
                req,
                {
                  event: 'ADMIN_RESTABLECER_PASSWORD',
                  actorUid: req.authUser!.uid,
                  actorRol: req.authUser!.rol,
                  outcome: 'ERROR',
                  detail: `Restablecimiento no aplicado para cuenta histórica ${account.uid} (vía=owner-oauth, código=${err.code}). Ningún dato ha sido modificado.`,
                },
                persistAudit
              );
              return res.status(statusMap[err.code] || 500).json({
                success: false,
                code: err.code,
                error: err.message,
              });
            }
            const safeMsg = String(err?.message || err).split(ownerOauthTokenRaw).join('[redactado]');
            throw new Error(safeMsg);
          }
        } else {
        try {
          result = await privilegedPasswordService.setPasswordForExistingIdentity({
            cuentaUid: account.uid,
            candidateEmails,
            newPassword,
            authLinkFirebaseUid: passwordLocalLink?.firebaseUid ?? null,
          });
        } catch (err: any) {
          if (err instanceof AdminPasswordResetError) {
            const statusMap: Record<string, number> = {
              ADMIN_SDK_NOT_CONFIGURED: 503,
              AUTH_IDENTITY_NOT_FOUND: 409,
              AUTH_IDENTITY_DISABLED: 409,
              IDENTITY_ACCOUNT_MISMATCH: 409,
              IDENTITY_LINK_CONFLICT: 409,
              AUTH_OPERATION_FAILED: 502,
            };
            recordSecurityAudit(
              req,
              {
                event: 'ADMIN_RESTABLECER_PASSWORD',
                actorUid: req.authUser!.uid,
                actorRol: req.authUser!.rol,
                outcome: 'ERROR',
                // NUNCA incluir la contraseña; solo el código y la referencia de cuenta.
                detail: `Restablecimiento no aplicado para cuenta histórica ${account.uid} (código=${err.code}). Ningún dato ha sido modificado.`,
              },
              persistAudit
            );
            return res.status(statusMap[err.code] || 500).json({
              success: false,
              code: err.code,
              error: err.message,
              guidance:
                err.code === 'AUTH_IDENTITY_NOT_FOUND'
                  ? 'La cuenta aún no tiene una identidad con contraseña en Firebase Authentication: utiliza «Activación inicial» (primer acceso) para esta cuenta.'
                  : err.code === 'AUTH_IDENTITY_DISABLED'
                    ? 'La identidad que utilizaría el usuario está deshabilitada en Firebase Authentication. Revísala conscientemente; no se ha cambiado ninguna contraseña.'
                    : err.code === 'IDENTITY_LINK_CONFLICT'
                      ? 'La identidad que utilizaría el usuario no coincide con el vínculo PASSWORD_LOCAL verificado. Revisa el vínculo antes de restablecer; no se ha modificado nada.'
                      : err.code === 'ADMIN_SDK_NOT_CONFIGURED'
                    ? 'El responsable del sistema debe configurar credenciales privilegiadas del servidor (FIREBASE_SERVICE_ACCOUNT_JSON o GOOGLE_APPLICATION_CREDENTIALS) o aplicar el restablecimiento desde Firebase Console.'
                    : undefined,
            });
          }
          throw err;
        }
        }

        const isSelf = account.uid === req.authUser!.uid;
        const fieldsToUpdate: Partial<StoredAccountRecord> = {
          requiereCambioCredenciales: requiereCambio,
          ...(!isSelf
            ? {
                tokenValidAfter: computeNextTokenValidAfterValue(
                  account.tokenValidAfter,
                  Math.floor(Date.now() / 1000)
                ),
              }
            : {}),
        };
        await store.updateAccountFields(account.uid, fieldsToUpdate);

        const resetAccount = { ...account, ...fieldsToUpdate };
        const stateLinks =
          !passwordLocalLink && result.uid
            ? [
                ...links,
                {
                  firebaseUid: result.uid,
                  cuentaUid: account.uid,
                  personaId: account.personaId ?? null,
                  authMethod: 'PASSWORD_LOCAL' as AuthLinkMethod,
                  technicalEmail: result.email || canonicalEmail,
                  fechaVinculacion: null,
                },
              ]
            : links;
        const resetIdentity = {
          uid: result.uid,
          email: String(result.email || canonicalEmail).trim().toLowerCase(),
          disabled: false,
          providerIds: ['password'],
          hasPassword: true,
        };
        // La operación acaba de escribir la contraseña de una identidad EXISTENTE
        // verificada por Admin SDK/token propietario: el estado puntual refleja
        // esa evidencia, sin degradarla por el solo hecho de tener un vínculo.
        const accountState = buildSingleAccountAuthState({
          account: resetAccount,
          persona: await readAccountPersona(resetAccount),
          links: stateLinks,
          adminCtx,
          currentAuthUid: req.authUser!.uid,
          authLookup: {
            ok: true,
            verified: true,
            source: via === 'owner-oauth' ? 'owner-oauth' : 'admin-sdk',
            identities: [resetIdentity],
            hasProviderData: true,
          },
        });

        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_RESTABLECER_PASSWORD',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Contraseña restablecida administrativamente sobre la identidad EXISTENTE ${isSelf ? 'del propio administrador' : `de la cuenta histórica ${account.uid}`} (vía=${via}, modo=${modeRaw}, cambioObligatorio=${requiereCambio}). UID, vínculos, unidad, rol y personaId preservados.`,
          },
          persistAudit
        );

        return res.json({
          success: true,
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          identityEmail: result.email,
          authUid: result.uid,
          requiereCambioCredenciales: requiereCambio,
          via,
          preservedUid: result.uid === account.uid,
          // NUNCA se sustituye el uid histórico de la cuenta ni el uid de la identidad.
          identityCorrespondence:
            result.uid === account.uid
              ? 'AUTH_UID_IGUAL_CUENTA_UID'
              : 'VINCULO_AUTH_LINKS_VERIFICADO',
          accountState,
          cuenta: sanitizeAccountForClient(resetAccount),
          ...(modeRaw === 'GENERATE' ? { temporaryPassword: newPassword } : {}),
          message:
            requiereCambio
              ? 'Contraseña restablecida. El usuario deberá establecer una contraseña personal en su próximo acceso.'
              : 'Contraseña actualizada para el acceso del usuario.',
        });
      } catch (err: any) {
        console.error('[Admin Restablecer Password] Error interno:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo confirmar el resultado completo. La contraseña podría haberse cambiado en Firebase; comprueba el acceso antes de volver a intentarlo.',
        });
      }
    }
  );

  // =========================================================================
  // SUSPENSIÓN / REACTIVACIÓN INDIVIDUAL DEL ACCESO (estado independiente de `activo`)
  // =========================================================================
  // Garantías: la cuenta se conserva íntegra (UID, identificador, rol, unidad, personaId,
  // relaciones, cuadrantes, servicios e históricos); suspendida no puede iniciar sesión
  // aunque sus credenciales sean correctas; las sesiones anteriores se invalidan; la
  // reactivación no recrea nada. Registro en auditoría append-only con fecha, responsable
  // y motivo. Criterio uniforme: idéntico para cualquier cuenta, nunca represalia.
  const suspenderChain = [requireAuth, requireAdmin, requireDataProtection, rejectIfImpersonating, adminCredentialLimiter];

  app.post(
    '/api/admin/cuentas/suspender-acceso',
    ...suspenderChain,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const cuentaUid = String(body.cuentaUid || '').trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(cuentaUid)) {
          return res.status(400).json({ success: false, code: 'INVALID_CUENTA_UID', error: 'Identificador de cuenta no válido.' });
        }
        if (body.confirm !== true && body.confirmacion !== true) {
          return res.status(400).json({
            success: false,
            code: 'CONFIRMATION_REQUIRED',
            error: 'Confirmación expresa requerida: la cuenta no podrá iniciar sesión desde este momento, aunque sus credenciales sean correctas.',
          });
        }
        const motivoCheck = validateSuspensionMotivo(body.motivo, 'suspender');
        if (!motivoCheck.ok) {
          return res.status(400).json({ success: false, code: motivoCheck.code, error: motivoCheck.error });
        }
        const account = await store.getAccountByUid(cuentaUid);
        if (!account) {
          return res.status(404).json({ success: false, code: 'ACCOUNT_NOT_FOUND', error: 'La cuenta indicada no existe en /cuentas.' });
        }
        if (isAccountSuspended(account)) {
          return res.status(409).json({
            success: false,
            code: 'ACCOUNT_ALREADY_SUSPENDED',
            accesoSuspendido: true,
            error: ACCOUNT_ALREADY_SUSPENDED_MESSAGE,
          });
        }

        const nowMs = Date.now();
        const nowSec = Math.floor(nowMs / 1000);
        const nowIso = new Date(nowMs).toISOString();
        // +1s: pool de invalidación total — cualquier sesión emitida antes de este instante
        // (incluye las del mismo segundo: iat <= nowSec) queda estrictamente por debajo del umbral.
        const nextTokenValidAfter = computeNextTokenValidAfterValue(account.tokenValidAfter, nowSec + 1);
        const suspensionFields = buildSuspensionFields({
          motivo: motivoCheck.motivo,
          adminUid: req.authUser!.uid,
          nowIso,
          nextTokenValidAfter,
        });
        await store.updateAccountFields(cuentaUid, suspensionFields);
        const updatedAccount = { ...account, ...suspensionFields };
        let accountState: Record<string, unknown> | undefined;
        try {
          const [persona, links] = await Promise.all([
            readAccountPersona(updatedAccount),
            readAccountAuthLinks(updatedAccount.uid),
          ]);
          const authLookup = await lookupIdentitiesForAccounts([updatedAccount]);
          accountState = buildSingleAccountAuthState({
            account: updatedAccount,
            persona,
            links,
            adminCtx: {
              firebaseUid: req.authUser?.firebaseUid,
              signInProvider: req.authUser?.signInProvider,
              firebaseEmail: req.authUser?.firebaseEmail,
            },
            currentAuthUid: req.authUser!.uid,
            authLookup,
            sessionIdentity: currentSessionIdentityForAccount(req, updatedAccount),
          });
        } catch {
          // La operación ya está aplicada: si no se puede reconstruir el estado,
          // la UI conserva su estado local en lugar de recibir una foto parcial.
          accountState = undefined;
        }

        const detail = buildSuspensionAuditDetail({
          accion: 'SUSPENDER',
          targetUid: cuentaUid,
          adminUid: req.authUser!.uid,
          motivo: motivoCheck.motivo,
          nowIso,
        });
        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_SUSPENDER_ACCESO',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail,
          },
          persistAudit
        );

        return res.json({
          success: true,
          cuentaUid,
          accesoSuspendido: true,
          activo: account.activo, // la cuenta sigue activa; solo se bloquea el acceso
          suspensionFecha: nowIso,
          sesionesAnterioresInvalidadas: true,
          accountState,
          cuenta: sanitizeAccountForClient(updatedAccount),
          message: 'Acceso suspendido. La cuenta se conserva íntegra (UID, rol, unidad, personaId, relaciones e históricos) y el titular no podrá iniciar sesión hasta la reactivación.',
        });
      } catch (err: any) {
        console.error('[Suspender Acceso] Error interno:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo suspender el acceso. La cuenta NO ha sido modificada (operación detenida de forma segura).',
        });
      }
    }
  );

  app.post(
    '/api/admin/cuentas/reactivar-acceso',
    ...suspenderChain,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const cuentaUid = String(body.cuentaUid || '').trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(cuentaUid)) {
          return res.status(400).json({ success: false, code: 'INVALID_CUENTA_UID', error: 'Identificador de cuenta no válido.' });
        }
        if (body.confirm !== true && body.confirmacion !== true) {
          return res.status(400).json({
            success: false,
            code: 'CONFIRMATION_REQUIRED',
            error: 'Confirmación expresa requerida para reactivar el acceso.',
          });
        }
        const motivoCheck = validateSuspensionMotivo(body.motivo, 'reactivar');
        if (!motivoCheck.ok) {
          return res.status(400).json({ success: false, code: motivoCheck.code, error: motivoCheck.error });
        }
        const account = await store.getAccountByUid(cuentaUid);
        if (!account) {
          return res.status(404).json({ success: false, code: 'ACCOUNT_NOT_FOUND', error: 'La cuenta indicada no existe en /cuentas.' });
        }
        if (!isAccountSuspended(account)) {
          return res.status(409).json({
            success: false,
            code: 'ACCOUNT_NOT_SUSPENDED',
            accesoSuspendido: false,
            error: ACCOUNT_NOT_SUSPENDED_MESSAGE,
          });
        }

        const nowIso = new Date().toISOString();
        // tokenValidAfter se CONSERVA: las sesiones anteriores a la suspensión permanecen invalidadas.
        const reactivationFields = buildReactivationFields({
          motivo: motivoCheck.motivo,
          adminUid: req.authUser!.uid,
          nowIso,
        });
        await store.updateAccountFields(cuentaUid, reactivationFields);
        const updatedAccount = { ...account, ...reactivationFields };
        let accountState: Record<string, unknown> | undefined;
        try {
          const [persona, links] = await Promise.all([
            readAccountPersona(updatedAccount),
            readAccountAuthLinks(updatedAccount.uid),
          ]);
          const authLookup = await lookupIdentitiesForAccounts([updatedAccount]);
          accountState = buildSingleAccountAuthState({
            account: updatedAccount,
            persona,
            links,
            adminCtx: {
              firebaseUid: req.authUser?.firebaseUid,
              signInProvider: req.authUser?.signInProvider,
              firebaseEmail: req.authUser?.firebaseEmail,
            },
            currentAuthUid: req.authUser!.uid,
            authLookup,
            sessionIdentity: currentSessionIdentityForAccount(req, updatedAccount),
          });
        } catch {
          accountState = undefined;
        }

        const detail = buildSuspensionAuditDetail({
          accion: 'REACTIVAR',
          targetUid: cuentaUid,
          adminUid: req.authUser!.uid,
          motivo: motivoCheck.motivo,
          nowIso,
        });
        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_REACTIVAR_ACCESO',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail,
          },
          persistAudit
        );

        return res.json({
          success: true,
          cuentaUid,
          accesoSuspendido: false,
          reactivacionFecha: nowIso,
          accountState,
          cuenta: sanitizeAccountForClient(updatedAccount),
          message: 'Acceso reactivado. La cuenta y sus datos no se han recreado ni recuperado: se conserva íntegra; el titular puede iniciar sesión de nuevo.',
        });
      } catch (err: any) {
        console.error('[Reactivar Acceso] Error interno:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo reactivar el acceso. La cuenta NO ha sido modificada (operación detenida de forma segura).',
        });
      }
    }
  );

  /**
   * B) Activación inicial (primer acceso) para cuentas históricas AÚN NO activadas
   * ------------------------------------------------------------------
   * Mecanismo restaurado: identificador inicial = apellido + rol1/rol2 y
   * contraseña inicial = la misma combinación. En el primer acceso la aplicación
   * obliga a establecer una contraseña personal y la inicial deja de ser válida.
   *
   * Salvaguardas (todas fail-closed):
   *  - La cuenta debe existir, estar activa y estar vinculada a UNA persona de plantilla.
   *  - La persona debe ser ROL 1 o ROL 2 (correspondencia inequívoca).
   *  - NO debe existir NINGÚN vínculo en /auth_links para la cuenta o la persona.
   *  - NO debe existir otra cuenta (histórica) para la misma persona (sin duplicados).
   *  - Ante colisión EMAIL_EXISTS en Firebase Auth: se detiene sin sobrescribir nada.
   *  - Nunca se sustituye un identificador histórico válido (se preserva tal cual).
   *  - Sin efectos sobre /cuentas salvo: marca de cambio obligatorio, email canónico
   *    y (si faltaba) identificador, más invalidación de tokens previos.
   */
  app.post(
    '/api/admin/cuentas/activacion-inicial',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    adminCredentialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const cuentaUid = String(body.cuentaUid || '').trim();
        const confirmed = body.confirm === true || body.confirmacion === true;
        const modeRaw = String(body.mode || 'GENERATE').trim().toUpperCase();
        const requiereCambio = !(modeRaw === 'MANUAL' && body.passwordPermanente === true);
        if (modeRaw !== 'GENERATE' && modeRaw !== 'MANUAL') {
          return res.status(400).json({
            success: false,
            code: 'INVALID_MODE',
            error: 'Modo de activación inicial no válido. Usa GENERATE (histórico) o MANUAL (contraseña elegida).',
          });
        }
        if (modeRaw === 'MANUAL' && typeof body.temporaryPassword !== 'string') {
          return res.status(400).json({
            success: false,
            code: 'MANUAL_PASSWORD_REQUIRED',
            error: 'Debes indicar la contraseña temporal elegida para la activación manual.',
          });
        }

        if (!cuentaUid) {
          return res.status(400).json({
            success: false,
            error: 'Debes indicar cuentaUid de la cuenta histórica a activar.',
          });
        }
        if (!confirmed) {
          return res.status(400).json({
            success: false,
            code: 'CONFIRMATION_REQUIRED',
            error: 'Confirmación expresa requerida para la activación inicial.',
          });
        }

        const account = await store.getAccountByUid(cuentaUid);
        if (!account) {
          return res.status(404).json({
            success: false,
            code: 'ACCOUNT_NOT_FOUND',
            error: 'La cuenta indicada no existe en /cuentas.',
          });
        }
        if (!account.activo) {
          return res.status(409).json({
            success: false,
            code: 'ACCOUNT_DISABLED',
            error: 'La cuenta está desactivada. Reactívala conscientemente antes de activarla.',
          });
        }

        // Serializa activaciones concurrentes de la misma cuenta dentro de este
        // proceso: la segunda petición relee vínculos/identidad tras la primera
        // y no puede crear una segunda identidad.
        return await withAccountActivationLock(cuentaUid, async () => {
        // Correspondencia inequívoca cuenta histórica ↔ persona de plantilla
        if (!account.personaId) {
          return res.status(409).json({
            success: false,
            code: 'NO_PERSONA_LINK',
            error: 'La activación inicial solo aplica a cuentas de plantilla vinculadas a una persona. Esta cuenta no tiene persona asociada.',
          });
        }
        const persona = await store.getPersonaById(account.personaId).catch(() => null);
        if (!persona) {
          return res.status(409).json({
            success: false,
            code: 'PERSONA_NOT_FOUND',
            error: 'La persona vinculada a esta cuenta no existe en /personas. Activación detenida sin modificar nada.',
          });
        }

        const derived = deriveInitialCredentialsFromPersona({
          nombre: persona.nombre,
          empleo: persona.empleo,
        });
        if (!derived.suffix || !derived.derivedUsername) {
          return res.status(409).json({
            success: false,
            code: 'PERSONA_NOT_ROL1_ROL2',
            error: 'La persona vinculada no es ROL 1 ni ROL 2: la activación inicial (apellido + rol1/rol2) no es aplicable.',
          });
        }
        if (derived.derivedUsername.length < 6) {
          return res.status(400).json({
            success: false,
            code: 'DERIVED_CREDENTIAL_TOO_SHORT',
            error: 'Las credenciales iniciales derivadas no cumplen la longitud mínima de Firebase Authentication. Contacta con el responsable del sistema.',
          });
        }

        // Sin duplicados: ninguna otra cuenta histórica para la misma persona.
        // Consulta dirigida por personaId; fallback al listado completo en almacenes legacy.
        if (!store.listAccountsByPersonaId && !store.listAccountsAdmin) {
          return res.status(501).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'El almacén actual no implementa lectura administrativa de cuentas. Activación detenida sin modificar nada.',
          });
        }
        let personaAccounts: StoredAccountRecord[];
        try {
          personaAccounts = store.listAccountsByPersonaId
            ? (await store.listAccountsByPersonaId(account.personaId)).filter(
                (a) => a.personaId === account.personaId
              )
            : (await store.listAccountsAdmin!()).filter(
                (a) => a.personaId && a.personaId === account.personaId
              );
        } catch {
          return res.status(503).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'No se pudo verificar la existencia de duplicados en este momento. Activación detenida sin modificar nada.',
          });
        }
        const duplicated = personaAccounts.filter((a) => a.uid !== account.uid);
        if (duplicated.length > 0) {
          return res.status(409).json({
            success: false,
            code: 'DUPLICATE_PERSONA_ACCOUNTS',
            error: `La persona ${account.personaId} aparece vinculada a ${duplicated.length + 1} cuentas históricas. Activación detenida: resuelve el duplicado antes de continuar.`,
          });
        }

        // Identidad Firebase ya vinculada a la cuenta O a la persona (cualquier método).
        // Dos consultas dirigidas (cuenta y persona) sustituyen el listado completo.
        if (
          !store.listAuthLinksByCuentaUid &&
          !store.listAuthLinksByPersonaId &&
          !store.listAuthLinksAdmin
        ) {
          return res.status(501).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'El almacén actual no implementa lectura administrativa de vínculos. Activación detenida sin modificar nada.',
          });
        }
        let relatedLinks: AuthLinkRecord[];
        try {
          if (store.listAuthLinksByCuentaUid && store.listAuthLinksByPersonaId) {
            const [byAccountRaw, byPersonaRaw] = await Promise.all([
              store.listAuthLinksByCuentaUid(account.uid),
              store.listAuthLinksByPersonaId(persona.id),
            ]);
            const byAccount = byAccountRaw.filter((l) => l.cuentaUid === account.uid);
            const byPersona = byPersonaRaw.filter((l) => l.personaId === persona.id);
            const seen = new Set<string>();
            relatedLinks = [...byAccount, ...byPersona].filter((l) => {
              const key = `${l.firebaseUid}:${l.cuentaUid}:${l.personaId || ''}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          } else {
            // Fail-closed: una activación inicial exige lecturas dirigidas. Si el almacén
            // no las implementa, no se descarga la colección completa ni se activa.
            return res.status(503).json({
              success: false,
              code: 'AUTH_STATE_UNAVAILABLE',
              error:
                'El almacén actual no soporta consultas dirigidas de vínculos. Activación detenida sin modificar nada.',
            });
          }
        } catch {
          return res.status(503).json({
            success: false,
            code: 'AUTH_STATE_UNAVAILABLE',
            error: 'No se pudo verificar el estado de los vínculos en este momento. Activación detenida sin modificar nada.',
          });
        }
        // Resolución compartida con login/estado/restablecimiento. Un vínculo
        // Google/externo NO bloquea la activación legítima del acceso ordinario;
        // un vínculo de contraseña sí exige verificación real y, si existe
        // identidad utilizable, remite a «Restablecer contraseña».
        const resolvedUsernameForCheck = resolveHistoricalAccountUsername(account);
        const canonicalForCheck = buildCanonicalTechnicalEmail(resolvedUsernameForCheck);
        const ownerOauthTokenRaw = String((body as any).ownerOauthToken || '').trim();
        if (ownerOauthTokenRaw && !OWNER_OAUTH_TOKEN_PATTERN.test(ownerOauthTokenRaw)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OWNER_TOKEN',
            error: 'Token OAuth2 del propietario no válido. Se usa o se sustituye; no se almacena.',
          });
        }
        const activationLookupResult = await lookupIdentitiesForActivation({
          ownerOauthToken: ownerOauthTokenRaw || undefined,
          account,
          canonicalEmail: canonicalForCheck,
          links: relatedLinks,
        });
        if (!('lookup' in activationLookupResult)) {
          return res.status(activationLookupResult.httpStatus).json({
            success: false,
            code: activationLookupResult.code,
            error: activationLookupResult.error,
          });
        }
        const activationLookup = activationLookupResult.lookup;
        const accessResolution = resolveAccountAuthAccess({
          cuentaUid: account.uid,
          loginCandidateEmails: buildLoginCandidateEmailsForAccount(account),
          identities: activationLookup.verified ? activationLookup.identities : [],
          links: relatedLinks as AuthLinkForAccessResolution[],
          verification: activationLookup.verified ? 'VERIFIED' : 'UNVERIFIED',
        });
        if (accessResolution.state === 'ACTIVATED') {
          return res.status(409).json({
            success: false,
            code: 'ALREADY_ACTIVATED_PASSWORD',
            error:
              'Esta cuenta ya tiene una identidad con contraseña verificada y utilizable por el login. Usa «Restablecer contraseña» si el usuario olvidó sus credenciales.',
            authAccess: accessResolution,
          });
        }
        // Compatibilidad operativa: si el identificador canónico derivado ya
        // existe en Auth para otra cuenta, la activación no puede crearlo. Se
        // mantiene el aviso EMAIL_EXISTS con su guía de vinculación segura.
        if (
          accessResolution.state === 'CONFLICT' &&
          accessResolution.code === 'IDENTITY_ACCOUNT_MISMATCH' &&
          canonicalForCheck &&
          accessResolution.matchedCandidate === canonicalForCheck &&
          relatedLinks.length === 0
        ) {
          return res.status(409).json({
            success: false,
            code: 'EMAIL_EXISTS',
            error: `Ya existe un registro previo en Firebase Authentication para ${canonicalForCheck}. No se ha borrado ni sobrescrito nada.`,
            guidance:
              'Si conoces la contraseña anterior, usa «Restablecer contraseña de usuario» (requiere credenciales privilegiadas del servidor) o vincúlala con contraseña existente desde la opción de acceso ya disponible.',
            authAccess: accessResolution,
          });
        }
        if (accessResolution.state === 'CONFLICT' || !accessResolution.canActivateInitial) {
          return res.status(409).json({
            success: false,
            code:
              accessResolution.code === 'AUTH_LINK_UNVERIFIED' ||
              accessResolution.code === 'AUTH_IDENTITY_UNVERIFIED'
                ? 'AUTH_STATE_UNVERIFIED'
                : accessResolution.code,
            error: accessResolution.message,
            authAccess: accessResolution,
          });
        }

        // Identificador histórico preservado si es válido; derivado SOLO si la cuenta
        // carece de identificador propio (ni username ni email normalizable).
        const explicitFromUsername = normalizeAccountUsername(account.username || '');
        const explicitFromEmail = explicitFromUsername
          ? ''
          : normalizeAccountUsername(account.email || '');
        const hasHistoricalIdentifier = Boolean(explicitFromUsername || explicitFromEmail);
        const cleanUsername = hasHistoricalIdentifier
          ? explicitFromUsername || explicitFromEmail
          : derived.derivedUsername;
        const canonicalEmail = buildCanonicalTechnicalEmail(cleanUsername);
        if (!canonicalEmail || !isValidEmailAddress(canonicalEmail)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_ACCOUNT_USERNAME',
            error: 'No se pudo construir un identificador técnico válido para la activación.',
          });
        }

        const chosenPassword =
          modeRaw === 'MANUAL' ? String(body.temporaryPassword || '') : derived.derivedPassword;
        if (modeRaw === 'MANUAL') {
          const policy = validateStrongPassword(chosenPassword, {
            username: cleanUsername,
            nombre: account.nombre,
          });
          if (!policy.valid) {
            return res.status(400).json({
              success: false,
              code: 'WEAK_PASSWORD',
              error: `La contraseña temporal no cumple la política del portal: ${policy.errors.join(' ')}`,
            });
          }
        }

        let createdAuth;
        try {
          createdAuth = await signUpWithEmailPasswordRest(canonicalEmail, chosenPassword, {
            fetchImpl: options.authRestFetchImpl,
          });
        } catch (err: any) {
          if (err instanceof FirebaseAuthRestError && err.code === 'EMAIL_EXISTS') {
            recordSecurityAudit(
              req,
              {
                event: 'ADMIN_ACTIVACION_INICIAL',
                actorUid: req.authUser!.uid,
                actorRol: req.authUser!.rol,
                outcome: 'DENIED',
                detail: `EMAIL_EXISTS al activar inicialmente la cuenta ${account.uid}. No se borró ni sobrescribió ningún registro.`,
              },
              persistAudit
            );
            return res.status(409).json({
              success: false,
              code: 'EMAIL_EXISTS',
              error: `Ya existe un registro previo en Firebase Authentication para ${canonicalEmail}. No se ha borrado ni sobrescrito nada.`,
              guidance:
                'Si conoces la contraseña anterior, usa «Restablecer contraseña de usuario» (requiere credenciales privilegiadas del servidor) o vincúlala con contraseña existente desde la opción de acceso ya disponible.',
            });
          }
          throw err;
        }

        let linkedFechaVinculacion: string | null = null;
        try {
          const linked = await store.linkLegacyAccountToFirebaseAuth({
            firebaseUid: createdAuth.localId,
            cuentaUid: account.uid,
            linkedByAdminUid: req.authUser!.uid,
            authMethod: 'PASSWORD_LOCAL',
            technicalEmail: canonicalEmail,
          });
          linkedFechaVinculacion = linked?.fechaVinculacion ?? null;
        } catch (err: any) {
          if (err instanceof AuthLinkConflictError) {
            return res.status(409).json({
              success: false,
              code: 'LINK_CONFLICT_OTHER_ACCOUNT',
              error: err.message,
            });
          }
          throw err;
        }

        const fieldsToUpdate: Partial<StoredAccountRecord> = {
          email: canonicalEmail,
          requiereCambioCredenciales: requiereCambio,
          ...(hasHistoricalIdentifier ? {} : { username: derived.derivedUsername }),
          ...(account.uid !== req.authUser!.uid
            ? {
                tokenValidAfter: computeNextTokenValidAfterValue(
                  account.tokenValidAfter,
                  Math.floor(Date.now() / 1000)
                ),
              }
            : {}),
        };
        await store.updateAccountFields(account.uid, fieldsToUpdate, {
          deleteLegacyPlaintextPassword: true,
        });

        const newPasswordLink: AuthLinkRecord = {
          firebaseUid: createdAuth.localId,
          cuentaUid: account.uid,
          personaId: account.personaId ?? null,
          authMethod: 'PASSWORD_LOCAL',
          technicalEmail: canonicalEmail,
          fechaVinculacion: linkedFechaVinculacion ?? new Date().toISOString(),
        };
        const accountState = buildSingleAccountAuthState({
          account: { ...account, ...fieldsToUpdate },
          persona,
          links: [
            ...relatedLinks.filter(
              (l) =>
                l.firebaseUid !== createdAuth.localId &&
                !(
                  classifyAccountAuthLink(
                    l,
                    canonicalEmail,
                    {
                      firebaseUid: req.authUser?.firebaseUid,
                      signInProvider: req.authUser?.signInProvider,
                      firebaseEmail: req.authUser?.firebaseEmail,
                    }
                  ) === 'PASSWORD_LOCAL'
                )
            ),
            newPasswordLink,
          ],
          adminCtx: {
            firebaseUid: req.authUser?.firebaseUid,
            signInProvider: req.authUser?.signInProvider,
            firebaseEmail: req.authUser?.firebaseEmail,
          },
          currentAuthUid: req.authUser!.uid,
          authLookup: {
            ok: true,
            verified: true,
            source: 'admin-sdk',
            identities: [
              {
                uid: createdAuth.localId,
                email: canonicalEmail,
                disabled: false,
                providerIds: ['password'],
                hasPassword: true,
              },
            ],
            hasProviderData: true,
          },
        });

        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_ACTIVACION_INICIAL',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Activación inicial (${modeRaw === 'MANUAL' ? 'contraseña elegida por administración' : 'apellido+rol'}) para cuenta histórica ${account.uid} (rol=${account.rol}, personaId=${account.personaId}). Cambio obligatorio=${requiereCambio}. La contraseña NO se registra.`,
          },
          persistAudit
        );

        return res.json({
          success: true,
          cuentaUid: account.uid,
          username: cleanUsername,
          nombre: account.nombre,
          rol: account.rol,
          canonicalEmail,
          requiereCambioCredenciales: requiereCambio,
          accountState,
          cuenta: sanitizeAccountForClient({ ...account, ...fieldsToUpdate }),
          initialCredentials: {
            username: cleanUsername,
            password: chosenPassword,
          },
          message:
            modeRaw === 'MANUAL'
              ? (requiereCambio ? 'Activación inicial completada. El usuario deberá establecer una contraseña personal.' : 'Acceso activado con la contraseña elegida.')
              : 'Activación inicial completada. Entrega las credenciales iniciales al usuario: en su primer acceso la aplicación le obligará a establecer una contraseña personal.',
        });
        });
      } catch (err: any) {
        console.error('[Admin Activación Inicial] Error interno:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo confirmar la activación completa. Puede haberse creado una identidad en Firebase; revisa el estado antes de reintentar.',
        });
      }
    }
  );

  /**
   * R) Restauración de credenciales iniciales (apellido + rol1/rol2) — operación GLOBAL de primer acceso
   * --------------------------------------------------------------------------------------------------
   * Devuelve a TODAS las cuentas Rol 1/Rol 2 (y, por decisión expresa, a las de administración)
   * el acceso con el identificador original (apellido normalizado + rol1/rol2) y la contraseña inicial
   * (la misma combinación), preservando UID, vínculos, rol, unidad, personaId e históricos.
   *
   * Mecanismo: el PROPIETARIO pega, solo en el panel, un token OAuth2 de corta duración
   * obtenido en su navegador (Google OAuth 2.0 Playground, scope `https://www.googleapis.com/auth/identitytoolkit`).
   * El token vive exclusivamente en memoria durante la petición; NUNCA se persiste, loguea ni audita.
   * Sin Service Account, sin claves IAM, sin dependencias nuevas de Vercel/Firebase.
   *
   * Paso 1 (`analisis`): SOLO LECTURA. Devuelve resumen + plan revisable cuenta por cuenta + respaldo JSON descargable.
   * Paso 2 (`aplicar`): exige frase de confirmación + constancia de respaldo descargado + huella SHA-256 del plan intacta.
   *   Sobrescribe SOLO la contraseña (allowOverwrite=true sobre el mismo localId → UID conservado), invalida sesiones
   *   previas y fuerza cambio de contraseña en el próximo acceso (requiereCambioCredenciales=true).
   *
   * Fail-closed: ambigüedad (mismo identificador derivado), inactivas, email destino ocupado por otra identidad,
   * cuentas sin persona, empleos no ROL 1/2, renombradas (salvo includeRenamed=true) y administradores
   * (salvo adminMode='identifier'|'csprng') se EXCLUYEN y se reportan; jamás se inventan identificadores.
   * No toca cuadrantes, servicios, solicitudes ni históricos. No borra ni recrea identidades.
   */
  const restauracionFetch = options.restauracionFetchImpl ?? fetch;
  const buildRestauracionCfg = () => ({
    projectId: getConfiguredFirebaseProjectId(),
    databaseId: readConfiguredFirestoreDatabaseId(),
    fetchImpl: restauracionFetch,
  });
  const OWNER_OAUTH_TOKEN_PATTERN = /^[A-Za-z0-9._\-+/=]{20,4096}$/;
  const RESTAURACION_CONFIRM_PHRASE = 'RESTAURAR ACCESO ORIGINAL';

  const validateOwnerOauthToken = (value: unknown): string | null => {
    const token = String(value || '').trim();
    if (!OWNER_OAUTH_TOKEN_PATTERN.test(token)) return null;
    return token;
  };

  app.post(
    '/api/admin/restauracion-credenciales/analisis',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    adminCredentialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const ownerOauthToken = validateOwnerOauthToken(body.ownerOauthToken);
        if (!ownerOauthToken) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OWNER_TOKEN',
            error: 'Token OAuth2 del propietario no válido o ausente. Obtén uno de corta duración en Google OAuth 2.0 Playground (scope https://www.googleapis.com/auth/identitytoolkit).',
          });
        }
        const includeRenamed = body.includeRenamed === true;
        const cfg = buildRestauracionCfg();

        let inventoryParts: Awaited<ReturnType<typeof fetchRestauracionInventory>>;
        try {
          inventoryParts = await fetchRestauracionInventory(cfg, ownerOauthToken);
        } catch (err: any) {
          const msg = String(err?.message || 'error').split(ownerOauthToken).join('[redactado]');
          console.error('[Restauracion Credenciales] Lectura con token del propietario fallida:', msg);
          recordSecurityAudit(
            req,
            {
              event: 'ADMIN_RESTAURACION_CREDENCIALES_ANALISIS',
              actorUid: req.authUser!.uid,
              actorRol: req.authUser!.rol,
              outcome: 'ERROR',
              detail: 'Análisis de restauración abortado: Google rechazó el token del propietario o la lectura. Ningún dato ha sido modificado.',
            },
            persistAudit
          );
          return res.status(401).json({
            success: false,
            code: 'OWNER_TOKEN_REJECTED',
            error: 'Google rechazó el token OAuth2 del propietario (caducado, sin scope o sin permisos). Ninguna cuenta ha sido leída ni modificada.',
          });
        }

        const { inventory, cuentas, personas } = inventoryParts;
        const { entries, summary } = buildRestorationPlan({
          cuentas,
          personas,
          authUsers: inventory.authUsers,
          includeRenamed,
        });

        // Conservar tokenValidAfter y vínculos para monotonía/creación de auth_links al aplicar
        const tokenByUid = new Map(
          inventory.cuentas.map((d) => [String(d.data.uid || d.id), d.data.tokenValidAfter])
        );
        for (const e of entries) e.tokenValidAfter = tokenByUid.get(e.uid);
        const linksByFirebaseUid = new Set(
          inventory.authLinks.map((d) => String(d.data.firebaseUid || d.id))
        );
        for (const e of entries) {
          if (e.kind === 'RESTORE_CREATE_IDENTITY') {
            e.linkMustBeCreated = !linksByFirebaseUid.has(e.uid);
          }
        }

        const generatedAt = new Date().toISOString();
        const plan = {
          version: RESTAURACION_PLAN_VERSION,
          generatedAt,
          baseCommit: String(process.env.VERCEL_GIT_COMMIT_SHA || 'desconocido'),
          includeRenamed,
          entries,
          summary,
          planSha256: computePlanSha256(entries, includeRenamed),
        };

        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_RESTAURACION_CREDENCIALES_ANALISIS',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Análisis de restauración (SOLO LECTURA): evaluadas=${summary.total}, restaurables=${summary.restoreReady + summary.restoreCreate}, renombradas=${summary.renamed}, ambiguas=${summary.ambiguous}, excluidas=${summary.inactive + summary.emailTakenOtherUid + summary.noPersona + summary.noDerivation}, admins=${summary.adminDecision}. Sin escrituras.`,
          },
          persistAudit
        );

        return res.json({
          success: true,
          ...plan,
          backup: {
            fileName: `respaldo_restauracion_${generatedAt.replace(/[:.]/g, '-')}.json`,
            generatedAt,
            cuentas: inventory.cuentas,
            personas: inventory.personas,
            authLinks: inventory.authLinks,
            authUsers: inventory.authUsers,
          },
          message: 'Análisis completado sin escrituras. Revisa el plan cuenta por cuenta, descarga el respaldo y confirma la aplicación.',
        });
      } catch (err: any) {
        const token = String((req.body as any)?.ownerOauthToken || '');
        console.error('[Restauracion Credenciales] Error en analisis:', String(err?.message || err).split(token).join('[redactado]'));
        return res.status(500).json({
          success: false,
          error: 'No se pudo completar el análisis. Ninguna cuenta ha sido modificada.',
        });
      }
    }
  );

  app.post(
    '/api/admin/restauracion-credenciales/aplicar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    adminCredentialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const ownerOauthToken = validateOwnerOauthToken(body.ownerOauthToken);
        if (!ownerOauthToken) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OWNER_TOKEN',
            error: 'Token OAuth2 del propietario no válido o ausente.',
          });
        }
        const confirmPhrase = String(body.confirmPhrase || '').trim();
        if (confirmPhrase !== RESTAURACION_CONFIRM_PHRASE) {
          return res.status(400).json({
            success: false,
            code: 'CONFIRMATION_PHRASE_MISMATCH',
            error: `Frase de confirmación incorrecta. Debes escribir exactamente: «${RESTAURACION_CONFIRM_PHRASE}».`,
          });
        }
        if (body.backupDownloaded !== true) {
          return res.status(400).json({
            success: false,
            code: 'BACKUP_NOT_DOWNLOADED',
            error: 'Debes confirmar que has descargado y guardado el respaldo privado antes de aplicar la restauración.',
          });
        }
        const adminModeRaw = String(body.adminMode || 'ninguno').trim().toLowerCase();
        const adminMode: AdminRestoreMode =
          adminModeRaw === 'identifier' || adminModeRaw === 'csprng' ? adminModeRaw : 'ninguno';

        const plan = (body.plan || {}) as Record<string, unknown>;
        const entries = Array.isArray(plan.entries) ? (plan.entries as RestorationPlanEntry[]) : null;
        const planSha256 = String(plan.planSha256 || '').trim().toLowerCase();
        const includeRenamed = plan.includeRenamed === true;
        if (
          !entries ||
          plan.version !== RESTAURACION_PLAN_VERSION ||
          !/^[a-f0-9]{64}$/.test(planSha256)
        ) {
          return res.status(400).json({
            success: false,
            code: 'PLAN_INVALID',
            error: 'Plan de restauración inválido o de versión incompatible. Repite el análisis.',
          });
        }
        // Saneado estructural mínimo de entradas (defno más allá no hace falta: la huella las sella)
        for (const e of entries) {
          if (!e || typeof e.uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(e.uid)) {
            return res.status(400).json({
              success: false,
              code: 'PLAN_INVALID',
              error: 'El plan contiene una entrada ilegítima. Repite el análisis.',
            });
          }
        }
        const recomputed = computePlanSha256(entries, plan.includeRenamed === true);
        if (recomputed !== planSha256) {
          return res.status(400).json({
            success: false,
            code: 'PLAN_FINGERPRINT_MISMATCH',
            error: 'El plan fue alterado tras el análisis (huella SHA-256 no coincide). Operación detenida sin red: repite el análisis y revisa de nuevo.',
          });
        }

        // Preflight Fail-fast: si Google rechaza el token del propietario ahora, detenemos SIN tocar nada.
        const cfg = buildRestauracionCfg();
        try {
          await fetchAllFirebaseAuthUsers(cfg, ownerOauthToken);
        } catch (err: any) {
          const msg = String(err?.message || 'error').split(ownerOauthToken).join('[redactado]');
          console.error('[Restauracion Credenciales] Preflight del token del propietario rechazado:', msg);
          recordSecurityAudit(
            req,
            {
              event: 'ADMIN_RESTAURACION_CREDENCIALES_APLICADA',
              actorUid: req.authUser!.uid,
              actorRol: req.authUser!.rol,
              outcome: 'ERROR',
              detail: 'Aplicación abortada en preflight: Google rechazó el token del propietario. Cero escrituras realizadas.',
            },
            persistAudit
          );
          return res.status(401).json({
            success: false,
            code: 'OWNER_TOKEN_REJECTED',
            error: 'Google rechazó el token OAuth2 del propietario (caducado, sin scope o sin permisos). Ninguna cuenta ha sido modificada.',
          });
        }
        const result = await applyRestorationPlan({
          cfg,
          accessToken: ownerOauthToken,
          entries,
          includeRenamed,
          adminMode,
          now: Date.now(),
        });

        recordSecurityAudit(
          req,
          {
            event: 'ADMIN_RESTAURACION_CREDENCIALES_APLICADA',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: result.failed.length === 0 ? 'SUCCESS' : 'ERROR',
            detail: `Restauración global aplicada: restauradas=${result.restored}, creadas=${result.created}, renombradas=${result.rebased}, admins=${result.adminsRestored}, omitidas=${result.skipped}, fallidas=${result.failed.length}. Contraseñas iniciales (apellido+rol) nunca registradas. Cambio obligatorio en el próximo acceso + sesiones previas invalidadas.`,
          },
          persistAudit
        );

        return res.json({
          success: true,
          restored: result.restored,
          created: result.created,
          rebased: result.rebased,
          adminsRestored: result.adminsRestored,
          skipped: result.skipped,
          failed: result.failed,
          ...(result.adminTemporaryPasswords?.length
            ? { adminTemporaryPasswords: result.adminTemporaryPasswords }
            : {}),
          message:
            'Restauración aplicada. Todas las cuentas procesadas quedan con cambio de contraseña obligatorio en su próximo acceso; las anteriores contraseñas han quedado invalidadas. Las cuentas excluidas (ambigüedad/renombradas no autorizadas/inactivas/…) no se han modificado.',
        });
      } catch (err: any) {
        const token = String((req.body as any)?.ownerOauthToken || '');
        console.error('[Restauracion Credenciales] Error en aplicar:', String(err?.message || err).split(token).join('[redactado]'));
        return res.status(500).json({
          success: false,
          error: 'La restauración se detuvo por un error interno. Las cuentas no procesadas no han sido modificadas.',
        });
      }
    }
  );

  /**
   * Activación por lotes controlada (Zero-IAM) con aislamiento por cuenta:
   * las colisiones (`EMAIL_EXISTS`, `LINK_CONFLICT_OTHER_ACCOUNT`, deshabilitadas o ya activas)
   * detienen únicamente esa cuenta sin bloquear el resto del lote.
   */
  app.post(
    '/api/admin/cuentas/activar-acceso-lote',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const rawUids = Array.isArray(body.cuentaUids) ? body.cuentaUids : [];
        const uniqueUids = Array.from(
          new Set(rawUids.map((u) => String(u || '').trim()).filter(Boolean))
        );

        if (uniqueUids.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'Debes seleccionar al menos una cuenta histórica para activar.',
          });
        }
        const MAX_BATCH = 50;
        if (uniqueUids.length > MAX_BATCH) {
          return res.status(400).json({
            success: false,
            error: `El lote excede el máximo seguro de ${MAX_BATCH} cuentas por operación. Divide la activación en lotes menores.`,
          });
        }
        const ownerOauthToken = String((body as any).ownerOauthToken || '').trim();
        if (ownerOauthToken && !OWNER_OAUTH_TOKEN_PATTERN.test(ownerOauthToken)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OWNER_TOKEN',
            error: 'Token OAuth2 del propietario no válido. Se usa o se sustituye; no se almacena.',
          });
        }

        // Cada cuenta se procesa con lectura dirigida de SUS vínculos; no se descarga
        // /auth_links completo para el lote (escala con el tamaño total de la colección).
        const results: SingleAccountActivationResult[] = [];
        const summary = {
          total: uniqueUids.length,
          activated: 0,
          skippedAlreadyActive: 0,
          skippedDisabled: 0,
          collisions: 0,
          errors: 0,
        };

        for (const cuentaUid of uniqueUids) {
          try {
            const item = await activateSingleAccountZeroIam({
              req,
              cuentaUid,
              mode: 'GENERATE_TEMP',
              ownerOauthToken: ownerOauthToken || undefined,
            });
            results.push(item);
            if (item.ok && item.status === 'ACTIVATED') {
              summary.activated += 1;
            } else if (item.status === 'SKIPPED_ALREADY_ACTIVE') {
              summary.skippedAlreadyActive += 1;
            } else if (item.status === 'SKIPPED_DISABLED') {
              summary.skippedDisabled += 1;
            } else if (
              item.status === 'COLLISION_EMAIL_EXISTS' ||
              item.status === 'COLLISION_LINK_OTHER_ACCOUNT'
            ) {
              summary.collisions += 1;
            } else {
              summary.errors += 1;
            }
          } catch (err: any) {
            summary.errors += 1;
            results.push({
              ok: false,
              httpStatus: err instanceof FirebaseAuthRestError ? err.httpStatus : 500,
              status: 'ERROR',
              code: err?.code || 'ACTIVATION_ERROR',
              cuentaUid,
              username: '',
              nombre: '',
              rol: 'USUARIO',
              canonicalEmail: '',
              error:
                err instanceof FirebaseAuthRestError
                  ? err.message
                  : 'Error inesperado al activar esta cuenta.',
            });
          }
        }

        recordSecurityAudit(
          req,
          {
            event: 'ACTIVAR_ACCESO_LOTE_ZERO_IAM',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: summary.errors === 0 ? 'SUCCESS' : 'ERROR',
            detail: `Lote de activación procesado: total=${summary.total}, activadas=${summary.activated}, yaActivas=${summary.skippedAlreadyActive}, deshabilitadas=${summary.skippedDisabled}, colisiones=${summary.collisions}, errores=${summary.errors}.`,
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          summary,
          results,
        });
      } catch (err: any) {
        console.error('[Admin Activar Lote] Error:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'No se pudo procesar el lote de activación de credenciales.',
        });
      }
    }
  );

  /**
   * Vincula una cuenta heredada existente en `/cuentas/{cuentaUid}` con un UID real de Firebase Auth
   * escribiendo `/auth_links/{firebaseUid}`, preservando íntegros el `uid` y `personaId` históricos.
   * Si se proporciona `email` + `password` en lugar de `firebaseUid`, registra el usuario en
   * Firebase Auth nativo (Identity Toolkit REST) y lo vincula automáticamente.
   */
  app.post(
    '/api/admin/cuentas/vincular-firebase-auth',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const cuentaUid = String(body.cuentaUid || '').trim();
        let firebaseUid = String(body.firebaseUid || '').trim();
        const rawEmail = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!cuentaUid) {
          return res.status(400).json({
            success: false,
            error: 'Debes indicar cuentaUid de la cuenta heredada a vincular.',
          });
        }

        const existingCuenta = await store.getAccountByUid(cuentaUid);
        if (!existingCuenta) {
          return res.status(404).json({
            success: false,
            error: 'La cuenta heredada indicada no existe en Firestore.',
          });
        }

        const canonicalEmail = buildCanonicalTechnicalEmailForAccount(existingCuenta);
        const effectiveEmail = rawEmail || canonicalEmail;
        let inferredMethod: AuthLinkMethod = 'LEGACY_UNCLASSIFIED';

        if (!firebaseUid) {
          if (!effectiveEmail || !isValidEmailAddress(effectiveEmail) || !password) {
            return res.status(400).json({
              success: false,
              error:
                'Debes indicar firebaseUid existente o bien email válido y contraseña robusta (>=12 caracteres) para provisionar Firebase Auth.',
            });
          }
          const policy = validateStrongPassword(password, {
            username: existingCuenta.username || cuentaUid,
            nombre: existingCuenta.nombre,
          });
          if (!policy.valid) {
            return res.status(400).json({
              success: false,
              error: `Contraseña insuficiente: ${policy.errors.join(' ')}`,
              validationErrors: policy.errors,
            });
          }
          const created = await signUpWithEmailPasswordRest(effectiveEmail, password, {
            fetchImpl: options.authRestFetchImpl,
          });
          firebaseUid = created.localId;
          inferredMethod =
            effectiveEmail === canonicalEmail || effectiveEmail.endsWith('@grupo.local')
              ? 'PASSWORD_LOCAL'
              : 'EXTERNAL_EMAIL';
        } else {
          const explicitMethod = String(body.authMethod || '').trim().toUpperCase();
          if (
            explicitMethod === 'PASSWORD_LOCAL' ||
            explicitMethod === 'GOOGLE_RECOVERY' ||
            explicitMethod === 'EXTERNAL_EMAIL'
          ) {
            inferredMethod = explicitMethod as AuthLinkMethod;
          } else if (rawEmail) {
            inferredMethod =
              rawEmail === canonicalEmail || rawEmail.endsWith('@grupo.local')
                ? 'PASSWORD_LOCAL'
                : 'GOOGLE_RECOVERY';
          }
        }

        if (!store.linkLegacyAccountToFirebaseAuth) {
          return res.status(501).json({
            success: false,
            error: 'El almacén actual no implementa vinculación auth_links.',
          });
        }

        const linked = await store.linkLegacyAccountToFirebaseAuth({
          firebaseUid,
          cuentaUid: existingCuenta.uid,
          linkedByAdminUid: req.authUser!.uid,
          authMethod: inferredMethod,
          technicalEmail: inferredMethod === 'PASSWORD_LOCAL' ? effectiveEmail : rawEmail || null,
        });

        if (
          inferredMethod === 'PASSWORD_LOCAL' &&
          canonicalEmail &&
          hasLegacyTechnicalEmailFormat(existingCuenta)
        ) {
          await store
            .updateAccountFields(existingCuenta.uid, { email: canonicalEmail })
            .catch(() => {});
        }

        recordSecurityAudit(
          req,
          {
            event: 'VINCULAR_CUENTA_HEREDADA_FIREBASE_AUTH',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Cuenta heredada ${existingCuenta.uid} (personaId=${existingCuenta.personaId || 'null'}, metodo=${inferredMethod}) vinculada a Firebase Auth UID ${firebaseUid}.`,
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          vinculo: linked,
          cuentaUidPreservado: existingCuenta.uid,
          personaIdPreservado: existingCuenta.personaId ?? null,
        });
      } catch (err: any) {
        const status =
          err instanceof FirebaseAuthRestError
            ? err.httpStatus
            : err instanceof AuthLinkConflictError
              ? err.httpStatus
              : 500;
        return res.status(status).json({
          success: false,
          code: err?.code,
          error:
            err instanceof FirebaseAuthRestError || err instanceof AuthLinkConflictError
              ? err.message
              : 'No se pudo vincular la cuenta heredada con Firebase Auth.',
        });
      }
    }
  );

  /**
   * Alta administrativa Zero-IAM de un nuevo usuario operativo (siempre rol 'USUARIO',
   * impidiendo autoasignación de ADMIN, personaId o activo).
   * Unifica siempre el identificador técnico canónico `<username_normalizado>@grupo.local`,
   * soporta generación CSPRNG de contraseña temporal segura y nunca almacena contraseñas en Firestore.
   */
  app.post(
    '/api/admin/cuentas/provisionar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        if (!store.linkLegacyAccountToFirebaseAuth) {
          return res.status(503).json({ success: false, code: 'AUTH_LINK_UNAVAILABLE', error: 'Alta detenida: no se puede guardar el vínculo de acceso.' });
        }

        const body = (req.body || {}) as Record<string, unknown>;
        const grupoRaw = String(body.grupo || 'U.G.').trim();
        const validGrupo: Grupo =
          grupoRaw === 'US_SEGURIDAD' || grupoRaw === 'U.S.' ? 'US_SEGURIDAD' : 'U.G.';
        const tipoServicio: TipoServicio = validGrupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
        const cleanEmpleo = body.empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2';
        const cleanUsername = String(body.username || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, '');
        const cleanEmail = buildCanonicalTechnicalEmail(cleanUsername);
        const shouldGenerateTemp = body.generateTemporaryPassword === true || !body.password;
        const rawPassword = shouldGenerateTemp
          ? generateHighEntropyTemporaryPassword(16)
          : String(body.password || '');
        const linkedPersonaId =
          typeof body.personaId === 'string' && body.personaId.trim()
            ? body.personaId.trim()
            : null;
        const customNombre =
          typeof body.nombre === 'string' && body.nombre.trim() ? body.nombre.trim() : null;

        if (!cleanUsername || cleanUsername.length < 4) {
          return res.status(400).json({
            success: false,
            error: 'El nombre de usuario debe tener al menos 4 caracteres alfanuméricos.',
          });
        }
        if (!isValidEmailAddress(cleanEmail)) {
          return res.status(400).json({
            success: false,
            error: 'El identificador técnico generado para el usuario no es válido.',
          });
        }

        const policy = validateStrongPassword(rawPassword, { username: cleanUsername });
        if (!policy.valid) {
          return res.status(400).json({
            success: false,
            error: `Contraseña insuficiente: ${policy.errors.join(' ')}`,
            validationErrors: policy.errors,
          });
        }

        const existingUser = await store.findAccountByIdentifier(cleanUsername);
        if (existingUser) {
          return res.status(409).json({
            success: false,
            code: 'USERNAME_ALREADY_EXISTS',
            error: 'Ese nombre de usuario ya está registrado.',
          });
        }

        const nowIso = new Date().toISOString();
        const neutralLabel = getNeutralTemporaryAlias(tipoServicio);
        let persona: Persona | null = linkedPersonaId
          ? await store.getPersonaById(linkedPersonaId)
          : null;
        if (persona) {
          const existingAccountForPersona = await store.getAccountByUid(`user-${persona.id}`);
          if (existingAccountForPersona) {
            return res.status(409).json({
              success: false,
              code: 'PERSONA_ACCOUNT_ALREADY_EXISTS',
              error:
                'Esta persona ya dispone de una cuenta histórica. Usa «Activar acceso» en lugar de duplicar la cuenta.',
            });
          }
        }
        if (!persona) {
          const newPersonaId = `persona-${tipoServicio === 'US' ? 'us-' : ''}${crypto.randomBytes(6).toString('hex')}`;
          persona = {
            id: newPersonaId,
            nombre: customNombre || neutralLabel,
            alias: '',
            empleo: cleanEmpleo,
            grupo: validGrupo,
            tipoServicio,
            telefono: '',
            activo: true,
            fechaCreacion: nowIso,
            fechaActualizacion: nowIso,
          };
          await store.savePersona(persona);
        }

        const effectiveTipoServicio: TipoServicio =
          persona.tipoServicio === 'US' || persona.grupo === 'US_SEGURIDAD' ? 'US' : tipoServicio;

        const createdAuth = await signUpWithEmailPasswordRest(cleanEmail, rawPassword, {
          fetchImpl: options.authRestFetchImpl,
        });

        const cuentaUid = `user-${persona.id}`;
        const newAccount: StoredAccountRecord = {
          id: cuentaUid,
          uid: cuentaUid,
          personaId: persona.id,
          username: cleanUsername,
          email: cleanEmail,
          nombre: persona.nombre || customNombre || neutralLabel,
          alias: persona.alias || '',
          rol: 'USUARIO',
          tipoServicio: effectiveTipoServicio,
          activo: true,
          requiereCambioCredenciales: true,
          fechaCreacion: nowIso,
          ultimoAcceso: nowIso,
        };
        await store.saveAccount(newAccount);

        if (store.linkLegacyAccountToFirebaseAuth) {
          await store.linkLegacyAccountToFirebaseAuth({
            firebaseUid: createdAuth.localId,
            cuentaUid,
            linkedByAdminUid: req.authUser!.uid,
            authMethod: 'PASSWORD_LOCAL',
            technicalEmail: cleanEmail,
          });
        }

        recordSecurityAudit(
          req,
          {
            event: 'PROVISIONAR_CUENTA_ADMIN_ZERO_IAM',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Cuenta ${cuentaUid} (personaId=${persona.id}, unidad=${effectiveTipoServicio}, empleo=${persona.empleo}) provisionada en Firebase Auth por ADMIN.`,
          },
          persistAudit
        );

        return res.status(201).json({
          success: true,
          cuenta: sanitizeAccountForClient(newAccount),
          firebaseUid: createdAuth.localId,
          personaId: persona.id,
          canonicalEmail: cleanEmail,
          temporaryPassword: rawPassword,
        });
      } catch (err: any) {
        const status =
          err instanceof FirebaseAuthRestError
            ? err.httpStatus
            : err instanceof AuthLinkConflictError
              ? err.httpStatus
              : 500;
        return res.status(status).json({
          success: false,
          code: err?.code,
          error:
            err instanceof FirebaseAuthRestError || err instanceof AuthLinkConflictError
              ? err.message
              : 'No se pudo provisionar la nueva cuenta.',
        });
      }
    }
  );

  /**
   * Alta administrativa Zero-IAM de una nueva cuenta de Administrador (p. ej. `Arquero`),
   * estrictamente reservada a un ADMIN autenticado con Aviso vigente y sin suplantación.
   * - Crea la identidad técnica `<username_normalizado>@grupo.local` en Firebase Auth (coste 0 €).
   * - Crea `/cuentas/{firebaseUid}` con `rol: 'ADMIN'`, `personaId: null` y `requiereCambioCredenciales: true`.
   * - Nunca modifica ni elimina cuentas históricas (ADMIN1/ADMIN2) ni duplica fichas en `/personas`.
   * - Nunca almacena contraseñas en texto claro en Firestore ni en logs de auditoría.
   */
  app.post(
    '/api/admin/cuentas/provisionar-admin',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      setNoStoreSensitiveHeaders(res);
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const rawUsername = String(body.username || '').trim();
        const cleanUsername = rawUsername
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, '');
        const cleanEmail = buildCanonicalTechnicalEmail(cleanUsername);
        const shouldGenerateTemp = body.generateTemporaryPassword === true || !body.password;
        const rawPassword = shouldGenerateTemp
          ? generateHighEntropyTemporaryPassword(16)
          : String(body.password || '');
        const cleanNombre =
          typeof body.nombre === 'string' && body.nombre.trim()
            ? body.nombre.trim().slice(0, 80)
            : rawUsername || cleanUsername;
        const cleanAlias =
          typeof body.alias === 'string' && body.alias.trim()
            ? body.alias.trim().slice(0, 40)
            : cleanNombre.slice(0, 40);

        if (!cleanUsername || cleanUsername.length < 4) {
          return res.status(400).json({
            success: false,
            error: 'El nombre de usuario del administrador debe tener al menos 4 caracteres alfanuméricos.',
          });
        }
        if (!isValidEmailAddress(cleanEmail)) {
          return res.status(400).json({
            success: false,
            error: 'El identificador técnico generado para el administrador no es válido.',
          });
        }

        const policy = validateStrongPassword(rawPassword, {
          username: cleanUsername,
          nombre: cleanNombre,
        });
        if (!policy.valid) {
          return res.status(400).json({
            success: false,
            error: `Contraseña insuficiente: ${policy.errors.join(' ')}`,
            validationErrors: policy.errors,
          });
        }

        const existingUser = await store.findAccountByIdentifier(cleanUsername);
        if (existingUser) {
          return res.status(409).json({
            success: false,
            code: 'USERNAME_ALREADY_EXISTS',
            error: 'Ese nombre de usuario ya está registrado. No se ha modificado ninguna cuenta histórica.',
          });
        }

        const nowIso = new Date().toISOString();
        let firebaseUid: string;
        if (firebaseClientAuth) {
          const createdAuth = await signUpWithEmailPasswordRest(cleanEmail, rawPassword, {
            fetchImpl: options.authRestFetchImpl,
          });
          firebaseUid = createdAuth.localId;
        } else {
          firebaseUid = `admin-${cleanUsername}-${crypto.randomBytes(4).toString('hex')}`;
        }

        const scryptCreds = firebaseClientAuth ? null : hashPasswordScrypt(rawPassword);
        const newAdminAccount: StoredAccountRecord = {
          id: firebaseUid,
          uid: firebaseUid,
          personaId: null,
          username: cleanUsername,
          email: cleanEmail,
          nombre: cleanNombre,
          alias: cleanAlias,
          rol: 'ADMIN',
          tipoServicio: 'GUARDIA',
          activo: true,
          ...(scryptCreds
            ? {
                passwordHash: scryptCreds.hash,
                passwordSalt: scryptCreds.salt,
                hashAlgorithm: 'scrypt-v1' as const,
              }
            : {}),
          requiereCambioCredenciales: true,
          fechaCreacion: nowIso,
          ultimoAcceso: nowIso,
        };
        await store.saveAccount(newAdminAccount);

        if (isZeroIamMode && store.linkLegacyAccountToFirebaseAuth) {
          await store.linkLegacyAccountToFirebaseAuth({
            firebaseUid,
            cuentaUid: firebaseUid,
            linkedByAdminUid: req.authUser!.uid,
            authMethod: 'PASSWORD_LOCAL',
            technicalEmail: cleanEmail,
          });
        }

        recordSecurityAudit(
          req,
          {
            event: 'PROVISIONAR_ADMIN_ZERO_IAM',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Cuenta de Administrador ${firebaseUid} (username=${cleanUsername}, personaId=null, requiereCambioCredenciales=true) provisionada sin alterar cuentas históricas.`,
          },
          persistAudit
        );

        return res.status(201).json({
          success: true,
          cuenta: sanitizeAccountForClient(newAdminAccount),
          firebaseUid,
          canonicalEmail: cleanEmail,
          requiereCambioCredenciales: true,
          temporaryPassword: rawPassword,
        });
      } catch (err: any) {
        const status =
          err instanceof FirebaseAuthRestError
            ? err.httpStatus
            : err instanceof AuthLinkConflictError
              ? err.httpStatus
              : 500;
        return res.status(status).json({
          success: false,
          code: err?.code,
          error:
            err instanceof FirebaseAuthRestError || err instanceof AuthLinkConflictError
              ? err.message
              : 'No se pudo provisionar la nueva cuenta de administrador.',
        });
      }
    }
  );

  /**
   * Sincroniza las proyecciones Zero-IAM de mínimo privilegio (`/directorio_operativo`,
   * `/ausencias_us_cupos`) a partir de los datos maestros.
   */
  app.post(
    '/api/admin/indices/sincronizar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        if (!store.syncOperationalProjectionsAdmin) {
          return res.status(200).json({
            success: true,
            mode: store.storeMode || 'standard',
            synced: false,
            message: 'Sincronización de proyecciones solo requerida en modo Zero-IAM.',
          });
        }
        const summary = await store.syncOperationalProjectionsAdmin();
        recordSecurityAudit(
          req,
          {
            event: 'SINCRONIZAR_INDICES_ZERO_IAM',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Proyecciones Zero-IAM sincronizadas: directorio=${summary.directorioCount}, cuposUS=${summary.ausenciasCuposCount}, cuentasNorm=${summary.cuentasNormalizadasCount ?? 0}, cuadrantesNorm=${summary.cuadrantesNormalizadosCount ?? 0}.`,
          },
          persistAudit
        );
        return res.status(200).json({
          success: true,
          synced: true,
          ...summary,
        });
      } catch (err: any) {
        const failure = mapFirestoreReadError(
          err,
          'No se pudieron sincronizar las proyecciones operativas.'
        );
        if (failure.httpStatus !== 403) {
          console.error('[Sync proyecciones] Error:', err?.message || err);
        }
        return res.status(failure.httpStatus).json({
          success: false,
          code: failure.code,
          error: failure.error,
        });
      }
    }
  );

  // =========================================================================
  // 6. SELLADO CRIPTOGRÁFICO Y VERIFICACIÓN INDEPENDIENTE DE CSV (R-05)
  // =========================================================================

  app.post(
    '/api/documentos/sellar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const { documento, prefijo = 'CSV' } = req.body || {};
        if (!documento || !documento.id || !documento.solicitudId || !documento.personaA?.id) {
          return res.status(400).json({
            success: false,
            error: 'Faltan campos obligatorios del documento de cambio para el sellado.',
          });
        }

        const safePrefix = prefijo === 'US-CSV' ? 'US-CSV' : 'CSV';
        const documentoConMetadatos = {
          ...documento,
          autorizacionAdmin: {
            ...(documento.autorizacionAdmin || {}),
            adminUid: req.authUser!.uid,
            adminNombre: req.authUser!.nombre,
            resolucion: 'AUTORIZADO',
            fechaAutorizacion: documento.autorizacionAdmin?.fechaAutorizacion || new Date().toISOString(),
          },
          metadatosServidor: {
            ipSellado: getClientIp(req),
            selladoPorUid: req.authUser!.uid,
          },
        };

        const seal = sealCambioDocumentServer(documentoConMetadatos, safePrefix);
        const sealedDocument = {
          ...documentoConMetadatos,
          ...seal,
        };

        await store.saveSealedDocumento(sealedDocument.id, sealedDocument);

        recordSecurityAudit(
          req,
          {
            event: 'SELLO_DOCUMENTO',
            outcome: 'SUCCESS',
            detail: `Documento ${sealedDocument.id} sellado con CSV ${seal.codigoVerificacion} (SHA-256 + HMAC-SHA256).`,
          },
          persistAudit
        );

        return res.status(201).json({
          success: true,
          seal,
          documento: sealedDocument,
        });
      } catch (err: any) {
        const isImmutableConflict = String(err?.message || '').includes('INMUTABILIDAD') || err?.code === 6;
        return res.status(isImmutableConflict ? 409 : 500).json({
          success: false,
          error: isImmutableConflict
            ? 'Este documento ya fue sellado y es estrictamente inmutable.'
            : 'No se pudo sellar el documento.',
        });
      }
    }
  );

  const requireAuthIfZeroIam = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ) => {
    if (!isZeroIamMode) {
      return next();
    }
    return requireAuth(req, res, next);
  };

  app.get(
    '/api/documentos/verificar/:codigo',
    requireAuthIfZeroIam,
    documentoVerifyLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const codigo = String(req.params.codigo || '').trim();
      if (!codigo || codigo.length < 8 || codigo.length > 80 || !/^[A-Za-z0-9-]+$/.test(codigo)) {
        return res.status(400).json({ valido: false, error: 'Código de verificación inválido.' });
      }

      const doc = await store.getDocumentoByCodigo(codigo);
      if (!doc) {
        return res.status(404).json({
          valido: false,
          error: 'No existe ningún documento registrado con ese código de verificación.',
        });
      }

      const verificacion = verifyCambioDocumentIntegrity(doc);
      return res.status(200).json({
        ...verificacion,
        fechaEmision: doc.fechaEmision,
        fechaSelladoServidor: doc.fechaSelladoServidor || null,
        tipoCambio: doc.tipoCambio,
        versionDocumento: doc.versionDocumento || 1,
        avisoLegalEidas:
          'Aceptación electrónica interna con trazabilidad criptográfica de integridad (SHA-256 + HMAC-SHA256). No constituye firma electrónica avanzada ni cualificada conforme al Reglamento (UE) n.º 910/2014 (eIDAS).',
      });
    }
  );

  app.post(
    '/api/documentos/verificar',
    requireAuth,
    requireDataProtection,
    async (req: AuthenticatedRequest, res: Response) => {
      const { documento } = req.body || {};
      if (!documento || typeof documento !== 'object') {
        return res.status(400).json({ valido: false, error: 'Se requiere el documento a verificar.' });
      }

      const verificacion = verifyCambioDocumentIntegrity(documento);
      let coincideConServidor: boolean | null = null;
      if (documento.codigoVerificacion) {
        const serverCopy = await store.getDocumentoByCodigo(String(documento.codigoVerificacion));
        if (serverCopy) {
          const serverCheck = verifyCambioDocumentIntegrity(serverCopy);
          coincideConServidor = serverCheck.sha256Recalculado === verificacion.sha256Recalculado;
          if (!coincideConServidor) {
            verificacion.valido = false;
            verificacion.errores.push(
              'DISCREPANCIA CON SERVIDOR: el documento aportado no coincide byte a byte con la copia oficial archivada.'
            );
          }
        }
      }

      return res.status(200).json({
        ...verificacion,
        coincideConServidor,
      });
    }
  );

  // =========================================================================
  // 6B. NC-10: RESTAURACIÓN ADMINISTRATIVA DE RESPALDOS VÍA SERVIDOR ADMIN SDK
  // =========================================================================
  app.post(
    '/api/admin/respaldos/restaurar',
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const { backupId } = req.body || {};
        const cleanBackupId = String(backupId || '').trim();
        if (!cleanBackupId) {
          return res.status(400).json({
            success: false,
            error: 'Se requiere el identificador del respaldo a restaurar.',
          });
        }

        const result = await store.restoreBackupByUnitAdmin(cleanBackupId, {
          uid: req.authUser!.uid,
          nombre: req.authUser!.nombre,
        });

        recordSecurityAudit(
          req,
          {
            event: 'RESTAURAR_RESPALDO_ADMIN',
            outcome: 'SUCCESS',
            detail: `Restauración completada para ${result.tipoServicio === 'US' ? 'U.S.' : 'U.G.'} desde ${cleanBackupId} (resguardo previo: ${result.backupEmergenciaId}).`,
          },
          persistAudit
        );

        return res.status(200).json(result);
      } catch (err: any) {
        if (err instanceof BackupIntegrityError || err?.code === 'BACKUP_INTEGRITY_ERROR') {
          recordSecurityAudit(
            req,
            {
              event: 'RESTAURAR_RESPALDO_INTEGRIDAD_INVALIDA',
              outcome: 'DENIED',
              detail: `Restauración rechazada antes de iniciarse por fallo obligatorio de integridad SHA-256 (motivo interno: ${err.reasonCode || 'INTEGRITY_FAILED'}). Ningún dato modificado.`,
            },
            persistAudit
          );
          return res.status(422).json({
            success: false,
            code: 'BACKUP_INTEGRITY_ERROR',
            datosModificados: false,
            error:
              'El respaldo seleccionado no supera la verificación obligatoria de integridad. La restauración no se ha iniciado y no se ha modificado ningún dato.',
          });
        }
        if (err instanceof EmergencyBackupError || err?.code === 'EMERGENCY_BACKUP_FAILED') {
          recordSecurityAudit(
            req,
            {
              event: 'RESTAURAR_RESPALDO_ABORTADO_EMERGENCIA',
              outcome: 'DENIED',
              detail: `Restauración detenida antes de borrar o sobrescribir datos: no se pudo almacenar o verificar el respaldo de emergencia (${err.backupEmergenciaId}).`,
            },
            persistAudit
          );
          return res.status(503).json({
            success: false,
            code: 'EMERGENCY_BACKUP_FAILED',
            datosModificados: false,
            backupId: err.backupId,
            backupEmergenciaId: err.backupEmergenciaId,
            tipoServicio: err.tipoServicio,
            error:
              'Restauración detenida antes de modificar datos: no se pudo almacenar o verificar el respaldo previo de emergencia.',
          });
        }
        if (err instanceof PartialRestoreError || err?.code === 'RESTORE_PARTIAL_FAILURE') {
          recordSecurityAudit(
            req,
            {
              event: 'RESTAURAR_RESPALDO_FALLO_PARCIAL',
              outcome: 'DENIED',
              detail: `Fallo parcial restaurando respaldo (${err.faseFallo} lote ${err.loteFallido}/${err.totalLotesFase}). Resguardo previo intacto: ${err.backupEmergenciaId}.`,
            },
            persistAudit
          );
          return res.status(500).json({
            success: false,
            code: 'RESTORE_PARTIAL_FAILURE',
            backupId: err.backupId,
            backupEmergenciaId: err.backupEmergenciaId,
            tipoServicio: err.tipoServicio,
            faseFallo: err.faseFallo,
            lotesCompletados: err.lotesCompletados,
            loteFallido: err.loteFallido,
            totalLotesFase: err.totalLotesFase,
            recuperableConBackupEmergencia: true,
            procedimientoRecuperacion: err.procedimientoRecuperacion,
            error: 'La restauración sufrió un fallo parcial entre lotes. Se ha preservado el respaldo de emergencia previo para recuperación.',
          });
        }
        const notFound = String(err?.message || '').includes('no encontrado');
        return res.status(notFound ? 404 : 500).json({
          success: false,
          error: notFound
            ? 'Respaldo no encontrado.'
            : 'No se pudo completar la restauración del respaldo.',
        });
      }
    }
  );

  // =========================================================================
  // 8. NOTIFICACIONES PUSH — WEB PUSH VAPID (ZERO-IAM 0 €) + COMPATIBILIDAD FCM v1
  //    (I-03: RESOLUCIÓN AUTORITATIVA EN SERVIDOR Y CIFRADO AES-256-GCM DE SUSCRIPCIONES)
  // =========================================================================

  app.get('/api/push/vapid-public-key', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
    const vapid = getVapidConfig();
    if (!vapid) {
      return res.status(200).json({
        success: true,
        configured: false,
        publicKey: null,
      });
    }
    return res.status(200).json({
      success: true,
      configured: true,
      publicKey: vapid.publicKey,
    });
  });

  app.post(
    '/api/push/subscribe',
    requireAuth,
    requireDataProtection,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const validation = validateWebPushSubscription(req.body?.subscription ?? req.body);
        if (!validation.valid || !validation.subscription) {
          return res.status(400).json({
            success: false,
            error: validation.error || 'Suscripción Web Push inválida.',
          });
        }
        if (!store.registerWebPushSubscription) {
          return res.status(501).json({
            success: false,
            error: 'Registro Web Push VAPID no disponible en este modo de almacén.',
          });
        }
        const registered = await store.registerWebPushSubscription({
          uid: req.authUser!.uid,
          personaId: req.authUser!.personaId ?? null,
          rol: req.authUser!.rol === 'ADMIN' ? 'ADMIN' : 'USUARIO',
          tipoServicio: req.authUser!.tipoServicio === 'US' ? 'US' : 'GUARDIA',
          activo: true,
          subscription: validation.subscription,
        });
        recordSecurityAudit(
          req,
          {
            event: 'REGISTRO_WEB_PUSH_VAPID',
            actorUid: req.authUser!.uid,
            actorRol: req.authUser!.rol,
            outcome: 'SUCCESS',
            detail: `Suscripción Web Push VAPID cifrada y registrada (${registered.subscriptionId}).`,
          },
          persistAudit
        );
        return res.status(201).json({
          success: true,
          subscriptionId: registered.subscriptionId,
          totalActive: registered.totalActive,
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          error: 'No se pudo registrar la suscripción Web Push.',
        });
      }
    }
  );

  app.post(
    '/api/push/unsubscribe',
    requireAuth,
    rejectIfImpersonating,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const subscriptionId = String(req.body?.subscriptionId || '').trim();
        if (!subscriptionId) {
          return res.status(400).json({ success: false, error: 'Se requiere subscriptionId.' });
        }
        if (!store.unregisterWebPushSubscription) {
          return res.status(200).json({ success: true, removed: false });
        }
        const removed = await store.unregisterWebPushSubscription(
          req.authUser!.uid,
          subscriptionId
        );
        return res.status(200).json({ success: true, removed });
      } catch {
        return res.status(500).json({
          success: false,
          error: 'No se pudo revocar la suscripción Web Push.',
        });
      }
    }
  );

  app.post(
    '/api/push/send',
    requireAuth,
    requireDataProtection,
    rejectIfImpersonating,
    emailPushLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const {
          tokens,
          subscriptions: rawSubscriptions,
          payload,
          destinatarioUid,
          destinatarioPersonaId,
          esParaAdmin,
          esParaTodos,
          tipoServicio,
        } = req.body || {};

        // 1. Retirada definitiva del chat interno (prioridad máxima para todos los roles -> HTTP 410)
        const requestedTab = String(payload?.linkTab || '').trim().toLowerCase();
        const requestedTipo = String(payload?.tipo || '').trim().toUpperCase();
        if (
          requestedTab === 'chat' ||
          requestedTipo === 'MENSAJE_ADMINISTRATIVO' ||
          requestedTipo === 'MENSAJE_CHAT'
        ) {
          recordSecurityAudit(
            req,
            {
              event: 'DEPRECATED_CHAT_PUSH_BLOCKED',
              outcome: 'DENIED',
              detail: `Intento bloqueado de enviar notificación push exclusiva de chat interno (tipo=${requestedTipo || 'N/A'}, linkTab=${requestedTab || 'N/A'}).`,
            },
            persistAudit
          );
          return res.status(410).json({
            success: false,
            code: 'CHAT_NOTIFICATIONS_REMOVED',
            error: 'Las notificaciones exclusivas del chat interno han sido retiradas definitivamente.',
          });
        }

        const isAdminSender = req.authUser!.rol === 'ADMIN';
        const senderUnit: 'GUARDIA' | 'US' =
          req.authUser!.tipoServicio === 'US' ? 'US' : 'GUARDIA';

        const safePayload = {
          titulo: String(payload?.titulo || 'Gestor Operativo').slice(0, 120),
          mensaje: String(payload?.mensaje || 'Tienes una nueva actualización operativa.').slice(0, 240),
          linkTab: String(payload?.linkTab || 'cuadrantes').slice(0, 40),
          referenciaId: String(payload?.referenciaId || '').slice(0, 80),
          notificacionId: String(payload?.notificacionId || '').slice(0, 80),
          tipo: String(payload?.tipo || 'AVISO_IMPORTANTE').slice(0, 60),
        };

        let resolvedRawTokens: string[] = [];
        let resolvedWebPushSubs: Array<{ id: string; subscription: WebPushSubscriptionInput }> = [];

        if (!isAdminSender) {
          // I-03: Los usuarios ordinarios NUNCA pueden suministrar tokens FCM ni suscripciones arbitrarias
          if (tokens !== undefined || rawSubscriptions !== undefined) {
            recordSecurityAudit(
              req,
              {
                event: 'PUSH_ARBITRARY_TOKENS_BLOCKED',
                actorUid: req.authUser!.uid,
                actorRol: req.authUser!.rol,
                outcome: 'DENIED',
                detail: 'Usuario ordinario intentó suministrar destinos push arbitrarios en /api/push/send.',
              },
              persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'ARBITRARY_TOKENS_FORBIDDEN',
              error:
                'Los usuarios ordinarios no pueden indicar tokens ni suscripciones push directamente; el servidor resuelve los destinatarios autorizados.',
            });
          }

          if (esParaTodos === true) {
            recordSecurityAudit(
              req,
              {
                event: 'PUSH_BROADCAST_FORBIDDEN',
                actorUid: req.authUser!.uid,
                actorRol: req.authUser!.rol,
                outcome: 'DENIED',
                detail: 'Usuario ordinario intentó enviar una notificación push masiva (esParaTodos).',
              },
              persistAudit
            );
            return res.status(403).json({
              success: false,
              code: 'BROADCAST_PUSH_FORBIDDEN',
              error: 'Solo un administrador puede enviar notificaciones masivas.',
            });
          }

          const hasTarget = Boolean(
            esParaAdmin === true ||
              (typeof destinatarioUid === 'string' && destinatarioUid.trim()) ||
              (typeof destinatarioPersonaId === 'string' && destinatarioPersonaId.trim())
          );
          if (!hasTarget) {
            return res.status(400).json({
              success: false,
              error:
                'Debes indicar un destinatario operativo válido (esParaAdmin, destinatarioUid o destinatarioPersonaId).',
            });
          }

          const targetQuery = {
            destinatarioUid: typeof destinatarioUid === 'string' ? destinatarioUid.trim() : null,
            destinatarioPersonaId:
              typeof destinatarioPersonaId === 'string' ? destinatarioPersonaId.trim() : null,
            esParaAdmin: esParaAdmin === true,
            esParaTodos: false,
          };

          // En modo Zero-IAM resuelve exclusivamente en /push_buzones cifrados;
          // en modo Admin SDK / memoria resuelve tanto FCM como Web Push VAPID
          const fcmResolution = !isZeroIamMode
            ? await store.resolvePushTargetTokens(targetQuery)
            : { found: false, targetAccount: null, tokens: [] };
          const vapidResolution = store.resolveWebPushTargetSubscriptions
            ? await store.resolveWebPushTargetSubscriptions(targetQuery)
            : { found: false, targetAccount: null, subscriptions: [] };

          const resolvedFound = fcmResolution.found || vapidResolution.found;
          const resolvedTargetAccount =
            fcmResolution.targetAccount || vapidResolution.targetAccount;

          if (!esParaAdmin) {
            const unifiedUnavailableResponse = {
              success: false,
              code: 'PUSH_TARGET_UNAVAILABLE_OR_FORBIDDEN',
              error: 'No está permitido o no es posible enviar la notificación al destinatario indicado.',
            };

            if (!resolvedFound || !resolvedTargetAccount || !resolvedTargetAccount.activo) {
              recordSecurityAudit(
                req,
                {
                  event: 'PUSH_TARGET_NOT_FOUND',
                  actorUid: req.authUser!.uid,
                  actorRol: req.authUser!.rol,
                  outcome: 'DENIED',
                  detail: 'Destinatario de notificación push inexistente o inactivo.',
                },
                persistAudit
              );
              return res.status(403).json(unifiedUnavailableResponse);
            }

            const targetIsAdmin = resolvedTargetAccount.rol === 'ADMIN';
            if (!targetIsAdmin && resolvedTargetAccount.tipoServicio !== senderUnit) {
              recordSecurityAudit(
                req,
                {
                  event: 'PUSH_CROSS_UNIT_BLOCKED',
                  actorUid: req.authUser!.uid,
                  actorRol: req.authUser!.rol,
                  outcome: 'DENIED',
                  detail: `Intento bloqueado de notificación push hacia otra unidad (${senderUnit} -> ${resolvedTargetAccount.tipoServicio}).`,
                },
                persistAudit
              );
              return res.status(403).json(unifiedUnavailableResponse);
            }
          }

          resolvedRawTokens = fcmResolution.tokens;
          resolvedWebPushSubs = vapidResolution.subscriptions;
        } else {
          // ADMIN: admite resolución estructurada en servidor o lista explícita de tokens administrativos
          const hasStructuredTarget = Boolean(
            esParaTodos === true ||
              esParaAdmin === true ||
              (typeof destinatarioUid === 'string' && destinatarioUid.trim()) ||
              (typeof destinatarioPersonaId === 'string' && destinatarioPersonaId.trim())
          );

          if (hasStructuredTarget && tokens === undefined) {
            const unitFilter: 'GUARDIA' | 'US' | undefined =
              tipoServicio === 'US' ? 'US' : tipoServicio === 'GUARDIA' ? 'GUARDIA' : undefined;
            const targetQuery = {
              destinatarioUid: typeof destinatarioUid === 'string' ? destinatarioUid.trim() : null,
              destinatarioPersonaId:
                typeof destinatarioPersonaId === 'string' ? destinatarioPersonaId.trim() : null,
              esParaAdmin: esParaAdmin === true,
              esParaTodos: esParaTodos === true,
              tipoServicio: unitFilter,
            };
            if (!isZeroIamMode) {
              const fcmRes = await store.resolvePushTargetTokens(targetQuery);
              resolvedRawTokens = fcmRes.tokens;
            }
            if (store.resolveWebPushTargetSubscriptions) {
              const vapidRes = await store.resolveWebPushTargetSubscriptions(targetQuery);
              resolvedWebPushSubs = vapidRes.subscriptions;
            }
          } else {
            if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 500) {
              return res.status(400).json({
                success: false,
                error: 'Se requiere una lista válida de entre 1 y 500 tokens o un destinatario estructurado.',
              });
            }
            resolvedRawTokens = tokens;
          }
        }

        // 2. Priorizar Web Push VAPID cuando existen suscripciones Web Push registradas (Zero-IAM 0 €)
        if (resolvedWebPushSubs.length > 0 && store.sendWebPushVapid) {
          const vapidRes = await store.sendWebPushVapid(resolvedWebPushSubs, safePayload);
          if (vapidRes.mode === 'web-push-vapid') {
            return res.status(200).json({
              success: true,
              mode: 'web-push-vapid',
              sentCount: vapidRes.sentCount,
              failureCount: vapidRes.failureCount,
              expiredSubscriptionIds: vapidRes.expiredSubscriptionIds,
            });
          }
          if (isZeroIamMode && vapidRes.mode === 'unconfigured') {
            return res.status(503).json({
              success: false,
              mode: 'web-push-vapid-unconfigured',
              sentCount: 0,
              error:
                'Web Push VAPID requiere configurar VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY en Vercel.',
            });
          }
        }

        const safeTokens = resolvedRawTokens
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0 && !t.startsWith('dev-'))
          .slice(0, 500);

        if (safeTokens.length === 0) {
          return res.status(200).json({
            success: true,
            mode: isZeroIamMode ? 'no-web-push-subscriptions' : 'no-fcm-tokens',
            sentCount: 0,
            failureCount: 0,
          });
        }

        const fcmResult = await store.sendFcmV1Multicast(safeTokens, safePayload);
        if (fcmResult.mode === 'unconfigured') {
          return res.status(503).json({
            success: false,
            mode: 'fcm-v1-unconfigured',
            sentCount: 0,
            error:
              'FCM HTTP v1 requiere cuenta de servicio; usa Web Push VAPID en modo Zero-IAM configurando VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY.',
          });
        }

        return res.status(200).json({
          success: true,
          mode: fcmResult.mode,
          sentCount: fcmResult.sentCount,
          failureCount: fcmResult.failureCount,
          invalidTokens: fcmResult.invalidTokens,
        });
      } catch (err: any) {
        console.error('[Push Delivery] Error controlado:', err?.message || err);
        return res.status(502).json({
          success: false,
          error: 'No se pudo enviar la notificación push.',
        });
      }
    }
  );

  // =========================================================================
  // 9. ENVÍO DE DOCUMENTO EXCEL POR GMAIL (ADMIN + BLOQUE 4 + SIN CORREO HARDCODEADO)
  // =========================================================================
  app.post(
    '/api/email/enviar-documento-cambio',
    mediaJsonParser,
    requireAuth,
    requireAdmin,
    requireDataProtection,
    rejectIfImpersonating,
    emailPushLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const {
          emisor,
          destinatario,
          asunto,
          cuerpo,
          excelBase64,
          nombreArchivo,
          idCambio,
        } = req.body || {};

        const configuredSender = getConfiguredEmailSender();
        const senderEmail = sanitizeEmailHeaderValue(configuredSender || String(emisor || ''));
        const safeRecipient = sanitizeEmailHeaderValue(String(destinatario || ''));
        const safeSubject = sanitizeEmailHeaderValue(String(asunto || ''));
        const safeFilename = sanitizeEmailHeaderValue(String(nombreArchivo || '')).replace(
          /[^a-zA-Z0-9._-]/g,
          '_'
        );

        if (!isValidEmailAddress(senderEmail)) {
          return res.status(400).json({
            success: false,
            error:
              'Cuenta emisora no configurada o inválida. Configura EMAIL_FROM_ADDRESS en el entorno del servidor.',
          });
        }
        if (!isValidEmailAddress(safeRecipient)) {
          return res.status(400).json({
            success: false,
            error: 'Dirección de correo de destino inválida.',
          });
        }
        if (!safeSubject || !excelBase64 || !safeFilename) {
          return res.status(400).json({
            success: false,
            error: 'Faltan parámetros obligatorios (asunto, adjunto Excel o nombre de archivo).',
          });
        }

        const gmailTokenHeader = req.headers['x-gmail-access-token'];
        const accessToken =
          typeof gmailTokenHeader === 'string' && gmailTokenHeader.trim()
            ? gmailTokenHeader.trim()
            : null;

        if (!accessToken) {
          return res.status(401).json({
            success: false,
            requireAuth: true,
            error: 'Falta autorización OAuth de Gmail (cabecera X-Gmail-Access-Token).',
          });
        }

        const boundary = `----=_Part_${crypto.randomBytes(8).toString('hex')}`;
        const utf8Subject = `=?utf-8?B?${Buffer.from(safeSubject, 'utf-8').toString('base64')}?=`;
        const cleanAttachmentBase64 = String(excelBase64).replace(/\s+/g, '');

        const mimeMessage = [
          `From: ${senderEmail}`,
          `To: ${safeRecipient}`,
          `Subject: ${utf8Subject}`,
          'MIME-Version: 1.0',
          `Content-Type: multipart/mixed; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset="UTF-8"',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from(String(cuerpo || ''), 'utf-8').toString('base64'),
          '',
          `--${boundary}`,
          `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="${safeFilename}"`,
          'Content-Transfer-Encoding: base64',
          `Content-Disposition: attachment; filename="${safeFilename}"`,
          '',
          cleanAttachmentBase64,
          '',
          `--${boundary}--`,
        ].join('\r\n');

        const encodedRaw = Buffer.from(mimeMessage, 'utf-8')
          .toString('base64')
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');

        const gmailResponse = await fetch(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ raw: encodedRaw }),
          }
        );

        const gmailData: any = await gmailResponse.json();
        if (!gmailResponse.ok) {
          const isAuthErr = gmailResponse.status === 401 || gmailResponse.status === 403;
          return res.status(gmailResponse.status).json({
            success: false,
            requireAuth: isAuthErr,
            error: isAuthErr
              ? 'Sesión de Gmail expirada o sin permisos de envío. Vuelve a conectar Gmail.'
              : 'Error rechazado por Gmail API al intentar enviar el documento.',
          });
        }

        recordSecurityAudit(
          req,
          {
            event: 'ENVIO_EMAIL_CAMBIO',
            outcome: 'SUCCESS',
            detail: `Documento ${String(idCambio || safeFilename)} remitido por administrador.`,
          },
          persistAudit
        );

        return res.status(200).json({
          success: true,
          messageId: gmailData.id,
          threadId: gmailData.threadId,
          cuentaEmisora: senderEmail,
        });
      } catch (err: any) {
        console.error('[Email Envio] Error controlado:', err?.message || err);
        return res.status(502).json({
          success: false,
          error: 'No se pudo completar el envío de correo electrónico.',
        });
      }
    }
  );

  // =========================================================================
  // 10. HEALTH CHECK MÍNIMO SIN FILTRAR CONFIGURACIÓN INTERNA
  // =========================================================================
  app.get('/api/health', (_req: Request, res: Response) => {
    return res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  // Fallback JSON explícito para rutas /api/* inexistentes (evita respuestas HTML de Express)
  app.use('/api', (_req: Request, res: Response) => {
    return res.status(404).json({
      success: false,
      error: 'Ruta API no encontrada.',
    });
  });

  // =========================================================================
  // 11. MANEJADOR DE ERRORES CONTROLADO (SIN STACK TRACES NI SECRETOS)
  // =========================================================================
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err?.message === 'CORS_ORIGIN_DENIED') {
      recordSecurityAudit(
        req,
        {
          event: 'CORS_ORIGIN_REJECTED',
          outcome: 'DENIED',
          detail: 'Origen bloqueado por política CORS.',
        },
        persistAudit
      );
      return res.status(403).json({
        success: false,
        error: 'Origen no autorizado por política CORS.',
      });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        success: false,
        error: 'El tamaño de la solicitud supera el límite permitido.',
      });
    }
    console.error('[Server Error Handler]', err?.message || 'Error interno no especificado');
    return res.status(500).json({
      success: false,
      error: 'Error interno del servidor.',
    });
  });

  // =========================================================================
  // 12. SERVICIO FRONTEND (VITE DEV CONDICIONAL O DIST STATIC EN PRODUCCIÓN)
  //     C-01: Carga dinámica no-estática de Vite para evitar empaquetarlo en Vercel Serverless
  // =========================================================================
  if (options.enableFrontendMiddleware !== false) {
    if (!IS_PRODUCTION) {
      const vitePkg = 'vite';
      const { createServer: createViteServer } = await import(vitePkg);
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      app.use(express.static(DIST_DIR, { maxAge: '1h', index: false }));
      app.get('*', (req: Request, res: Response, next: NextFunction) => {
        if (req.path.startsWith('/api/')) return next();
        return res.sendFile(INDEX_HTML_PATH);
      });
    }
  }

  return { app, store };
}

async function startServer() {
  const { app } = await createServerApp({ enableFrontendMiddleware: true });
  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Servidor escuchando en http://0.0.0.0:${PORT} (modo: ${IS_PRODUCTION ? 'producción' : 'desarrollo'})`
    );
  });
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.cjs'));

if (isDirectExecution) {
  startServer();
}
