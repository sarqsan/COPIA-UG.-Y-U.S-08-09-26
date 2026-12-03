import crypto from 'crypto';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
  extractDocIdFromName,
} from './firestoreRestClient.js';
import { deriveInitialCredentialsFromPersona } from './adminPasswordResetService.js';
import { computeNextTokenValidAfterValue } from './securityConfig.js';
import {
  normalizeAccountUsername,
  resolveHistoricalAccountUsername,
} from '../src/utils/authIdentifierHelper.js';

/**
 * RESTAURACIÓN DE CREDENCIALES INICIALES (apellido + rol1/rol2) — núcleo compartido
 * entre el script de diagnóstico/aplicación (Cloud Shell-free: usa token OAuth2 del
 * propietario) y los endpoints administrativos del panel.
 *
 * GARANTÍAS:
 * - Sin Service Account ni claves IAM: usa el token OAuth2 del PROPIETARIO pasado
 *   por parámetro (nunca persistido, nunca logueado, redactado en errores).
 * - NUNCA elimina ni recrea usuarios: `accounts:batchCreate` con `allowOverwrite: true`
 *   sobre el MISMO `localId` (UID conservado) o creando la identidad ausente con ese UID.
 * - `cuentas.username` no se modifica; /cuentas solo recibe requiereCambioCredenciales
 *   y tokenValidAfter; auth_links solo se crea si falta (guarda mustNotExist) o rebase
 *   técnico en renombradas autorizadas. Cuadrantes/servicios/solicitudes/históricos: jamás.
 * - Exclusiones fail-closed: ambigüedad, inactivos, email destino ocupado, sin persona,
 *   empleo no ROL 1/2, renombradas (salvo orden expresa), administradores (salvo decisión).
 */

export const IDENTITY_TOOLKIT_V1 = 'https://identitytoolkit.googleapis.com/v1';
export const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';
export const NETWORK_TIMEOUT_MS = 30_000;
export const PBKDF2_ROUNDS = 100_000;
export const SALT_BYTES = 16;
export const HASH_BYTES = 32;
export const RESTAURACION_PLAN_VERSION = 1;

export interface PersonaLookup {
  id: string;
  nombre?: string | null;
  empleo?: string | null;
  grupo?: string | null;
  tipoServicio?: string | null;
  activo?: boolean | null;
}

export interface CuentaLookup {
  uid: string;
  username?: string | null;
  email?: string | null;
  rol?: string | null;
  tipoServicio?: string | null;
  activo?: boolean | null;
  personaId?: string | null;
  tokenValidAfter?: unknown;
}

export interface AuthUserLookup {
  localId: string;
  email?: string | null;
  displayName?: string | null;
  disabled?: boolean;
  providerUserInfo?: Array<{ providerId?: string | null }>;
  passwordHash?: string | null;
}

export type PlanEntryKind =
  | 'RESTORE_READY'
  | 'RESTORE_CREATE_IDENTITY'
  | 'RENAMED_IDENTIFIER'
  | 'AMBIGUOUS_CANDIDATE'
  | 'EMAIL_TAKEN_OTHER_UID'
  | 'INACTIVE_ACCOUNT'
  | 'NO_PERSONA'
  | 'NO_DERIVATION'
  | 'ADMIN_DECISION';

export interface RestorationPlanEntry {
  kind: PlanEntryKind;
  uid: string;
  rol?: string | null;
  empleo?: string | null;
  personaId?: string | null;
  derivedIdentifier?: string;
  targetEmail?: string;
  currentAuthEmail?: string | null;
  currentAuthDisabled?: boolean;
  displayName?: string;
  cuentaUsername?: string | null;
  tokenValidAfter?: unknown;
  reason?: string;
  linkMustBeCreated?: boolean;
  rebaseTechnicalEmail?: boolean;
}

export interface RestorationPlanSummary {
  total: number;
  restoreReady: number;
  restoreCreate: number;
  renamed: number;
  ambiguous: number;
  emailTakenOtherUid: number;
  inactive: number;
  noPersona: number;
  noDerivation: number;
  adminDecision: number;
}

export interface RestorationPlan {
  version: number;
  generatedAt: string;
  baseCommit: string;
  includeRenamed: boolean;
  entries: RestorationPlanEntry[];
  summary: RestorationPlanSummary;
  planSha256: string;
}

export type AdminRestoreMode = 'ninguno' | 'identifier' | 'csprng';

export interface FirestoreConfig {
  projectId: string;
  databaseId: string;
  fetchImpl?: typeof fetch;
}

const rolIsAdmin = (rol: unknown): boolean =>
  String(rol || '').trim().toUpperCase() === 'ADMIN';

const redact = (text: string, secrets: string[]): string => {
  let out = String(text || 'error');
  for (const secret of secrets) {
    const s = String(secret || '').trim();
    if (s.length >= 4) out = out.split(s).join('[redactado]');
  }
  return out;
};

// ---------------------------------------------------------------------------
// Plan determinista (función pura)
// ---------------------------------------------------------------------------

function canonicalizeEntries(entries: RestorationPlanEntry[], includeRenamed?: boolean): string {
  const stable = entries.map((e) => ({
    kind: e.kind,
    uid: e.uid,
    rol: e.rol ?? null,
    empleo: e.empleo ?? null,
    personaId: e.personaId ?? null,
    derivedIdentifier: e.derivedIdentifier ?? null,
    targetEmail: e.targetEmail ?? null,
    currentAuthEmail: e.currentAuthEmail ?? null,
    currentAuthDisabled: e.currentAuthDisabled ?? null,
    displayName: e.displayName ?? null,
    cuentaUsername: e.cuentaUsername ?? null,
    tokenValidAfter: e.tokenValidAfter ?? null,
    linkMustBeCreated: e.linkMustBeCreated === true,
    rebaseTechnicalEmail: e.rebaseTechnicalEmail === true,
  }));
  // includeRenamed forma parte de la huella cuando se proporciona: un plan no puede
  // convertirse silenciosamente en «con renombradas» (o viceversa) tras el análisis.
  const head = includeRenamed === undefined ? {} : { includeRenamed: includeRenamed === true };
  return JSON.stringify({ ...head, entries: stable });
}

export function computePlanSha256(entries: RestorationPlanEntry[], includeRenamed?: boolean): string {
  return crypto.createHash('sha256').update(canonicalizeEntries(entries, includeRenamed), 'utf8').digest('hex');
}

export function buildRestorationPlan(input: {
  cuentas: CuentaLookup[];
  personas: Map<string, PersonaLookup>;
  authUsers: AuthUserLookup[];
  includeRenamed?: boolean;
}): { entries: RestorationPlanEntry[]; summary: RestorationPlanSummary } {
  const { cuentas, personas, authUsers } = input;
  const includeRenamed = input.includeRenamed === true;

  const authByLocalId = new Map<string, AuthUserLookup>();
  const localIdByEmail = new Map<string, string>();
  for (const u of authUsers || []) {
    if (u && u.localId) {
      authByLocalId.set(String(u.localId), u);
      const em = normalizeAccountUsername(u.email || '');
      if (em) localIdByEmail.set(em, String(u.localId));
    }
  }

  const entries: RestorationPlanEntry[] = [];
  const derived: RestorationPlanEntry[] = [];
  for (const cuenta of cuentas || []) {
    if (!cuenta || !cuenta.uid) continue;
    const uid = String(cuenta.uid);
    if (rolIsAdmin(cuenta.rol)) continue;

    const persona = cuenta.personaId ? personas.get(String(cuenta.personaId)) : undefined;
    const base = {
      uid,
      rol: cuenta.rol ?? null,
      empleo: persona?.empleo ?? null,
      personaId: cuenta.personaId ?? null,
      currentAuthDisabled: undefined as boolean | undefined,
      displayName: undefined as string | undefined,
      cuentaUsername: cuenta.username ?? null,
      tokenValidAfter: cuenta.tokenValidAfter,
    };

    if (cuenta.activo === false) {
      entries.push({ ...base, kind: 'INACTIVE_ACCOUNT', reason: 'Cuenta con activo=false. No se modifica.' });
      continue;
    }
    if (!persona) {
      entries.push({ ...base, kind: 'NO_PERSONA', reason: 'Sin persona vinculada determinable (cuenta.personaId ausente o persona inexistente). No se inventa identificador.' });
      continue;
    }
    const derivation = deriveInitialCredentialsFromPersona(persona);
    if (derivation.suffix === null || !derivation.derivedUsername) {
      entries.push({ ...base, kind: 'NO_DERIVATION', reason: `Empleo no determinable como ROL 1/ROL 2 (empleo=${String(persona.empleo || '(vacío)')}). No se inventa identificador.` });
      continue;
    }
    const candidate = derivation.derivedUsername;
    derived.push({
      ...base,
      kind: 'RESTORE_CREATE_IDENTITY',
      derivedIdentifier: candidate,
      targetEmail: `${candidate}@grupo.local`,
    });
  }

  const byCandidate = new Map<string, RestorationPlanEntry[]>();
  for (const e of derived) {
    const key = e.derivedIdentifier || '';
    if (!byCandidate.has(key)) byCandidate.set(key, []);
    byCandidate.get(key)!.push(e);
  }
  const unambiguous: RestorationPlanEntry[] = [];
  for (const [key, list] of byCandidate) {
    const distinctUids = new Set(list.map((e) => e.uid));
    if (key && distinctUids.size > 1) {
      for (const e of list) {
        entries.push({ ...e, kind: 'AMBIGUOUS_CANDIDATE', reason: 'Varias cuentas Rol 1/Rol 2 derivan el MISMO identificador inicial. Ninguna se modifica sin decisión expresa del propietario.' });
      }
    } else {
      unambiguous.push(...list);
    }
  }

  for (const entry of unambiguous) {
    const uid = entry.uid;
    const candidate = entry.derivedIdentifier!;
    const targetEmail = entry.targetEmail!;
    const authUser = authByLocalId.get(uid);
    const currentAuthEmail = authUser?.email ?? null;
    const takenByOther = localIdByEmail.get(targetEmail.toLowerCase());
    const merged = {
      ...entry,
      currentAuthEmail,
      currentAuthDisabled: authUser ? authUser.disabled === true : undefined,
      displayName: authUser?.displayName ? String(authUser.displayName).slice(0, 80) : undefined,
    };

    if (takenByOther && takenByOther !== uid) {
      entries.push({ ...merged, kind: 'EMAIL_TAKEN_OTHER_UID', reason: 'El email canónico destino ya está ocupado por OTRA identidad de Firebase Auth. No se sobrescribe ni se reasigna.' });
      continue;
    }

    if (!authUser) {
      entries.push({ ...merged, kind: 'RESTORE_CREATE_IDENTITY', linkMustBeCreated: true });
      continue;
    }

    const currentLocal = normalizeAccountUsername(currentAuthEmail || '').split('@')[0] || '';
    if (currentLocal === candidate) {
      entries.push({ ...merged, kind: 'RESTORE_READY' });
      continue;
    }

    if (includeRenamed) {
      entries.push({
        ...merged,
        kind: 'RENAMED_IDENTIFIER',
        rebaseTechnicalEmail: true,
        reason: 'Identidad renombrada: el email de Auth volverá al candidato original (apellido+rol). El nombre de usuario visible en /cuentas NO se modifica.',
      });
    } else {
      entries.push({ ...merged, kind: 'RENAMED_IDENTIFIER', reason: 'Identidad de Firebase Auth con identificador distinto al candidato original (apellido+rol). Excluida salvo orden expresa.' });
    }
  }

  for (const cuenta of cuentas || []) {
    if (!cuenta || !cuenta.uid) continue;
    if (!rolIsAdmin(cuenta.rol)) continue;
    const uid = String(cuenta.uid);
    const normalized = normalizeAccountUsername(resolveHistoricalAccountUsername(cuenta));
    const targetEmail = normalized ? `${normalized}@grupo.local` : '';
    const takenByOther = targetEmail ? localIdByEmail.get(targetEmail.toLowerCase()) : undefined;
    const authUser = authByLocalId.get(uid);
    entries.push({
      kind: 'ADMIN_DECISION',
      uid,
      rol: 'ADMIN',
      personaId: cuenta.personaId ?? null,
      cuentaUsername: cuenta.username ?? null,
      targetEmail,
      currentAuthEmail: authUser?.email ?? null,
      currentAuthDisabled: authUser ? authUser.disabled === true : undefined,
      displayName: authUser?.displayName ? String(authUser.displayName).slice(0, 80) : undefined,
      tokenValidAfter: cuenta.tokenValidAfter,
      reason: takenByOther && takenByOther !== uid
        ? 'Administrador: el email objetivo está ocupado por otra identidad. Requiere decisión del propietario.'
        : 'Administrador: requiere decisión expresa del propietario (modo individual/identifier o exclusión). Nunca se restaura por defecto.',
    });
  }

  const count = (kind: PlanEntryKind) => entries.filter((e) => e.kind === kind).length;
  const summary: RestorationPlanSummary = {
    total: entries.length,
    restoreReady: count('RESTORE_READY'),
    restoreCreate: count('RESTORE_CREATE_IDENTITY'),
    renamed: count('RENAMED_IDENTIFIER'),
    ambiguous: count('AMBIGUOUS_CANDIDATE'),
    emailTakenOtherUid: count('EMAIL_TAKEN_OTHER_UID'),
    inactive: count('INACTIVE_ACCOUNT'),
    noPersona: count('NO_PERSONA'),
    noDerivation: count('NO_DERIVATION'),
    adminDecision: count('ADMIN_DECISION'),
  };
  return { entries, summary };
}

// ---------------------------------------------------------------------------
// Red (token OAuth2 del PROPIETARIO como parámetro; nunca persistido)
// ---------------------------------------------------------------------------

async function parseStrictJsonResponse(resp: Response, context: string, accessToken: string): Promise<any> {
  const text = await resp.text();
  let json: any = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Operación detenida: ${context} devolvió JSON inválido.`);
    }
  }
  if (!resp.ok) {
    const safeMsg = redact(String(json?.error?.message || json?.error?.status || resp.statusText || 'error'), [accessToken]);
    throw new Error(`${context} rechazado (HTTP ${resp.status}): ${safeMsg}`);
  }
  return json;
}

export async function fetchAllFirestoreCollectionDocs(
  cfg: FirestoreConfig,
  collectionName: string,
  accessToken: string,
  accessTokenForRedact: string[] = []
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const docs: Array<{ id: string; data: Record<string, any> }> = [];
  let pageToken = '';
  const secrets = [accessToken, ...accessTokenForRedact];
  do {
    const url = new URL(
      `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents/${encodeURIComponent(collectionName)}`
    );
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const resp = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'x-goog-user-project': cfg.projectId },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    const json = await parseStrictJsonResponse(resp, `Firestore /${collectionName}`, accessToken);
    if (json.documents !== undefined && !Array.isArray(json.documents)) {
      throw new Error(`Operación detenida: respuesta inválida en Firestore /${collectionName}.`);
    }
    if (Array.isArray(json.documents)) {
      for (const rawDoc of json.documents) {
        const id = extractDocIdFromName(String(rawDoc?.name || ''));
        docs.push({ id, data: decodeFirestoreFields(rawDoc?.fields) ?? {} });
      }
    }
    pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (pageToken);
  void secrets;
  return docs;
}

export async function fetchAllFirebaseAuthUsers(
  cfg: FirestoreConfig,
  accessToken: string
): Promise<AuthUserLookup[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const users: AuthUserLookup[] = [];
  let nextPageToken = '';
  do {
    const url = new URL(`${IDENTITY_TOOLKIT_V1}/projects/${encodeURIComponent(cfg.projectId)}/accounts:batchGet`);
    url.searchParams.set('maxResults', '1000');
    if (nextPageToken) url.searchParams.set('nextPageToken', nextPageToken);
    const resp = await fetchImpl(url.toString(), {
      method: 'GET',
      // Sin `x-goog-user-project`: en Identity Toolkit puede exigir permisos
      // adicionales de Service Usage al token del propietario. La autorización
      // real la aplica Google IAM con el permiso firebaseauth.users.get.
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    const json = await parseStrictJsonResponse(resp, 'Firebase Authentication (accounts:batchGet)', accessToken);
    if (json.users !== undefined && !Array.isArray(json.users)) {
      throw new Error('Operación detenida: respuesta inválida en Firebase Authentication (users no es lista).');
    }
    if (Array.isArray(json.users)) users.push(...json.users);
    nextPageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (nextPageToken);
  return users;
}

/**
 * Lectura DIRIGIDA de identidades por correo y/o UID (`accounts:lookup`).
 *
 * Se usa para activación/restablecimiento individual: no descarga el censo
 * completo de Authentication y evita convertir una consulta de una cuenta en
 * un barrido global. Lanza errores HTTP tipificados para que el llamador
 * distinga token inválido/caducado (401) de permisos IAM insuficientes (403).
 */
export async function fetchAuthUsersByCandidates(
  cfg: FirestoreConfig,
  accessToken: string,
  candidates: { emails?: Array<string | null | undefined>; localIds?: Array<string | null | undefined> }
): Promise<AuthUserLookup[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const emails = Array.from(
    new Set(
      (candidates.emails || [])
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );
  const localIds = Array.from(
    new Set(
      (candidates.localIds || [])
        .map((u) => String(u || '').trim())
        .filter(Boolean)
    )
  );
  const users = new Map<string, AuthUserLookup>();
  const lookup = async (body: Record<string, unknown>) => {
    const resp = await fetchImpl(
      `${IDENTITY_TOOLKIT_V1}/projects/${encodeURIComponent(cfg.projectId)}/accounts:lookup`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
      }
    );
    const json: any = await resp.json().catch(() => null);
    if (!resp.ok) {
      const safeMsg = redact(
        String(json?.error?.message || json?.error?.status || resp.statusText || 'error'),
        [accessToken]
      );
      throw new Error(
        `Firebase Authentication (accounts:lookup) rechazado (HTTP ${resp.status}): ${safeMsg}`
      );
    }
    for (const raw of Array.isArray(json?.users) ? json.users : []) {
      const uid = String(raw?.localId || '').trim();
      if (uid && !users.has(uid)) users.set(uid, raw as AuthUserLookup);
    }
  };

  for (let i = 0; i < emails.length; i += 100) {
    await lookup({ email: emails.slice(i, i + 100) });
  }
  for (let i = 0; i < localIds.length; i += 100) {
    await lookup({ localId: localIds.slice(i, i + 100) });
  }
  return Array.from(users.values());
}

export interface RestauracionInventory {
  cuentas: AccountDocs;
  personas: PersonaLookup[];
  authLinks: Array<{ id: string; data: Record<string, any> }>;
  authUsers: AuthUserLookup[];
}
export type AccountDocs = Array<{ id: string; data: Record<string, any> }>;

export async function fetchRestauracionInventory(cfg: FirestoreConfig, accessToken: string): Promise<{
  inventory: RestauracionInventory;
  cuentas: CuentaLookup[];
  personas: Map<string, PersonaLookup>;
}> {
  const [cuentaDocs, personaDocs, authLinks, authUsers] = await Promise.all([
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken),
    fetchAllFirebaseAuthUsers(cfg, accessToken),
  ]);
  const personas = new Map<string, PersonaLookup>();
  for (const d of personaDocs) personas.set(d.id, { id: d.id, ...d.data } as PersonaLookup);
  const cuentas: CuentaLookup[] = cuentaDocs.map((d) => ({ uid: String(d.data.uid || d.id), ...d.data }));
  return {
    inventory: { cuentas: cuentaDocs, personas: [...personas.values()], authLinks, authUsers },
    cuentas,
    personas,
  };
}

export function buildInitialPasswordImportRecord(params: {
  localId: string;
  email: string;
  password: string;
  displayName?: string;
  disabled?: boolean;
  /**
   * false cuando el plan dice que la identidad NO existe (RESTORE_CREATE_IDENTITY):
   * si alguien la creó entre el análisis y la aplicación, Firebase rechaza la importación
   * (EMAIL_EXISTS/OVERWRITE_REQUIRED) y la cuenta queda intacta en failed[], jamás
   * sobrescritas en silencio. Por defecto true (restauraciones sobre identidades existentes).
   */
  allowOverwrite?: boolean;
}) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const dk = crypto.pbkdf2Sync(params.password, salt, PBKDF2_ROUNDS, HASH_BYTES, 'sha256');
  return {
    allowOverwrite: (params.allowOverwrite ?? true) as boolean,
    hashAlgorithm: 'PBKDF2_SHA256' as const,
    rounds: PBKDF2_ROUNDS,
    users: [
      {
        localId: params.localId,
        email: params.email,
        emailVerified: false,
        passwordHash: dk.toString('base64'),
        salt: salt.toString('base64'),
        ...(params.displayName ? { displayName: String(params.displayName).slice(0, 80) } : {}),
        ...(typeof params.disabled === 'boolean' ? { disabled: params.disabled } : {}),
      },
    ],
  };
}

export async function identityToolkitBatchCreate(
  cfg: FirestoreConfig,
  payload: Record<string, any>,
  accessToken: string
): Promise<{ errors: Array<{ index?: number; message?: string }> }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_V1}/projects/${encodeURIComponent(cfg.projectId)}/accounts:batchCreate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'x-goog-user-project': cfg.projectId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    }
  );
  const json: any = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const safeMsg = redact(String(json?.error?.message || resp.statusText || 'error'), [accessToken]);
    throw new Error(`accounts:batchCreate rechazado (HTTP ${resp.status}): ${safeMsg}`);
  }
  return { errors: Array.isArray(json.error) ? json.error : [] };
}

async function patchFirestoreDocument(
  cfg: FirestoreConfig,
  docPath: string,
  fieldsObj: Record<string, any>,
  accessToken: string,
  updateMaskFields: string[],
  options?: { mustNotExist?: boolean }
): Promise<void> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const url = new URL(
    `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents/${docPath}`
  );
  for (const f of updateMaskFields) url.searchParams.append('updateMask.fieldPaths', f);
  if (options?.mustNotExist) url.searchParams.set('currentDocument.exists', 'false');
  const resp = await fetchImpl(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-user-project': cfg.projectId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields: encodeFirestoreFields(fieldsObj) }),
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const errJson: any = await resp.json().catch(() => ({}));
    const safeMsg = redact(String(errJson?.error?.message || resp.statusText || 'error'), [accessToken]);
    throw new Error(`Error escribiendo Firestore /${docPath} (HTTP ${resp.status}): ${safeMsg}`);
  }
}

async function getFirestoreDocument(
  cfg: FirestoreConfig,
  docPath: string,
  accessToken: string
): Promise<Record<string, any> | null> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const url = `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents/${docPath}`;
  const resp = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, 'x-goog-user-project': cfg.projectId },
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  if (resp.status === 404) return null;
  const json = await parseStrictJsonResponse(resp, `Firestore /${docPath}`, accessToken);
  return json?.fields ? (decodeFirestoreFields(json.fields) ?? null) : null;
}

// ---------------------------------------------------------------------------
// Aplicación sellada (por cuenta; jamás detiene a las demás; las fallidas quedan intactas)
// ---------------------------------------------------------------------------

export interface ApplyRestorationResult {
  restored: number;
  created: number;
  rebased: number;
  adminsRestored: number;
  skipped: number;
  failed: Array<{ uid: string; reason: string }>;
  adminTemporaryPasswords?: Array<{ uid: string; username: string; password: string }>;
}

export async function applyRestorationPlan(params: {
  cfg: FirestoreConfig;
  accessToken: string;
  entries: RestorationPlanEntry[];
  includeRenamed?: boolean;
  adminMode?: AdminRestoreMode;
  now?: number;
}): Promise<ApplyRestorationResult> {
  const { cfg, accessToken, entries } = params;
  const includeRenamed = params.includeRenamed === true;
  const adminMode: AdminRestoreMode = params.adminMode || 'ninguno';
  const nowSec = Math.floor((typeof params.now === 'number' ? params.now : Date.now()) / 1000);

  const result: ApplyRestorationResult = { restored: 0, created: 0, rebased: 0, adminsRestored: 0, skipped: 0, failed: [] };
  const adminTemps: Array<{ uid: string; username: string; password: string }> = [];

  const actionable = (entries || []).filter((e) =>
    e.kind === 'RESTORE_READY' ||
    e.kind === 'RESTORE_CREATE_IDENTITY' ||
    (includeRenamed && e.kind === 'RENAMED_IDENTIFIER' && e.rebaseTechnicalEmail === true)
  );
  const adminsAll = (entries || []).filter((e) => e.kind === 'ADMIN_DECISION');
  const nonAdminNonActionable = (entries || []).length - actionable.length - adminsAll.length;

  const applyOne = async (entry: RestorationPlanEntry, password: string) => {
    const uid = entry.uid;
    const pureCreation = entry.kind === 'RESTORE_CREATE_IDENTITY' && entry.currentAuthDisabled === undefined && !entry.currentAuthEmail;
    const record = buildInitialPasswordImportRecord({
      localId: uid,
      email: entry.targetEmail!,
      password,
      displayName: entry.displayName,
      disabled: entry.currentAuthDisabled,
      // Creación pura: el análisis decía «no existe»; si apareció en la ventana, no sobrescribir.
      allowOverwrite: pureCreation ? false : true,
    });
    const { errors } = await identityToolkitBatchCreate(cfg, record, accessToken);
    if (errors.length > 0) {
      throw new Error(`Firebase rechazó la importación de esta identidad: ${errors.map((e) => e.message || 'error').join('; ')}`);
    }
    await patchFirestoreDocument(
      cfg,
      `cuentas/${encodeURIComponent(uid)}`,
      {
        requiereCambioCredenciales: true,
        tokenValidAfter: computeNextTokenValidAfterValue(entry.tokenValidAfter, nowSec),
      },
      accessToken,
      ['requiereCambioCredenciales', 'tokenValidAfter']
    );
    if (entry.kind === 'RESTORE_CREATE_IDENTITY' || entry.linkMustBeCreated === true) {
      const existingLink = await getFirestoreDocument(cfg, `auth_links/${encodeURIComponent(uid)}`, accessToken);
      if (!existingLink) {
        await patchFirestoreDocument(
          cfg,
          `auth_links/${encodeURIComponent(uid)}`,
          {
            firebaseUid: uid,
            cuentaUid: uid,
            personaId: entry.personaId ?? null,
            authMethod: 'PASSWORD_LOCAL',
            activo: true,
            technicalEmail: entry.targetEmail,
          },
          accessToken,
          ['firebaseUid', 'cuentaUid', 'personaId', 'authMethod', 'activo', 'technicalEmail'],
          { mustNotExist: true }
        );
      }
    } else if (entry.rebaseTechnicalEmail === true && entry.targetEmail) {
      const existingLink = await getFirestoreDocument(cfg, `auth_links/${encodeURIComponent(uid)}`, accessToken);
      if (existingLink) {
        await patchFirestoreDocument(
          cfg,
          `auth_links/${encodeURIComponent(uid)}`,
          { technicalEmail: entry.targetEmail },
          accessToken,
          ['technicalEmail']
        );
      }
    }
  };

  for (const entry of actionable) {
    try {
      const username = normalizeAccountUsername(resolveHistoricalAccountUsername({ uid: entry.uid, username: entry.cuentaUsername }));
      const password = entry.derivedIdentifier || `${username}`; // contraseña inicial = identificador (mecanismo original)
      await applyOne(entry, password);
      if (entry.kind === 'RESTORE_CREATE_IDENTITY') result.created += 1;
      else if (entry.kind === 'RENAMED_IDENTIFIER') result.rebased += 1;
      else result.restored += 1;
    } catch (err: any) {
      result.failed.push({
        uid: entry.uid,
        reason: redact(String(err?.message || 'error desconocido'), [accessToken]),
      });
    }
  }

  const admins = adminsAll.filter((e) => e.targetEmail);
  result.skipped = nonAdminNonActionable + (adminMode === 'ninguno' ? adminsAll.length : 0);
  if (adminMode !== 'ninguno') {
    for (const entry of admins) {
      const uid = entry.uid;
      try {
        const username = normalizeAccountUsername(resolveHistoricalAccountUsername({ uid, username: entry.cuentaUsername }));
        if (!username) throw new Error('Identificador de administrador no determinable.');
        const password =
          adminMode === 'identifier'
            ? username
            : generateStrongTemporaryPassword();
        await applyOne(entry, password);
        if (adminMode === 'csprng') adminTemps.push({ uid, username, password });
        result.adminsRestored += 1;
      } catch (err: any) {
        result.failed.push({
          uid,
          reason: redact(String(err?.message || 'error desconocido'), [accessToken]),
        });
      }
    }
  }

  if (adminTemps.length) result.adminTemporaryPasswords = adminTemps;
  return result;
}

const STRONG_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const STRONG_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const STRONG_DIGITS = '23456789';
const STRONG_SYMBOLS = '!@#$%^&*()-_=+';

function generateStrongTemporaryPassword(length = 18): string {
  const all = STRONG_UPPER + STRONG_LOWER + STRONG_DIGITS + STRONG_SYMBOLS;
  const chars = [
    STRONG_UPPER[crypto.randomInt(STRONG_UPPER.length)],
    STRONG_LOWER[crypto.randomInt(STRONG_LOWER.length)],
    STRONG_DIGITS[crypto.randomInt(STRONG_DIGITS.length)],
    STRONG_SYMBOLS[crypto.randomInt(STRONG_SYMBOLS.length)],
  ];
  while (chars.length < length) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function redactOwnerSecret(text: string, secrets: string[]): string {
  return redact(text, secrets);
}

// ---------------------------------------------------------------------------
// RESTABLECIMIENTO INDIVIDUAL SOBRE IDENTIDAD EXISTENTE — ruta con token OAuth del
// PROPIETARIO (alternativa a Admin SDK cuando el servidor no tiene credenciales
// privilegiadas configuradas). Mismo modelo de protección que la restauración:
// escribe SOLO la contraseña de una identidad YA existente y verificada.
// ---------------------------------------------------------------------------

export interface OwnerTokenIndividualResetResult {
  /** UID de Firebase Auth de la identidad actualizada (sin cambios). */
  uid: string;
  /** Correo técnico de la identidad encontrada (interno, nunca sensible). */
  email: string;
  preservedCorrespondence: boolean;
}

/**
 * Sobrescribe la contraseña de la PRIMERA identidad existente entre `candidateEmails`
 * verificando correspondencia inequívoca (auth uid === cuentaUid, o auth uid ===
 * vínculo verificado en /auth_links). NUNCA crea identidades: si ninguna identidad
 * existe, se detiene con AUTH_IDENTITY_NOT_FOUND (usa «Activación inicial»).
 *
 * El token OAuth2 del propietario se usa únicamente como parámetro en memoria;
 * jamás se persiste, se registra ni se devuelve.
 */
export async function resetPasswordForExistingIdentityWithOwnerToken(params: {
  cfg: FirestoreConfig;
  accessToken: string;
  cuentaUid: string;
  candidateEmails: string[];
  newPassword: string;
  authLinkFirebaseUid?: string | null;
}): Promise<OwnerTokenIndividualResetResult> {
  const { cfg, accessToken, cuentaUid, candidateEmails, newPassword, authLinkFirebaseUid } = params;
  const { AdminPasswordResetError } = await import('./adminPasswordResetService.js');

  // Lectura DIRIGIDA de las identidades implicadas (candidatos de login y
  // vínculo declarado). Evita depender de accounts:batchGet/listado completo,
  // que exige un permiso más amplio y es innecesario para una sola cuenta.
  let authUsers: AuthUserLookup[];
  try {
    authUsers = await fetchAuthUsersByCandidates(cfg, accessToken, {
      emails: candidateEmails,
      localIds: [cuentaUid, authLinkFirebaseUid],
    });
  } catch (err: any) {
    const raw = String(err?.message || 'error');
    const safe = raw.split(accessToken).join('[redactado]');
    // token rechazado/caducado o permiso IAM insuficiente → error tipificado
    if (/\bHTTP 401\b/.test(safe)) {
      throw new OwnerOauthTokenRejectedError(
        'Google rechazó el token OAuth2 del propietario (caducado o inválido). Ninguna cuenta ha sido modificada.'
      );
    }
    if (/\bHTTP 403\b/.test(safe)) {
      throw new OwnerOauthTokenRejectedError(
        'El token OAuth2 es válido pero su principal no tiene permiso firebaseauth.users.get sobre este proyecto. Ninguna cuenta ha sido modificada.'
      );
    }
    throw new AdminPasswordResetError(
      'AUTH_OPERATION_FAILED',
      `No se pudo consultar Firebase Authentication con el token del propietario: ${safe}`
    );
  }

  const orderedCandidates = Array.from(
    new Set(
      candidateEmails
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );
  const byEmail = new Map<string, AuthUserLookup>();
  for (const u of authUsers) {
    const em = normalizeAccountUsername(u?.email || '');
    if (em && u?.localId) byEmail.set(em.toLowerCase(), u);
  }

  const { normalizeAuthIdentityFromProviderData, resolveLoginIdentityForPasswordReset } =
    await import('./authIdentityResolution.js');
  const existingIdentities = orderedCandidates
    .map((candidate) => byEmail.get(candidate))
    .filter((u): u is AuthUserLookup => Boolean(u))
    .map((u) =>
      normalizeAuthIdentityFromProviderData({
        uid: u.localId,
        email: u.email,
        disabled: u.disabled === true,
        providerUserInfo: u.providerUserInfo,
        passwordHash: u.passwordHash,
      })
    )
    .filter((u): u is NonNullable<typeof u> => Boolean(u));

  const resolution = resolveLoginIdentityForPasswordReset({
    loginCandidateEmails: orderedCandidates,
    existingIdentities,
    cuentaUid,
    verifiedPasswordLinkUid: authLinkFirebaseUid,
  });
  if (resolution.kind === 'AUTH_IDENTITY_NOT_FOUND') {
    throw new AdminPasswordResetError(
      'AUTH_IDENTITY_NOT_FOUND',
      'No existe una identidad con contraseña en Firebase Authentication para este usuario histórico. Utiliza «Activación inicial» para el primer acceso.'
    );
  }
  if (resolution.kind === 'AUTH_IDENTITY_DISABLED') {
    throw new AdminPasswordResetError(
      'AUTH_IDENTITY_DISABLED',
      'La identidad de Firebase Authentication que utilizaría este usuario está deshabilitada. Reactívala conscientemente antes de restablecer la contraseña.'
    );
  }
  if (resolution.kind === 'IDENTITY_ACCOUNT_MISMATCH') {
    throw new AdminPasswordResetError(
      'IDENTITY_ACCOUNT_MISMATCH',
      'La identidad de Firebase Authentication no corresponde a esta cuenta histórica (ni por UID ni por vínculo verificado). Operación detenida sin modificar nada.'
    );
  }
  if (resolution.kind === 'IDENTITY_LINK_CONFLICT') {
    throw new AdminPasswordResetError(
      'IDENTITY_LINK_CONFLICT',
      'La primera identidad con contraseña del usuario no coincide con el vínculo PASSWORD_LOCAL verificado de su cuenta. No se ha modificado ninguna credencial: revisa el vínculo antes de reintentar.'
    );
  }
  const record = byEmail.get(resolution.matchedCandidate)!;
  const matchedEmail = resolution.matchedCandidate;

  const importRecord = buildInitialPasswordImportRecord({
    localId: record.localId,
    email: record.email || matchedEmail,
    password: newPassword,
    displayName: record.displayName,
    disabled: record.disabled,
  });
  const { errors } = await identityToolkitBatchCreate(cfg, importRecord, accessToken);
  if (errors.length > 0) {
    throw new AdminPasswordResetError(
      'AUTH_OPERATION_FAILED',
      `Firebase Authentication rechazó el restablecimiento: ${errors.map((e) => e.message || 'error').join('; ')}`
    );
  }
  return { uid: record.localId, email: record.email || matchedEmail, preservedCorrespondence: true };
}

/** Error tipificado: Google rechazó el token del propietario (mapeado a 401 por los endpoints; cero escrituras). */
export class OwnerOauthTokenRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OwnerOauthTokenRejectedError';
  }
}
