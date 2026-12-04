import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import type { Persona } from '../src/types/index.js';
import type {
  AliasDecisionRecord,
  AliasProposalRecord,
  AliasProposalStatus,
  DataProtectionAcceptanceRecord,
} from '../src/constants/proteccionDatosAviso.js';
import type { CustomAliasPolicyConfig } from './aliasPolicyService.js';
import type { SecurityAuditEntry } from './authMiddleware.js';
import type { AttemptTracker, InvitationRecord } from './securityConfig.js';
import {
  AuthLinkConflictError,
  BackupIntegrityError,
  canonicalJsonStringify,
  chunkOperations,
  computeBackupPayloadSha256,
  DistributedRateLimitUnavailableError,
  EmergencyBackupError,
  FIRESTORE_BACKUP_CHUNK_BYTES,
  FIRESTORE_SAFE_BATCH_LIMIT,
  FIRESTORE_SAFE_BACKUP_DOC_BYTES,
  isCompensacionImaginariaRecord,
  measureApproxJsonBytes,
  PartialRestoreError,
  sha256Utf8,
  splitUtf8StringByMaxBytes,
  validateFragmentedBackupIntegrity,
  validateInlineBackupIntegrity,
  type AdminBackupRestoreOptions,
  type AdminBackupRestoreResult,
  type AuthLinkMethod,
  type AuthLinkRecord,
  type PushTargetResolutionResult,
  type ServerDataStore,
  type StoredAccountRecord,
} from './firebaseAdminStore.js';
import {
  FirestoreRestClient,
  FirestoreRestError,
  type FirestoreRestConfig,
  type FirestoreRestWriteOp,
} from './firestoreRestClient.js';
import {
  getConfiguredFirebaseProjectId,
  verifyFirebaseIdTokenZeroIam,
  type VerifyFirebaseIdTokenOptions,
} from './firebaseIdTokenVerifier.js';
import {
  computeSubscriptionId,
  decryptWebPushSubscription,
  encryptWebPushSubscription,
  sendWebPushVapidMulticast,
  type VapidConfig,
  type WebPushDispatchPayload,
  type WebPushMulticastResult,
  type WebPushSendFn,
  type WebPushSubscriptionInput,
} from './webPushVapidService.js';
import { getApprovedVisibleAlias } from '../src/utils/aliasHelper.js';
import { isNeutralPlaceholderLabel, maskDisplayName } from '../src/utils/nameMask.js';
import {
  getProjectedIdentityState,
  hasUsableProjectedIdentity,
  isDegradedProjectedIdentity,
} from '../src/utils/projectedIdentity.js';
import {
  PROJECTED_IDENTITY_STATE_FIELD,
  type ProjectedIdentityState,
} from '../src/constants/dataIntegrity.js';

/**
 * Contexto autenticado aislado por petición HTTP para arquitectura Zero-IAM.
 * Cada operación de Firestore REST utiliza EXCLUSIVAMENTE el Firebase ID Token
 * verificado de la petición en curso, sometido estrictamente a `firestore.rules`.
 */
export interface ZeroIamRequestAuthContext {
  firebaseIdToken: string;
  firebaseUid: string;
  cuentaUid?: string;
  rol?: 'ADMIN' | 'USUARIO';
  personaId?: string | null;
  tipoServicio?: 'GUARDIA' | 'US';
}

const zeroIamContextStorage = new AsyncLocalStorage<ZeroIamRequestAuthContext>();

export function runWithZeroIamAuthContext<T>(
  ctx: ZeroIamRequestAuthContext,
  fn: () => T
): T {
  return zeroIamContextStorage.run(ctx, fn);
}

export function getZeroIamAuthContext(): ZeroIamRequestAuthContext | undefined {
  return zeroIamContextStorage.getStore();
}

export function updateZeroIamAuthContext(
  patch: Partial<ZeroIamRequestAuthContext>
): void {
  const current = zeroIamContextStorage.getStore();
  if (!current) return;
  Object.assign(current, patch);
}

export class ZeroIamRulesTransitionPendingError extends Error {
  readonly code = 'RULES_TRANSITION_PENDING';
  readonly httpStatus = 503;

  constructor(
    message = 'Actualización de reglas de acceso de Firestore en curso. Reintenta en unos segundos.'
  ) {
    super(message);
    this.name = 'ZeroIamRulesTransitionPendingError';
  }
}

export class ZeroIamAuthLinkInvalidError extends Error {
  readonly code = 'AUTH_LINK_INVALID';
  readonly httpStatus = 403;
  readonly reason: string;

  constructor(
    reason: string,
    message = 'La vinculación técnica de tu cuenta presenta un formato inconsistente. Contacta con los administradores.'
  ) {
    super(message);
    this.name = 'ZeroIamAuthLinkInvalidError';
    this.reason = reason;
  }
}

function hashKeyShort(key: string): string {
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 40);
}

function perteneceCuadranteAUnidad(data: Record<string, any>, unidad: 'GUARDIA' | 'US'): boolean {
  const esUS =
    data?.tipoServicio === 'US' ||
    data?.grupo === 'US_SEGURIDAD' ||
    data?.grupo === 'U.S.' ||
    data?.grupoId === 'US' ||
    data?.grupoId === 'US_SEGURIDAD' ||
    Boolean(data?.configuracionUS) ||
    String(data?.id || '').toLowerCase().includes('-us-');
  return unidad === 'US' ? esUS : !esUS;
}

function pertenecePersonaAUnidad(data: Record<string, any>, unidad: 'GUARDIA' | 'US'): boolean {
  const esUS =
    data?.tipoServicio === 'US' ||
    data?.grupo === 'US_SEGURIDAD' ||
    data?.grupo === 'U.S.';
  return unidad === 'US' ? esUS : !esUS;
}

function perteneceSolicitudAUnidad(data: Record<string, any>, unidad: 'GUARDIA' | 'US'): boolean {
  const esUS =
    data?.tipoServicio === 'US' ||
    data?.solicitanteGrupo === 'US_SEGURIDAD' ||
    data?.solicitanteGrupo === 'U.S.' ||
    data?.destinatarioGrupo === 'US_SEGURIDAD' ||
    data?.destinatarioGrupo === 'U.S.';
  return unidad === 'US' ? esUS : !esUS;
}

export function buildDirectorioOperativoDoc(
  persona: Persona,
  fallbackApprovedAlias?: string | null
): Record<string, any> {
  const unit: 'GUARDIA' | 'US' =
    persona.tipoServicio === 'US' || persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
  const personaAlias =
    typeof persona.alias === 'string' && persona.alias.trim().length > 0
      ? persona.alias.trim()
      : '';
  const accountAlias =
    !personaAlias &&
    typeof fallbackApprovedAlias === 'string' &&
    fallbackApprovedAlias.trim().length > 0
      ? fallbackApprovedAlias.trim()
      : '';
  const approvedAlias = personaAlias || accountAlias;
  const visible = getApprovedVisibleAlias(
    approvedAlias ? { alias: approvedAlias } : persona,
    unit
  );
  const isLogicallyDeleted = Boolean((persona as any).eliminadoLogico);
  // El estado se deriva de los datos que REALMENTE se proyectan (alias
  // aprobado o nombre), no de campos heredados como `aliasVisible` que
  // podrían marcar `ok` una proyección finalmente neutra.
  const identityState: ProjectedIdentityState = hasUsableProjectedIdentity({
    alias: approvedAlias,
    nombre: persona.nombre,
  })
    ? 'ok'
    : 'sin_datos';
  return {
    id: persona.id,
    ...(approvedAlias ? { alias: approvedAlias } : {}),
    aliasVisible: visible,
    nombre: visible,
    [PROJECTED_IDENTITY_STATE_FIELD]: identityState,
    empleo: persona.empleo,
    grupo: persona.grupo,
    tipoServicio: unit,
    activo: !isLogicallyDeleted && persona.activo !== false,
    ...(persona.ordenRotacion !== undefined ? { ordenRotacion: persona.ordenRotacion } : {}),
    ...(persona.cicloId ? { cicloId: persona.cicloId } : {}),
    actualizadoEn: new Date().toISOString(),
  };
}

/**
 * Evita que una ficha origen que haya perdido sus datos identificativos
 * degrade una proyección que todavía conserva una identidad válida.
 *
 * Devuelve `preserved: true` cuando se mantienen alias/nombre de la
 * proyección existente, marcando la identidad como verificada (`ok`) para
 * que la lectura ordinaria no la confunda con una proyección heredada.
 */
export function preserveProjectedIdentity(
  projected: Record<string, any>,
  existing: Record<string, any> | undefined
): { doc: Record<string, any>; preserved: boolean } {
  if (hasUsableProjectedIdentity(projected)) {
    return { doc: projected, preserved: false };
  }
  if (!hasUsableProjectedIdentity(existing)) {
    return { doc: projected, preserved: false };
  }
  // Sólo se conserva identidad previamente VERIFICADA (`ok`). Un alias/nombre
  // heredado sin verificación no es fuente de verdad y debe resincronizarse.
  if (getProjectedIdentityState(existing) !== 'ok') {
    return { doc: projected, preserved: false };
  }
  const preserved: Record<string, any> = {
    ...projected,
    nombre: existing!.nombre,
    aliasVisible: existing!.aliasVisible,
    [PROJECTED_IDENTITY_STATE_FIELD]: 'ok',
  };
  if (typeof existing!.alias === 'string' && existing!.alias.trim()) {
    preserved.alias = existing!.alias.trim();
  } else {
    delete preserved.alias;
  }
  return { doc: preserved, preserved: true };
}

function areProjectionDocsSemanticallyEqual(
  existing: Record<string, any> | undefined,
  next: Record<string, any>
): boolean {
  if (!existing) return false;
  const omitTs = (doc: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(doc)) {
      if (k === 'actualizadoEn' || v === undefined) continue;
      out[k] = v;
    }
    return out;
  };
  const a = omitTs(existing);
  const b = omitTs(next);
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false;
  }
  return true;
}

export function buildAusenciaUSCupoDoc(ausencia: Record<string, any>): Record<string, any> {
  return {
    id: String(ausencia.id),
    tipoAusencia: String(ausencia.tipoAusencia || 'VACACIONES'),
    fechaInicio: String(ausencia.fechaInicio || ''),
    fechaFin: String(ausencia.fechaFin || ''),
    fechasAfectadas: Array.isArray(ausencia.fechasAfectadas) ? ausencia.fechasAfectadas : [],
    estado: String(ausencia.estado || 'PENDIENTE_ADMIN'),
    tipoServicio: 'US',
    eliminadoLogico: Boolean(ausencia.eliminadoLogico),
    actualizadoEn: new Date().toISOString(),
  };
}

export interface ZeroIamStoreOptions {
  projectId?: string;
  databaseId?: string;
  emulatorHost?: string;
  fetchImpl?: typeof fetch;
  idTokenVerifyOptions?: VerifyFirebaseIdTokenOptions;
  vapidConfigOverride?: VapidConfig | null;
  webPushSendFn?: WebPushSendFn;
  onBeforeRateLimitTransaction?: (ctx: { bucket: string; docPath: string }) => void | Promise<void>;
}

/**
 * Crea el almacén Zero-IAM respaldado por Firestore REST API v1 + Firebase ID Token del usuario.
 *
 * - NO requiere `FIREBASE_SERVICE_ACCOUNT_JSON` ni `GOOGLE_APPLICATION_CREDENTIALS`.
 * - NO asume ni simula privilegios de administrador: cada lectura/escritura pasa por `firestore.rules`.
 */
export function createZeroIamServerStore(options: ZeroIamStoreOptions = {}): ServerDataStore {
  const restConfig: Partial<FirestoreRestConfig> = {
    projectId: options.projectId || getConfiguredFirebaseProjectId(),
    databaseId: options.databaseId,
    emulatorHost: options.emulatorHost,
    fetchImpl: options.fetchImpl,
  };
  const rest = new FirestoreRestClient(restConfig);
  const localLockouts = new Map<string, AttemptTracker>();

  const requireAuthCtx = (): ZeroIamRequestAuthContext => {
    const ctx = getZeroIamAuthContext();
    if (!ctx || !ctx.firebaseIdToken) {
      throw new FirestoreRestError(
        401,
        'UNAUTHENTICATED',
        'Operación Zero-IAM rechazada: falta Firebase ID Token verificado en el contexto de petición.'
      );
    }
    return ctx;
  };

  const resolveAccountUidForFirebaseUid = async (
    firebaseUid: string,
    idToken: string
  ): Promise<{ targetUid: string; viaAuthLink: boolean }> => {
    // 1. Comprobar cuenta directa /cuentas/{firebaseUid}
    try {
      const direct = await rest.getDocument(`cuentas/${firebaseUid}`, idToken);
      if (direct.exists) {
        return { targetUid: firebaseUid, viaAuthLink: false };
      }
    } catch (err: any) {
      if (!(err instanceof FirestoreRestError && err.status === 403)) {
        throw err;
      }
    }

    // 2. Comprobar vínculo administrativo de cuenta heredada /auth_links/{firebaseUid}
    try {
      const link = await rest.getDocument(`auth_links/${firebaseUid}`, idToken);
      if (link.exists) {
        if (link.data?.activo === false) {
          throw new ZeroIamAuthLinkInvalidError(
            'AUTH_LINK_DISABLED',
            'Tu vinculación de acceso se encuentra desactivada. Contacta con los administradores.'
          );
        }
        const rawCuentaUid = link.data?.cuentaUid;
        if (typeof rawCuentaUid !== 'string' || !rawCuentaUid.trim()) {
          throw new ZeroIamAuthLinkInvalidError(
            'MISSING_CUENTA_UID',
            'El documento de vinculación auth_links no contiene un campo cuentaUid válido. Contacta con los administradores.'
          );
        }
        if (rawCuentaUid !== rawCuentaUid.trim()) {
          throw new ZeroIamAuthLinkInvalidError(
            'WHITESPACE_CUENTA_UID',
            'El campo cuentaUid de auth_links contiene espacios sobrantes incompatibles con las reglas de acceso. Contacta con los administradores.'
          );
        }
        return { targetUid: rawCuentaUid, viaAuthLink: true };
      }
    } catch (err: any) {
      if (err instanceof ZeroIamAuthLinkInvalidError) {
        throw err;
      }
      // Bajo las reglas Zero-IAM, todo usuario autenticado tiene permiso `allow get`
      // sobre su propio /auth_links/{request.auth.uid} (404 si no existe, nunca 403).
      // Un 403 aquí indica de forma determinista que las reglas Zero-IAM todavía no están
      // desplegadas o propagadas en la base Firestore destino.
      if (err instanceof FirestoreRestError && err.status === 403) {
        throw new ZeroIamRulesTransitionPendingError();
      }
      throw err;
    }

    return { targetUid: firebaseUid, viaAuthLink: false };
  };

  const readBackupPayloadWithIntegrity = async (
    backupId: string,
    idToken: string
  ): Promise<{ respaldo: Record<string, any>; datos: Record<string, any> }> => {
    const snap = await rest.getDocument(`respaldos_sistema/${backupId}`, idToken);
    if (!snap.exists) {
      throw new Error(`Respaldo ${backupId} no encontrado.`);
    }
    const respaldo = { id: snap.id, ...snap.data } as Record<string, any>;
    if (respaldo.almacenamiento === 'FRAGMENTADO') {
      const frags = await rest.listCollection(`respaldos_sistema/${backupId}/fragmentos`, idToken);
      const fragDocs = frags.map((d) => d.data);
      const datos = validateFragmentedBackupIntegrity(backupId, respaldo, fragDocs);
      return { respaldo, datos };
    }
    const datos = validateInlineBackupIntegrity(backupId, respaldo);
    return { respaldo, datos };
  };

  const store: ServerDataStore = {
    isFirebaseAdminReady: false,
    isZeroIamMode: true,
    storeMode: 'zero-iam-firestore-rest',

    async resolveAuthenticatedAccountByFirebaseUid(firebaseUid: string) {
      const ctx = requireAuthCtx();
      const { targetUid, viaAuthLink } = await resolveAccountUidForFirebaseUid(
        firebaseUid,
        ctx.firebaseIdToken
      );
      let doc;
      try {
        doc = await rest.getDocument(`cuentas/${targetUid}`, ctx.firebaseIdToken);
      } catch (err: any) {
        if (viaAuthLink && err instanceof FirestoreRestError && err.status === 403) {
          throw new ZeroIamAuthLinkInvalidError(
            'LINKED_ACCOUNT_PERMISSION_DENIED',
            'El vínculo auth_links apunta a una cuenta que no pudo leerse bajo las reglas de acceso. Contacta con los administradores.'
          );
        }
        throw err;
      }
      if (!doc.exists) return null;
      const account: StoredAccountRecord = {
        ...(doc.data as StoredAccountRecord),
        id: String(doc.data.id || doc.id),
        uid: String(doc.data.uid || doc.id),
      };
      updateZeroIamAuthContext({
        cuentaUid: account.uid,
        rol: account.rol,
        personaId: account.personaId ?? null,
        tipoServicio: account.tipoServicio === 'US' ? 'US' : 'GUARDIA',
      });
      return account;
    },

    async getAuthLinkByFirebaseUid(firebaseUid: string): Promise<AuthLinkRecord | null> {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`auth_links/${firebaseUid}`, ctx.firebaseIdToken);
      if (!snap.exists || !snap.data) return null;
      const d = snap.data;
      return {
        firebaseUid: typeof d.firebaseUid === 'string' ? d.firebaseUid : snap.id,
        cuentaUid: typeof d.cuentaUid === 'string' ? d.cuentaUid : '',
        personaId: typeof d.personaId === 'string' ? d.personaId : null,
        authMethod: typeof d.authMethod === 'string' ? (d.authMethod as AuthLinkMethod) : undefined,
        technicalEmail: typeof d.technicalEmail === 'string' ? d.technicalEmail : null,
        vinculadoPorAdminUid:
          typeof d.vinculadoPorAdminUid === 'string' ? d.vinculadoPorAdminUid : null,
        fechaVinculacion: typeof d.fechaVinculacion === 'string' ? d.fechaVinculacion : null,
      };
    },

    async listAuthLinksAdmin(): Promise<AuthLinkRecord[]> {
      const ctx = requireAuthCtx();
      const docs = await rest.listCollection('auth_links', ctx.firebaseIdToken);
      return docs.map((doc) => {
        const d = doc.data || {};
        return {
          firebaseUid: typeof d.firebaseUid === 'string' ? d.firebaseUid : doc.id,
          cuentaUid: typeof d.cuentaUid === 'string' ? d.cuentaUid : '',
          personaId: typeof d.personaId === 'string' ? d.personaId : null,
          authMethod: typeof d.authMethod === 'string' ? (d.authMethod as AuthLinkMethod) : undefined,
          technicalEmail: typeof d.technicalEmail === 'string' ? d.technicalEmail : null,
          vinculadoPorAdminUid:
            typeof d.vinculadoPorAdminUid === 'string' ? d.vinculadoPorAdminUid : null,
          fechaVinculacion: typeof d.fechaVinculacion === 'string' ? d.fechaVinculacion : null,
        };
      });
    },

    async listAccountsAdmin(): Promise<StoredAccountRecord[]> {
      const ctx = requireAuthCtx();
      const docs = await rest.listCollection('cuentas', ctx.firebaseIdToken);
      return docs.map((d) => {
        const data = d.data as StoredAccountRecord;
        return { ...data, id: data.id || d.id, uid: data.uid || d.id };
      });
    },

    async listAccountsByPersonaId(personaId: string): Promise<StoredAccountRecord[]> {
      const ctx = requireAuthCtx();
      const docs = await rest.runQuery({
        collectionId: 'cuentas',
        filters: [{ field: 'personaId', op: 'EQUAL', value: personaId }],
        idToken: ctx.firebaseIdToken,
      });
      return docs
        .filter((d) => String(d.data?.personaId || '') === personaId)
        .map((d) => {
          const data = d.data as StoredAccountRecord;
          return { ...data, id: data.id || d.id, uid: data.uid || d.id };
        });
    },

    async listAuthLinksByCuentaUid(cuentaUid: string): Promise<AuthLinkRecord[]> {
      const ctx = requireAuthCtx();
      const docs = await rest.runQuery({
        collectionId: 'auth_links',
        filters: [{ field: 'cuentaUid', op: 'EQUAL', value: cuentaUid }],
        idToken: ctx.firebaseIdToken,
      });
      return docs
        .filter((doc) => String(doc.data?.cuentaUid || '') === cuentaUid)
        .map((doc) => {
        const d = doc.data || {};
        return {
          firebaseUid: typeof d.firebaseUid === 'string' ? d.firebaseUid : doc.id,
          cuentaUid: typeof d.cuentaUid === 'string' ? d.cuentaUid : '',
          personaId: typeof d.personaId === 'string' ? d.personaId : null,
          authMethod: typeof d.authMethod === 'string' ? (d.authMethod as AuthLinkMethod) : undefined,
          technicalEmail: typeof d.technicalEmail === 'string' ? d.technicalEmail : null,
          vinculadoPorAdminUid:
            typeof d.vinculadoPorAdminUid === 'string' ? d.vinculadoPorAdminUid : null,
          fechaVinculacion: typeof d.fechaVinculacion === 'string' ? d.fechaVinculacion : null,
        };
      });
    },

    async listAuthLinksByPersonaId(personaId: string): Promise<AuthLinkRecord[]> {
      const ctx = requireAuthCtx();
      const docs = await rest.runQuery({
        collectionId: 'auth_links',
        filters: [{ field: 'personaId', op: 'EQUAL', value: personaId }],
        idToken: ctx.firebaseIdToken,
      });
      return docs
        .filter((doc) => String(doc.data?.personaId || '') === personaId)
        .map((doc) => {
        const d = doc.data || {};
        return {
          firebaseUid: typeof d.firebaseUid === 'string' ? d.firebaseUid : doc.id,
          cuentaUid: typeof d.cuentaUid === 'string' ? d.cuentaUid : '',
          personaId: typeof d.personaId === 'string' ? d.personaId : null,
          authMethod: typeof d.authMethod === 'string' ? (d.authMethod as AuthLinkMethod) : undefined,
          technicalEmail: typeof d.technicalEmail === 'string' ? d.technicalEmail : null,
          vinculadoPorAdminUid:
            typeof d.vinculadoPorAdminUid === 'string' ? d.vinculadoPorAdminUid : null,
          fechaVinculacion: typeof d.fechaVinculacion === 'string' ? d.fechaVinculacion : null,
        };
      });
    },

    async linkLegacyAccountToFirebaseAuth(params) {
      const ctx = requireAuthCtx();
      const targetCuenta = await rest.getDocument(`cuentas/${params.cuentaUid}`, ctx.firebaseIdToken);
      if (!targetCuenta.exists) {
        throw new Error(`La cuenta heredada "${params.cuentaUid}" no existe en Firestore.`);
      }

      // Protección estricta contra colisión de vínculos:
      // Nunca sobrescribir automáticamente un firebaseUid que ya pertenezca a otra cuenta histórica.
      try {
        const existingLink = await rest.getDocument(
          `auth_links/${params.firebaseUid}`,
          ctx.firebaseIdToken
        );
        if (
          existingLink.exists &&
          typeof existingLink.data?.cuentaUid === 'string' &&
          existingLink.data.cuentaUid.trim() &&
          existingLink.data.cuentaUid.trim() !== params.cuentaUid
        ) {
          throw new AuthLinkConflictError({
            firebaseUid: params.firebaseUid,
            existingCuentaUid: existingLink.data.cuentaUid.trim(),
            requestedCuentaUid: params.cuentaUid,
          });
        }
      } catch (err) {
        if (err instanceof AuthLinkConflictError) throw err;
        // Si la lectura falla por inexistencia no bloqueamos; cualquier otro error sube en el setDocument
      }

      const personaId =
        typeof targetCuenta.data?.personaId === 'string' ? targetCuenta.data.personaId : null;

      // Compatibilidad con cuentas heredadas de origin/main creadas sin campo tipoServicio:
      // inferir unidad desde /personas/{personaId} y completar solo el campo faltante (merge)
      // preservando intactos uid, personaId y el resto de datos históricos.
      const existingUnit = targetCuenta.data?.tipoServicio;
      if (existingUnit !== 'US' && existingUnit !== 'GUARDIA' && personaId) {
        try {
          const personaSnap = await rest.getDocument(`personas/${personaId}`, ctx.firebaseIdToken);
          if (personaSnap.exists) {
            const inferredUnit: 'GUARDIA' | 'US' =
              personaSnap.data?.tipoServicio === 'US' ||
              personaSnap.data?.grupo === 'US_SEGURIDAD' ||
              personaSnap.data?.grupo === 'U.S.'
                ? 'US'
                : 'GUARDIA';
            await rest.setDocument(
              `cuentas/${params.cuentaUid}`,
              { tipoServicio: inferredUnit },
              ctx.firebaseIdToken,
              { merge: true }
            );
          }
        } catch {
          // Si la ficha personal no existe o no es legible, no bloquear el vínculo /auth_links
        }
      }

      const linkPayload: Record<string, any> = {
        firebaseUid: params.firebaseUid,
        cuentaUid: params.cuentaUid,
        personaId,
        vinculadoPorAdminUid: params.linkedByAdminUid,
        fechaVinculacion: new Date().toISOString(),
      };
      if (params.authMethod) {
        linkPayload.authMethod = params.authMethod;
      }
      if (params.technicalEmail) {
        linkPayload.technicalEmail = params.technicalEmail.trim().toLowerCase();
      }

      await rest.setDocument(
        `auth_links/${params.firebaseUid}`,
        linkPayload,
        ctx.firebaseIdToken
      );
      return {
        firebaseUid: params.firebaseUid,
        cuentaUid: params.cuentaUid,
        personaId,
        authMethod: params.authMethod,
        technicalEmail: params.technicalEmail ?? null,
        fechaVinculacion: String(linkPayload.fechaVinculacion),
      };
    },

    async findAccountByIdentifier(identifier: string) {
      const ctx = requireAuthCtx();
      const clean = identifier.trim().toLowerCase();
      // Solo ADMIN puede listar /cuentas; para usuario normal solo resuelve su propia cuenta
      if (ctx.rol !== 'ADMIN') {
        const ownUid =
          ctx.cuentaUid ||
          (await resolveAccountUidForFirebaseUid(ctx.firebaseUid, ctx.firebaseIdToken)).targetUid;
        const own = await rest.getDocument(`cuentas/${ownUid}`, ctx.firebaseIdToken);
        if (!own.exists) return null;
        const data = own.data as StoredAccountRecord;
        const match =
          String(data.uid || own.id).toLowerCase() === clean ||
          String(data.username || '').toLowerCase() === clean ||
          String(data.email || '').toLowerCase() === clean;
        return match ? { ...data, id: data.id || own.id, uid: data.uid || own.id } : null;
      }

      const docs = await rest.listCollection('cuentas', ctx.firebaseIdToken);
      for (const d of docs) {
        const data = d.data as StoredAccountRecord;
        if (
          d.id.toLowerCase() === clean ||
          String(data.uid || '').toLowerCase() === clean ||
          String(data.username || '').toLowerCase() === clean ||
          String(data.email || '').toLowerCase() === clean
        ) {
          return { ...data, id: data.id || d.id, uid: data.uid || d.id };
        }
      }
      return null;
    },

    async getAccountByUid(uid: string) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`cuentas/${uid}`, ctx.firebaseIdToken);
      if (!snap.exists) return null;
      const data = snap.data as StoredAccountRecord;
      return { ...data, id: data.id || snap.id, uid: data.uid || snap.id };
    },

    async saveAccount(account: StoredAccountRecord) {
      const ctx = requireAuthCtx();
      const { password: _neverPlaintext, ...clean } = account as any;
      await rest.setDocument(
        `cuentas/${account.uid}`,
        { ...clean, id: account.uid, uid: account.uid },
        ctx.firebaseIdToken,
        { merge: true }
      );
    },

    async updateAccountFields(uid, fields) {
      const ctx = requireAuthCtx();
      const { password: _neverPlaintext, ...clean } = fields as any;
      if (Object.keys(clean).length === 0) return;
      await rest.setDocument(`cuentas/${uid}`, clean, ctx.firebaseIdToken, { merge: true });
    },

    async getPersonaById(personaId: string) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`personas/${personaId}`, ctx.firebaseIdToken);
      if (!snap.exists) return null;
      return { id: snap.id, ...(snap.data as Omit<Persona, 'id'>) };
    },

    async listPersonasByUnit(tipoServicio?: 'GUARDIA' | 'US') {
      const ctx = requireAuthCtx();
      if (ctx.rol === 'ADMIN') {
        const all = await rest.listCollection('personas', ctx.firebaseIdToken);
        const list = all.map((d) => ({ id: d.id, ...(d.data as Omit<Persona, 'id'>) }));
        if (!tipoServicio) return list;
        return list.filter((p) => pertenecePersonaAUnidad(p, tipoServicio));
      }

      // Usuario ordinario: lee EXCLUSIVAMENTE /directorio_operativo filtrado por su unidad
      // (nunca abre /personas de terceros) y enriquece únicamente sus propios saldos con su ficha propia
      const ownUnit: 'GUARDIA' | 'US' = ctx.tipoServicio === 'US' ? 'US' : 'GUARDIA';
      const dirDocs = await rest.runQuery({
        collectionId: 'directorio_operativo',
        filters: [{ field: 'tipoServicio', op: 'EQUAL', value: ownUnit }],
        idToken: ctx.firebaseIdToken,
      });

      const listById = new Map<string, Persona>();
      for (const d of dirDocs) {
        const data = d.data;
        const unit: 'GUARDIA' | 'US' =
          data.tipoServicio === 'US' || data.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
        if (unit !== ownUnit) continue;
        const id = String(data.id || d.id);
        const approvedAlias =
          typeof data.alias === 'string' && data.alias.trim().length > 0
            ? data.alias.trim()
            : undefined;
        // `alias` sólo acredita un alias aprobado. Cuando no existe, la
        // proyección mínima ya contiene un nombre enmascarado seguro
        // (`aliasVisible`/`nombre`): hay que conservarlo en vez de recalcular
        // una etiqueta neutra desde un objeto sin datos identificativos.
        const projectedVisible =
          typeof data.aliasVisible === 'string' && data.aliasVisible.trim()
            ? data.aliasVisible.trim()
            : typeof data.nombre === 'string' && data.nombre.trim()
              ? data.nombre.trim()
              : '';
        const safeProjectedVisible =
          projectedVisible && !isNeutralPlaceholderLabel(projectedVisible)
            ? maskDisplayName(projectedVisible)
            : projectedVisible;
        const visible = approvedAlias
          ? getApprovedVisibleAlias({ alias: approvedAlias }, unit)
          : safeProjectedVisible || getApprovedVisibleAlias(undefined, unit);
        const projectedIdentityState =
          data[PROJECTED_IDENTITY_STATE_FIELD] === 'ok' ||
          data[PROJECTED_IDENTITY_STATE_FIELD] === 'sin_datos'
            ? data[PROJECTED_IDENTITY_STATE_FIELD]
            : undefined;
        listById.set(id, {
          id,
          ...(approvedAlias ? { alias: approvedAlias } : {}),
          nombre: visible,
          ...({ aliasVisible: visible } as Record<string, unknown>),
          ...(projectedIdentityState
            ? { [PROJECTED_IDENTITY_STATE_FIELD]: projectedIdentityState }
            : {}),
          empleo: data.empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2',
          grupo: data.grupo || (unit === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
          tipoServicio: unit,
          activo: data.activo !== false,
          ordenRotacion: data.ordenRotacion,
          cicloId: data.cicloId,
          telefono: '',
          notas: '',
          fechaCreacion: '',
          fechaActualizacion: '',
        });
      }

      // Combinar saldos propios y alias aprobado propio desde /personas/{ownPersonaId}
      // (y, si faltase en personas, comprobar únicamente el campo aprobado `alias` de /cuentas/{uid};
      // nunca leer /personas de terceros ni recurrir a nombres históricos).
      if (ctx.personaId) {
        try {
          const ownSnap = await rest.getDocument(`personas/${ctx.personaId}`, ctx.firebaseIdToken);
          if (ownSnap.exists) {
            const ownPersona = { id: ownSnap.id, ...(ownSnap.data as Omit<Persona, 'id'>) };
            const ownPersonaUnit: 'GUARDIA' | 'US' =
              ownPersona.tipoServicio === 'US' || ownPersona.grupo === 'US_SEGURIDAD'
                ? 'US'
                : 'GUARDIA';
            if (ownPersonaUnit === ownUnit) {
              const existing = listById.get(ownPersona.id);
              const aliasFromPersona =
                typeof ownPersona.alias === 'string' && ownPersona.alias.trim().length > 0
                  ? ownPersona.alias.trim()
                  : undefined;
              const aliasFromDir =
                existing && typeof existing.alias === 'string' && existing.alias.trim().length > 0
                  ? existing.alias.trim()
                  : undefined;
              let resolvedOwnAlias = aliasFromPersona || aliasFromDir;

              const targetCuentaUid = ctx.cuentaUid || ctx.firebaseUid;
              if (!resolvedOwnAlias && targetCuentaUid) {
                try {
                  const ownAccSnap = await rest.getDocument(
                    `cuentas/${targetCuentaUid}`,
                    ctx.firebaseIdToken
                  );
                  if (ownAccSnap.exists) {
                    const accAlias = ownAccSnap.data?.alias;
                    if (typeof accAlias === 'string' && accAlias.trim().length > 0) {
                      resolvedOwnAlias = accAlias.trim();
                    }
                  }
                } catch {
                  // Ignorar si no es necesario o no disponible
                }
              }

              const mergedOwn: Persona = {
                ...(existing || {}),
                ...ownPersona,
                id: ownPersona.id,
                tipoServicio: ownUnit,
                ...(resolvedOwnAlias ? { alias: resolvedOwnAlias } : { alias: undefined }),
              };
              if (!resolvedOwnAlias) {
                delete (mergedOwn as any).alias;
              }
              listById.set(ownPersona.id, mergedOwn);
            }
          }
        } catch {
          // Si falla la lectura propia, mantener la proyección mínima
        }
      }

      return Array.from(listById.values());
    },

    async findPersonaByNameAndGroup(nombre: string, grupo: string) {
      const ctx = requireAuthCtx();
      const target = nombre.trim().toUpperCase();
      const all = await rest.listCollection('personas', ctx.firebaseIdToken);
      for (const d of all) {
        const data = d.data as Persona;
        if (String(data.nombre || '').trim().toUpperCase() === target && data.grupo === grupo) {
          return { ...data, id: d.id };
        }
      }
      return null;
    },

    async savePersona(persona: Persona) {
      const ctx = requireAuthCtx();
      await rest.setDocument(`personas/${persona.id}`, persona, ctx.firebaseIdToken, {
        merge: true,
      });
      // Mantener sincronizada la proyección operativa mínima sin datos personales
      await rest.setDocument(
        `directorio_operativo/${persona.id}`,
        buildDirectorioOperativoDoc(persona),
        ctx.firebaseIdToken,
        { merge: true }
      );
    },

    async saveInvitation(invite: InvitationRecord) {
      const ctx = requireAuthCtx();
      await rest.setDocument(`invitaciones_alta/${invite.tokenId}`, invite, ctx.firebaseIdToken);
    },

    async getInvitationByTokenId(tokenId: string) {
      const ctx = getZeroIamAuthContext();
      if (!ctx?.firebaseIdToken) return null;
      try {
        const snap = await rest.getDocument(`invitaciones_alta/${tokenId}`, ctx.firebaseIdToken);
        if (!snap.exists) return null;
        return snap.data as InvitationRecord;
      } catch {
        return null;
      }
    },

    async markInvitationUsed(tokenId: string, usedByUid: string) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`invitaciones_alta/${tokenId}`, ctx.firebaseIdToken);
      if (!snap.exists || snap.data.usado) return false;
      await rest.setDocument(
        `invitaciones_alta/${tokenId}`,
        {
          usado: true,
          usadoPorUid: usedByUid,
          fechaUso: new Date().toISOString(),
        },
        ctx.firebaseIdToken,
        { merge: true }
      );
      return true;
    },

    async getDocumentoByCodigo(codigoVerificacion: string) {
      const ctx = requireAuthCtx();
      const canonical = await rest.runQuery({
        collectionId: 'documentos_cambios_firmados',
        filters: [{ field: 'codigoVerificacion', op: 'EQUAL', value: codigoVerificacion }],
        limit: 1,
        idToken: ctx.firebaseIdToken,
      });
      if (canonical.length > 0) {
        return { id: canonical[0].id, ...canonical[0].data };
      }

      const legacy = await rest.runQuery({
        collectionId: 'documentos_cambio_firmados',
        filters: [{ field: 'codigoVerificacion', op: 'EQUAL', value: codigoVerificacion }],
        limit: 1,
        idToken: ctx.firebaseIdToken,
      });
      if (legacy.length > 0) {
        return { id: legacy[0].id, ...legacy[0].data };
      }
      return null;
    },

    async saveSealedDocumento(docId: string, docData: Record<string, any>) {
      const ctx = requireAuthCtx();
      try {
        await rest.createDocument(
          `documentos_cambios_firmados/${docId}`,
          docData,
          ctx.firebaseIdToken
        );
      } catch (err: any) {
        if (err instanceof FirestoreRestError && (err.status === 409 || err.firestoreCode === 'ALREADY_EXISTS')) {
          throw new Error('INMUTABILIDAD: El documento sellado ya existe y no puede sobrescribirse.');
        }
        throw err;
      }
    },

    async persistSecurityAudit(entry: SecurityAuditEntry) {
      const ctx = getZeroIamAuthContext();
      if (!ctx?.firebaseIdToken) return;
      try {
        const auditActorUid = ctx.cuentaUid || ctx.firebaseUid;
        await rest.createDocument(
          `auditLogs/${entry.id}`,
          {
            adminUid: auditActorUid,
            adminNombre: entry.actorRol,
            accion: entry.event,
            detalles: `[${entry.outcome}] ${entry.method} ${entry.path} — ${entry.detail}`,
            timestamp: entry.timestamp,
            ipOrigen: entry.ip,
          },
          ctx.firebaseIdToken
        );
      } catch {
        // La auditoría estructurada en logs de servidor siempre permanece activa
      }
    },

    async revokeSessionJti(jti: string, expUnix: number) {
      const ctx = requireAuthCtx();
      const targetUid = ctx.cuentaUid || ctx.firebaseUid;
      const safeId = hashKeyShort(jti);
      try {
        await rest.createDocument(
          `cuentas/${targetUid}/sesiones_revocadas/${safeId}`,
          {
            tokenHash: safeId,
            jti: safeId,
            exp: Math.trunc(expUnix),
            revokedAt: new Date().toISOString(),
          },
          ctx.firebaseIdToken
        );
      } catch (err: any) {
        // Revocación idempotente: si el token ya estaba revocado (409 ALREADY_EXISTS), continuar
        if (err instanceof FirestoreRestError && (err.status === 409 || err.firestoreCode === 'ALREADY_EXISTS')) {
          return;
        }
        throw err;
      }
    },

    async isSessionJtiRevoked(jti: string) {
      const ctx = getZeroIamAuthContext();
      if (!ctx?.firebaseIdToken) return false;
      const targetUid = ctx.cuentaUid || ctx.firebaseUid;
      const safeId = hashKeyShort(jti);
      try {
        const snap = await rest.getDocument(
          `cuentas/${targetUid}/sesiones_revocadas/${safeId}`,
          ctx.firebaseIdToken
        );
        return snap.exists;
      } catch {
        return false;
      }
    },

    // Bloqueo local en memoria como complemento al bloqueo nativo de Google Identity Toolkit
    async getLockoutRecord(key: string) {
      return localLockouts.get(key) || null;
    },
    async setLockoutRecord(key: string, tracker: AttemptTracker) {
      localLockouts.set(key, { ...tracker });
    },
    async clearLockoutRecord(key: string) {
      localLockouts.delete(key);
    },

    async getDataProtectionAcceptance(uid: string) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(
        `aceptaciones_proteccion_datos/${uid}`,
        ctx.firebaseIdToken
      );
      if (!snap.exists) return null;
      return snap.data as DataProtectionAcceptanceRecord;
    },

    async saveDataProtectionAcceptance(record: DataProtectionAcceptanceRecord) {
      const ctx = requireAuthCtx();
      const wrapStep = async <T>(stage: string, fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn();
        } catch (err: any) {
          if (err && typeof err === 'object' && !err.dpStage) {
            err.dpStage = stage;
          }
          throw err;
        }
      };

      const rootPath = `aceptaciones_proteccion_datos/${record.uid}`;
      const existing = await wrapStep('read_root', () =>
        rest.getDocument(rootPath, ctx.firebaseIdToken)
      );
      if (!existing.exists) {
        try {
          await wrapStep('create_root', () =>
            rest.createDocument(rootPath, record, ctx.firebaseIdToken)
          );
        } catch (err: any) {
          if (err instanceof FirestoreRestError && err.status === 409) {
            const recheck = await wrapStep('recheck_root', () =>
              rest.getDocument(rootPath, ctx.firebaseIdToken)
            );
            if (
              !recheck.exists ||
              recheck.data?.version !== record.version ||
              recheck.data?.estado !== 'ACEPTADO'
            ) {
              throw err;
            }
          } else {
            throw err;
          }
        }
      } else if (
        existing.data?.version !== record.version ||
        existing.data?.estado !== 'ACEPTADO'
      ) {
        const oldVersion = existing.data?.version;
        if (typeof oldVersion !== 'string' || !oldVersion || oldVersion.includes('/')) {
          throw Object.assign(new Error('Constancia anterior sin versión válida.'), { code: 'DP_PREVIOUS_RECORD_NOT_PRESERVED' });
        }
        const oldHistory = await wrapStep('read_previous_history', () =>
          rest.getDocument(`${rootPath}/historial/${oldVersion}`, ctx.firebaseIdToken)
        );
        if (!oldHistory.exists || canonicalJsonStringify(oldHistory.data) !== canonicalJsonStringify(existing.data)) {
          throw Object.assign(new Error('Constancia histórica sin copia canónica idéntica.'), { code: 'DP_PREVIOUS_RECORD_NOT_PRESERVED' });
        }
        // Las reglas comprueban de nuevo la igualdad contra el recurso actual en
        // el commit; una modificación concurrente no puede borrar el original.
        await wrapStep('update_root', () =>
          rest.setDocument(rootPath, record, ctx.firebaseIdToken)
        );
      }

      const histPath = `aceptaciones_proteccion_datos/${record.uid}/historial/${record.version}`;
      const existingHist = await wrapStep('read_history', () =>
        rest.getDocument(histPath, ctx.firebaseIdToken)
      );
      if (!existingHist.exists) {
        try {
          await wrapStep('create_history', () =>
            rest.createDocument(histPath, record, ctx.firebaseIdToken)
          );
        } catch (err: any) {
          if (!(err instanceof FirestoreRestError && err.status === 409)) {
            throw err;
          }
        }
      }
    },

    async listDataProtectionAcceptances() {
      const ctx = requireAuthCtx();
      const docs = await rest.listCollection('aceptaciones_proteccion_datos', ctx.firebaseIdToken);
      return docs.map((d) => d.data as DataProtectionAcceptanceRecord);
    },

    async listDataProtectionHistory(uid: string) {
      const ctx = requireAuthCtx();
      try {
        const docs = await rest.runQuery({
          collectionId: 'historial',
          parentRelPath: `aceptaciones_proteccion_datos/${uid}`,
          idToken: ctx.firebaseIdToken,
        });
        return docs.map((d) => d.data as DataProtectionAcceptanceRecord);
      } catch {
        const docs = await rest.listCollection(
          `aceptaciones_proteccion_datos/${uid}/historial`,
          ctx.firebaseIdToken
        );
        return docs.map((d) => d.data as DataProtectionAcceptanceRecord);
      }
    },

    async getLatestAliasDecision(uid: string) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`decisiones_alias/${uid}`, ctx.firebaseIdToken);
      if (!snap.exists) return null;
      return snap.data as AliasDecisionRecord;
    },

    async listAliasDecisions(uid?: string) {
      const ctx = requireAuthCtx();
      if (uid) {
        const docs = await rest.listCollection(
          `decisiones_alias/${uid}/historial`,
          ctx.firebaseIdToken
        );
        return docs
          .map((d) => d.data as AliasDecisionRecord)
          .sort((a, b) => (b.fechaHora || '').localeCompare(a.fechaHora || ''));
      }
      const docs = await rest.listCollection('decisiones_alias', ctx.firebaseIdToken);
      return docs
        .map((d) => d.data as AliasDecisionRecord)
        .sort((a, b) => (b.fechaHora || '').localeCompare(a.fechaHora || ''));
    },

    async saveAliasDecision(record: AliasDecisionRecord) {
      const ctx = requireAuthCtx();
      const eventId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      await rest.setDocument(`decisiones_alias/${record.uid}`, record, ctx.firebaseIdToken);
      await rest.createDocument(
        `decisiones_alias/${record.uid}/historial/${eventId}`,
        record,
        ctx.firebaseIdToken
      );
    },

    async createAliasProposal(proposal: AliasProposalRecord) {
      const ctx = requireAuthCtx();
      await rest.createDocument(`propuestas_alias/${proposal.id}`, proposal, ctx.firebaseIdToken);
    },

    async getAliasProposalById(proposalId: string) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`propuestas_alias/${proposalId}`, ctx.firebaseIdToken);
      if (!snap.exists) return null;
      return { id: snap.id, ...(snap.data as Omit<AliasProposalRecord, 'id'>) };
    },

    async getPendingAliasProposalForUser(uid: string) {
      const ctx = requireAuthCtx();
      const docs = await rest.runQuery({
        collectionId: 'propuestas_alias',
        filters: [
          { field: 'uid', op: 'EQUAL', value: uid },
          { field: 'estado', op: 'EQUAL', value: 'PENDIENTE_REVISION' },
        ],
        idToken: ctx.firebaseIdToken,
      });
      if (docs.length === 0) return null;
      const list = docs
        .map((d) => ({ id: d.id, ...(d.data as Omit<AliasProposalRecord, 'id'>) }))
        .sort((a, b) => (b.fechaSolicitud || '').localeCompare(a.fechaSolicitud || ''));
      return list[0] || null;
    },

    async listAliasProposals(filter?: { uid?: string; estado?: AliasProposalStatus }) {
      const ctx = requireAuthCtx();
      const filters: Array<{ field: string; op: 'EQUAL'; value: string }> = [];
      if (filter?.uid) filters.push({ field: 'uid', op: 'EQUAL', value: filter.uid });
      if (filter?.estado) filters.push({ field: 'estado', op: 'EQUAL', value: filter.estado });

      const docs =
        filters.length > 0
          ? await rest.runQuery({
              collectionId: 'propuestas_alias',
              filters,
              idToken: ctx.firebaseIdToken,
            })
          : await rest.listCollection('propuestas_alias', ctx.firebaseIdToken);

      return docs
        .map((d) => ({ id: d.id, ...(d.data as Omit<AliasProposalRecord, 'id'>) }))
        .sort((a, b) => (b.fechaSolicitud || '').localeCompare(a.fechaSolicitud || ''));
    },

    async resolveAliasProposal(proposalId, resolution) {
      const ctx = requireAuthCtx();
      const snap = await rest.getDocument(`propuestas_alias/${proposalId}`, ctx.firebaseIdToken);
      if (!snap.exists) return null;
      const updated: AliasProposalRecord = {
        ...(snap.data as AliasProposalRecord),
        id: snap.id,
        estado: resolution.estado,
        revisadoPorUid: resolution.revisadoPorUid,
        revisadoPorNombre: resolution.revisadoPorNombre,
        fechaRevision: resolution.fechaRevision,
        motivoRechazoCategoria: resolution.motivoRechazoCategoria ?? null,
        motivoRechazoTextoNeutro: resolution.motivoRechazoTextoNeutro ?? null,
      };
      await rest.setDocument(`propuestas_alias/${proposalId}`, updated, ctx.firebaseIdToken, {
        merge: true,
      });
      return updated;
    },

    async getCustomAliasPolicy() {
      const ctx = getZeroIamAuthContext();
      if (!ctx?.firebaseIdToken || ctx.rol !== 'ADMIN') {
        // La política personalizada adicional solo es accesible por ADMIN;
        // los usuarios ordinarios siguen siendo validados por la lista base centralizada del servidor.
        return null;
      }
      try {
        const snap = await rest.getDocument(
          'configuracion_politica_alias/default',
          ctx.firebaseIdToken
        );
        if (!snap.exists) return null;
        return snap.data as CustomAliasPolicyConfig;
      } catch {
        return null;
      }
    },

    async saveCustomAliasPolicy(config: CustomAliasPolicyConfig) {
      const ctx = requireAuthCtx();
      await rest.setDocument('configuracion_politica_alias/default', config, ctx.firebaseIdToken, {
        merge: true,
      });
    },

    async createUserNotificationAdmin(notif) {
      const ctx = requireAuthCtx();
      const notifId = `notif-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      await rest.createDocument(
        `notificaciones/${notifId}`,
        {
          id: notifId,
          destinatarioUid: notif.destinatarioUid,
          destinatarioPersonaId: notif.destinatarioPersonaId || null,
          tipoServicio: notif.tipoServicio,
          titulo: notif.titulo,
          mensaje: notif.mensaje,
          tipo: notif.tipo,
          referenciaId: notif.referenciaId || null,
          leida: false,
          fechaCreacion: new Date().toISOString(),
        },
        ctx.firebaseIdToken
      );
    },

    async listNotificationsForUser(uid: string) {
      const ctx = requireAuthCtx();
      const docs = await rest.runQuery({
        collectionId: 'notificaciones',
        filters: [{ field: 'destinatarioUid', op: 'EQUAL', value: uid }],
        idToken: ctx.firebaseIdToken,
      });
      return docs.map((d) => ({ id: d.id, ...d.data }));
    },

    async updateUserAliasOnly(uid, personaId, alias, updatedAtIso) {
      const ctx = requireAuthCtx();
      const accSnap = await rest.getDocument(`cuentas/${uid}`, ctx.firebaseIdToken);
      const currentAcc = accSnap.exists ? (accSnap.data as StoredAccountRecord) : null;
      const targetPersonaId = personaId || currentAcc?.personaId || null;

      const ops: FirestoreRestWriteOp[] = [
        {
          type: 'merge',
          docPath: `cuentas/${uid}`,
          data: { alias, aliasActualizadoEn: updatedAtIso },
        },
      ];

      let updatedPersona: Persona | null = null;
      if (targetPersonaId) {
        ops.push({
          type: 'merge',
          docPath: `personas/${targetPersonaId}`,
          data: { alias, aliasActualizadoEn: updatedAtIso, fechaActualizacion: updatedAtIso },
        });
      }
      await rest.commitWrites(ops, ctx.firebaseIdToken);

      if (targetPersonaId) {
        const pSnap = await rest.getDocument(`personas/${targetPersonaId}`, ctx.firebaseIdToken);
        if (pSnap.exists) {
          updatedPersona = { id: pSnap.id, ...(pSnap.data as Omit<Persona, 'id'>) };
          await rest.setDocument(
            `directorio_operativo/${targetPersonaId}`,
            buildDirectorioOperativoDoc(updatedPersona),
            ctx.firebaseIdToken,
            { merge: true }
          );
        }
      }

      const updatedCuenta = currentAcc
        ? { ...currentAcc, id: currentAcc.id || uid, uid, alias, aliasActualizadoEn: updatedAtIso }
        : null;
      return { cuenta: updatedCuenta, persona: updatedPersona };
    },

    // Restauración administrativa Zero-IAM vía Firestore REST (ID Token ADMIN):
    // - Verificación SHA-256 obligatoria antes de tocar ningún dato
    // - Respaldo de emergencia previo (inline o fragmentado > 700 KiB) con verificación post-escritura
    // - Archivado lógico (`eliminadoLogico: true, estado: 'ARCHIVADO'`) de cuadrantes sobrantes
    //   respetando `allow delete: if false` en todas las colecciones históricas
    // - Lotes <= 400 operaciones y preservación exacta de procedencia U.S.
    async restoreBackupByUnitAdmin(
      backupId: string,
      actor: { uid: string; nombre: string },
      restoreOptions?: AdminBackupRestoreOptions
    ): Promise<AdminBackupRestoreResult> {
      const ctx = requireAuthCtx();
      const idToken = ctx.firebaseIdToken;
      const { respaldo, datos } = await readBackupPayloadWithIntegrity(backupId, idToken);
      const tipoServicio: 'GUARDIA' | 'US' = respaldo.tipoServicio === 'US' ? 'US' : 'GUARDIA';

      let batchesEjecutados = 0;
      let maxOpsPorBatch = 0;

      // 1. Capturar estado actual completo de la unidad para respaldo de emergencia
      const cuadrantesActualesDocs = await rest.listCollection('cuadrantes', idToken);
      const cuadrantesUnidadActuales = cuadrantesActualesDocs.filter(
        (d) =>
          !d.data.eliminadoLogico &&
          perteneceCuadranteAUnidad({ ...d.data, id: d.id }, tipoServicio)
      );

      const serviciosPrevios: Record<string, any[]> = {};
      const serviciosPreviosIds: string[] = [];
      let totalServiciosPrevios = 0;
      for (const cDoc of cuadrantesUnidadActuales) {
        const sDocs = await rest.listCollection(`cuadrantes/${cDoc.id}/servicios`, idToken);
        const srvs = sDocs.map((sd) => ({ ...sd.data, id: sd.id }));
        serviciosPrevios[cDoc.id] = srvs;
        totalServiciosPrevios += srvs.length;
        srvs.forEach((s) => serviciosPreviosIds.push(`${cDoc.id}/${s.id}`));
      }

      const personasDocs = await rest.listCollection('personas', idToken);
      const personasPrevias = personasDocs
        .map((d) => ({ ...d.data, id: d.id }))
        .filter((p) => pertenecePersonaAUnidad(p, tipoServicio));

      const solicitudesDocs = await rest.listCollection('solicitudes_cambio', idToken);
      const solicitudesPrevias = solicitudesDocs
        .map((d) => ({ ...d.data, id: d.id }))
        .filter((s) => perteneceSolicitudAUnidad(s, tipoServicio));

      let ausenciasIncidenciasPrevias: any[] = [];
      let patrullasPrevias: any[] = [];
      let compensacionesPrevias: any[] = [];
      let compensacionesLegacyPrevias: any[] = [];

      if (tipoServicio === 'US') {
        const ausDocs = await rest.listCollection('ausencias_us', idToken);
        ausenciasIncidenciasPrevias = ausDocs.map((d) => ({ ...d.data, id: d.id }));

        const actDocs = await rest.listCollection('imaginarias_activadas_us', idToken);
        compensacionesPrevias = actDocs.map((d) => ({ ...d.data, id: d.id }));

        const legDocs = await rest.listCollection('compensacion_imaginarias_us', idToken);
        compensacionesLegacyPrevias = legDocs.map((d) => ({ ...d.data, id: d.id }));
      } else {
        const incDocs = await rest.listCollection('incidencias_ausencia', idToken);
        ausenciasIncidenciasPrevias = incDocs.map((d) => ({ ...d.data, id: d.id }));

        const patDocs = await rest.listCollection('patrullas', idToken);
        patrullasPrevias = patDocs.map((d) => ({ ...d.data, id: d.id }));
      }

      const coleccionesIncluidas =
        tipoServicio === 'US'
          ? [
              'cuadrantes',
              'servicios',
              'personas',
              'ausencias_us',
              'imaginarias_activadas_us',
              ...(compensacionesLegacyPrevias.length > 0 ? ['compensacion_imaginarias_us'] : []),
              'solicitudes_cambio',
            ]
          : [
              'cuadrantes',
              'servicios',
              'personas',
              'incidencias_ausencia',
              'patrullas',
              'solicitudes_cambio',
            ];

      const conteoPorColeccion: Record<string, number> =
        tipoServicio === 'US'
          ? {
              cuadrantes: cuadrantesUnidadActuales.length,
              servicios: totalServiciosPrevios,
              personas: personasPrevias.length,
              ausencias_us: ausenciasIncidenciasPrevias.length,
              imaginarias_activadas_us: compensacionesPrevias.length,
              ...(compensacionesLegacyPrevias.length > 0
                ? { compensacion_imaginarias_us: compensacionesLegacyPrevias.length }
                : {}),
              solicitudes_cambio: solicitudesPrevias.length,
            }
          : {
              cuadrantes: cuadrantesUnidadActuales.length,
              servicios: totalServiciosPrevios,
              personas: personasPrevias.length,
              incidencias_ausencia: ausenciasIncidenciasPrevias.length,
              patrullas: patrullasPrevias.length,
              solicitudes_cambio: solicitudesPrevias.length,
            };

      const emergencyDatos: Record<string, any> = {
        tipoServicio,
        cuadrantes: cuadrantesUnidadActuales.map((d) => ({ ...d.data, id: d.id })),
        serviciosPorCuadrante: serviciosPrevios,
        personas: personasPrevias,
        ausenciasIncidencias: ausenciasIncidenciasPrevias,
        solicitudesCambio: solicitudesPrevias,
        ...(tipoServicio === 'US'
          ? {
              compensacionesImaginarias: compensacionesPrevias,
              ...(compensacionesLegacyPrevias.length > 0
                ? { compensacionesImaginariasLegacy: compensacionesLegacyPrevias }
                : {}),
            }
          : { patrullas: patrullasPrevias }),
      };

      const backupEmergenciaId = `backup-emerg-${tipoServicio.toLowerCase()}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
      const snapshotJson = canonicalJsonStringify(emergencyDatos);
      const backupEmergenciaChecksumSha256 = sha256Utf8(snapshotJson);
      const backupEmergenciaBytes = Buffer.byteLength(snapshotJson, 'utf8');
      const maxInlineDocBytes =
        restoreOptions?.maxInlineDocBytes ?? FIRESTORE_SAFE_BACKUP_DOC_BYTES;
      const chunkMaxBytes = restoreOptions?.chunkMaxBytes ?? FIRESTORE_BACKUP_CHUNK_BYTES;

      const baseEmergencyMeta = {
        id: backupEmergenciaId,
        tipoServicio,
        tipo: 'EMERGENCIA_PRE_RESTAURACION',
        estado: 'COMPLETADO_PRE_RESTAURACION',
        origenBackupDestino: backupId,
        creadoPorUid: actor.uid,
        creadoPorNombre: actor.nombre,
        fechaCreacion: new Date().toISOString(),
        motivo: `Resguardo automático previo completo antes de restauración administrativa de "${backupId}" (${tipoServicio === 'US' ? 'U.S.' : 'U.G.'}).`,
        coleccionesIncluidas,
        conteoPorColeccion,
        checksumSha256: backupEmergenciaChecksumSha256,
        tamanoAproxBytes: backupEmergenciaBytes,
      };

      const inlineBytes = measureApproxJsonBytes({ ...baseEmergencyMeta, datos: emergencyDatos });
      const needsFragmentation = inlineBytes > maxInlineDocBytes;
      let backupEmergenciaFragmentos = 0;

      try {
        if (restoreOptions?.onBeforeEmergencyBackupWrite) {
          await restoreOptions.onBeforeEmergencyBackupWrite({
            backupEmergenciaId,
            totalBytes: inlineBytes,
            fragmented: needsFragmentation,
          });
        }

        if (!needsFragmentation) {
          await rest.createDocument(
            `respaldos_sistema/${backupEmergenciaId}`,
            {
              ...baseEmergencyMeta,
              almacenamiento: 'INLINE',
              totalFragmentos: 0,
              datos: emergencyDatos,
            },
            idToken
          );
        } else {
          const parts = splitUtf8StringByMaxBytes(snapshotJson, chunkMaxBytes);
          backupEmergenciaFragmentos = parts.length;
          const fragOps: FirestoreRestWriteOp[] = parts.map((contenido, indice) => ({
            type: 'create',
            docPath: `respaldos_sistema/${backupEmergenciaId}/fragmentos/chunk-${String(indice).padStart(4, '0')}`,
            data: {
              backupId: backupEmergenciaId,
              indice,
              totalFragmentos: parts.length,
              contenido,
              bytes: Buffer.byteLength(contenido, 'utf8'),
              chunkSha256: sha256Utf8(contenido),
            },
          }));
          for (const chunk of chunkOperations(fragOps, FIRESTORE_SAFE_BATCH_LIMIT)) {
            await rest.commitWrites(chunk, idToken);
          }

          if (restoreOptions?.onBeforeEmergencyParentManifestCreate) {
            await restoreOptions.onBeforeEmergencyParentManifestCreate({
              backupEmergenciaId,
              writtenFragments: parts.length,
            });
          }

          await rest.createDocument(
            `respaldos_sistema/${backupEmergenciaId}`,
            {
              ...baseEmergencyMeta,
              almacenamiento: 'FRAGMENTADO',
              totalFragmentos: parts.length,
              datos: null,
            },
            idToken
          );
        }

        // Verificación obligatoria post-escritura del respaldo de emergencia antes de alterar nada
        const verified = await readBackupPayloadWithIntegrity(backupEmergenciaId, idToken);
        if (
          verified.respaldo.estado !== 'COMPLETADO_PRE_RESTAURACION' ||
          computeBackupPayloadSha256(verified.datos) !== backupEmergenciaChecksumSha256
        ) {
          throw new Error('Verificación post-escritura del respaldo de emergencia fallida.');
        }
      } catch (err: any) {
        throw new EmergencyBackupError({
          backupId,
          backupEmergenciaId,
          tipoServicio,
          causeMessage: err?.message || String(err),
        });
      }

      const recordPartialFailureAudit = async (
        fase: 'DELETE' | 'WRITE',
        loteFallido: number,
        totalLotes: number
      ) => {
        try {
          await rest.createDocument(
            `auditLogs/aud-restore-fail-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
            {
              adminUid: actor.uid,
              adminNombre: actor.nombre,
              accion: 'RESTAURACION_FALLO_PARCIAL',
              detalles: `Fallo parcial restaurando "${backupId}" en fase ${fase} (${loteFallido}/${totalLotes}). Resguardo intacto: ${backupEmergenciaId}.`,
              timestamp: new Date().toISOString(),
            },
            idToken
          );
        } catch {
          // No ocultar error principal
        }
      };

      // 2. Fase de retirada lógica (respeta `allow delete: if false` en colecciones históricas)
      const targetCuadranteIds = new Set(
        (datos.cuadrantes || []).filter((c: any) => c?.id).map((c: any) => String(c.id))
      );
      const nowArchiveIso = new Date().toISOString();
      const archiveOps: FirestoreRestWriteOp[] = cuadrantesUnidadActuales
        .filter((c) => !targetCuadranteIds.has(c.id))
        .map((c) => ({
          type: 'merge',
          docPath: `cuadrantes/${c.id}`,
          data: {
            eliminadoLogico: true,
            estado: 'ARCHIVADO',
            eliminadoEn: nowArchiveIso,
            archivadoPorRestauracion: backupId,
          },
        }));

      const archiveChunks = chunkOperations(archiveOps, FIRESTORE_SAFE_BATCH_LIMIT);
      for (let idx = 0; idx < archiveChunks.length; idx++) {
        const chunk = archiveChunks[idx];
        try {
          if (restoreOptions?.onBeforeBatchCommit) {
            await restoreOptions.onBeforeBatchCommit({
              phase: 'DELETE',
              batchIndex: idx + 1,
              totalBatches: archiveChunks.length,
              opsCount: chunk.length,
              backupEmergenciaId,
            });
          }
          await rest.commitWrites(chunk, idToken);
          batchesEjecutados++;
          if (chunk.length > maxOpsPorBatch) maxOpsPorBatch = chunk.length;
        } catch (err: any) {
          await recordPartialFailureAudit('DELETE', idx + 1, archiveChunks.length);
          throw new PartialRestoreError({
            backupId,
            backupEmergenciaId,
            tipoServicio,
            faseFallo: 'DELETE',
            lotesCompletados: batchesEjecutados,
            loteFallido: idx + 1,
            totalLotesFase: archiveChunks.length,
            causeMessage: err?.message || String(err),
          });
        }
      }

      // 3. Fase WRITE: restaurar en lotes <= 400 operaciones + sincronizar proyecciones
      let cuadrantesRestaurados = 0;
      let serviciosRestaurados = 0;
      let personasRestauradas = 0;
      let ausenciasIncidenciasRestauradas = 0;
      let patrullasRestauradas = 0;
      let solicitudesCambioRestauradas = 0;
      let compensacionesRestauradas = 0;
      let compensacionesLegacyRestauradas = 0;

      const writeOps: FirestoreRestWriteOp[] = [];
      for (const c of datos.cuadrantes || []) {
        if (!c?.id) continue;
        const cid = String(c.id);
        writeOps.push({
          type: 'set',
          docPath: `cuadrantes/${cid}`,
          data: { ...c, id: cid, eliminadoLogico: false },
        });
        cuadrantesRestaurados++;
        const srvs = datos.serviciosPorCuadrante?.[cid] || [];
        for (const s of srvs) {
          if (!s?.id) continue;
          writeOps.push({
            type: 'set',
            docPath: `cuadrantes/${cid}/servicios/${String(s.id)}`,
            data: s,
          });
          serviciosRestaurados++;
        }
      }

      for (const p of datos.personas || []) {
        if (!p?.id) continue;
        writeOps.push({ type: 'merge', docPath: `personas/${String(p.id)}`, data: p });
        writeOps.push({
          type: 'merge',
          docPath: `directorio_operativo/${String(p.id)}`,
          data: buildDirectorioOperativoDoc(p as Persona),
        });
        personasRestauradas++;
      }

      if (tipoServicio === 'GUARDIA' && Array.isArray(datos.patrullas)) {
        for (const pat of datos.patrullas) {
          if (!pat?.id) continue;
          writeOps.push({ type: 'merge', docPath: `patrullas/${String(pat.id)}`, data: pat });
          patrullasRestauradas++;
        }
      }

      if (tipoServicio === 'US') {
        const compMap = new Map<string, Record<string, any>>();
        for (const comp of datos.compensacionesImaginarias || []) {
          if (comp?.id) compMap.set(String(comp.id), comp);
        }
        for (const aus of datos.ausenciasIncidencias || []) {
          if (!aus?.id) continue;
          if (isCompensacionImaginariaRecord(aus)) {
            compMap.set(String(aus.id), aus);
          } else {
            writeOps.push({ type: 'merge', docPath: `ausencias_us/${String(aus.id)}`, data: aus });
            writeOps.push({
              type: 'merge',
              docPath: `ausencias_us_cupos/${String(aus.id)}`,
              data: buildAusenciaUSCupoDoc(aus),
            });
            ausenciasIncidenciasRestauradas++;
          }
        }
        for (const [compId, comp] of compMap.entries()) {
          writeOps.push({
            type: 'merge',
            docPath: `imaginarias_activadas_us/${compId}`,
            data: comp,
          });
          compensacionesRestauradas++;
        }
        for (const compLeg of datos.compensacionesImaginariasLegacy || []) {
          if (!compLeg?.id) continue;
          writeOps.push({
            type: 'merge',
            docPath: `compensacion_imaginarias_us/${String(compLeg.id)}`,
            data: compLeg,
          });
          compensacionesLegacyRestauradas++;
        }
      } else if (tipoServicio === 'GUARDIA' && Array.isArray(datos.ausenciasIncidencias)) {
        for (const inc of datos.ausenciasIncidencias) {
          if (!inc?.id) continue;
          writeOps.push({
            type: 'merge',
            docPath: `incidencias_ausencia/${String(inc.id)}`,
            data: inc,
          });
          ausenciasIncidenciasRestauradas++;
        }
      }

      for (const sol of datos.solicitudesCambio || []) {
        if (!sol?.id) continue;
        writeOps.push({
          type: 'merge',
          docPath: `solicitudes_cambio/${String(sol.id)}`,
          data: sol,
        });
        solicitudesCambioRestauradas++;
      }

      const writeChunks = chunkOperations(writeOps, FIRESTORE_SAFE_BATCH_LIMIT);
      for (let idx = 0; idx < writeChunks.length; idx++) {
        const chunk = writeChunks[idx];
        try {
          if (restoreOptions?.onBeforeBatchCommit) {
            await restoreOptions.onBeforeBatchCommit({
              phase: 'WRITE',
              batchIndex: idx + 1,
              totalBatches: writeChunks.length,
              opsCount: chunk.length,
              backupEmergenciaId,
            });
          }
          await rest.commitWrites(chunk, idToken);
          batchesEjecutados++;
          if (chunk.length > maxOpsPorBatch) maxOpsPorBatch = chunk.length;
        } catch (err: any) {
          await recordPartialFailureAudit('WRITE', idx + 1, writeChunks.length);
          throw new PartialRestoreError({
            backupId,
            backupEmergenciaId,
            tipoServicio,
            faseFallo: 'WRITE',
            lotesCompletados: batchesEjecutados,
            loteFallido: idx + 1,
            totalLotesFase: writeChunks.length,
            causeMessage: err?.message || String(err),
          });
        }
      }

      return {
        success: true,
        backupId,
        backupEmergenciaId,
        backupEmergenciaAlmacenamiento: needsFragmentation ? 'FRAGMENTADO' : 'INLINE',
        backupEmergenciaFragmentos,
        backupEmergenciaBytes,
        backupEmergenciaChecksumSha256,
        tipoServicio,
        cuadrantesRestaurados,
        serviciosRestaurados,
        personasRestauradas,
        ausenciasIncidenciasRestauradas,
        patrullasRestauradas,
        solicitudesCambioRestauradas,
        compensacionesRestauradas,
        compensacionesLegacyRestauradas,
        batchesEjecutados,
        maxOpsPorBatch,
        coleccionesResguardadasEmergencia: coleccionesIncluidas,
        conteoResguardoEmergencia: conteoPorColeccion,
        mensaje: `Restauración administrativa Zero-IAM completada para ${tipoServicio === 'US' ? 'U.S.' : 'U.G.'} (${cuadrantesRestaurados} cuadrantes, ${serviciosRestaurados} servicios, ${personasRestauradas} personas). Resguardo previo: ${backupEmergenciaId}.`,
      };
    },

    // Limitador distribuido atómico en Firestore REST (/cuentas/{uid}/rate_limits/{bucketKey})
    // Protegido por regla monótona inmanipulable en firestore.rules; fail-closed ante error.
    async consumeDistributedRateLimit(bucket, key, windowMs, maxRequests) {
      const ctx = getZeroIamAuthContext();
      if (!ctx?.firebaseIdToken) {
        throw new DistributedRateLimitUnavailableError(
          'Limitador distribuido Zero-IAM requiere sesión Firebase autenticada.'
        );
      }

      const ownerUid = ctx.cuentaUid || ctx.firebaseUid;
      const docId = `${bucket.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)}_${hashKeyShort(key)}`;
      const docPath = `cuentas/${ownerUid}/rate_limits/${docId}`;
      const now = Date.now();

      try {
        if (options.onBeforeRateLimitTransaction) {
          await options.onBeforeRateLimitTransaction({ bucket, docPath });
        }

        const tx = await rest.beginTransaction(ctx.firebaseIdToken);
        try {
          const snap = await rest.getDocument(docPath, ctx.firebaseIdToken, tx);
          const existingReset = Number(snap.data?.resetAtMs || 0);
          const existingCount = Number(snap.data?.count || 0);

          let nextCount: number;
          let nextResetAtMs: number;
          let opType: 'create' | 'set';

          if (!snap.exists) {
            nextCount = 1;
            nextResetAtMs = now + windowMs;
            opType = 'create';
          } else if (now >= existingReset) {
            nextCount = 1;
            nextResetAtMs = now + windowMs;
            opType = 'set';
          } else {
            nextCount = existingCount + 1;
            nextResetAtMs = existingReset;
            opType = 'set';
          }

          await rest.commitWrites(
            [
              {
                type: opType,
                docPath,
                data: {
                  bucketKey: docId,
                  bucket,
                  count: nextCount,
                  resetAtMs: nextResetAtMs,
                  updatedAt: new Date(now).toISOString(),
                },
              },
            ],
            ctx.firebaseIdToken,
            tx
          );

          return {
            allowed: nextCount <= maxRequests,
            count: nextCount,
            remaining: Math.max(0, maxRequests - nextCount),
            resetAtMs: nextResetAtMs,
            storeMode: 'firestore-distributed',
          };
        } catch (innerErr) {
          await rest.rollbackTransaction(tx, ctx.firebaseIdToken);
          throw innerErr;
        }
      } catch (err: any) {
        throw new DistributedRateLimitUnavailableError(
          `Error en limitador distribuido Firestore REST: ${err?.message || 'error'}`
        );
      }
    },

    async cleanupExpiredRateLimits() {
      // En modo Zero-IAM los contadores se reinician automáticamente al vencer `resetAtMs`
      // bajo la regla monótona del reloj oficial `request.time.toMillis()`
      return { scanned: 0, deleted: 0, skippedActive: 0 };
    },

    async listAusenciasUSOperativas() {
      const ctx = requireAuthCtx();
      if (ctx.rol === 'ADMIN') {
        const all = await rest.listCollection('ausencias_us', ctx.firebaseIdToken);
        return all.map((d) => ({ id: d.id, ...d.data }));
      }

      // Usuario ordinario U.S.: combina SUS propias solicitudes (/ausencias_us filtradas por personaId)
      // con la proyección anónima de cupos (/ausencias_us_cupos) sin leer datos personales de terceros
      const [ownDocs, cupoDocs] = await Promise.all([
        ctx.personaId
          ? rest.runQuery({
              collectionId: 'ausencias_us',
              filters: [{ field: 'personaId', op: 'EQUAL', value: ctx.personaId }],
              idToken: ctx.firebaseIdToken,
            })
          : Promise.resolve([]),
        rest.listCollection('ausencias_us_cupos', ctx.firebaseIdToken),
      ]);

      const ownById = new Map<string, Record<string, any>>();
      for (const d of ownDocs) {
        ownById.set(d.id, { id: d.id, ...d.data });
      }

      const merged: Record<string, any>[] = Array.from(ownById.values());
      for (const c of cupoDocs) {
        if (!ownById.has(c.id)) {
          merged.push({
            id: c.id,
            personaId: '',
            tipoAusencia: c.data.tipoAusencia,
            fechaInicio: c.data.fechaInicio,
            fechaFin: c.data.fechaFin,
            fechasAfectadas: Array.isArray(c.data.fechasAfectadas) ? c.data.fechasAfectadas : [],
            estado: c.data.estado,
            eliminadoLogico: Boolean(c.data.eliminadoLogico),
          });
        }
      }
      return merged;
    },

    // Registro de suscripción Web Push VAPID cifrada AES-256-GCM en /push_buzones/{uid}
    async registerWebPushSubscription(params) {
      const ctx = requireAuthCtx();
      const subId = computeSubscriptionId(params.subscription.endpoint);
      const encrypted = encryptWebPushSubscription(params.subscription);
      const existing = await rest.getDocument(`push_buzones/${params.uid}`, ctx.firebaseIdToken);
      const prevMap: Record<string, string> =
        existing.exists &&
        existing.data?.subscriptionsMap &&
        typeof existing.data.subscriptionsMap === 'object'
          ? { ...existing.data.subscriptionsMap }
          : {};
      prevMap[subId] = encrypted;

      // Acotar máximo 8 dispositivos activos por cuenta
      const entries = Object.entries(prevMap);
      const trimmedEntries = entries.slice(-8);
      const finalMap: Record<string, string> = {};
      for (const [k, v] of trimmedEntries) {
        finalMap[k] = v;
      }

      await rest.setDocument(
        `push_buzones/${params.uid}`,
        {
          uid: params.uid,
          personaId: params.personaId ?? null,
          rol: params.rol,
          tipoServicio: params.tipoServicio,
          activo: params.activo,
          subscriptionsMap: finalMap,
          updatedAt: new Date().toISOString(),
        },
        ctx.firebaseIdToken
      );

      return { subscriptionId: subId, totalActive: Object.keys(finalMap).length };
    },

    async unregisterWebPushSubscription(uid: string, subscriptionId: string) {
      const ctx = requireAuthCtx();
      const existing = await rest.getDocument(`push_buzones/${uid}`, ctx.firebaseIdToken);
      if (!existing.exists) return false;
      const prevMap: Record<string, string> =
        existing.data?.subscriptionsMap && typeof existing.data.subscriptionsMap === 'object'
          ? { ...existing.data.subscriptionsMap }
          : {};
      if (!(subscriptionId in prevMap)) return false;
      delete prevMap[subscriptionId];
      await rest.setDocument(
        `push_buzones/${uid}`,
        {
          uid: existing.data.uid || uid,
          personaId: existing.data.personaId ?? null,
          rol: existing.data.rol,
          tipoServicio: existing.data.tipoServicio,
          activo: existing.data.activo,
          subscriptionsMap: prevMap,
          updatedAt: new Date().toISOString(),
        },
        ctx.firebaseIdToken
      );
      return true;
    },

    async resolveWebPushTargetSubscriptions(params) {
      const ctx = requireAuthCtx();
      const idToken = ctx.firebaseIdToken;

      const extractSubsFromDoc = (
        docData: Record<string, any>
      ): Array<{ id: string; subscription: WebPushSubscriptionInput }> => {
        const map = docData?.subscriptionsMap;
        if (!map || typeof map !== 'object') return [];
        const out: Array<{ id: string; subscription: WebPushSubscriptionInput }> = [];
        for (const [subId, blob] of Object.entries(map)) {
          const decrypted = decryptWebPushSubscription(String(blob || ''));
          if (decrypted) {
            out.push({ id: subId, subscription: decrypted });
          }
        }
        return out;
      };

      if (params.esParaTodos) {
        const allDocs = params.tipoServicio
          ? await rest.runQuery({
              collectionId: 'push_buzones',
              filters: [
                { field: 'activo', op: 'EQUAL', value: true },
                { field: 'tipoServicio', op: 'EQUAL', value: params.tipoServicio },
              ],
              idToken,
            })
          : await rest.runQuery({
              collectionId: 'push_buzones',
              filters: [{ field: 'activo', op: 'EQUAL', value: true }],
              idToken,
            });
        const subs = allDocs.flatMap((d) => extractSubsFromDoc(d.data));
        return { found: allDocs.length > 0, targetAccount: null, subscriptions: subs };
      }

      if (params.esParaAdmin) {
        const adminDocs = await rest.runQuery({
          collectionId: 'push_buzones',
          filters: [
            { field: 'rol', op: 'EQUAL', value: 'ADMIN' },
            { field: 'activo', op: 'EQUAL', value: true },
          ],
          idToken,
        });
        const subs = adminDocs.flatMap((d) => extractSubsFromDoc(d.data));
        return { found: adminDocs.length > 0, targetAccount: null, subscriptions: subs };
      }

      let targetDoc: { id: string; data: Record<string, any> } | null = null;
      if (params.destinatarioUid) {
        try {
          const snap = await rest.getDocument(`push_buzones/${params.destinatarioUid}`, idToken);
          if (snap.exists) targetDoc = { id: snap.id, data: snap.data };
        } catch (err: any) {
          if (err instanceof FirestoreRestError && err.status === 403) {
            // Destinatario de otra unidad -> el caller devolverá 403 homogéneo (3.I)
            return { found: false, targetAccount: null, subscriptions: [] };
          }
          throw err;
        }
      } else if (params.destinatarioPersonaId) {
        const filters: Array<{ field: string; op: 'EQUAL'; value: any }> = [
          { field: 'personaId', op: 'EQUAL', value: params.destinatarioPersonaId },
        ];
        if (ctx.rol !== 'ADMIN') {
          filters.push({
            field: 'tipoServicio',
            op: 'EQUAL',
            value: ctx.tipoServicio === 'US' ? 'US' : 'GUARDIA',
          });
        }
        const docs = await rest.runQuery({
          collectionId: 'push_buzones',
          filters,
          limit: 1,
          idToken,
        });
        if (docs.length > 0) targetDoc = docs[0];
      }

      if (!targetDoc) {
        return { found: false, targetAccount: null, subscriptions: [] };
      }

      const d = targetDoc.data;
      return {
        found: true,
        targetAccount: {
          uid: String(d.uid || targetDoc.id),
          personaId: typeof d.personaId === 'string' ? d.personaId : null,
          rol: d.rol === 'ADMIN' ? 'ADMIN' : 'USUARIO',
          tipoServicio: d.tipoServicio === 'US' ? 'US' : 'GUARDIA',
          activo: d.activo === true,
        },
        subscriptions: d.activo === true ? extractSubsFromDoc(d) : [],
      };
    },

    async sendWebPushVapid(subscriptions, payload: WebPushDispatchPayload): Promise<WebPushMulticastResult> {
      return sendWebPushVapidMulticast(subscriptions, payload, {
        vapidConfigOverride: options.vapidConfigOverride,
        sendNotificationFn: options.webPushSendFn,
      });
    },

    async resolvePushTargetTokens(): Promise<PushTargetResolutionResult> {
      return { found: false, targetAccount: null, tokens: [] };
    },

    async createFirebaseCustomToken() {
      // Zero-IAM NO emite Custom Tokens (no tiene clave privada de Service Account).
      // El cliente opera con Firebase Auth nativo y Firebase ID Tokens RS256 reales.
      return null;
    },

    async verifyFirebaseIdToken(idToken: string) {
      try {
        const verified = await verifyFirebaseIdTokenZeroIam(idToken, {
          projectId: rest.projectId,
          ...(options.idTokenVerifyOptions || {}),
        });
        const account = await runWithZeroIamAuthContext(
          {
            firebaseIdToken: idToken,
            firebaseUid: verified.uid,
          },
          () => store.resolveAuthenticatedAccountByFirebaseUid!(verified.uid)
        );
        if (!account || !account.activo) {
          return null;
        }
        return {
          uid: account.uid,
          firebaseUid: verified.uid,
          rol: account.rol,
          personaId: account.personaId ?? null,
          tipoServicio: account.tipoServicio === 'US' ? 'US' : 'GUARDIA',
          nombre: account.nombre,
          username: account.username || account.email,
          jti: verified.tokenHash,
          iat: verified.iat,
          exp: verified.exp,
          authTime: verified.authTime,
        };
      } catch {
        return null;
      }
    },

    async sendFcmV1Multicast() {
      return {
        delivered: false,
        mode: 'unconfigured',
        sentCount: 0,
        failureCount: 0,
        invalidTokens: [],
      };
    },

    // Herramienta administrativa para sincronizar todas las proyecciones Zero-IAM
    // y normalizar no destructivamente `tipoServicio` faltante en documentos históricos de origin/main
    async syncOperationalProjectionsAdmin() {
      const ctx = requireAuthCtx();
      const idToken = ctx.firebaseIdToken;

      const [
        personasDocs,
        ausenciasDocs,
        cuentasDocs,
        cuadrantesDocs,
        existingDirDocs,
        existingCuposDocs,
      ] = await Promise.all([
        rest.listCollection('personas', idToken),
        rest.listCollection('ausencias_us', idToken),
        rest.listCollection('cuentas', idToken),
        rest.listCollection('cuadrantes', idToken),
        rest.listCollection('directorio_operativo', idToken).catch(() => []),
        rest.listCollection('ausencias_us_cupos', idToken).catch(() => []),
      ]);

      const existingDirById = new Map<string, Record<string, any>>();
      for (const d of existingDirDocs) {
        existingDirById.set(d.id, d.data);
      }
      const existingCuposById = new Map<string, Record<string, any>>();
      for (const c of existingCuposDocs) {
        existingCuposById.set(c.id, c.data);
      }

      // Mapa de solo lectura de alias aprobados en /cuentas (exclusivamente `alias`, nunca `nombre`)
      // para proyectar correctamente en /directorio_operativo sin alterar /personas ni /cuentas.
      const approvedAliasByPersonaId = new Map<string, string>();
      for (const c of cuentasDocs) {
        const pid = typeof c.data?.personaId === 'string' ? c.data.personaId.trim() : '';
        const accAlias = typeof c.data?.alias === 'string' ? c.data.alias.trim() : '';
        if (pid && accAlias && !approvedAliasByPersonaId.has(pid)) {
          approvedAliasByPersonaId.set(pid, accAlias);
        }
      }

      const personaUnitById = new Map<string, 'GUARDIA' | 'US'>();
      const ops: FirestoreRestWriteOp[] = [];
      const finalProjectionById = new Map<string, Record<string, any>>();
      let directorioActualizadosCount = 0;

      for (const p of personasDocs) {
        const persona: Persona = { id: p.id, ...(p.data as Omit<Persona, 'id'>) };
        const pUnit: 'GUARDIA' | 'US' =
          persona.tipoServicio === 'US' || persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
        personaUnitById.set(persona.id, pUnit);
        const existingProjection = existingDirById.get(persona.id);
        const projected = buildDirectorioOperativoDoc(
          persona,
          approvedAliasByPersonaId.get(persona.id)
        );
        // Una ficha origen incompleta NO debe borrar una identidad visible
        // válida que el directorio ya conservaba (p. ej. nombre importado que
        // después quedó vacío). Se mantienen sus campos identificativos y se
        // actualiza el resto de la proyección con los datos vigentes.
        const { doc: finalProjection } = preserveProjectedIdentity(
          projected,
          existingProjection
        );
        finalProjectionById.set(persona.id, finalProjection);
        if (!areProjectionDocsSemanticallyEqual(existingProjection, finalProjection)) {
          ops.push({
            type: 'set',
            docPath: `directorio_operativo/${persona.id}`,
            data: finalProjection,
          });
          directorioActualizadosCount += 1;
        }
      }

      // Diagnóstico post-sincronización: proyecciones que SIGUEN sin identidad
      // utilizable y sin verificación de neutro legítimo (p. ej. documentos
      // huérfanos del directorio que ya no corresponden a ninguna ficha).
      let directorioDegradadoCount = 0;
      for (const [id, existingProjection] of existingDirById) {
        const finalProjection = finalProjectionById.get(id) || existingProjection;
        if (isDegradedProjectedIdentity(finalProjection)) {
          directorioDegradadoCount += 1;
        }
      }
      for (const [id, finalProjection] of finalProjectionById) {
        if (!existingDirById.has(id) && isDegradedProjectedIdentity(finalProjection)) {
          directorioDegradadoCount += 1;
        }
      }

      for (const a of ausenciasDocs) {
        const projectedCupo = buildAusenciaUSCupoDoc({ id: a.id, ...a.data });
        if (!areProjectionDocsSemanticallyEqual(existingCuposById.get(a.id), projectedCupo)) {
          ops.push({
            type: 'set',
            docPath: `ausencias_us_cupos/${a.id}`,
            data: projectedCupo,
          });
        }
      }

      // Normalización no destructiva (merge) de cuentas heredadas de origin/main sin `tipoServicio`
      let cuentasNormalizadasCount = 0;
      for (const c of cuentasDocs) {
        const curUnit = c.data?.tipoServicio;
        if (curUnit === 'GUARDIA' || curUnit === 'US') continue;
        const pid = typeof c.data?.personaId === 'string' ? c.data.personaId : null;
        if (!pid) continue;
        const inferredUnit = personaUnitById.get(pid);
        if (!inferredUnit) continue;
        ops.push({
          type: 'merge',
          docPath: `cuentas/${c.id}`,
          data: { tipoServicio: inferredUnit },
        });
        cuentasNormalizadasCount += 1;
      }

      // Normalización no destructiva (merge) de cuadrantes históricos de origin/main sin `tipoServicio`
      let cuadrantesNormalizadosCount = 0;
      for (const q of cuadrantesDocs) {
        const curUnit = q.data?.tipoServicio;
        if (curUnit === 'GUARDIA' || curUnit === 'US') continue;
        const inferredUnit: 'GUARDIA' | 'US' = perteneceCuadranteAUnidad(
          { id: q.id, ...q.data },
          'US'
        )
          ? 'US'
          : 'GUARDIA';
        ops.push({
          type: 'merge',
          docPath: `cuadrantes/${q.id}`,
          data: { tipoServicio: inferredUnit },
        });
        cuadrantesNormalizadosCount += 1;
      }

      for (const chunk of chunkOperations(ops, FIRESTORE_SAFE_BATCH_LIMIT)) {
        await rest.commitWrites(chunk, idToken);
      }

      return {
        directorioCount: personasDocs.length,
        directorioActualizadosCount,
        directorioDegradadoCount,
        ausenciasCuposCount: ausenciasDocs.length,
        cuentasNormalizadasCount,
        cuadrantesNormalizadosCount,
      };
    },
  };

  return store;
}
