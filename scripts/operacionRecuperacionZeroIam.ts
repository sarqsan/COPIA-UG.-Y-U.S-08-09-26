import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  buildIsolatedB1ProbeFixture,
  buildSafeB1MigrationPlan,
  classifyFirebaseAuthUserProvider,
  diagnoseAccountRecoveryReadOnly,
  formatAnonymizedDiagnosticReport,
  type AuthLinkRecord,
  type B1ImportBatch,
  type ExistingFirebaseAuthUserSummary,
  type HistoricalAccountInput,
  type PersonaSummaryInput,
} from './prepararImportacionAuthB1.js';
import {
  buildCanonicalTechnicalEmailForAccount,
  normalizeAccountUsername,
  resolveHistoricalAccountUsername,
} from '../src/utils/authIdentifierHelper.js';
import { validateStrongPassword } from '../src/utils/passwordPolicy.js';
import { computeNextTokenValidAfterValue } from '../server/securityConfig.js';

/**
 * Orquestador controlado Zero-IAM para recuperación integral de acceso (U.G. / U.S.)
 * sin claves Service Account, sin inspección manual cuenta por cuenta en Firebase Console
 * y sin exposición de contraseñas, hashes, sales ni datos personales por stdout.
 *
 * Pensado para ejecutarse en Google Cloud Shell (https://shell.cloud.google.com/?project=startup-sanctuary-sln7n)
 * o en terminal local con `gcloud auth login`, aprovechando el token OAuth2 efímero del propietario.
 *
 * FASES ESTRICTAMENTE SEPARADAS Y FAIL-CLOSED:
 *  1. --fase=diagnostico       (100 % SOLO LECTURA + copia verificable SHA-256 + informe anonimizado)
 *  2. --fase=validar-sonda     (prueba aislada sintética en Firebase Auth + borrado propio inmediato)
 *  3. --fase=ejecutar-b1       (importación B1 conservando contraseñas, allowOverwrite=false, requiere --confirmar-b1)
 *  4. --fase=activar-b2        (activación individual solo del remanente sin hash, requiere --confirmar-b2)
 *  5. --fase=crear-arquero     (alta independiente ADMIN Arquero, bloqueada si quedan cuentas activas pendientes)
 *  6. --fase=verificar-prod    (comprobación real de acceso y aislamiento de permisos contra producción)
 */

export interface FirebaseProjectRuntimeConfig {
  projectId: string;
  firestoreDatabaseId: string;
  apiKey: string;
}

export interface BackupFileManifestEntry {
  fileName: string;
  collectionOrSource: string;
  recordCount: number;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  schemaVersion: 1;
  createdAtIso: string;
  projectId: string;
  firestoreDatabaseId: string;
  files: BackupFileManifestEntry[];
}

const IDENTITY_TOOLKIT_V1 = 'https://identitytoolkit.googleapis.com/v1';
const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';

export function loadFirebaseProjectRuntimeConfig(repoRoot = process.cwd()): FirebaseProjectRuntimeConfig {
  const cfgPath = path.resolve(repoRoot, 'firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const projectId = String(raw.projectId || '').trim();
  const firestoreDatabaseId = String(raw.firestoreDatabaseId || '(default)').trim();
  const apiKey = String(raw.apiKey || '').trim();
  if (!projectId || !apiKey) {
    throw new Error('firebase-applet-config.json incompleto: faltan projectId o apiKey.');
  }
  return { projectId, firestoreDatabaseId, apiKey };
}

export function sha256File(filePath: string): { sha256: string; bytes: number } {
  const buf = fs.readFileSync(filePath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.byteLength,
  };
}

export function writePrivateFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // En entornos Windows/sin POSIX chmod puede omitirse
  }
}

export function verifyBackupManifestIntegrity(backupDir: string): {
  valid: boolean;
  manifest?: BackupManifest;
  errors: string[];
} {
  const errors: string[] = [];
  const manifestPath = path.join(path.resolve(backupDir), 'BACKUP_MANIFEST_SHA256.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      valid: false,
      errors: ['No existe BACKUP_MANIFEST_SHA256.json. Ejecuta primero --fase=diagnostico para generar la copia previa verificable.'],
    };
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest;
  } catch (err: any) {
    return { valid: false, errors: [`Manifiesto de respaldo ilegible: ${err?.message || 'JSON inválido'}`] };
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    return { valid: false, errors: ['El manifiesto de respaldo no contiene archivos verificables.'] };
  }
  for (const entry of manifest.files) {
    const fullPath = path.join(path.resolve(backupDir), entry.fileName);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Falta archivo de respaldo obligatorio: ${entry.fileName}`);
      continue;
    }
    const actual = sha256File(fullPath);
    if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes) {
      errors.push(`Integridad SHA-256 rota en ${entry.fileName}.`);
    }
  }
  return { valid: errors.length === 0, manifest, errors };
}

// ============================================================================
// CODEC FIRESTORE REST API v1 (sin SDK IAM ni dependencias adicionales)
// ============================================================================

export function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return String(val.stringValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('arrayValue' in val) {
    const arr = Array.isArray(val.arrayValue?.values) ? val.arrayValue.values : [];
    return arr.map((item: any) => decodeFirestoreValue(item));
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields || {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

export function decodeFirestoreDocument(docObj: any): { id: string; data: Record<string, any> } {
  const fullName = String(docObj?.name || '');
  const id = fullName.includes('/') ? fullName.slice(fullName.lastIndexOf('/') + 1) : '';
  const fields = docObj?.fields || {};
  const data: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields)) {
    data[k] = decodeFirestoreValue(v);
  }
  return { id, data };
}

export function encodeFirestoreValue(value: any): Record<string, any> {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return { integerValue: String(value) };
    return { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => encodeFirestoreValue(item)) } };
  }
  if (typeof value === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function encodeFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = encodeFirestoreValue(v);
  }
  return fields;
}

export function buildBatchCreatePayload(batch: B1ImportBatch): Record<string, any> {
  const base: Record<string, any> = {
    allowOverwrite: false,
    users: batch.users.map((u) => ({
      localId: u.localId,
      email: u.email,
      emailVerified: u.emailVerified,
      passwordHash: u.passwordHash,
      salt: u.salt,
      ...(u.displayName ? { displayName: u.displayName } : {}),
      disabled: u.disabled,
    })),
  };

  if (batch.hashKind === 'SHA256_V1') {
    return {
      ...base,
      hashAlgorithm: 'SHA256',
      rounds: 1,
      passwordHashOrder: 'SALT_AND_PASSWORD',
    };
  }
  if (batch.hashKind === 'PBKDF2_SHA256') {
    const roundsMatch = batch.batchKey.match(/pbkdf2_sha256_(\d+)/);
    return {
      ...base,
      hashAlgorithm: 'PBKDF2_SHA256',
      rounds: roundsMatch ? Number.parseInt(roundsMatch[1], 10) : 100000,
    };
  }
  // STANDARD_SCRYPT
  const scryptMatch = batch.batchKey.match(/standard_scrypt_(\d+)_(\d+)_(\d+)_(\d+)/);
  return {
    ...base,
    hashAlgorithm: 'STANDARD_SCRYPT',
    cpuMemCost: scryptMatch ? Number.parseInt(scryptMatch[1], 10) : 16384,
    blockSize: scryptMatch ? Number.parseInt(scryptMatch[2], 10) : 8,
    parallelization: scryptMatch ? Number.parseInt(scryptMatch[3], 10) : 1,
    dkLen: scryptMatch ? Number.parseInt(scryptMatch[4], 10) : 64,
  };
}

export function generateSafeTemporaryPassword(username: string, nombre: string, length = 16): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*()-_=+';
  const all = upper + lower + digits + symbols;

  for (let attempt = 0; attempt < 25; attempt++) {
    const chars = [
      upper[crypto.randomInt(upper.length)],
      lower[crypto.randomInt(lower.length)],
      digits[crypto.randomInt(digits.length)],
      symbols[crypto.randomInt(symbols.length)],
    ];
    while (chars.length < Math.max(16, length)) {
      chars.push(all[crypto.randomInt(all.length)]);
    }
    // Fisher-Yates con CSPRNG
    for (let i = chars.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    const candidate = chars.join('');
    const check = validateStrongPassword(candidate, { username, nombre });
    if (check.valid) return candidate;
  }
  throw new Error('No se pudo generar una contraseña temporal conforme a la política de complejidad.');
}

export function canProceedToCreateArquero(params: {
  cuentas: HistoricalAccountInput[];
  authLinks: AuthLinkRecord[];
  existingFirebaseUsers: ExistingFirebaseAuthUserSummary[];
}): {
  allowed: boolean;
  pendingExistingActiveAccounts: number;
  collisionDetected: boolean;
  reason?: string;
} {
  const summary = diagnoseAccountRecoveryReadOnly({
    cuentas: params.cuentas,
    authLinks: params.authLinks,
    existingFirebaseUsers: params.existingFirebaseUsers,
  });

  const pendingExistingActiveAccounts =
    summary.recoveryStateActiveAccounts.recoverableB1PreservingPassword +
    summary.recoveryStateActiveAccounts.requiresB2IndividualReset +
    summary.recoveryStateActiveAccounts.existingLocalIdWithoutPassword +
    summary.recoveryStateActiveAccounts.blockedCollisions;

  const collisionInCuentas = (params.cuentas || []).some((c) => {
    const u = resolveHistoricalAccountUsername(c);
    const email = buildCanonicalTechnicalEmailForAccount(c);
    return u === 'arquero' || email === 'arquero@grupo.local';
  });
  const collisionInAuth = (params.existingFirebaseUsers || []).some((u) => {
    const em = String(u.email || '').trim().toLowerCase();
    return em === 'arquero@grupo.local';
  });

  if (collisionInCuentas || collisionInAuth) {
    return {
      allowed: false,
      pendingExistingActiveAccounts,
      collisionDetected: true,
      reason: 'Colisión detectada: ya existe un identificador "arquero" en Firestore o en Firebase Authentication. No se ha modificado ninguna cuenta.',
    };
  }

  if (pendingExistingActiveAccounts > 0) {
    return {
      allowed: false,
      pendingExistingActiveAccounts,
      collisionDetected: false,
      reason: `Creación de Arquero bloqueada por orden de prioridad: aún quedan ${pendingExistingActiveAccounts} cuenta(s) activa(s) existente(s) pendiente(s) de recuperación.`,
    };
  }

  return {
    allowed: true,
    pendingExistingActiveAccounts: 0,
    collisionDetected: false,
  };
}

// ============================================================================
// CAPA DE RED CON OAUTH2 EFÍMERO DEL PROPIETARIO (ZERO-IAM / CLOUD SHELL)
// ============================================================================

function getOwnerOAuthAccessToken(): string {
  const fromEnv = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const out = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!out) {
      throw new Error('gcloud auth print-access-token devolvió una cadena vacía.');
    }
    return out;
  } catch (err: any) {
    throw new Error(
      'No se pudo obtener token OAuth2 del propietario mediante `gcloud auth print-access-token`. ' +
        'Ejecuta este comando en Google Cloud Shell (https://shell.cloud.google.com/?project=startup-sanctuary-sln7n) ' +
        'o tras ejecutar `gcloud auth login` localmente. ' +
        `Detalle: ${err?.message || 'gcloud no disponible'}`
    );
  }
}

async function fetchAllFirebaseAuthUsers(
  cfg: FirebaseProjectRuntimeConfig,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<ExistingFirebaseAuthUserSummary[]> {
  const users: ExistingFirebaseAuthUserSummary[] = [];
  let nextPageToken = '';

  do {
    const url = new URL(`${IDENTITY_TOOLKIT_V1}/projects/${encodeURIComponent(cfg.projectId)}/accounts:batchGet`);
    url.searchParams.set('maxResults', '1000');
    if (nextPageToken) url.searchParams.set('nextPageToken', nextPageToken);

    const resp = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'x-goog-user-project': cfg.projectId,
      },
    });
    const json: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(
        `Error consultando Firebase Authentication (accounts:batchGet HTTP ${resp.status}): ${json?.error?.message || resp.statusText}`
      );
    }
    if (Array.isArray(json.users)) {
      users.push(...json.users);
    }
    nextPageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (nextPageToken);

  return users;
}

async function fetchAllFirestoreCollectionDocs(
  cfg: FirebaseProjectRuntimeConfig,
  collectionName: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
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
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'x-goog-user-project': cfg.projectId,
      },
    });
    const json: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(
        `Error leyendo colección Firestore /${collectionName} (HTTP ${resp.status}): ${json?.error?.message || resp.statusText}`
      );
    }
    if (Array.isArray(json.documents)) {
      for (const rawDoc of json.documents) {
        docs.push(decodeFirestoreDocument(rawDoc));
      }
    }
    pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (pageToken);

  return docs;
}

async function patchFirestoreDocument(
  cfg: FirebaseProjectRuntimeConfig,
  docPath: string,
  fieldsObj: Record<string, any>,
  accessToken: string,
  options?: { updateMaskFields?: string[]; mustNotExist?: boolean; fetchImpl?: typeof fetch }
): Promise<void> {
  const fetchImpl = options?.fetchImpl || fetch;
  const url = new URL(
    `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/${docPath}`
  );
  if (options?.updateMaskFields && options.updateMaskFields.length > 0) {
    for (const f of options.updateMaskFields) {
      url.searchParams.append('updateMask.fieldPaths', f);
    }
  }
  if (options?.mustNotExist) {
    url.searchParams.set('currentDocument.exists', 'false');
  }

  const resp = await fetchImpl(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-user-project': cfg.projectId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields: encodeFirestoreFields(fieldsObj) }),
  });

  if (!resp.ok) {
    const errJson: any = await resp.json().catch(() => ({}));
    throw new Error(
      `Error escribiendo Firestore /${docPath} (HTTP ${resp.status}): ${errJson?.error?.message || resp.statusText}`
    );
  }
}

async function identityToolkitSignInWithPassword(
  apiKey: string,
  email: string,
  password: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ idToken: string; localId: string; email: string }> {
  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_V1}/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const json: any = await resp.json().catch(() => ({}));
  if (!resp.ok || !json?.idToken) {
    throw new Error(`signInWithPassword rechazado (${json?.error?.message || resp.status})`);
  }
  return {
    idToken: String(json.idToken),
    localId: String(json.localId || ''),
    email: String(json.email || email),
  };
}

async function identityToolkitSignUpWithPassword(
  apiKey: string,
  email: string,
  password: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ idToken: string; localId: string; email: string }> {
  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_V1}/accounts:signUp?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const json: any = await resp.json().catch(() => ({}));
  if (!resp.ok || !json?.localId) {
    const code = String(json?.error?.message || `HTTP_${resp.status}`);
    const err = new Error(`signUp rechazado (${code})`);
    (err as any).code = code;
    throw err;
  }
  return {
    idToken: String(json.idToken || ''),
    localId: String(json.localId),
    email: String(json.email || email),
  };
}

async function identityToolkitSelfDeleteByIdToken(
  apiKey: string,
  idToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_V1}/accounts:delete?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!resp.ok) {
    const json: any = await resp.json().catch(() => ({}));
    throw new Error(`accounts:delete falló (${json?.error?.message || resp.status})`);
  }
}

async function identityToolkitBatchCreate(
  cfg: FirebaseProjectRuntimeConfig,
  payload: Record<string, any>,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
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
    }
  );
  const json: any = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      `accounts:batchCreate rechazado (HTTP ${resp.status}): ${json?.error?.message || resp.statusText}`
    );
  }
  return { errors: Array.isArray(json.error) ? json.error : [] };
}

function normalizeCuentasDocs(docs: Array<{ id: string; data: Record<string, any> }>): HistoricalAccountInput[] {
  return docs.map(({ id, data }) => ({
    ...data,
    id: String(data.id || id),
    uid: String(data.uid || id),
  })) as HistoricalAccountInput[];
}

function normalizeAuthLinkDocs(docs: Array<{ id: string; data: Record<string, any> }>): AuthLinkRecord[] {
  return docs.map(({ id, data }) => ({
    firebaseUid: typeof data.firebaseUid === 'string' && data.firebaseUid.trim() ? data.firebaseUid : id,
    cuentaUid: data.cuentaUid,
    personaId: typeof data.personaId === 'string' ? data.personaId : null,
    authMethod: typeof data.authMethod === 'string' ? data.authMethod : undefined,
    activo: typeof data.activo === 'boolean' ? data.activo : undefined,
    technicalEmail: typeof data.technicalEmail === 'string' ? data.technicalEmail : undefined,
  }));
}

function normalizePersonaDocs(docs: Array<{ id: string; data: Record<string, any> }>): PersonaSummaryInput[] {
  return docs.map(({ id, data }) => ({
    id: String(data.id || id),
    empleo: typeof data.empleo === 'string' ? data.empleo : null,
    grupo: typeof data.grupo === 'string' ? data.grupo : null,
    tipoServicio: typeof data.tipoServicio === 'string' ? data.tipoServicio : null,
    activo: typeof data.activo === 'boolean' ? data.activo : true,
  }));
}

// ============================================================================
// EJECUCIÓN DE FASES CLI
// ============================================================================

async function runFaseDiagnostico(cfg: FirebaseProjectRuntimeConfig): Promise<void> {
  const accessToken = getOwnerOAuthAccessToken();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.resolve(process.cwd(), 'recuperacion_backups', stamp);
  fs.mkdirSync(backupDir, { recursive: true });

  const [fbUsers, rawCuentas, rawAuthLinks, rawPersonas, rawAceptaciones] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'aceptaciones_proteccion_datos', accessToken),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const personas = normalizePersonaDocs(rawPersonas);

  const backupFiles: Array<{ fileName: string; source: string; count: number; content: unknown }> = [
    {
      fileName: 'firebase_auth_export_previo.json',
      source: 'firebase_auth',
      count: fbUsers.length,
      content: { users: fbUsers },
    },
    {
      fileName: 'firestore_cuentas_previo.json',
      source: 'firestore:/cuentas',
      count: cuentas.length,
      content: { cuentas },
    },
    {
      fileName: 'firestore_auth_links_previo.json',
      source: 'firestore:/auth_links',
      count: authLinks.length,
      content: { authLinks },
    },
    {
      fileName: 'firestore_personas_previo.json',
      source: 'firestore:/personas',
      count: personas.length,
      content: { personas: rawPersonas.map((d) => ({ id: d.id, ...d.data })) },
    },
    {
      fileName: 'firestore_aceptaciones_pd_previo.json',
      source: 'firestore:/aceptaciones_proteccion_datos',
      count: rawAceptaciones.length,
      content: { aceptaciones: rawAceptaciones.map((d) => ({ id: d.id, ...d.data })) },
    },
  ];

  const manifestEntries: BackupFileManifestEntry[] = [];
  for (const item of backupFiles) {
    const dest = path.join(backupDir, item.fileName);
    writePrivateFile(dest, JSON.stringify(item.content, null, 2));
    const stats = sha256File(dest);
    manifestEntries.push({
      fileName: item.fileName,
      collectionOrSource: item.source,
      recordCount: item.count,
      bytes: stats.bytes,
      sha256: stats.sha256,
    });
  }

  const manifest: BackupManifest = {
    schemaVersion: 1,
    createdAtIso: new Date().toISOString(),
    projectId: cfg.projectId,
    firestoreDatabaseId: cfg.firestoreDatabaseId,
    files: manifestEntries,
  };
  writePrivateFile(path.join(backupDir, 'BACKUP_MANIFEST_SHA256.json'), JSON.stringify(manifest, null, 2));

  // Simulación B1 local (0 cambios en producción)
  const simDir = path.join(backupDir, 'simulacion_b1');
  fs.mkdirSync(simDir, { recursive: true });
  const plan = buildSafeB1MigrationPlan({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
    projectId: cfg.projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: true,
  });
  for (const batch of plan.batches) {
    writePrivateFile(path.join(simDir, batch.fileName), JSON.stringify({ users: batch.users }, null, 2));
  }
  const probe = buildIsolatedB1ProbeFixture({ projectId: cfg.projectId });
  writePrivateFile(path.join(simDir, 'probe_b1_isolated.json'), JSON.stringify(probe.firebaseImportPayload, null, 2));

  const summary = diagnoseAccountRecoveryReadOnly({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
    personas,
    projectId: cfg.projectId,
  });

  // Imprimir EXCLUSIVAMENTE el informe anonimizado y hashes de la copia previa (CERO PII, CERO secretos)
  console.log(formatAnonymizedDiagnosticReport(summary));
  console.log('');
  console.log('6. Copia previa verificable creada localmente (modo 600, fuera de Git):');
  console.log(`  - Directorio de respaldo: ${path.relative(process.cwd(), backupDir)}`);
  for (const f of manifestEntries) {
    console.log(`  - ${f.fileName}: ${f.recordCount} registros | ${f.bytes} bytes | SHA-256 ${f.sha256.slice(0, 16)}...`);
  }
  console.log('  - Modificaciones realizadas en Firebase Auth o Firestore: 0 (SOLO LECTURA)');
}

async function runFaseValidarSonda(cfg: FirebaseProjectRuntimeConfig, backupDir: string): Promise<void> {
  const integrity = verifyBackupManifestIntegrity(backupDir);
  if (!integrity.valid) {
    throw new Error(`Validación de copia previa fallida:\n- ${integrity.errors.join('\n- ')}`);
  }

  const accessToken = getOwnerOAuthAccessToken();
  const syntheticPassword = `ProbeB1#${crypto.randomBytes(8).toString('hex')}!`;
  const probe = buildIsolatedB1ProbeFixture({
    projectId: cfg.projectId,
    syntheticPassword,
  });
  if (!probe.equivalenceVerified) {
    throw new Error('La equivalencia criptográfica local de la sonda B1 falló.');
  }

  // Verificar que la sonda no exista ya en Firebase Auth
  const existingUsers = await fetchAllFirebaseAuthUsers(cfg, accessToken);
  if (existingUsers.some((u) => u.localId === probe.localId || u.email === probe.email)) {
    throw new Error('La identidad de sonda aislada ya existe en Firebase Auth; limpiar antes de reintentar.');
  }

  const batchResult = await identityToolkitBatchCreate(
    cfg,
    {
      hashAlgorithm: 'SHA256',
      rounds: 1,
      passwordHashOrder: 'SALT_AND_PASSWORD',
      allowOverwrite: false,
      users: probe.firebaseImportPayload.users,
    },
    accessToken
  );

  if (batchResult.errors.length > 0) {
    throw new Error(`La importación de la sonda aislada devolvió errores: ${JSON.stringify(batchResult.errors)}`);
  }

  let probeIdToken = '';
  try {
    const signedIn = await identityToolkitSignInWithPassword(cfg.apiKey, probe.email, syntheticPassword);
    probeIdToken = signedIn.idToken;
    if (signedIn.localId !== probe.localId) {
      throw new Error('El UID devuelto por Firebase Auth no coincide con el localId de la sonda.');
    }
  } finally {
    if (probeIdToken) {
      await identityToolkitSelfDeleteByIdToken(cfg.apiKey, probeIdToken);
    }
  }

  // Confirmar que tras el borrado ya no inicia sesión
  let deletedVerified = false;
  try {
    await identityToolkitSignInWithPassword(cfg.apiKey, probe.email, syntheticPassword);
  } catch {
    deletedVerified = true;
  }
  if (!deletedVerified) {
    throw new Error('La sonda aislada no quedó eliminada tras la prueba.');
  }

  const marker = {
    validatedAtIso: new Date().toISOString(),
    projectId: cfg.projectId,
    hashAlgorithm: 'SHA256',
    rounds: 1,
    passwordHashOrder: 'SALT_AND_PASSWORD',
    realSignInVerified: true,
    cleanupVerified: true,
    realAccountsTouched: 0,
  };
  writePrivateFile(path.join(path.resolve(backupDir), 'PROBE_VALIDATED.json'), JSON.stringify(marker, null, 2));

  console.log('=== VALIDACIÓN DE SONDA SINTÉTICA AISLADA B1: PASS ===');
  console.log('  - Importación SHA256 (rounds=1, SALT_AND_PASSWORD, allowOverwrite=false): OK');
  console.log('  - Inicio de sesión real verificado en Firebase Authentication: OK');
  console.log('  - Eliminación inmediata de la sonda aislada verificada: OK');
  console.log('  - Cuentas reales modificadas: 0');
}

async function runFaseEjecutarB1(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  confirmed: boolean
): Promise<void> {
  if (!confirmed) {
    throw new Error('Ejecución B1 detenida: requiere confirmación explícita --confirmar-b1.');
  }
  const integrity = verifyBackupManifestIntegrity(backupDir);
  if (!integrity.valid) {
    throw new Error(`Copia previa no verificada:\n- ${integrity.errors.join('\n- ')}`);
  }
  const probeMarkerPath = path.join(path.resolve(backupDir), 'PROBE_VALIDATED.json');
  if (!fs.existsSync(probeMarkerPath)) {
    throw new Error('Ejecución B1 bloqueada: debes completar primero --fase=validar-sonda.');
  }

  const accessToken = getOwnerOAuthAccessToken();
  const [fbUsers, rawCuentas, rawAuthLinks] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const plan = buildSafeB1MigrationPlan({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
    projectId: cfg.projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: true,
  });

  let importedUsers = 0;
  let importErrors = 0;
  const importedLocalIds = new Set<string>();

  for (const batch of plan.batches) {
    // Sub-lotes seguros de hasta 100 cuentas
    for (let i = 0; i < batch.users.length; i += 100) {
      const slice = batch.users.slice(i, i + 100);
      const payload = buildBatchCreatePayload({ ...batch, users: slice });
      const res = await identityToolkitBatchCreate(cfg, payload, accessToken);
      const failedIndices = new Set(
        res.errors.map((e) => (typeof e.index === 'number' ? e.index : -1)).filter((n) => n >= 0)
      );
      importErrors += res.errors.length;
      slice.forEach((u, idx) => {
        if (!failedIndices.has(idx)) {
          importedUsers += 1;
          importedLocalIds.add(u.localId);
        }
      });
    }
  }

  // Registrar /auth_links/{firebaseUid} para cada cuenta B1 importada sin sobrescribir vínculos ajenos
  const existingLinkByFbUid = new Map<string, AuthLinkRecord>();
  for (const l of authLinks) {
    if (l.firebaseUid) existingLinkByFbUid.set(l.firebaseUid, l);
  }
  const nowIso = new Date().toISOString();
  let authLinksCreated = 0;
  let authLinksSkippedConflict = 0;

  for (const planned of plan.authLinksToCreate) {
    if (!importedLocalIds.has(planned.firebaseUid)) continue;
    const prev = existingLinkByFbUid.get(planned.firebaseUid);
    if (prev && typeof prev.cuentaUid === 'string' && prev.cuentaUid.trim() && prev.cuentaUid.trim() !== planned.cuentaUid) {
      authLinksSkippedConflict += 1;
      continue;
    }
    await patchFirestoreDocument(
      cfg,
      `auth_links/${encodeURIComponent(planned.firebaseUid)}`,
      {
        firebaseUid: planned.firebaseUid,
        cuentaUid: planned.cuentaUid,
        personaId: planned.personaId,
        authMethod: 'PASSWORD_LOCAL',
        technicalEmail: planned.technicalEmail,
        vinculadoPorAdminUid: 'recuperacion-b1-propietario',
        fechaVinculacion: nowIso,
      },
      accessToken
    );
    authLinksCreated += 1;
  }

  console.log('=== EJECUCIÓN B1 (CONSERVANDO CONTRASEÑAS HABITUALES) COMPLETADA ===');
  console.log(`  - Cuentas importadas en Firebase Auth (allowOverwrite=false): ${importedUsers}`);
  console.log(`  - Errores reportados por lote: ${importErrors}`);
  console.log(`  - Vínculos /auth_links registrados: ${authLinksCreated} (conflictos omitidos: ${authLinksSkippedConflict})`);
  console.log(`  - Cuentas activas remanentes para B2 individual: ${plan.requiresB2Activation.length}`);
  console.log(`  - Colisiones internas bloqueadas para revisión: ${plan.collisions.length}`);
}

async function runFaseActivarB2(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  confirmed: boolean
): Promise<void> {
  if (!confirmed) {
    throw new Error('Activación B2 detenida: requiere confirmación explícita --confirmar-b2.');
  }
  const integrity = verifyBackupManifestIntegrity(backupDir);
  if (!integrity.valid) {
    throw new Error(`Copia previa no verificada:\n- ${integrity.errors.join('\n- ')}`);
  }

  const accessToken = getOwnerOAuthAccessToken();
  const [fbUsers, rawCuentas, rawAuthLinks, rawPersonas] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const personasById = new Map<string, PersonaSummaryInput>();
  for (const p of normalizePersonaDocs(rawPersonas)) {
    personasById.set(p.id, p);
  }

  const plan = buildSafeB1MigrationPlan({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
    projectId: cfg.projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: true,
  });

  // Seguridad: impedir ejecución B2 masiva si todavía existen cuentas recuperables por B1
  const pendingB1Count = plan.batches.reduce((s, b) => s + b.users.length, 0);
  if (pendingB1Count > 0) {
    throw new Error(
      `Activación B2 bloqueada: todavía hay ${pendingB1Count} cuenta(s) recuperable(s) por vía B1 conservando su contraseña habitual. Ejecuta primero --fase=ejecutar-b1.`
    );
  }

  const cuentasByUid = new Map<string, HistoricalAccountInput>();
  for (const c of cuentas) cuentasByUid.set(c.uid, c);

  const deliveryLines: string[] = [
    '=== ENTREGA PRIVADA INDIVIDUAL — CREDENCIALES TEMPORALES B2 (ELIMINAR TRAS ENTREGAR) ===',
    `Generado: ${new Date().toISOString()}`,
    'Instrucción para cada usuario: acceder en https://copia-ug-y-us.vercel.app con su usuario y contraseña temporal; la aplicación exigirá cambio inmediato de contraseña personal (ningún usuario necesita Firebase Console).',
    '',
  ];

  let activatedCount = 0;
  let collisionCount = 0;
  let errorCount = 0;
  const nowIso = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);

  for (const item of plan.requiresB2Activation) {
    const acc = cuentasByUid.get(item.cuentaUid);
    if (!acc || acc.activo === false) continue;

    const cleanUsername = resolveHistoricalAccountUsername(acc);
    const canonicalEmail = buildCanonicalTechnicalEmailForAccount(acc);
    const tempPassword = generateSafeTemporaryPassword(cleanUsername, acc.nombre || cleanUsername, 16);

    try {
      const created = await identityToolkitSignUpWithPassword(cfg.apiKey, canonicalEmail, tempPassword);
      const personaId = typeof acc.personaId === 'string' && acc.personaId.trim() ? acc.personaId.trim() : null;
      const persona = personaId ? personasById.get(personaId) : undefined;

      await patchFirestoreDocument(
        cfg,
        `auth_links/${encodeURIComponent(created.localId)}`,
        {
          firebaseUid: created.localId,
          cuentaUid: acc.uid,
          personaId,
          authMethod: 'PASSWORD_LOCAL',
          technicalEmail: canonicalEmail,
          vinculadoPorAdminUid: 'recuperacion-b2-propietario',
          fechaVinculacion: nowIso,
        },
        accessToken
      );

      const nextValidAfter = computeNextTokenValidAfterValue(acc.tokenValidAfter, nowSec);
      await patchFirestoreDocument(
        cfg,
        `cuentas/${encodeURIComponent(acc.uid)}`,
        {
          email: canonicalEmail,
          requiereCambioCredenciales: true,
          tokenValidAfter: nextValidAfter,
        },
        accessToken,
        { updateMaskFields: ['email', 'requiereCambioCredenciales', 'tokenValidAfter'] }
      );

      activatedCount += 1;
      deliveryLines.push(
        `Perfil: ${acc.rol}${persona?.empleo ? ` (${persona.empleo})` : ''} | Usuario: ${cleanUsername} | Contraseña temporal: ${tempPassword} | Cambio obligatorio en primer acceso: SÍ`
      );
    } catch (err: any) {
      if (String(err?.code || '').includes('EMAIL_EXISTS')) {
        collisionCount += 1;
      } else {
        errorCount += 1;
      }
    }
  }

  let deliveryPath = '(ninguno — 0 cuentas activadas por B2)';
  if (activatedCount > 0) {
    const fullDeliveryPath = path.join(path.resolve(backupDir), 'entrega_privada_b2.txt');
    writePrivateFile(fullDeliveryPath, deliveryLines.join('\n') + '\n');
    deliveryPath = path.relative(process.cwd(), fullDeliveryPath);
  }

  console.log('=== ACTIVACIÓN INDIVIDUAL CONTROLADA B2 COMPLETADA ===');
  console.log(`  - Cuentas activadas individualmente con contraseña temporal: ${activatedCount}`);
  console.log(`  - Colisiones EMAIL_EXISTS respetadas sin sobrescribir: ${collisionCount}`);
  console.log(`  - Errores aislados: ${errorCount}`);
  console.log(`  - Archivo local privado de entrega (modo 600, fuera de Git): ${deliveryPath}`);
  console.log('  - Ninguna contraseña temporal fue guardada en Firestore ni impresa en consola.');
}

async function runFaseCrearArquero(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  confirmed: boolean
): Promise<void> {
  if (!confirmed) {
    throw new Error('Creación de Arquero detenida: requiere confirmación explícita --confirmar-arquero.');
  }
  const integrity = verifyBackupManifestIntegrity(backupDir);
  if (!integrity.valid) {
    throw new Error(`Copia previa no verificada:\n- ${integrity.errors.join('\n- ')}`);
  }

  const accessToken = getOwnerOAuthAccessToken();
  const [fbUsers, rawCuentas, rawAuthLinks] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const gate = canProceedToCreateArquero({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
  });

  if (!gate.allowed) {
    throw new Error(gate.reason || 'Condición previa no satisfecha para crear Arquero.');
  }

  const cleanUsername = normalizeAccountUsername('Arquero');
  const canonicalEmail = `${cleanUsername}@grupo.local`;
  const tempPassword = generateSafeTemporaryPassword(cleanUsername, 'Arquero', 16);
  const nowIso = new Date().toISOString();

  const created = await identityToolkitSignUpWithPassword(cfg.apiKey, canonicalEmail, tempPassword);
  const firebaseUid = created.localId;

  await patchFirestoreDocument(
    cfg,
    `cuentas/${encodeURIComponent(firebaseUid)}`,
    {
      id: firebaseUid,
      uid: firebaseUid,
      personaId: null,
      username: cleanUsername,
      email: canonicalEmail,
      nombre: 'Arquero',
      alias: 'Arquero',
      rol: 'ADMIN',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: true,
      fechaCreacion: nowIso,
      ultimoAcceso: nowIso,
    },
    accessToken,
    { mustNotExist: true }
  );

  await patchFirestoreDocument(
    cfg,
    `auth_links/${encodeURIComponent(firebaseUid)}`,
    {
      firebaseUid,
      cuentaUid: firebaseUid,
      personaId: null,
      authMethod: 'PASSWORD_LOCAL',
      technicalEmail: canonicalEmail,
      vinculadoPorAdminUid: 'propietario-inicial',
      fechaVinculacion: nowIso,
    },
    accessToken,
    { mustNotExist: true }
  );

  const deliveryPath = path.join(path.resolve(backupDir), 'entrega_privada_arquero.txt');
  writePrivateFile(
    deliveryPath,
    [
      '=== CREDENCIAL TEMPORAL PRIVADA — ADMINISTRADOR ARQUERO (ELIMINAR TRAS PRIMER ACCESO) ===',
      `Generado: ${nowIso}`,
      'URL Producción: https://copia-ug-y-us.vercel.app',
      `Usuario: Arquero`,
      `Contraseña temporal: ${tempPassword}`,
      'Acciones obligatorias en primer acceso:',
      '  1. Cambiar la contraseña temporal por una contraseña personal definitiva.',
      '  2. Aceptar el Aviso de Privacidad vigente (2026-11-27-v4).',
      '  3. Eliminar este archivo local inmediatamente después.',
    ].join('\n') + '\n'
  );

  console.log('=== CREACIÓN DE ADMINISTRADOR PRINCIPAL ARQUERO COMPLETADA ===');
  console.log('  - Rol asignado: ADMIN');
  console.log('  - personaId: null');
  console.log('  - Colisión de identificador: ninguna (verificado)');
  console.log('  - Cambio obligatorio de contraseña en primer acceso: SÍ');
  console.log('  - Aceptación obligatoria de Aviso de Privacidad v4: SÍ');
  console.log('  - Cuentas históricas modificadas: 0');
  console.log(`  - Archivo local privado de entrega (modo 600, fuera de Git): ${path.relative(process.cwd(), deliveryPath)}`);
}

async function runFaseVerificarProd(cfg: FirebaseProjectRuntimeConfig, baseUrl: string): Promise<void> {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const healthResp = await fetch(`${cleanUrl}/api/health`);
  const avisoResp = await fetch(`${cleanUrl}/api/proteccion-datos/aviso`);
  const avisoJson: any = await avisoResp.json().catch(() => ({}));

  console.log('=== COMPROBACIÓN TÉCNICA DE PRODUCCIÓN ===');
  console.log(`  - URL verificada: ${cleanUrl}`);
  console.log(`  - GET /api/health: HTTP ${healthResp.status}`);
  console.log(`  - GET /api/proteccion-datos/aviso: HTTP ${avisoResp.status} (version=${avisoJson?.aviso?.version || avisoJson?.version || 'N/D'})`);
  console.log(`  - Proyecto Firebase objetivo: ${cfg.projectId}`);
  console.log('  - Nota: para completar la matriz real de 4 perfiles (Arquero, ADMIN2, Rol 1 y Rol 2),');
  console.log('    iniciar sesión real en navegador sobre producción y comprobar acceso + aislamiento de roles.');
}

function readArg(args: string[], prefix: string): string | null {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === prefix && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${prefix}=`)) return args[i].slice(prefix.length + 1);
  }
  return null;
}

const isDirectCli =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  process.argv[1].endsWith('operacionRecuperacionZeroIam.ts');

if (isDirectCli) {
  (async () => {
    const args = process.argv.slice(2);
    const fase = (readArg(args, '--fase') || '').trim().toLowerCase();
    const backupDir = readArg(args, '--backup-dir') || '';
    const cfg = loadFirebaseProjectRuntimeConfig();

    if (fase === 'diagnostico') {
      await runFaseDiagnostico(cfg);
    } else if (fase === 'validar-sonda') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseValidarSonda(cfg, backupDir);
    } else if (fase === 'ejecutar-b1') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseEjecutarB1(cfg, backupDir, args.includes('--confirmar-b1'));
    } else if (fase === 'activar-b2') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseActivarB2(cfg, backupDir, args.includes('--confirmar-b2'));
    } else if (fase === 'crear-arquero') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseCrearArquero(cfg, backupDir, args.includes('--confirmar-arquero'));
    } else if (fase === 'verificar-prod') {
      const url = readArg(args, '--url') || 'https://copia-ug-y-us.vercel.app';
      await runFaseVerificarProd(cfg, url);
    } else {
      console.log('Uso seguro (Zero-IAM / Google Cloud Shell):');
      console.log('  npx tsx scripts/operacionRecuperacionZeroIam.ts --fase=diagnostico');
      console.log('  npx tsx scripts/operacionRecuperacionZeroIam.ts --fase=validar-sonda --backup-dir=<dir>');
      console.log('  npx tsx scripts/operacionRecuperacionZeroIam.ts --fase=ejecutar-b1 --backup-dir=<dir> --confirmar-b1');
      console.log('  npx tsx scripts/operacionRecuperacionZeroIam.ts --fase=activar-b2 --backup-dir=<dir> --confirmar-b2');
      console.log('  npx tsx scripts/operacionRecuperacionZeroIam.ts --fase=crear-arquero --backup-dir=<dir> --confirmar-arquero');
      console.log('  npx tsx scripts/operacionRecuperacionZeroIam.ts --fase=verificar-prod --url=https://copia-ug-y-us.vercel.app');
    }
  })().catch((err) => {
    console.error(`[ERROR] ${err?.message || err}`);
    process.exit(1);
  });
}
