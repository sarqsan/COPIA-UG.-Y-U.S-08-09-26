import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { performance } from 'perf_hooks';
import {
  assertPathOutsideGitRepository,
  createReadOnlyFetch,
  decodeFirestoreDocument,
  encodeFirestoreFields,
  loadFirebaseProjectRuntimeConfig,
  redactHomePath,
  redactSecretFromText,
  verifyBackupManifestIntegrity,
  writePrivateFile,
  generateSafeTemporaryPassword,
  type FirebaseProjectRuntimeConfig,
} from './operacionRecuperacionZeroIam.js';
import { computeNextTokenValidAfterValue } from '../server/securityConfig.js';
import { deriveInitialCredentialsFromPersona } from '../server/adminPasswordResetService.js';
import {
  buildCanonicalTechnicalEmail,
  normalizeAccountUsername,
  resolveHistoricalAccountUsername,
} from '../src/utils/authIdentifierHelper.js';

/**
 * RESTAURACIÓN DE CREDENCIALES INICIALES (apellido + rol1/rol2) — TODAS las cuentas Rol 1 / Rol 2 y administradores
 *
 * PROPÓSITO (ORDEN DEL PROPIETARIO 2026-12-01):
 * Recuperar el acceso original: CADA usuario Rol 1 / Rol 2 (y los administradores) vuelve a poder
 * entrar con el identificador original (apellido normalizado + rol1|rol2) y su contraseña inicial
 * (la misma combinación), independientemente de activaciones, cambios previos o importaciones B1/B2.
 *
 * GARANTÍAS DEL DISEÑO:
 * - Sin Service Account ni claves IAM nuevas. Usa el token OAuth2 del PROPIETARIO
 *   (`GOOGLE_OAUTH_ACCESS_TOKEN` o `gcloud auth print-access-token`), igual que B1.
 * - NUNCA elimina ni recrea usuarios: la importación se hace con `allowOverwrite: true`
 *   sobre el MISMO `localId` (UID conservado) o, si la identidad no existe, creándola con ese localId.
 *   Jamás cambia UID, roles, unidades, personaId, históricos, cuadrantes, servicios ni solicitudes.
 * - `cuentas.username` NO se modifica (el histórico visible se conserva). Solo se alinea el
 *   identificador técnico de autenticación (email canónico en Firebase Auth) cuando es necesario.
 * - Contraseñas generadas por PBKDF2-SHA256 (100 000 rondas, sal aleatoria CSPRNG de 16 bytes):
 *   NO se persisten en ningún fichero del repositorio ni en logs públicos; la contraseña inicial
 *   derivable (apellido+rol) no se escribe en el plan; los temporales CSPRNG de administradores
 *   se entregan una única vez al propietario en un informe privado (modo 600, fuera de Git).
 * - Backup verificado obligatorio antes de aplicar (verifyBackupManifestIntegrity).
 * - Fail-closed: ambigüedad/duplicidad/discrepancia → la cuenta NO se toca y se reporta.
 *   Ambigüedad = dos cuentas activas (Rol 1/Rol 2) que derivan el MISMO identificador inicial.
 * - Identificadores no determinables inequívocamente se listan con motivo; nunca se inventan.
 * - Nada de esto se ejecuta contra producción sin orden expresa del propietario y respaldo previo.
 *
 * FASES ESTRICTAMENTE SEPARADAS:
 *   --fase=diagnostico            (SOLO LECTURA + informe anonimizado en consola + plan privado fuera de Git)
 *   --fase=aplicar-restauracion   (requiere --confirmar-restauracion, --plan-in, --backup-dir y, opcionalmente,
 *                                  --admin-mode=ninguno|identifier|csprng y --incluir-renombradas)
 *
 * El propio script es seguro de commitear: no contiene contraseñas ni datos reales.
 */

const IDENTITY_TOOLKIT_V1 = 'https://identitytoolkit.googleapis.com/v1';
const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';
const NETWORK_TIMEOUT_MS = 30_000;
const PBKDF2_ROUNDS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const PLAN_VERSION = 1;

// ============================================================================
// TIPOS Y PLANIFICACIÓN PURA (sin red) — testeables con datos sintéticos
// ============================================================================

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
}

export type PlanEntryKind =
  | 'RESTORE_READY' // identidad existe; email ya canónico del candidato → sobrescribir contraseña
  | 'RESTORE_CREATE_IDENTITY' // no existe identidad → crearla con localId histórico (UID) y contraseña inicial
  | 'RENAMED_IDENTIFIER' // identidad existe pero con OTRO email (cuenta renombrada) → excluir por defecto
  | 'AMBIGUOUS_CANDIDATE' // dos o más cuentas Rol 1/2 activas derivan el mismo identificador → no tocar
  | 'EMAIL_TAKEN_OTHER_UID' // el email destino está ocupado por OTRO localId → no tocar
  | 'INACTIVE_ACCOUNT' // cuenta desactivada → no tocar
  | 'NO_PERSONA' // sin persona vinculada determinable → no tocar
  | 'NO_DERIVATION' // empleo/persona sin ROL 1/ROL 2 → no tocar
  | 'ADMIN_DECISION'; // administrador: requiere decisión expresa del propietario (--admin-mode)

export interface RestorationPlanEntry {
  kind: PlanEntryKind;
  uid: string;
  rol?: string | null;
  empleo?: string | null;
  personaId?: string | null;
  /** Identificador inicial derivado (apellido+rol). Semi-público; jamás contraseñas. */
  derivedIdentifier?: string;
  /** Email canónico destino en Firebase Auth (`<id>@grupo.local`). */
  targetEmail?: string;
  /** Email actual de la identidad en Firebase Auth (null si no existe). */
  currentAuthEmail?: string | null;
  currentAuthDisabled?: boolean;
  displayName?: string;
  /** Email de la cuenta lógica en Firestore (informativo; no se usa para autenticar). */
  cuentaUsername?: string | null;
  /** tokenValidAfter actual (para monotonía al invalidar sesiones). */
  tokenValidAfter?: unknown;
  /** Motivo/explicación legible para los excluidos. */
  reason?: string;
  /** true si el vínculo auth_links debe crearse (identidad inexistente). */
  linkMustBeCreated?: boolean;
  /** true si el email de Auth cambiará (caso renombrada autorizado) → actualizar technicalEmail del vínculo. */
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
  /** Huella de integridad del plan (SHA-256 de los entries canónicos) verificada al aplicar. */
  planSha256: string;
}

function canonicalizeEntries(entries: RestorationPlanEntry[]): string {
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
  return JSON.stringify(stable);
}

export function computePlanSha256(entries: RestorationPlanEntry[]): string {
  return crypto.createHash('sha256').update(canonicalizeEntries(entries), 'utf8').digest('hex');
}

const rolIsAdmin = (rol: unknown): boolean =>
  String(rol || '').trim().toUpperCase() === 'ADMIN';

/**
 * Construye el plan de restauración a partir de inventario RO (Firestore + Auth).
 * Función PURA: sin red, sin contraseñas. Toda ambigüedad/exclusión queda explícita.
 */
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

  // --- Cuentas Rol 1 / Rol 2 (no ADMIN) · PASO 1: derivación pura (sin mirar Auth) ---
  const derived: RestorationPlanEntry[] = [];
  for (const cuenta of cuentas || []) {
    if (!cuenta || !cuenta.uid) continue;
    const uid = String(cuenta.uid);
    if (rolIsAdmin(cuenta.rol)) continue; // administradores: bucket separado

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
      kind: 'RESTORE_CREATE_IDENTITY', // provisional; se resuelve en el PASO 3
      derivedIdentifier: candidate,
      targetEmail: `${candidate}@grupo.local`,
    });
  }

  // --- PASO 2: ambigüedad (mismo candidato, varios UID activos Rol 1/2) ---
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

  // --- PASO 3: cruce con Firebase Auth (existencia, ocupación y renombrado) ---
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
        reason: 'Identidad renombrada: se autorizó --incluir-renombradas; el email de Auth volverá al candidato original (apellido+rol). El nombre de usuario visible en /cuentas NO se modifica.',
      });
    } else {
      entries.push({ ...merged, kind: 'RENAMED_IDENTIFIER', reason: 'Identidad de Firebase Auth con identificador distinto al candidato original (apellido+rol). Excluida por defecto. Requiere --incluir-renombradas en diagnóstico y aplicación.' });
    }
  }

  // --- Administradores: jamás se restauran sin decisión expresa ---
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
        : 'Administrador: requiere decisión expresa (--admin-mode=ninguno|identifier|csprng). Nunca se restaura por defecto.',
    });
  }

  const summary: RestorationPlanSummary = {
    total: entries.length,
    restoreReady: entries.filter((e) => e.kind === 'RESTORE_READY').length,
    restoreCreate: entries.filter((e) => e.kind === 'RESTORE_CREATE_IDENTITY').length,
    renamed: entries.filter((e) => e.kind === 'RENAMED_IDENTIFIER').length,
    ambiguous: entries.filter((e) => e.kind === 'AMBIGUOUS_CANDIDATE').length,
    emailTakenOtherUid: entries.filter((e) => e.kind === 'EMAIL_TAKEN_OTHER_UID').length,
    inactive: entries.filter((e) => e.kind === 'INACTIVE_ACCOUNT').length,
    noPersona: entries.filter((e) => e.kind === 'NO_PERSONA').length,
    noDerivation: entries.filter((e) => e.kind === 'NO_DERIVATION').length,
    adminDecision: entries.filter((e) => e.kind === 'ADMIN_DECISION').length,
  };

  return { entries, summary };
}

// ============================================================================
// RED (solo lectura en diagnóstico; escritura SELLADA en aplicación)
// ============================================================================

function resolveOwnerAccessToken(): string {
  const fromEnv = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const out = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const token = String(out || '').trim();
    if (token) return token;
  } catch {
    // cae al error explícito de abajo
  }
  throw new Error(
    'Falta el token OAuth2 del propietario. Ejecuta `gcloud auth login` en Cloud Shell o exporta GOOGLE_OAUTH_ACCESS_TOKEN. Nunca se usa Service Account ni claves IAM.'
  );
}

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
    const safeMsg = redactSecretFromText(String(json?.error?.message || resp.statusText || 'error'), [accessToken]);
    throw new Error(`${context} rechazado (HTTP ${resp.status}): ${safeMsg}`);
  }
  return json;
}

async function fetchAllFirestoreCollectionDocs(
  cfg: FirebaseProjectRuntimeConfig,
  collectionName: string,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const docs: Array<{ id: string; data: Record<string, any> }> = [];
  let pageToken = '';
  do {
    const url = new URL(
      `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/${encodeURIComponent(collectionName)}`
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
      for (const rawDoc of json.documents) docs.push(decodeFirestoreDocument(rawDoc));
    }
    pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (pageToken);
  return docs;
}

async function fetchAllFirebaseAuthUsers(
  cfg: FirebaseProjectRuntimeConfig,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<AuthUserLookup[]> {
  const users: AuthUserLookup[] = [];
  let nextPageToken = '';
  do {
    const url = new URL(`${IDENTITY_TOOLKIT_V1}/projects/${encodeURIComponent(cfg.projectId)}/accounts:batchGet`);
    url.searchParams.set('maxResults', '1000');
    if (nextPageToken) url.searchParams.set('nextPageToken', nextPageToken);
    const resp = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'x-goog-user-project': cfg.projectId },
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

export function buildInitialPasswordImportRecord(params: {
  localId: string;
  email: string;
  password: string;
  displayName?: string;
  disabled?: boolean;
}) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const dk = crypto.pbkdf2Sync(params.password, salt, PBKDF2_ROUNDS, HASH_BYTES, 'sha256');
  return {
    allowOverwrite: true as const, // ← corazón de la restauración: UID conservado, contraseña sobrescrita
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

async function identityToolkitBatchCreate(
  cfg: FirebaseProjectRuntimeConfig,
  payload: Record<string, any>,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<{ errors: Array<{ index?: number; message?: string }> }> {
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
    const safeMsg = redactSecretFromText(String(json?.error?.message || resp.statusText || 'error'), [accessToken]);
    throw new Error(`accounts:batchCreate rechazado (HTTP ${resp.status}): ${safeMsg}`);
  }
  return { errors: Array.isArray(json.error) ? json.error : [] };
}

async function patchFirestoreDocument(
  cfg: FirebaseProjectRuntimeConfig,
  docPath: string,
  fieldsObj: Record<string, any>,
  accessToken: string,
  updateMaskFields: string[],
  fetchImpl: typeof fetch,
  options?: { mustNotExist?: boolean }
): Promise<void> {
  const url = new URL(
    `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/${docPath}`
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
    const safeMsg = redactSecretFromText(String(errJson?.error?.message || resp.statusText || 'error'), [accessToken]);
    throw new Error(`Error escribiendo Firestore /${docPath} (HTTP ${resp.status}): ${safeMsg}`);
  }
}

async function getFirestoreDocument(
  cfg: FirebaseProjectRuntimeConfig,
  docPath: string,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<Record<string, any> | null> {
  const url = `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/${docPath}`;
  const resp = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, 'x-goog-user-project': cfg.projectId },
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  if (resp.status === 404) return null;
  const json = await parseStrictJsonResponse(resp, `Firestore /${docPath}`, accessToken);
  return decodeFirestoreDocument(json).data;
}

// ============================================================================
// FASE 1 — DIAGNÓSTICO (SOLO LECTURA) + PLAN PRIVADO FUERA DE GIT
// ============================================================================

export interface RunDiagnosticsOptions {
  planOutDir: string;
  includeRenamed?: boolean;
  backupDir?: string; // opcional: verifica que el respaldo privado existe e íntegro
  fetchImpl?: typeof fetch;
  baseCommit?: string;
}

export interface RunDiagnosticsResult {
  summary: RestorationPlanSummary;
  planFile: string;
  ambiguousUids: number;
}

export async function runFaseDiagnostico(opts: RunDiagnosticsOptions): Promise<RunDiagnosticsResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const planOutDir = path.resolve(opts.planOutDir);
  assertPathOutsideGitRepository(planOutDir);
  const cfg = loadFirebaseProjectRuntimeConfig();
  const accessToken = resolveOwnerAccessToken();

  if (opts.backupDir) {
    const backup = verifyBackupManifestIntegrity(opts.backupDir, { requireCompleteDiagnosticSet: true });
    if (!backup.valid) {
      throw new Error(
        `Respaldo privado requerido no válido (${redactHomePath(opts.backupDir)}):\n- ${backup.errors.join('\n- ')}\nEjecuta primero --fase=diagnostico del orquestador de recuperación (crea el respaldo verificado).`
      );
    }
  }

  const roFetch = createReadOnlyFetch(fetchImpl);
  const [cuentaDocs, personaDocs, authLinks, authUsers] = await Promise.all([
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken, roFetch as unknown as typeof fetch),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken, roFetch as unknown as typeof fetch),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken, roFetch as unknown as typeof fetch),
    fetchAllFirebaseAuthUsers(cfg, accessToken, roFetch as unknown as typeof fetch),
  ]);

  const personas = new Map<string, PersonaLookup>();
  for (const d of personaDocs) {
    personas.set(d.id, { id: d.id, ...d.data } as PersonaLookup);
  }
  const cuentas: CuentaLookup[] = cuentaDocs.map((d) => ({ uid: String(d.data.uid || d.id), ...d.data }));

  const { entries, summary } = buildRestorationPlan({
    cuentas,
    personas,
    authUsers,
    includeRenamed: opts.includeRenamed === true,
  });

  // Conservar tokenValidAfter por cuenta para monotonía al aplicar
  const tokenByUid = new Map(cuentaDocs.map((d) => [String(d.data.uid || d.id), d.data.tokenValidAfter]));
  for (const e of entries) e.tokenValidAfter = tokenByUid.get(e.uid);

  // Vinculación histórica (para decidir creación de auth_links en la aplicación)
  const linksByFirebaseUid = new Set(authLinks.map((d) => String(d.data.firebaseUid || d.id)));
  for (const e of entries) {
    if (e.kind === 'RESTORE_CREATE_IDENTITY') e.linkMustBeCreated = !linksByFirebaseUid.has(e.uid);
  }

  const plan: RestorationPlan = {
    version: PLAN_VERSION,
    generatedAt: new Date().toISOString(),
    baseCommit: opts.baseCommit || 'desconocido',
    includeRenamed: opts.includeRenamed === true,
    entries,
    summary,
    planSha256: computePlanSha256(entries),
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const planFile = path.join(planOutDir, `restauracion_credenciales_iniciales_${stamp}.json`);
  writePrivateFile(planFile, JSON.stringify(plan, null, 2));

  return { summary, planFile, ambiguousUids: summary.ambiguous };
}

// ============================================================================
// FASE 2 — APLICACIÓN SELLADA (--confirmar-restauracion obligatoria)
// ============================================================================

export type AdminRestoreMode = 'ninguno' | 'identifier' | 'csprng';

export interface ApplyRestorationOptions {
  planFile: string;
  backupDir: string;
  confirmRestauracion: boolean;
  adminMode?: AdminRestoreMode;
  includeRenamed?: boolean;
  fetchImpl?: typeof fetch;
  reportDir?: string;
  now?: number; // epoch ms (inyectable en pruebas)
  /** Inyectable SOLO en pruebas sintéticas: por defecto se usa verifyBackupManifestIntegrity real. */
  backupVerifier?: (backupDir: string) => { valid: boolean; errors: string[] };
}

export interface ApplyRestorationResult {
  restored: number;
  created: number;
  rebased: number;
  adminsRestored: number;
  skipped: number;
  failed: Array<{ uid: string; reason: string }>;
  reportFile?: string;
  adminTemporaryPasswords?: Array<{ uid: string; username: string; password: string }>;
}

export async function runFaseAplicarRestauracion(opts: ApplyRestorationOptions): Promise<ApplyRestorationResult> {
  if (opts.confirmRestauracion !== true) {
    throw new Error('Aplicación detenida: falta --confirmar-restauracion. Es una operación sobre cuentas reales; requiere orden expresa del propietario.');
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const planFile = path.resolve(opts.planFile);
  assertPathOutsideGitRepository(planFile);
  const planRaw = fs.readFileSync(planFile, 'utf8');
  const plan = JSON.parse(planRaw) as RestorationPlan;
  if (!plan || plan.version !== PLAN_VERSION || !Array.isArray(plan.entries)) {
    throw new Error('Aplicación detenida: plan ilegible o de versión incompatible.');
  }
  const recomputed = computePlanSha256(plan.entries);
  if (recomputed !== plan.planSha256) {
    throw new Error('Aplicación detenida: el plan fue alterado (huella SHA-256 no coincide). Genera uno nuevo con --fase=diagnostico.');
  }

  const verifyBackup =
    opts.backupVerifier ||
    ((dir: string) => verifyBackupManifestIntegrity(dir, { requireCompleteDiagnosticSet: true }));
  const backup = verifyBackup(opts.backupDir);
  if (!backup.valid) {
    throw new Error(
      `Aplicación detenida: respaldo privado no válido (${redactHomePath(opts.backupDir)}):\n- ${backup.errors.join('\n- ')}`
    );
  }

  const adminMode: AdminRestoreMode = opts.adminMode || 'ninguno';
  const cfg = loadFirebaseProjectRuntimeConfig();
  const accessToken = resolveOwnerAccessToken();
  const nowMs = typeof opts.now === 'number' ? opts.now : Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  const result: ApplyRestorationResult = {
    restored: 0,
    created: 0,
    rebased: 0,
    adminsRestored: 0,
    skipped: 0,
    failed: [],
  };
  const adminTemps: Array<{ uid: string; username: string; password: string }> = [];

  const actionable = plan.entries.filter((e) =>
    e.kind === 'RESTORE_READY' ||
    e.kind === 'RESTORE_CREATE_IDENTITY' ||
    (opts.includeRenamed === true && e.kind === 'RENAMED_IDENTIFIER' && e.rebaseTechnicalEmail === true)
  );

  for (const entry of actionable) {
    const uid = entry.uid;
    try {
      const username = normalizeAccountUsername(resolveHistoricalAccountUsername({ uid, username: entry.cuentaUsername }));
      const password = entry.derivedIdentifier || `${username}`; // contraseña inicial = identificador (mecanismo original)
      const record = buildInitialPasswordImportRecord({
        localId: uid,
        email: entry.targetEmail!,
        password,
        displayName: entry.displayName,
        disabled: entry.currentAuthDisabled,
      });
      const { errors } = await identityToolkitBatchCreate(cfg, record, accessToken, fetchImpl);
      if (errors.length > 0) {
        const msg = errors.map((e) => `${e.message || 'error'}`).join('; ');
        throw new Error(`Firebase rechazó la importación de esta identidad: ${redactSecretFromText(msg, [accessToken])}`);
      }

      // Invalidación de sesiones + cambio obligatorio en el próximo acceso
      await patchFirestoreDocument(
        cfg,
        `cuentas/${encodeURIComponent(uid)}`,
        {
          requiereCambioCredenciales: true,
          tokenValidAfter: computeNextTokenValidAfterValue(entry.tokenValidAfter, nowSec),
        },
        accessToken,
        ['requiereCambioCredenciales', 'tokenValidAfter'],
        fetchImpl
      );

      // Vínculo histórico: crear si faltaba; actualizar technicalEmail solo si el email fue rebasado (renombradas autorizadas)
      if (entry.kind === 'RESTORE_CREATE_IDENTITY' || entry.linkMustBeCreated === true) {
        const existingLink = await getFirestoreDocument(cfg, `auth_links/${encodeURIComponent(uid)}`, accessToken, fetchImpl);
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
            fetchImpl,
            { mustNotExist: true }
          );
        }
      } else if (entry.rebaseTechnicalEmail === true && entry.targetEmail) {
        const existingLink = await getFirestoreDocument(cfg, `auth_links/${encodeURIComponent(uid)}`, accessToken, fetchImpl);
        if (existingLink) {
          await patchFirestoreDocument(
            cfg,
            `auth_links/${encodeURIComponent(uid)}`,
            { technicalEmail: entry.targetEmail },
            accessToken,
            ['technicalEmail'],
            fetchImpl
          );
        }
      }

      if (entry.kind === 'RESTORE_CREATE_IDENTITY') result.created += 1;
      else if (entry.kind === 'RENAMED_IDENTIFIER') result.rebased += 1;
      else result.restored += 1;
    } catch (err: any) {
      result.failed.push({
        uid,
        reason: redactSecretFromText(String(err?.message || 'error desconocido'), [accessToken]),
      });
    }
  }

  // --- Administradores (solo con decisión expresa) ---
  const admins = plan.entries.filter((e) => e.kind === 'ADMIN_DECISION' && e.targetEmail);
  if (adminMode !== 'ninguno') {
    for (const entry of admins) {
      const uid = entry.uid;
      try {
        const username = normalizeAccountUsername(resolveHistoricalAccountUsername({ uid, username: entry.cuentaUsername }));
        const password =
          adminMode === 'identifier'
            ? username
            : generateSafeTemporaryPassword(username || 'admin', String(entry.displayName || 'Administrador'));
        const record = buildInitialPasswordImportRecord({
          localId: uid,
          email: entry.targetEmail!,
          password,
          displayName: entry.displayName,
          disabled: entry.currentAuthDisabled,
        });
        const { errors } = await identityToolkitBatchCreate(cfg, record, accessToken, fetchImpl);
        if (errors.length > 0) {
          throw new Error(`Firebase rechazó la identidad de administrador: ${errors.map((e) => e.message || 'error').join('; ')}`);
        }
        await patchFirestoreDocument(
          cfg,
          `cuentas/${encodeURIComponent(uid)}`,
          {
            requiereCambioCredenciales: true,
            tokenValidAfter: computeNextTokenValidAfterValue(entry.tokenValidAfter, nowSec),
          },
          accessToken,
          ['requiereCambioCredenciales', 'tokenValidAfter'],
          fetchImpl
        );
        if (adminMode === 'csprng') {
          adminTemps.push({ uid, username, password });
        }
        result.adminsRestored += 1;
      } catch (err: any) {
        result.failed.push({
          uid,
          reason: redactSecretFromText(String(err?.message || 'error desconocido'), [accessToken]),
        });
      }
    }
  } else {
    result.skipped += admins.length;
  }

  // Informe privado ÚNICO (fuera de Git). Las contraseñas CSPRNG solo aquí, una vez.
  const reportDir = opts.reportDir ? path.resolve(opts.reportDir) : path.dirname(planFile);
  assertPathOutsideGitRepository(reportDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportFile = path.join(reportDir, `restauracion_informe_${stamp}.json`);
  const reportPayload = {
    generatedAt: new Date().toISOString(),
    restored: result.restored,
    created: result.created,
    rebased: result.rebased,
    adminsRestored: result.adminsRestored,
    skipped: result.skipped,
    failed: result.failed,
    adminTemporaryPasswords: adminTemps.length ? adminTemps : undefined,
  };
  writePrivateFile(reportFile, JSON.stringify(reportPayload, null, 2));
  result.reportFile = reportFile;
  if (adminTemps.length) result.adminTemporaryPasswords = adminTemps;

  return result;
}

// ============================================================================
// CLI
// ============================================================================

interface CliArgs {
  fase?: string;
  planOutDir?: string;
  planIn?: string;
  backupDir?: string;
  adminMode?: AdminRestoreMode;
  includeRenamed?: boolean;
  confirmRestauracion?: boolean;
  reportDir?: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (const raw of argv) {
    if (raw.startsWith('--fase=')) args.fase = raw.slice('--fase='.length);
    else if (raw.startsWith('--plan-out=')) args.planOutDir = raw.slice('--plan-out='.length);
    else if (raw.startsWith('--plan-in=')) args.planIn = raw.slice('--plan-in='.length);
    else if (raw.startsWith('--backup-dir=')) args.backupDir = raw.slice('--backup-dir='.length);
    else if (raw.startsWith('--admin-mode=')) args.adminMode = raw.slice('--admin-mode='.length) as AdminRestoreMode;
    else if (raw === '--incluir-renombradas') args.includeRenamed = true;
    else if (raw === '--confirmar-restauracion') args.confirmRestauracion = true;
    else if (raw.startsWith('--report-dir=')) args.reportDir = raw.slice('--report-dir='.length);
  }
  return args;
}

function formatSummary(summary: RestorationPlanSummary): string {
  return [
    `  Cuentas Rol 1/Rol 2 restaurables (identidad existente, email ya canónico): ${summary.restoreReady}`,
    `  Cuentas Rol 1/Rol 2 sin identidad en Firebase Auth (se crearía con UID histórico): ${summary.restoreCreate}`,
    `  Cuentas renombradas (identificador ≠ apellido+rol) [excluidas por defecto]: ${summary.renamed}`,
    `  Cuentas AMBIGUAS (mismo identificador derivado) [NO se tocan]:           ${summary.ambiguous}`,
    `  Cuentas cuyo email destino está ocupado por OTRA identidad [NO se tocan]: ${summary.emailTakenOtherUid}`,
    `  Cuentas inactivas [no se tocan]:                                          ${summary.inactive}`,
    `  Cuentas sin persona vinculada [no se tocan]:                              ${summary.noPersona}`,
    `  Cuentas con empleo no ROL 1/ROL 2 [no se tocan]:                          ${summary.noDerivation}`,
    `  Administradores (requiere decisión --admin-mode):                         ${summary.adminDecision}`,
    `  Total de cuentas evaluadas:                                               ${summary.total}`,
  ].join('\n');
}

async function main(): Promise<void> {
  const started = performance.now();
  const args = parseCliArgs(process.argv.slice(2));
  const baseCommit = (() => {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      return 'desconocido';
    }
  })();

  if (args.fase === 'diagnostico') {
    if (!args.planOutDir) {
      throw new Error('Falta --plan-out=<directorio_privado_fuera_de_git>. El plan detallado nunca se escribe en el repositorio.');
    }
    const { summary, planFile } = await runFaseDiagnostico({
      planOutDir: args.planOutDir,
      includeRenamed: args.includeRenamed,
      backupDir: args.backupDir,
      baseCommit,
    });
    console.log('\n=== DIAGNÓSTICO DE RESTAURACIÓN (SOLO LECTURA) — RESUMEN ANONIMIZADO ===');
    console.log(formatSummary(summary));
    console.log(`\nPlan detallado (privado, modo 600, FUERA de Git): ${redactHomePath(planFile)}`);
    console.log('Ninguna cuenta ha sido modificada. Revisa el plan y entrega autorización expresa para aplicar.');
    return;
  }

  if (args.fase === 'aplicar-restauracion') {
    if (!args.planIn || !args.backupDir) {
      throw new Error('Faltan --plan-in=<fichero_plan> y --backup-dir=<directorio_de_respaldo_privado>.');
    }
    const result = await runFaseAplicarRestauracion({
      planFile: args.planIn,
      backupDir: args.backupDir,
      confirmRestauracion: args.confirmRestauracion === true,
      adminMode: args.adminMode,
      includeRenamed: args.includeRenamed,
      reportDir: args.reportDir,
    });
    console.log('\n=== APLICACIÓN DE RESTAURACIÓN — RESUMEN ANONIMIZADO ===');
    console.log(`  Restauradas (identidad existente):            ${result.restored}`);
    console.log(`  Creadas (identidad histórica ausente):        ${result.created}`);
    console.log(`  Renombradas revertidas al identificador original: ${result.rebased}`);
    console.log(`  Administradores restaurados:                  ${result.adminsRestored}`);
    console.log(`  Administradores omitidos (--admin-mode=ninguno): ${result.skipped}`);
    console.log(`  Fallidas (no modificadas o error individual): ${result.failed.length}`);
    if (result.failed.length) {
      console.log('  Detalle de fallidas (UID y motivo, SIN contraseñas):');
      for (const f of result.failed) console.log(`    - ${f.uid}: ${f.reason}`);
    }
    console.log(`\nInforme privado (modo 600, FUERA de Git): ${result.reportFile ? redactHomePath(result.reportFile) : '(no escrito)'}`);
    if (result.adminTemporaryPasswords?.length) {
      console.log(`Contraseñas temporales CSPRNG de administradores: entregadas UNA SOLA VEZ en el informe privado anterior. Entrégalas por canal privado y pide cambio en el primer acceso.`);
    }
    console.log('Todas las cuentas restauradas quedan con requiereCambioCredenciales=true y sesiones previas invalidadas.');
    return;
  }

  console.log(
    [
      'Restauración de credenciales iniciales (apellido + rol1/rol2) — U.G. y U.S.',
      '',
      'Fases (ejecutar en Cloud Shell o terminal local con gcloud autenticado):',
      '  1) node scripts/restaurarCredencialesIniciales.ts --fase=diagnostico --plan-out=<dir_privado_fuera_de_git> [--backup-dir=<respaldo>] [--incluir-renombradas]',
      '  2) Revisar el resumen anonimizado y el plan privado.',
      '  3) node scripts/restaurarCredencialesIniciales.ts --fase=aplicar-restauracion --plan-in=<plan.json> --backup-dir=<respaldo> --confirmar-restauracion [--admin-mode=ninguno|identifier|csprng] [--incluir-renombradas]',
      '',
      'REQUISITOS: token OAuth2 del propietario (gcloud auth login o GOOGLE_OAUTH_ACCESS_TOKEN).',
      'Prohibido: ejecutar la fase de aplicación sin orden expresa; tocar cuadrantes/servicios/permutas (no se tocan).',
    ].join('\n')
  );
}

const invokedAsScript = process.argv[1] && process.argv[1].endsWith('restaurarCredencialesIniciales.ts');
if (invokedAsScript) {
  main().catch((err) => {
    console.error(`Operación detenida: ${redactSecretFromText(String(err?.message || err), [process.env.GOOGLE_OAUTH_ACCESS_TOKEN || ''])}`);
    process.exit(1);
  });
}
