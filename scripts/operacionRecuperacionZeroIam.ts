import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  buildIsolatedB1Pbkdf2ProbeFixture,
  buildIsolatedB1ProbeFixture,
  buildSafeB1MigrationPlan,
  classifyHistoricalPasswordHash,
  diagnoseAccountRecoveryReadOnly,
  diagnoseB1ProductionCompatibilityRisks,
  formatAnonymizedDiagnosticReport,
  type AccountRecoveryDiagnosticSummary,
  type AuthLinkRecord,
  type B1ImportBatch,
  type B1ProductionCompatibilityRisks,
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
 * sin claves Service Account, sin inspección manual cuenta por cuenta en Firebase Console,
 * sin comandos destructivos y sin exposición de contraseñas, hashes, sales, tokens ni PII.
 *
 * Pensado para ejecutarse en Google Cloud Shell (https://shell.cloud.google.com/?project=startup-sanctuary-sln7n)
 * o en terminal local con `gcloud auth login`, utilizando el token OAuth2 del propietario
 * exclusivamente en memoria.
 *
 * FASES ESTRICTAMENTE SEPARADAS Y FAIL-CLOSED:
 *  1. --fase=diagnostico       (100 % SOLO LECTURA + respaldo privado 700/600 fuera de Git + SHA-256 + informe anonimizado)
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

export interface VerifyBackupOptions {
  enforcePosixPermissions?: boolean;
  requireCompleteDiagnosticSet?: boolean;
  forbiddenSecrets?: string[];
}

export interface VerifyBackupResult {
  valid: boolean;
  manifest?: BackupManifest;
  directoryModeOctal?: string;
  manifestModeOctal?: string;
  fileModesOctal: Record<string, string>;
  errors: string[];
}

export interface RunDiagnosticoOptions {
  workDir?: string;
  backupRoot?: string;
  accessToken?: string;
  fetchImpl?: typeof fetch;
  outputWriter?: (text: string) => void;
}

export interface RunDiagnosticoResult {
  backupDir: string;
  manifestPath: string;
  manifest: BackupManifest;
  summary: AccountRecoveryDiagnosticSummary;
  anonymizedReport: string;
  verifiedIntegrity: VerifyBackupResult;
}

export const REQUIRED_DIAGNOSTIC_BACKUP_FILES = [
  'firebase_auth_export_previo.json',
  'firestore_cuentas_previo.json',
  'firestore_auth_links_previo.json',
  'firestore_personas_previo.json',
  'firestore_aceptaciones_pd_previo.json',
] as const;

const IDENTITY_TOOLKIT_V1 = 'https://identitytoolkit.googleapis.com/v1';
const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';
const NETWORK_TIMEOUT_MS = 30_000;
const FULL_EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function isPosixPlatform(): boolean {
  return process.platform !== 'win32';
}

function formatOctalMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, '0');
}

export function resolveDefaultRepoRoot(): string {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    return path.resolve(path.dirname(thisFile), '..');
  } catch {
    return process.cwd();
  }
}

export function redactHomePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const home = os.homedir();
  if (home && home.length > 1) {
    const cleanHome = path.resolve(home);
    if (resolved === cleanHome) return '~';
    if (resolved.startsWith(`${cleanHome}${path.sep}`)) {
      return `~${resolved.slice(cleanHome.length)}`;
    }
  }
  return resolved;
}

export function redactSecretFromText(text: string, secrets: string[]): string {
  let out = String(text || '');
  for (const rawSecret of secrets) {
    const secret = String(rawSecret || '').trim();
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join('[REDACTADO]');
    if (secret.length >= 20) {
      out = out.split(secret.slice(0, 16)).join('[REDACTADO]');
      out = out.split(secret.slice(-16)).join('[REDACTADO]');
    }
  }
  return out;
}

export function loadFirebaseProjectRuntimeConfig(repoRoot = resolveDefaultRepoRoot()): FirebaseProjectRuntimeConfig {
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

/**
 * Comprueba de forma estricta que la ruta de respaldo NO reside dentro de ningún
 * repositorio Git (.git en la ruta o en cualquier ancestro) para impedir que los
 * respaldos puedan incorporarse a Git, GitHub, Vercel o cualquier remoto.
 */
export function assertPathOutsideGitRepository(targetPath: string): void {
  let current = path.resolve(targetPath);
  while (true) {
    const gitMarker = path.join(current, '.git');
    if (fs.existsSync(gitMarker)) {
      throw new Error(
        'Operación detenida por seguridad: el directorio de respaldo no puede ubicarse dentro de un repositorio Git ' +
          '(protección frente a incorporación accidental en Git, GitHub o Vercel). ' +
          'Usa el directorio privado por defecto fuera del repositorio o indica --work-dir fuera de Git.'
      );
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function assertPosixMode(targetPath: string, expectedMode: number, kind: 'dir' | 'file'): string {
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Operación detenida por seguridad: no se permiten enlaces simbólicos en ${path.basename(targetPath)}.`);
  }
  if (kind === 'dir' && !stat.isDirectory()) {
    throw new Error(`Operación detenida: se esperaba un directorio en ${path.basename(targetPath)}.`);
  }
  if (kind === 'file' && !stat.isFile()) {
    throw new Error(`Operación detenida: se esperaba un archivo regular en ${path.basename(targetPath)}.`);
  }
  const actualOctal = formatOctalMode(stat.mode);
  if (isPosixPlatform() && (stat.mode & 0o777) !== expectedMode) {
    throw new Error(
      `Operación detenida por seguridad: permisos efectivos inválidos en ${path.basename(targetPath)} ` +
        `(esperado ${formatOctalMode(expectedMode)}, detectado ${actualOctal}).`
    );
  }
  return actualOctal;
}

function ensurePrivateParentDirs(parentDir: string): void {
  const resolved = path.resolve(parentDir);
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`El directorio padre no es un directorio válido: ${redactHomePath(resolved)}`);
    }
    return;
  }
  ensurePrivateParentDirs(path.dirname(resolved));
  fs.mkdirSync(resolved, { recursive: false, mode: 0o700 });
  if (isPosixPlatform()) {
    fs.chmodSync(resolved, 0o700);
    assertPosixMode(resolved, 0o700, 'dir');
  }
}

/**
 * Crea un directorio de trabajo exclusivo con permisos 700 fuera de cualquier repositorio Git.
 * Jamás borra ni sobrescribe carpetas ni respaldos anteriores (fail-closed si ya existe).
 */
export function createExclusivePrivateDirectory(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  assertPathOutsideGitRepository(resolved);

  if (fs.existsSync(resolved)) {
    throw new Error(
      `Operación detenida para proteger copias anteriores: el directorio ya existe (${redactHomePath(resolved)}). ` +
        'No se borran ni sobrescriben respaldos previos.'
    );
  }

  ensurePrivateParentDirs(path.dirname(resolved));
  fs.mkdirSync(resolved, { recursive: false, mode: 0o700 });
  if (isPosixPlatform()) {
    fs.chmodSync(resolved, 0o700);
    assertPosixMode(resolved, 0o700, 'dir');
  }
  return resolved;
}

export function buildDefaultExclusiveBackupDir(baseRoot?: string): string {
  const root = path.resolve(baseRoot || path.join(os.homedir(), 'recuperacion_zero_iam_privado'));
  assertPathOutsideGitRepository(root);

  if (!fs.existsSync(root)) {
    ensurePrivateParentDirs(path.dirname(root));
    fs.mkdirSync(root, { recursive: false, mode: 0o700 });
    if (isPosixPlatform()) {
      fs.chmodSync(root, 0o700);
      assertPosixMode(root, 0o700, 'dir');
    }
  } else if (isPosixPlatform()) {
    // Asegurar que la raíz privada dedicada también mantenga permisos 700 sin tocar su contenido
    const st = fs.lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('La raíz de respaldos privados no es un directorio válido.');
    }
    if ((st.mode & 0o777) !== 0o700) {
      fs.chmodSync(root, 0o700);
      assertPosixMode(root, 0o700, 'dir');
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  return createExclusivePrivateDirectory(path.join(root, `op_${stamp}_${suffix}`));
}

export function writePrivateFile(
  filePath: string,
  content: string,
  options?: { exclusive?: boolean; forbiddenSubstrings?: string[] }
): void {
  const resolved = path.resolve(filePath);
  for (const rawSecret of options?.forbiddenSubstrings || []) {
    const secret = String(rawSecret || '').trim();
    if (secret.length >= 6 && content.includes(secret)) {
      throw new Error(
        `Operación detenida por seguridad: se detectó un secreto en memoria (token) al intentar escribir ${path.basename(resolved)}.`
      );
    }
  }

  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) {
    ensurePrivateParentDirs(dir);
  }

  fs.writeFileSync(resolved, content, {
    encoding: 'utf8',
    mode: 0o600,
    flag: options?.exclusive ? 'wx' : 'w',
  });
  if (isPosixPlatform()) {
    fs.chmodSync(resolved, 0o600);
    assertPosixMode(resolved, 0o600, 'file');
  }
}

export function verifyBackupManifestIntegrity(
  backupDir: string,
  options?: VerifyBackupOptions
): VerifyBackupResult {
  const enforcePosix = options?.enforcePosixPermissions !== false;
  const requireComplete = options?.requireCompleteDiagnosticSet === true;
  const forbiddenSecrets = (options?.forbiddenSecrets || [])
    .map((s) => String(s || '').trim())
    .filter((s) => s.length >= 6);

  const errors: string[] = [];
  const fileModesOctal: Record<string, string> = {};
  const resolvedDir = path.resolve(backupDir);

  if (!fs.existsSync(resolvedDir)) {
    return {
      valid: false,
      fileModesOctal,
      errors: ['El directorio de respaldo no existe. Ejecuta primero --fase=diagnostico.'],
    };
  }

  let directoryModeOctal: string | undefined;
  try {
    const dirStat = fs.lstatSync(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      errors.push('El directorio de respaldo es inválido o es un enlace simbólico.');
    } else {
      directoryModeOctal = formatOctalMode(dirStat.mode);
      if (enforcePosix && isPosixPlatform() && (dirStat.mode & 0o777) !== 0o700) {
        errors.push(`Permisos de directorio inválidos: esperado 700, detectado ${directoryModeOctal}.`);
      }
    }
  } catch (err: any) {
    errors.push(`No se pudo inspeccionar el directorio de respaldo: ${err?.message || 'error'}`);
  }

  const manifestPath = path.join(resolvedDir, 'BACKUP_MANIFEST_SHA256.json');
  if (!fs.existsSync(manifestPath)) {
    errors.push(
      'No existe BACKUP_MANIFEST_SHA256.json. Ejecuta primero --fase=diagnostico para generar la copia previa verificable.'
    );
    return { valid: false, directoryModeOctal, fileModesOctal, errors };
  }

  let manifestModeOctal: string | undefined;
  try {
    const manStat = fs.lstatSync(manifestPath);
    if (manStat.isSymbolicLink() || !manStat.isFile()) {
      errors.push('BACKUP_MANIFEST_SHA256.json no es un archivo regular seguro.');
    } else {
      manifestModeOctal = formatOctalMode(manStat.mode);
      fileModesOctal['BACKUP_MANIFEST_SHA256.json'] = manifestModeOctal;
      if (enforcePosix && isPosixPlatform() && (manStat.mode & 0o777) !== 0o600) {
        errors.push(`Permisos del manifiesto inválidos: esperado 600, detectado ${manifestModeOctal}.`);
      }
    }
  } catch (err: any) {
    errors.push(`No se pudo comprobar los permisos del manifiesto: ${err?.message || 'error'}`);
  }

  let manifestRaw = '';
  let manifest: BackupManifest;
  try {
    manifestRaw = fs.readFileSync(manifestPath, 'utf8');
    for (const secret of forbiddenSecrets) {
      if (manifestRaw.includes(secret)) {
        errors.push('El manifiesto contiene un token o secreto prohibido.');
      }
    }
    manifest = JSON.parse(manifestRaw) as BackupManifest;
  } catch (err: any) {
    errors.push(`Manifiesto de respaldo ilegible: ${err?.message || 'JSON inválido'}`);
    return { valid: false, directoryModeOctal, manifestModeOctal, fileModesOctal, errors };
  }

  if (manifest.schemaVersion !== 1 || !manifest.projectId || !manifest.firestoreDatabaseId) {
    errors.push('El manifiesto de respaldo tiene metadatos incompletos o versión no soportada.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push('El manifiesto de respaldo no contiene archivos verificables.');
    return { valid: false, manifest, directoryModeOctal, manifestModeOctal, fileModesOctal, errors };
  }

  const seenNames = new Set<string>();
  for (const entry of manifest.files) {
    if (!entry || typeof entry.fileName !== 'string' || path.basename(entry.fileName) !== entry.fileName) {
      errors.push(`Nombre de archivo inválido en manifiesto: ${String(entry?.fileName || '(vacío)')}`);
      continue;
    }
    seenNames.add(entry.fileName);
    const fullPath = path.join(resolvedDir, entry.fileName);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Falta archivo de respaldo obligatorio: ${entry.fileName}`);
      continue;
    }
    const fStat = fs.lstatSync(fullPath);
    if (fStat.isSymbolicLink() || !fStat.isFile()) {
      errors.push(`Archivo de respaldo inseguro o enlace simbólico: ${entry.fileName}`);
      continue;
    }
    const modeOctal = formatOctalMode(fStat.mode);
    fileModesOctal[entry.fileName] = modeOctal;
    if (enforcePosix && isPosixPlatform() && (fStat.mode & 0o777) !== 0o600) {
      errors.push(`Permisos inválidos en ${entry.fileName}: esperado 600, detectado ${modeOctal}.`);
    }
    const actual = sha256File(fullPath);
    if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes) {
      errors.push(`Integridad SHA-256 rota en ${entry.fileName}.`);
    }
    if (forbiddenSecrets.length > 0) {
      const text = fs.readFileSync(fullPath, 'utf8');
      for (const secret of forbiddenSecrets) {
        if (text.includes(secret)) {
          errors.push(`El archivo ${entry.fileName} contiene un token o secreto prohibido.`);
        }
      }
    }
  }

  if (requireComplete) {
    for (const reqFile of REQUIRED_DIAGNOSTIC_BACKUP_FILES) {
      if (!seenNames.has(reqFile)) {
        errors.push(`El manifiesto no incluye el archivo diagnóstico obligatorio: ${reqFile}`);
      }
    }
  }

  // Auditoría exhaustiva de todos los elementos existentes dentro del directorio de respaldo
  try {
    for (const itemName of fs.readdirSync(resolvedDir)) {
      const fullItem = path.join(resolvedDir, itemName);
      const st = fs.lstatSync(fullItem);
      if (st.isSymbolicLink()) {
        errors.push(`Enlace simbólico prohibido dentro del respaldo: ${itemName}`);
        continue;
      }
      const modeOctal = formatOctalMode(st.mode);
      if (st.isFile()) {
        fileModesOctal[itemName] = modeOctal;
        if (enforcePosix && isPosixPlatform() && (st.mode & 0o777) !== 0o600) {
          errors.push(`Archivo sensible sin modo 600 (${itemName}): detectado ${modeOctal}.`);
        }
      } else if (st.isDirectory()) {
        if (enforcePosix && isPosixPlatform() && (st.mode & 0o777) !== 0o700) {
          errors.push(`Subdirectorio sin modo 700 (${itemName}): detectado ${modeOctal}.`);
        }
      }
    }
  } catch (err: any) {
    errors.push(`No se pudo auditar el contenido del respaldo: ${err?.message || 'error'}`);
  }

  return {
    valid: errors.length === 0,
    manifest,
    directoryModeOctal,
    manifestModeOctal,
    fileModesOctal,
    errors,
  };
}

/**
 * Envoltura estricta de SOLO LECTURA para el diagnóstico:
 * bloquea cualquier método HTTP distinto de GET y cualquier endpoint de escritura.
 */
export function createReadOnlyFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  const forbiddenEndpoints = [
    ':batchCreate',
    ':signUp',
    ':signInWithPassword',
    ':delete',
    ':update',
    ':commit',
    ':batchWrite',
    ':write',
  ];

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (method !== 'GET') {
      throw new Error(
        `Operación detenida por seguridad: el diagnóstico es estrictamente de solo lectura (método bloqueado: ${method}).`
      );
    }
    for (const frag of forbiddenEndpoints) {
      if (urlStr.includes(frag)) {
        throw new Error(
          `Operación detenida por seguridad: endpoint de escritura bloqueado en modo diagnóstico (${frag}).`
        );
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;
}

/**
 * Compuerta fail-closed que verifica que el informe a imprimir por consola NO contiene
 * correos electrónicos, nombres personales, UIDs, contraseñas, hashes, sales,
 * rutas con usuario del sistema ni el token OAuth2.
 */
export function assertAnonymizedDiagnosticOutput(
  outputText: string,
  context: {
    accessToken?: string;
    cuentas: HistoricalAccountInput[];
    firebaseUsers: ExistingFirebaseAuthUserSummary[];
    rawPersonas?: Array<{ id: string; data: Record<string, any> }>;
    projectId: string;
  }
): void {
  const text = String(outputText || '');
  const textLower = text.toLowerCase();

  // 1. Nunca imprimir token OAuth2 ni fragmentos suyos
  const token = String(context.accessToken || '').trim();
  if (token.length >= 6) {
    if (
      text.includes(token) ||
      (token.length >= 20 && (text.includes(token.slice(0, 16)) || text.includes(token.slice(-16))))
    ) {
      throw new Error('Operación detenida por seguridad: intento de impresión del token OAuth2 bloqueado.');
    }
  }

  // 2. Nunca imprimir ninguna dirección de correo completa (local@dominio.tld)
  if (FULL_EMAIL_PATTERN.test(text)) {
    throw new Error('Operación detenida por seguridad: se detectó una dirección de correo en la salida anonimizada.');
  }

  // 3. Nunca imprimir la ruta de $HOME (que en Cloud Shell suele incluir el usuario de Google)
  const home = os.homedir();
  if (home && home.length > 1 && text.includes(path.resolve(home))) {
    throw new Error('Operación detenida por seguridad: se detectó una ruta absoluta con usuario local en la salida.');
  }

  // Esqueleto estático del informe para evitar falsos positivos con palabras de cabecera (ADMIN, GUARDIA, etc.)
  const emptySummary = diagnoseAccountRecoveryReadOnly({
    cuentas: [],
    authLinks: [],
    existingFirebaseUsers: [],
    personas: [],
    projectId: context.projectId,
  });
  const staticVocabularyLower = [
    formatAnonymizedDiagnosticReport(emptySummary),
    'sha256_v1',
    'pbkdf2_sha256',
    'standard_scrypt',
    'algoritmo',
    'simulación solo lectura; sin ejecución',
    'copia previa verificable creada localmente',
    'directorio privado exclusivo',
    'manifiesto protegido',
    'firebase_auth_export_previo.json',
    'firestore_cuentas_previo.json',
    'firestore_auth_links_previo.json',
    'firestore_personas_previo.json',
    'firestore_aceptaciones_pd_previo.json',
    'backup_manifest_sha256.json',
    'verificación de integridad sha-256 y permisos',
    'ubicación verificada fuera de repositorios git/github/vercel',
    'token oauth2 usado exclusivamente en memoria',
    'modificaciones realizadas en firebase auth o firestore',
  ]
    .join('\n')
    .toLowerCase();

  // Retirar únicamente las huellas SHA-256 abreviadas del manifiesto para evitar falsos positivos
  // con apellidos cortos en hexadecimal (p. ej. "Abad") al inspeccionar nombres/apellidos.
  const textWithoutManifestHexLower = textLower.replace(/sha-256 [0-9a-f]{16}\.\.\./g, 'sha-256 [hash]...');

  // 4. Comprobar ausencia estricta de hashes, sales, teléfonos y tokens (sin excepciones)
  const unconditionalForbidden = new Set<string>();
  const identifierForbidden = new Set<string>();
  const nameWordForbidden = new Set<string>();

  for (const c of context.cuentas || []) {
    if (typeof c.passwordHash === 'string' && c.passwordHash.trim().length >= 6) {
      unconditionalForbidden.add(c.passwordHash.trim());
    }
    if (typeof c.passwordSalt === 'string' && c.passwordSalt.trim().length >= 6) {
      unconditionalForbidden.add(c.passwordSalt.trim());
    }
    for (const idVal of [c.uid, c.id, c.email, c.username]) {
      if (typeof idVal === 'string' && idVal.trim().length >= 5) {
        identifierForbidden.add(idVal.trim());
      }
    }
    if (typeof c.nombre === 'string' && c.nombre.trim().length >= 4) {
      nameWordForbidden.add(c.nombre.trim());
    }
  }

  for (const u of context.firebaseUsers || []) {
    if (
      typeof u.passwordHash === 'string' &&
      u.passwordHash.trim().length >= 6 &&
      u.passwordHash.trim().toUpperCase() !== 'REDACTED'
    ) {
      unconditionalForbidden.add(u.passwordHash.trim());
    }
    if (typeof u.salt === 'string' && u.salt.trim().length >= 6) {
      unconditionalForbidden.add(u.salt.trim());
    }
    if (typeof u.phoneNumber === 'string' && u.phoneNumber.trim().length >= 6) {
      unconditionalForbidden.add(u.phoneNumber.trim());
    }
    for (const idVal of [u.localId, u.email]) {
      if (typeof idVal === 'string' && idVal.trim().length >= 5) {
        identifierForbidden.add(idVal.trim());
      }
    }
    if (typeof u.displayName === 'string' && u.displayName.trim().length >= 4) {
      nameWordForbidden.add(u.displayName.trim());
    }
  }

  for (const p of context.rawPersonas || []) {
    for (const idVal of [p.id, p.data?.email, p.data?.dni, p.data?.telefono]) {
      if (typeof idVal === 'string' && idVal.trim().length >= 5) {
        identifierForbidden.add(idVal.trim());
      }
    }
    for (const nameVal of [p.data?.nombre, p.data?.apellidos]) {
      if (typeof nameVal === 'string' && nameVal.trim().length >= 4) {
        nameWordForbidden.add(nameVal.trim());
      }
    }
  }

  for (const secret of unconditionalForbidden) {
    if (text.includes(secret)) {
      throw new Error('Operación detenida por seguridad: se detectó un hash, sal o dato sensible en la salida.');
    }
  }

  for (const item of identifierForbidden) {
    const itemLower = item.toLowerCase();
    if (staticVocabularyLower.includes(itemLower)) continue;
    if (textWithoutManifestHexLower.includes(itemLower)) {
      throw new Error('Operación detenida por seguridad: se detectó un identificador o correo en la salida.');
    }
  }

  for (const nameVal of nameWordForbidden) {
    const nameLower = nameVal.toLowerCase();
    if (staticVocabularyLower.includes(nameLower)) continue;
    const escaped = nameLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundaryRe = new RegExp(`(^|[^a-z0-9áéíóúüñ])${escaped}($|[^a-z0-9áéíóúüñ])`, 'i');
    if (boundaryRe.test(textWithoutManifestHexLower)) {
      throw new Error('Operación detenida por seguridad: se detectó un nombre personal en la salida.');
    }
  }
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
// CAPA DE RED CON OAUTH2 EFÍMERO DEL PROPIETARIO (EXCLUSIVAMENTE EN MEMORIA)
// ============================================================================

function getOwnerOAuthAccessToken(): string {
  const fromEnv = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const out = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }).trim();
    if (!out) {
      throw new Error('gcloud auth print-access-token devolvió una respuesta vacía.');
    }
    return out;
  } catch {
    throw new Error(
      'Operación detenida: no se pudo obtener el token OAuth2 del propietario en memoria mediante `gcloud auth print-access-token`. ' +
        'Ejecuta esta instrucción en Google Cloud Shell (https://shell.cloud.google.com/?project=startup-sanctuary-sln7n) ' +
        'autenticado con la cuenta propietaria del proyecto.'
    );
  }
}

async function parseStrictJsonResponse(resp: Response, sourceLabel: string, accessToken: string): Promise<any> {
  const rawText = await resp.text();
  if (!resp.ok) {
    let apiStatus = '';
    try {
      const parsed = JSON.parse(rawText);
      apiStatus = String(parsed?.error?.status || parsed?.error?.message || '').trim();
    } catch {
      apiStatus = resp.statusText || '';
    }
    const safeDetail = redactSecretFromText(apiStatus, [accessToken]).slice(0, 180);
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(
        `Operación detenida por falta de permisos en ${sourceLabel} (HTTP ${resp.status}${safeDetail ? `: ${safeDetail}` : ''}). No se realizaron cambios.`
      );
    }
    throw new Error(
      `Operación detenida por fallo de lectura en ${sourceLabel} (HTTP ${resp.status}${safeDetail ? `: ${safeDetail}` : ''}). No se realizaron cambios.`
    );
  }

  try {
    const parsed = rawText.trim() ? JSON.parse(rawText) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('estructura JSON inesperada');
    }
    return parsed;
  } catch (err: any) {
    throw new Error(
      `Operación detenida: respuesta JSON ilegible al leer ${sourceLabel} (${err?.message || 'parse error'}).`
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
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    const json = await parseStrictJsonResponse(resp, 'Firebase Authentication (accounts:batchGet)', accessToken);
    if (json.users !== undefined && !Array.isArray(json.users)) {
      throw new Error('Operación detenida: respuesta inválida en Firebase Authentication (campo users no es lista).');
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
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    const json = await parseStrictJsonResponse(resp, `Firestore /${collectionName}`, accessToken);
    if (json.documents !== undefined && !Array.isArray(json.documents)) {
      throw new Error(`Operación detenida: respuesta inválida en Firestore /${collectionName}.`);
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
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const errJson: any = await resp.json().catch(() => ({}));
    const safeMsg = redactSecretFromText(String(errJson?.error?.message || resp.statusText), [accessToken]);
    throw new Error(`Error escribiendo Firestore /${docPath} (HTTP ${resp.status}): ${safeMsg}`);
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
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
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
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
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
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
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
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    }
  );
  const json: any = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const safeMsg = redactSecretFromText(String(json?.error?.message || resp.statusText), [accessToken]);
    throw new Error(`accounts:batchCreate rechazado (HTTP ${resp.status}): ${safeMsg}`);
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

/**
 * Fase 1: Diagnóstico estrictamente de SOLO LECTURA + copia de seguridad privada
 * exclusiva (700/600, fuera de Git, sin sobrescribir copias previas, verificada con SHA-256).
 */
export async function runFaseDiagnostico(
  cfg: FirebaseProjectRuntimeConfig,
  options?: RunDiagnosticoOptions
): Promise<RunDiagnosticoResult> {
  // 1. Pre-validación de ruta destino ANTES de cualquier lectura o escritura (fuera de Git y no destructiva)
  if (options?.workDir) {
    const resolvedWorkDir = path.resolve(options.workDir);
    assertPathOutsideGitRepository(resolvedWorkDir);
    if (fs.existsSync(resolvedWorkDir)) {
      throw new Error(
        `Operación detenida para proteger copias anteriores: el directorio indicado ya existe (${redactHomePath(resolvedWorkDir)}).`
      );
    }
  } else if (options?.backupRoot) {
    assertPathOutsideGitRepository(path.resolve(options.backupRoot));
  } else {
    assertPathOutsideGitRepository(path.join(os.homedir(), 'recuperacion_zero_iam_privado'));
  }

  // 2. Token OAuth2 exclusivamente en memoria + capa de red estrictamente de solo lectura
  const accessToken = String(options?.accessToken || '').trim() || getOwnerOAuthAccessToken();
  const readOnlyFetch = createReadOnlyFetch(options?.fetchImpl || fetch);

  // 3. Lectura íntegra ANTES de crear el directorio de respaldo (si falla permiso o lectura, se detiene sin crear copias parciales)
  const [fbUsers, rawCuentas, rawAuthLinks, rawPersonas, rawAceptaciones] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'aceptaciones_proteccion_datos', accessToken, readOnlyFetch),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const personas = normalizePersonaDocs(rawPersonas);

  // 4. Crear directorio de trabajo exclusivo con permisos 700 (jamás borra ni sobrescribe anteriores)
  const backupDir = options?.workDir
    ? createExclusivePrivateDirectory(options.workDir)
    : buildDefaultExclusiveBackupDir(options?.backupRoot);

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

  // 5. Escribir cada archivo de respaldo de forma exclusiva (wx) con modo 600 y verificar ausencia de token
  const manifestEntries: BackupFileManifestEntry[] = [];
  for (const item of backupFiles) {
    const dest = path.join(backupDir, item.fileName);
    writePrivateFile(dest, JSON.stringify(item.content, null, 2), {
      exclusive: true,
      forbiddenSubstrings: [accessToken],
    });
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
  const manifestPath = path.join(backupDir, 'BACKUP_MANIFEST_SHA256.json');
  writePrivateFile(manifestPath, JSON.stringify(manifest, null, 2), {
    exclusive: true,
    forbiddenSubstrings: [accessToken],
  });

  // 6. Verificación obligatoria post-escritura: integridad SHA-256 + permisos 700/600 + ausencia de token
  const verifiedIntegrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
    forbiddenSecrets: [accessToken],
  });
  if (!verifiedIntegrity.valid) {
    throw new Error(
      `Operación detenida: la verificación de integridad o permisos de la copia privada falló:\n- ${verifiedIntegrity.errors.join('\n- ')}`
    );
  }

  // 7. Calcular informe 100 % anonimizado en memoria y validar ausencia total de PII/secretos antes de imprimir
  const summary = diagnoseAccountRecoveryReadOnly({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
    personas,
    projectId: cfg.projectId,
  });

  const displayDir = redactHomePath(backupDir);
  const reportLines = [
    formatAnonymizedDiagnosticReport(summary),
    '',
    '7. Copia previa verificable creada localmente (fuera de Git):',
    `  - Directorio privado exclusivo (modo ${verifiedIntegrity.directoryModeOctal || '700'}): ${displayDir}`,
    `  - Manifiesto protegido (modo ${verifiedIntegrity.manifestModeOctal || '600'}): BACKUP_MANIFEST_SHA256.json`,
    ...manifestEntries.map(
      (f) =>
        `  - ${f.fileName} (modo ${verifiedIntegrity.fileModesOctal[f.fileName] || '600'}): ${f.recordCount} registros | ${f.bytes} bytes | SHA-256 ${f.sha256.slice(0, 16)}...`
    ),
    '  - Verificación de integridad SHA-256 y permisos (700/600): OK',
    '  - Ubicación verificada fuera de repositorios Git/GitHub/Vercel: OK',
    '  - Token OAuth2 usado exclusivamente en memoria (no impreso ni guardado): OK',
    '  - Modificaciones realizadas en Firebase Auth o Firestore: 0 (SOLO LECTURA)',
  ];
  const fullOutput = reportLines.join('\n');

  assertAnonymizedDiagnosticOutput(fullOutput, {
    accessToken,
    cuentas,
    firebaseUsers: fbUsers,
    rawPersonas,
    projectId: cfg.projectId,
  });

  const writeOut = options?.outputWriter || ((text: string) => console.log(text));
  writeOut(fullOutput);

  return {
    backupDir,
    manifestPath,
    manifest,
    summary,
    anonymizedReport: fullOutput,
    verifiedIntegrity,
  };
}

export interface PreExistingIdentityPreservationReport {
  preExistingCount: number;
  preservedIntactCount: number;
  missingCount: number;
  alteredCount: number;
  allPreservedIntact: boolean;
}

function buildFirebaseAuthIdentityFingerprint(u: ExistingFirebaseAuthUserSummary): string {
  const localId = String(u.localId || '').trim();
  const email = String(u.email || '').trim().toLowerCase();
  const phone = String(u.phoneNumber || '').trim();
  const disabled = Boolean(u.disabled);
  const providers = Array.isArray(u.providerUserInfo)
    ? u.providerUserInfo
        .map((p) => String(p?.providerId || '').trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join(',')
    : '';
  return JSON.stringify({ localId, email, phone, disabled, providers });
}

/**
 * Compara la instantánea previa y posterior de Firebase Authentication y verifica
 * que TODAS las identidades preexistentes (p. ej. 1 Google + 13 sin proveedor)
 * permanecen presentes y exactamente inalteradas (0 borradas, 0 sobrescritas,
 * 0 fusionadas, 0 modificadas).
 */
export function comparePreExistingFirebaseAuthIdentities(
  before: ExistingFirebaseAuthUserSummary[],
  after: ExistingFirebaseAuthUserSummary[]
): PreExistingIdentityPreservationReport {
  const afterByLocalId = new Map<string, ExistingFirebaseAuthUserSummary>();
  for (const u of after || []) {
    const lid = String(u.localId || '').trim();
    if (lid) afterByLocalId.set(lid, u);
  }

  let preExistingCount = 0;
  let preservedIntactCount = 0;
  let missingCount = 0;
  let alteredCount = 0;

  for (const prev of before || []) {
    const lid = String(prev.localId || '').trim();
    if (!lid) continue;
    preExistingCount += 1;
    const next = afterByLocalId.get(lid);
    if (!next) {
      missingCount += 1;
      continue;
    }
    if (buildFirebaseAuthIdentityFingerprint(prev) === buildFirebaseAuthIdentityFingerprint(next)) {
      preservedIntactCount += 1;
    } else {
      alteredCount += 1;
    }
  }

  return {
    preExistingCount,
    preservedIntactCount,
    missingCount,
    alteredCount,
    allPreservedIntact: missingCount === 0 && alteredCount === 0 && preservedIntactCount === preExistingCount,
  };
}

function discoverPbkdf2RoundsFromBackupCuentas(backupDir: string): number[] {
  const cuentasPath = path.join(path.resolve(backupDir), 'firestore_cuentas_previo.json');
  if (!fs.existsSync(cuentasPath)) return [100000];
  try {
    const parsed = JSON.parse(fs.readFileSync(cuentasPath, 'utf8'));
    const cuentas = Array.isArray(parsed?.cuentas) ? (parsed.cuentas as HistoricalAccountInput[]) : [];
    const roundsSet = new Set<number>();
    for (const acc of cuentas) {
      if (acc.activo === false) continue;
      const cls = classifyHistoricalPasswordHash(acc);
      if (cls.kind === 'PBKDF2_SHA256' && typeof cls.rounds === 'number' && cls.rounds >= 1 && cls.rounds <= 120000) {
        roundsSet.add(cls.rounds);
      }
    }
    if (roundsSet.size === 0) return [100000];
    return Array.from(roundsSet).sort((a, b) => a - b);
  } catch {
    return [100000];
  }
}

export interface RunPrecheckB1Options {
  accessToken?: string;
  fetchImpl?: typeof fetch;
  outputWriter?: (text: string) => void;
}

export interface RunPrecheckB1Result {
  strictDirectUidCount: number;
  batches: Array<{ batchKey: string; hashKind: string; count: number }>;
  preExistingFirebaseAuthCount: number;
  collisionsCount: number;
  requiresB2Count: number;
  risks: B1ProductionCompatibilityRisks;
  readyForStrictDirectUidB1: boolean;
  anonymizedReport: string;
}

/**
 * Comprobación previa B1 100 % SOLO LECTURA (sin escribir en Firebase Auth ni Firestore):
 * verifica la copia privada, la disyunción estricta con las identidades existentes,
 * el rango exacto de rondas PBKDF2 y los posibles riesgos de compatibilidad en producción.
 */
export async function runFasePrecheckB1(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  options?: RunPrecheckB1Options
): Promise<RunPrecheckB1Result> {
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
  if (!integrity.valid) {
    throw new Error(`Validación de copia previa fallida:\n- ${integrity.errors.join('\n- ')}`);
  }

  const accessToken = String(options?.accessToken || '').trim() || getOwnerOAuthAccessToken();
  const readOnlyFetch = createReadOnlyFetch(options?.fetchImpl || fetch);

  const [fbUsers, rawCuentas, rawAuthLinks, rawPersonas] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken, readOnlyFetch),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const planStrict = buildSafeB1MigrationPlan({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsers,
    projectId: cfg.projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: false,
  });
  const risks = diagnoseB1ProductionCompatibilityRisks({
    cuentas,
    existingFirebaseUsers: fbUsers,
  });

  const strictDirectUidCount = planStrict.batches.reduce((acc, b) => acc + b.users.length, 0);
  const readyForStrictDirectUidB1 =
    strictDirectUidCount > 0 &&
    planStrict.collisions.length === 0 &&
    risks.allActiveUidDisjointFromExistingAuth &&
    risks.allActiveEmailDisjointFromExistingAuth &&
    risks.internalUidCollisions === 0 &&
    risks.internalCanonicalEmailCollisions === 0 &&
    risks.pbkdf2OutOfRangeRoundsCount === 0;

  const lines = [
    '=== PRE-VALIDACIÓN B1 (100 % SOLO LECTURA — CERO CAMBIOS) ===',
    `  - Copia privada verificada (700/600 + SHA-256): OK (${redactHomePath(path.resolve(backupDir))})`,
    `  - Identidades preexistentes en Firebase Auth (a preservar intactas): ${fbUsers.length}`,
    `  - Cuentas activas en Firestore /cuentas: ${risks.activeAccountsTotal}`,
    `  - Cuentas elegibles para B1 con UID directo (localId === cuenta.uid): ${strictDirectUidCount}`,
    ...planStrict.batches.map((b) => `    · Lote ${b.batchKey} (${b.hashKind}): ${b.users.length} cuenta(s)`),
    `  - Rondas PBKDF2_SHA256 detectadas (rango Firebase 1..120000): ${risks.pbkdf2RoundsSet.length ? risks.pbkdf2RoundsSet.join(', ') : '(ninguna)'} | fuera de rango: ${risks.pbkdf2OutOfRangeRoundsCount}`,
    `  - Disyunción total de UID con identidades existentes: ${risks.allActiveUidDisjointFromExistingAuth ? 'OK (0 colisiones)' : 'COLISIÓN DETECTADA'}`,
    `  - Disyunción total de email técnico con identidades existentes: ${risks.allActiveEmailDisjointFromExistingAuth ? 'OK (0 colisiones)' : 'COLISIÓN DETECTADA'}`,
    `  - Colisiones internas (UID / email canónico): ${risks.internalUidCollisions} / ${risks.internalCanonicalEmailCollisions}`,
    `  - Cuentas remanentes para B2 individual: ${planStrict.requiresB2Activation.length}`,
    `  - Riesgos de compatibilidad con producción actual (418af07):`,
    `    · Cuentas activas con tokenValidAfter en milisegundos (13 dígitos): ${risks.activeWithMsTokenValidAfter}`,
    `    · Cuentas activas con email técnico heredado (@portal.es/@portal.local): ${risks.activeWithLegacyEmailDomain}`,
    `    · Cuentas activas con username no normalizado (tildes/espacios/mayúsculas): ${risks.activeWithAccentedOrSpacedUsername}`,
    `  - Estado de preparación B1 estricta (UID directo): ${readyForStrictDirectUidB1 ? 'LISTO (pendiente de autorización y sonda)' : 'BLOQUEADO (revisar hallazgos)'}`,
    '  - Modificaciones realizadas en Firebase Auth o Firestore: 0 (SOLO LECTURA)',
  ];
  const fullOutput = lines.join('\n');

  assertAnonymizedDiagnosticOutput(fullOutput, {
    accessToken,
    cuentas,
    firebaseUsers: fbUsers,
    rawPersonas,
    projectId: cfg.projectId,
  });

  const writeOut = options?.outputWriter || ((text: string) => console.log(text));
  writeOut(fullOutput);

  return {
    strictDirectUidCount,
    batches: planStrict.batches.map((b) => ({
      batchKey: b.batchKey,
      hashKind: b.hashKind,
      count: b.users.length,
    })),
    preExistingFirebaseAuthCount: fbUsers.length,
    collisionsCount: planStrict.collisions.length,
    requiresB2Count: planStrict.requiresB2Activation.length,
    risks,
    readyForStrictDirectUidB1,
    anonymizedReport: fullOutput,
  };
}

export interface RunValidarSondaOptions {
  accessToken?: string;
  fetchImpl?: typeof fetch;
  outputWriter?: (text: string) => void;
  pbkdf2RoundsList?: number[];
}

export interface ProbeValidationMarker {
  schemaVersion: 2;
  validatedAtIso: string;
  projectId: string;
  hashAlgorithm: 'SHA256';
  rounds: 1;
  passwordHashOrder: 'SALT_AND_PASSWORD';
  validatedAlgorithms: Array<'SHA256_V1' | 'PBKDF2_SHA256'>;
  validatedPbkdf2Rounds: number[];
  realSignInVerified: boolean;
  cleanupVerified: boolean;
  preExistingIdentitiesPreserved: boolean;
  preExistingIdentitiesCount: number;
  realAccountsTouched: 0;
}

export async function runFaseValidarSonda(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  options?: RunValidarSondaOptions
): Promise<ProbeValidationMarker> {
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
  if (!integrity.valid) {
    throw new Error(`Validación de copia previa fallida:\n- ${integrity.errors.join('\n- ')}`);
  }

  const accessToken = String(options?.accessToken || '').trim() || getOwnerOAuthAccessToken();
  const fetchImpl = options?.fetchImpl || fetch;
  const pbkdf2RoundsList =
    options?.pbkdf2RoundsList && options.pbkdf2RoundsList.length > 0
      ? Array.from(new Set(options.pbkdf2RoundsList)).sort((a, b) => a - b)
      : discoverPbkdf2RoundsFromBackupCuentas(backupDir);

  // Construir sondas sintéticas aisladas para AMBOS algoritmos reales: SHA256_V1 y PBKDF2_SHA256
  const shaPassword = `ProbeB1Sha#${crypto.randomBytes(8).toString('hex')}!`;
  const shaProbe = buildIsolatedB1ProbeFixture({
    projectId: cfg.projectId,
    syntheticPassword: shaPassword,
  });
  if (!shaProbe.equivalenceVerified) {
    throw new Error('La equivalencia criptográfica local de la sonda B1 SHA256_V1 falló.');
  }

  const pbkdf2Probes = pbkdf2RoundsList.map((rounds) => {
    const pwd = `ProbeB1Pbk#${crypto.randomBytes(8).toString('hex')}!`;
    const fixture = buildIsolatedB1Pbkdf2ProbeFixture({
      projectId: cfg.projectId,
      syntheticPassword: pwd,
      rounds,
    });
    if (!fixture.equivalenceVerified) {
      throw new Error(`La equivalencia criptográfica local de la sonda B1 PBKDF2_SHA256 (rounds=${rounds}) falló.`);
    }
    return { fixture, password: pwd };
  });

  // Capturar instantánea previa de identidades existentes y verificar 0 colisiones con las sondas
  const existingUsersBefore = await fetchAllFirebaseAuthUsers(cfg, accessToken, fetchImpl);
  const allProbeLocalIds = new Set<string>([
    shaProbe.localId,
    ...pbkdf2Probes.map((p) => p.fixture.localId),
  ]);
  const allProbeEmails = new Set<string>([
    shaProbe.email.toLowerCase(),
    ...pbkdf2Probes.map((p) => p.fixture.email.toLowerCase()),
  ]);
  if (
    existingUsersBefore.some(
      (u) =>
        allProbeLocalIds.has(String(u.localId || '').trim()) ||
        allProbeEmails.has(String(u.email || '').trim().toLowerCase())
    )
  ) {
    throw new Error('Alguna identidad de sonda aislada ya existe en Firebase Auth; limpiar antes de reintentar.');
  }

  const executeAndCleanSingleProbe = async (params: {
    label: string;
    localId: string;
    email: string;
    password: string;
    batchPayload: Record<string, any>;
  }): Promise<void> => {
    const batchResult = await identityToolkitBatchCreate(cfg, params.batchPayload, accessToken, fetchImpl);
    if (batchResult.errors.length > 0) {
      throw new Error(
        `La importación de la sonda aislada ${params.label} devolvió errores: ${JSON.stringify(batchResult.errors)}`
      );
    }

    let probeIdToken = '';
    try {
      const signedIn = await identityToolkitSignInWithPassword(
        cfg.apiKey,
        params.email,
        params.password,
        fetchImpl
      );
      probeIdToken = signedIn.idToken;
      if (signedIn.localId !== params.localId) {
        throw new Error(`El UID devuelto por Firebase Auth no coincide con el localId de la sonda ${params.label}.`);
      }
    } finally {
      if (probeIdToken) {
        await identityToolkitSelfDeleteByIdToken(cfg.apiKey, probeIdToken, fetchImpl);
      }
    }

    let deletedVerified = false;
    try {
      await identityToolkitSignInWithPassword(cfg.apiKey, params.email, params.password, fetchImpl);
    } catch {
      deletedVerified = true;
    }
    if (!deletedVerified) {
      throw new Error(`La sonda aislada ${params.label} no quedó eliminada tras la prueba.`);
    }
  };

  // 1. Sonda sintética aislada SHA256_V1 (rounds=1, SALT_AND_PASSWORD, allowOverwrite=false)
  await executeAndCleanSingleProbe({
    label: 'SHA256_V1',
    localId: shaProbe.localId,
    email: shaProbe.email,
    password: shaPassword,
    batchPayload: {
      hashAlgorithm: 'SHA256',
      rounds: 1,
      passwordHashOrder: 'SALT_AND_PASSWORD',
      allowOverwrite: false,
      users: shaProbe.firebaseImportPayload.users,
    },
  });

  // 2. Sonda(s) sintética(s) aislada(s) PBKDF2_SHA256 (rounds exactos del proyecto, allowOverwrite=false)
  for (const item of pbkdf2Probes) {
    await executeAndCleanSingleProbe({
      label: `PBKDF2_SHA256(rounds=${item.fixture.rounds})`,
      localId: item.fixture.localId,
      email: item.fixture.email,
      password: item.password,
      batchPayload: {
        hashAlgorithm: 'PBKDF2_SHA256',
        rounds: item.fixture.rounds,
        allowOverwrite: false,
        users: item.fixture.firebaseImportPayload.users,
      },
    });
  }

  // 3. Verificar tras la limpieza que TODAS las identidades preexistentes siguen 100 % intactas
  const existingUsersAfter = await fetchAllFirebaseAuthUsers(cfg, accessToken, fetchImpl);
  const preservation = comparePreExistingFirebaseAuthIdentities(existingUsersBefore, existingUsersAfter);
  if (!preservation.allPreservedIntact || existingUsersAfter.length !== existingUsersBefore.length) {
    throw new Error(
      `Verificación post-sonda fallida: identidades previas=${existingUsersBefore.length}, posteriores=${existingUsersAfter.length}, preservadas=${preservation.preservedIntactCount}, faltantes=${preservation.missingCount}, alteradas=${preservation.alteredCount}.`
    );
  }

  const marker: ProbeValidationMarker = {
    schemaVersion: 2,
    validatedAtIso: new Date().toISOString(),
    projectId: cfg.projectId,
    hashAlgorithm: 'SHA256',
    rounds: 1,
    passwordHashOrder: 'SALT_AND_PASSWORD',
    validatedAlgorithms: ['SHA256_V1', 'PBKDF2_SHA256'],
    validatedPbkdf2Rounds: pbkdf2RoundsList,
    realSignInVerified: true,
    cleanupVerified: true,
    preExistingIdentitiesPreserved: true,
    preExistingIdentitiesCount: existingUsersBefore.length,
    realAccountsTouched: 0,
  };
  writePrivateFile(path.join(path.resolve(backupDir), 'PROBE_VALIDATED.json'), JSON.stringify(marker, null, 2), {
    forbiddenSubstrings: [accessToken],
  });

  const outLines = [
    '=== VALIDACIÓN DUAL DE SONDAS SINTÉTICAS AISLADAS B1: PASS ===',
    '  - Sonda 1 — SHA256 (rounds=1, SALT_AND_PASSWORD, allowOverwrite=false): importación + login real + borrado verificados (OK)',
    `  - Sonda 2 — PBKDF2_SHA256 (rounds=${pbkdf2RoundsList.join(',')}, allowOverwrite=false): importación + login real + borrado verificados (OK)`,
    `  - Identidades preexistentes preservadas intactas: ${preservation.preservedIntactCount}/${preservation.preExistingCount} (0 modificadas, 0 eliminadas)`,
    '  - Cuentas reales modificadas: 0',
  ];
  const writeOut = options?.outputWriter || ((text: string) => console.log(text));
  writeOut(outLines.join('\n'));
  return marker;
}

export interface RunEjecutarB1Options {
  accessToken?: string;
  fetchImpl?: typeof fetch;
  outputWriter?: (text: string) => void;
  allowLinkedUidFallback?: boolean;
}

export interface B1ExecutionSummary {
  schemaVersion: 1;
  executedAtIso: string;
  projectId: string;
  strictDirectUidMode: boolean;
  preExistingFirebaseAuthCount: number;
  postFirebaseAuthCount: number;
  preExistingIdentitiesPreservedIntact: number;
  preExistingIdentitiesMissing: number;
  preExistingIdentitiesAltered: number;
  plannedUsersTotal: number;
  importedUsers: number;
  importErrors: number;
  batchResults: Array<{
    batchKey: string;
    hashKind: string;
    planned: number;
    imported: number;
    errors: number;
  }>;
  authLinksCreated: number;
  authLinksAlreadyPresentSkipped: number;
  authLinksSkippedConflict: number;
  firestoreCuentasModified: 0;
  firestorePersonasModified: 0;
  remainingForIndividualB2: number;
  collisionsBlocked: number;
}

export async function runFaseEjecutarB1(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  confirmed: boolean,
  options?: RunEjecutarB1Options
): Promise<B1ExecutionSummary> {
  if (!confirmed) {
    throw new Error('Ejecución B1 detenida: requiere confirmación explícita --confirmar-b1.');
  }
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
  if (!integrity.valid) {
    throw new Error(`Copia previa no verificada:\n- ${integrity.errors.join('\n- ')}`);
  }
  const probeMarkerPath = path.join(path.resolve(backupDir), 'PROBE_VALIDATED.json');
  if (!fs.existsSync(probeMarkerPath)) {
    throw new Error('Ejecución B1 bloqueada: debes completar primero --fase=validar-sonda.');
  }

  let probeMarker: Partial<ProbeValidationMarker>;
  try {
    probeMarker = JSON.parse(fs.readFileSync(probeMarkerPath, 'utf8'));
  } catch {
    throw new Error('Ejecución B1 bloqueada: PROBE_VALIDATED.json es ilegible.');
  }
  if (!probeMarker.realSignInVerified || !probeMarker.cleanupVerified) {
    throw new Error('Ejecución B1 bloqueada: la validación de sonda sintética no figura como completada.');
  }

  const accessToken = String(options?.accessToken || '').trim() || getOwnerOAuthAccessToken();
  const fetchImpl = options?.fetchImpl || fetch;
  const strictDirectUidMode = !options?.allowLinkedUidFallback;

  const [fbUsersBefore, rawCuentas, rawAuthLinks] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken, fetchImpl),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken, fetchImpl),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken, fetchImpl),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const plan = buildSafeB1MigrationPlan({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsersBefore,
    projectId: cfg.projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: !strictDirectUidMode,
  });

  // 1. Verificar que la sonda haya validado TODOS los algoritmos presentes en los lotes B1 reales
  const validatedAlgorithms = new Set<string>(
    Array.isArray(probeMarker.validatedAlgorithms)
      ? probeMarker.validatedAlgorithms
      : probeMarker.hashAlgorithm === 'SHA256'
        ? ['SHA256_V1']
        : []
  );
  const validatedPbkdf2Rounds = new Set<number>(
    Array.isArray(probeMarker.validatedPbkdf2Rounds) ? probeMarker.validatedPbkdf2Rounds : []
  );
  for (const batch of plan.batches) {
    if (!validatedAlgorithms.has(batch.hashKind)) {
      throw new Error(
        `Ejecución B1 bloqueada: el algoritmo ${batch.hashKind} presente en el lote "${batch.batchKey}" no ha sido validado previamente con --fase=validar-sonda.`
      );
    }
    if (batch.hashKind === 'PBKDF2_SHA256') {
      const m = batch.batchKey.match(/pbkdf2_sha256_(\d+)/);
      const rounds = m ? Number.parseInt(m[1], 10) : 100000;
      if (!validatedPbkdf2Rounds.has(rounds)) {
        throw new Error(
          `Ejecución B1 bloqueada: las rondas PBKDF2_SHA256 (${rounds}) no han sido validadas previamente con --fase=validar-sonda.`
        );
      }
    }
  }

  // 2. Controles estrictos pre-escritura de colisiones y preservación de las identidades existentes
  if (plan.collisions.length > 0) {
    throw new Error(
      `Ejecución B1 detenida por seguridad: se detectaron ${plan.collisions.length} colisión(es) interna(s) de correo canónico. No se realizaron cambios.`
    );
  }

  const preExistingLocalIds = new Set<string>();
  const preExistingEmails = new Set<string>();
  for (const u of fbUsersBefore) {
    const lid = String(u.localId || '').trim();
    if (lid) preExistingLocalIds.add(lid);
    const em = String(u.email || '').trim().toLowerCase();
    if (em) preExistingEmails.add(em);
  }

  const seenTargetLocalIds = new Set<string>();
  const seenTargetEmails = new Set<string>();
  let plannedUsersTotal = 0;

  for (const batch of plan.batches) {
    for (const u of batch.users) {
      plannedUsersTotal += 1;
      const lid = String(u.localId || '').trim();
      const em = String(u.email || '').trim().toLowerCase();
      if (!lid || !em) {
        throw new Error('Ejecución B1 detenida: registro B1 sin localId o email técnico válido.');
      }
      if (preExistingLocalIds.has(lid) || preExistingEmails.has(em)) {
        throw new Error(
          'Ejecución B1 detenida por seguridad: colisión detectada contra una identidad preexistente en Firebase Authentication. No se sobrescribió ninguna cuenta.'
        );
      }
      if (seenTargetLocalIds.has(lid) || seenTargetEmails.has(em)) {
        throw new Error(
          'Ejecución B1 detenida por seguridad: se detectó un UID o correo técnico duplicado dentro de los lotes planificados. No se realizaron cambios.'
        );
      }
      seenTargetLocalIds.add(lid);
      seenTargetEmails.add(em);
    }
  }

  if (strictDirectUidMode) {
    const nonDirect = plan.authLinksToCreate.filter(
      (l) => l.mode !== 'DIRECT_UID' || l.firebaseUid !== l.cuentaUid
    );
    if (nonDirect.length > 0) {
      throw new Error(
        `Ejecución B1 detenida en modo estricto UID directo: ${nonDirect.length} cuenta(s) requerían UID alternativo. No se realizaron cambios.`
      );
    }
  }

  // 3. Ejecución controlada por algoritmo con allowOverwrite=false (sin tocar /cuentas ni identidades previas)
  let importedUsers = 0;
  let importErrors = 0;
  const importedLocalIds = new Set<string>();
  const batchResults: B1ExecutionSummary['batchResults'] = [];

  for (const batch of plan.batches) {
    let batchImported = 0;
    let batchErrs = 0;
    for (let i = 0; i < batch.users.length; i += 100) {
      const slice = batch.users.slice(i, i + 100);
      const payload = buildBatchCreatePayload({ ...batch, users: slice });
      if (payload.allowOverwrite !== false) {
        throw new Error('Fallo de guardia interna: allowOverwrite debe ser estrictamente false.');
      }
      const res = await identityToolkitBatchCreate(cfg, payload, accessToken, fetchImpl);
      const failedIndices = new Set(
        res.errors.map((e) => (typeof e.index === 'number' ? e.index : -1)).filter((n) => n >= 0)
      );
      batchErrs += res.errors.length;
      importErrors += res.errors.length;
      slice.forEach((u, idx) => {
        if (!failedIndices.has(idx)) {
          importedUsers += 1;
          batchImported += 1;
          importedLocalIds.add(u.localId);
        }
      });
    }
    batchResults.push({
      batchKey: batch.batchKey,
      hashKind: batch.hashKind,
      planned: batch.users.length,
      imported: batchImported,
      errors: batchErrs,
    });
  }

  // 4. Registrar /auth_links/{cuentaUid} exclusivamente para cuentas recién importadas que NO existían,
  //    con precondición estricta del servidor Firestore (currentDocument.exists=false -> 0 sobrescrituras).
  const existingLinkByFbUid = new Map<string, AuthLinkRecord>();
  for (const l of authLinks) {
    if (l.firebaseUid) existingLinkByFbUid.set(l.firebaseUid, l);
  }
  const nowIso = new Date().toISOString();
  let authLinksCreated = 0;
  let authLinksAlreadyPresentSkipped = 0;
  let authLinksSkippedConflict = 0;

  for (const planned of plan.authLinksToCreate) {
    if (!importedLocalIds.has(planned.firebaseUid)) continue;
    const prev = existingLinkByFbUid.get(planned.firebaseUid);
    if (prev) {
      if (typeof prev.cuentaUid === 'string' && prev.cuentaUid.trim() === planned.cuentaUid) {
        authLinksAlreadyPresentSkipped += 1;
      } else {
        authLinksSkippedConflict += 1;
      }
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
      accessToken,
      { mustNotExist: true, fetchImpl }
    );
    authLinksCreated += 1;
  }

  // 5. Verificación automática post-B1 en Firebase Auth:
  //    confirmar que las 14 (o N) identidades preexistentes siguen 100 % intactas y 0 duplicados.
  const fbUsersAfter = await fetchAllFirebaseAuthUsers(cfg, accessToken, fetchImpl);
  const preservation = comparePreExistingFirebaseAuthIdentities(fbUsersBefore, fbUsersAfter);
  if (!preservation.allPreservedIntact) {
    throw new Error(
      `ALERTA POST-B1: verificación de preservación de identidades preexistentes falló (preservadas=${preservation.preservedIntactCount}/${preservation.preExistingCount}, faltantes=${preservation.missingCount}, alteradas=${preservation.alteredCount}).`
    );
  }

  const expectedPostCount = fbUsersBefore.length + importedUsers;
  if (fbUsersAfter.length !== expectedPostCount) {
    throw new Error(
      `ALERTA POST-B1: recuento total de identidades en Firebase Auth (${fbUsersAfter.length}) no coincide con el esperado (${expectedPostCount} = ${fbUsersBefore.length} previas + ${importedUsers} importadas).`
    );
  }

  const summary: B1ExecutionSummary = {
    schemaVersion: 1,
    executedAtIso: nowIso,
    projectId: cfg.projectId,
    strictDirectUidMode,
    preExistingFirebaseAuthCount: fbUsersBefore.length,
    postFirebaseAuthCount: fbUsersAfter.length,
    preExistingIdentitiesPreservedIntact: preservation.preservedIntactCount,
    preExistingIdentitiesMissing: preservation.missingCount,
    preExistingIdentitiesAltered: preservation.alteredCount,
    plannedUsersTotal,
    importedUsers,
    importErrors,
    batchResults,
    authLinksCreated,
    authLinksAlreadyPresentSkipped,
    authLinksSkippedConflict,
    firestoreCuentasModified: 0,
    firestorePersonasModified: 0,
    remainingForIndividualB2: plan.requiresB2Activation.length + importErrors,
    collisionsBlocked: plan.collisions.length,
  };

  writePrivateFile(
    path.join(path.resolve(backupDir), 'B1_EXECUTION_SUMMARY.json'),
    JSON.stringify(summary, null, 2),
    { forbiddenSubstrings: [accessToken] }
  );

  const outLines = [
    '=== EJECUCIÓN B1 (CONSERVANDO CONTRASEÑAS HABITUALES) COMPLETADA ===',
    `  - Modo estricto UID directo (localId === cuenta.uid): ${strictDirectUidMode ? 'SÍ' : 'NO'}`,
    `  - Cuentas importadas en Firebase Auth (allowOverwrite=false): ${importedUsers}/${plannedUsersTotal}`,
    ...batchResults.map(
      (b) => `    · Lote ${b.batchKey} (${b.hashKind}): ${b.imported}/${b.planned} importadas | errores: ${b.errors}`
    ),
    `  - Errores reportados por lote (candidatas a B2 individual sin afectar al resto): ${importErrors}`,
    `  - Identidades preexistentes preservadas 100 % intactas: ${preservation.preservedIntactCount}/${preservation.preExistingCount} (0 borradas, 0 sobrescritas, 0 modificadas)`,
    `  - Total identidades en Firebase Auth: ${fbUsersBefore.length} -> ${fbUsersAfter.length} (delta exacto +${importedUsers}, 0 duplicadas)`,
    `  - Documentos /cuentas y /personas modificados: 0`,
    `  - Vínculos /auth_links creados (currentDocument.exists=false): ${authLinksCreated} (preexistentes respetados: ${authLinksAlreadyPresentSkipped}, conflictos omitidos: ${authLinksSkippedConflict})`,
    `  - Cuentas activas remanentes para B2 individual controlado: ${summary.remainingForIndividualB2}`,
    `  - Colisiones internas bloqueadas: ${plan.collisions.length}`,
  ];
  const writeOut = options?.outputWriter || ((text: string) => console.log(text));
  writeOut(outLines.join('\n'));
  return summary;
}

function stableCanonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableCanonicalStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableCanonicalStringify(obj[k])}`).join(',')}}`;
}

function countCollectionDocDifferences(
  baselineDocs: Array<Record<string, any>>,
  liveDocs: Array<Record<string, any>>,
  idExtractor: (doc: Record<string, any>) => string
): number {
  const baseMap = new Map<string, string>();
  for (const d of baselineDocs || []) {
    const id = idExtractor(d);
    if (!id) continue;
    baseMap.set(id, crypto.createHash('sha256').update(stableCanonicalStringify(d), 'utf8').digest('hex'));
  }
  const liveMap = new Map<string, string>();
  for (const d of liveDocs || []) {
    const id = idExtractor(d);
    if (!id) continue;
    liveMap.set(id, crypto.createHash('sha256').update(stableCanonicalStringify(d), 'utf8').digest('hex'));
  }
  let diffs = 0;
  const allIds = new Set<string>([...baseMap.keys(), ...liveMap.keys()]);
  for (const id of allIds) {
    if (baseMap.get(id) !== liveMap.get(id)) diffs += 1;
  }
  return diffs;
}

export interface B1StatusAuditReport {
  estadoB1: 'COMPLETADA' | 'INTERRUMPIDA_PARCIAL' | 'NO_INICIADA';
  probeValidatedPresent: boolean;
  b1SummaryPresent: boolean;
  cuentasActivasTotal: number;
  cuentasRecuperadasEnAuth: number;
  cuentasPendientesEnAuth: number;
  pendientesPorAlgoritmo: Record<string, number>;
  vinculosCreados: number;
  vinculosPendientes: number;
  vinculosConflicto: number;
  identidadesPreviasTotal: number;
  identidadesPreviasPreservadas: number;
  identidadesPreviasFaltantes: number;
  identidadesPreviasAlteradas: number;
  totalFirebaseAuthActual: number;
  cuentasModificadasVsBackup: number;
  personasModificadasVsBackup: number;
  datosOperativosModificados: boolean;
  anonymizedReport: string;
}

/**
 * Auditoría 100 % SOLO LECTURA del estado real de B1 comparando el estado vivo
 * de Firebase Auth y Firestore contra la copia privada verificada previa a B1.
 */
export async function runFaseEstadoB1(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  options?: { accessToken?: string; fetchImpl?: typeof fetch; outputWriter?: (text: string) => void }
): Promise<B1StatusAuditReport> {
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
  if (!integrity.valid) {
    throw new Error(`Validación de copia previa fallida:\n- ${integrity.errors.join('\n- ')}`);
  }

  const resolvedBackupDir = path.resolve(backupDir);
  const baselineAuthRaw = JSON.parse(
    fs.readFileSync(path.join(resolvedBackupDir, 'firebase_auth_export_previo.json'), 'utf8')
  );
  const baselineCuentasRaw = JSON.parse(
    fs.readFileSync(path.join(resolvedBackupDir, 'firestore_cuentas_previo.json'), 'utf8')
  );
  const baselinePersonasRaw = JSON.parse(
    fs.readFileSync(path.join(resolvedBackupDir, 'firestore_personas_previo.json'), 'utf8')
  );

  const baselineAuthUsers: ExistingFirebaseAuthUserSummary[] = Array.isArray(baselineAuthRaw?.users)
    ? baselineAuthRaw.users
    : [];
  const baselineCuentas: Array<Record<string, any>> = Array.isArray(baselineCuentasRaw?.cuentas)
    ? baselineCuentasRaw.cuentas
    : [];
  const baselinePersonas: Array<Record<string, any>> = Array.isArray(baselinePersonasRaw?.personas)
    ? baselinePersonasRaw.personas
    : [];

  const probeValidatedPresent = fs.existsSync(path.join(resolvedBackupDir, 'PROBE_VALIDATED.json'));
  const b1SummaryPresent = fs.existsSync(path.join(resolvedBackupDir, 'B1_EXECUTION_SUMMARY.json'));

  const accessToken = String(options?.accessToken || '').trim() || getOwnerOAuthAccessToken();
  const readOnlyFetch = createReadOnlyFetch(options?.fetchImpl || fetch);

  const [liveAuthUsers, rawLiveCuentas, rawLiveAuthLinks, rawLivePersonas] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken, readOnlyFetch),
    fetchAllFirestoreCollectionDocs(cfg, 'personas', accessToken, readOnlyFetch),
  ]);

  const liveCuentas = normalizeCuentasDocs(rawLiveCuentas);
  const liveAuthLinks = normalizeAuthLinkDocs(rawLiveAuthLinks);
  const livePersonasFlat = rawLivePersonas.map((d) => ({ id: d.id, ...d.data }));

  const liveAuthByLocalId = new Map<string, ExistingFirebaseAuthUserSummary>();
  for (const u of liveAuthUsers) {
    const lid = String(u.localId || '').trim();
    if (lid) liveAuthByLocalId.set(lid, u);
  }
  const liveAuthLinkByFbUid = new Map<string, AuthLinkRecord>();
  for (const l of liveAuthLinks) {
    if (l.firebaseUid) liveAuthLinkByFbUid.set(l.firebaseUid, l);
  }

  const activeCuentas = liveCuentas.filter((c) => c.activo !== false);
  let cuentasRecuperadasEnAuth = 0;
  let cuentasPendientesEnAuth = 0;
  let vinculosCreados = 0;
  let vinculosPendientes = 0;
  let vinculosConflicto = 0;
  const pendientesPorAlgoritmo: Record<string, number> = {};

  for (const acc of activeCuentas) {
    const uid = String(acc.uid || acc.id || '').trim();
    const expectedEmail = buildCanonicalTechnicalEmailForAccount(acc).toLowerCase();
    const fbUser = liveAuthByLocalId.get(uid);
    const hasPasswordDirect = Boolean(
      fbUser &&
        String(fbUser.email || '').trim().toLowerCase() === expectedEmail &&
        ((typeof fbUser.passwordHash === 'string' && fbUser.passwordHash.trim().length > 0) ||
          (Array.isArray(fbUser.providerUserInfo) &&
            fbUser.providerUserInfo.some((p) => String(p?.providerId || '').toLowerCase() === 'password')))
    );

    if (hasPasswordDirect) {
      cuentasRecuperadasEnAuth += 1;
    } else {
      cuentasPendientesEnAuth += 1;
      const cls = classifyHistoricalPasswordHash(acc);
      pendientesPorAlgoritmo[cls.kind] = (pendientesPorAlgoritmo[cls.kind] || 0) + 1;
    }

    const link = liveAuthLinkByFbUid.get(uid);
    if (link) {
      if (typeof link.cuentaUid === 'string' && link.cuentaUid.trim() === uid) {
        vinculosCreados += 1;
      } else {
        vinculosConflicto += 1;
      }
    } else {
      vinculosPendientes += 1;
    }
  }

  const preservation = comparePreExistingFirebaseAuthIdentities(baselineAuthUsers, liveAuthUsers);
  const cuentasModificadasVsBackup = countCollectionDocDifferences(
    baselineCuentas,
    liveCuentas as Array<Record<string, any>>,
    (d) => String(d.uid || d.id || '')
  );
  const personasModificadasVsBackup = countCollectionDocDifferences(
    baselinePersonas,
    livePersonasFlat,
    (d) => String(d.id || '')
  );
  const datosOperativosModificados =
    cuentasModificadasVsBackup > 0 || personasModificadasVsBackup > 0;

  let estadoB1: B1StatusAuditReport['estadoB1'];
  if (
    activeCuentas.length > 0 &&
    cuentasRecuperadasEnAuth === activeCuentas.length &&
    vinculosPendientes === 0 &&
    vinculosConflicto === 0
  ) {
    estadoB1 = 'COMPLETADA';
  } else if (cuentasRecuperadasEnAuth === 0 && vinculosCreados === 0 && !b1SummaryPresent) {
    estadoB1 = 'NO_INICIADA';
  } else {
    estadoB1 = 'INTERRUMPIDA_PARCIAL';
  }

  const pendingAlgoSummary = Object.keys(pendientesPorAlgoritmo).length
    ? Object.entries(pendientesPorAlgoritmo)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
    : '(ninguna)';

  const lines = [
    '=== COMPROBACIÓN REAL DEL ESTADO DE B1 (100 % SOLO LECTURA — CERO CAMBIOS) ===',
    `  - Estado B1: ${estadoB1}`,
    `  - Evidencia local en respaldo privado: PROBE_VALIDATED.json=${probeValidatedPresent ? 'PRESENTE' : 'AUSENTE'} | B1_EXECUTION_SUMMARY.json=${b1SummaryPresent ? 'PRESENTE' : 'AUSENTE'}`,
    `  - Cuentas recuperadas en Firebase Auth (UID directo): ${cuentasRecuperadasEnAuth} de ${activeCuentas.length}`,
    `  - Cuentas pendientes en Firebase Auth: ${cuentasPendientesEnAuth} de ${activeCuentas.length} (${pendingAlgoSummary})`,
    `  - Vínculos /auth_links directos: creados ${vinculosCreados} de ${activeCuentas.length} | pendientes ${vinculosPendientes} | conflictos ${vinculosConflicto}`,
    `  - Identidades anteriores preservadas vs copia previa: ${preservation.preservedIntactCount} de ${preservation.preExistingCount} (faltantes=${preservation.missingCount}, alteradas=${preservation.alteredCount})`,
    `  - Total identidades actuales en Firebase Auth: ${liveAuthUsers.length}`,
    `  - Datos operativos modificados (/cuentas=${cuentasModificadasVsBackup} dif., /personas=${personasModificadasVsBackup} dif.): ${datosOperativosModificados ? 'SÍ' : 'NO'}`,
    '  - Modificaciones realizadas durante esta comprobación: 0 (SOLO LECTURA)',
  ];
  const fullOutput = lines.join('\n');

  assertAnonymizedDiagnosticOutput(fullOutput, {
    accessToken,
    cuentas: liveCuentas,
    firebaseUsers: liveAuthUsers,
    rawPersonas: rawLivePersonas,
    projectId: cfg.projectId,
  });

  const writeOut = options?.outputWriter || ((text: string) => console.log(text));
  writeOut(fullOutput);

  return {
    estadoB1,
    probeValidatedPresent,
    b1SummaryPresent,
    cuentasActivasTotal: activeCuentas.length,
    cuentasRecuperadasEnAuth,
    cuentasPendientesEnAuth,
    pendientesPorAlgoritmo,
    vinculosCreados,
    vinculosPendientes,
    vinculosConflicto,
    identidadesPreviasTotal: preservation.preExistingCount,
    identidadesPreviasPreservadas: preservation.preservedIntactCount,
    identidadesPreviasFaltantes: preservation.missingCount,
    identidadesPreviasAlteradas: preservation.alteredCount,
    totalFirebaseAuthActual: liveAuthUsers.length,
    cuentasModificadasVsBackup,
    personasModificadasVsBackup,
    datosOperativosModificados,
    anonymizedReport: fullOutput,
  };
}

export interface B1ContinuationSummary {
  schemaVersion: 1;
  executedAtIso: string;
  projectId: string;
  alreadyRecoveredBeforeContinuation: number;
  newlyImportedInAuth: number;
  importErrors: number;
  totalRecoveredDirectUidAfter: number;
  authLinksCreated: number;
  authLinksAlreadyPresentSkipped: number;
  authLinksSkippedConflict: number;
  preExistingOriginalPreserved: number;
  preExistingOriginalTotal: number;
  postFirebaseAuthCount: number;
  firestoreCuentasModified: 0;
  firestorePersonasModified: 0;
}

/**
 * Continuación 100 % idempotente de B1 si una ejecución previa quedó interrumpida:
 * - Importa EXCLUSIVAMENTE las cuentas activas que aún falten en Firebase Auth (allowOverwrite=false, 0 duplicados).
 * - Crea EXCLUSIVAMENTE los vínculos /auth_links/{uid} que falten para cuentas directas recuperadas
 *   (currentDocument.exists=false, 0 sobrescrituras).
 * - Preserva 100 % intactas las 14 identidades previas (verificadas contra firebase_auth_export_previo.json),
 *   no toca /cuentas ni /personas, no ejecuta B2 ni crea Arquero.
 */
export async function runFaseContinuarB1(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  confirmed: boolean,
  options?: { accessToken?: string; fetchImpl?: typeof fetch; outputWriter?: (text: string) => void }
): Promise<B1ContinuationSummary> {
  if (!confirmed) {
    throw new Error('Continuación B1 detenida: requiere confirmación explícita --confirmar-b1.');
  }
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
  if (!integrity.valid) {
    throw new Error(`Copia previa no verificada:\n- ${integrity.errors.join('\n- ')}`);
  }

  const resolvedBackupDir = path.resolve(backupDir);
  const probeMarkerPath = path.join(resolvedBackupDir, 'PROBE_VALIDATED.json');
  if (!fs.existsSync(probeMarkerPath)) {
    throw new Error('Continuación B1 bloqueada: falta PROBE_VALIDATED.json.');
  }
  const probeMarker = JSON.parse(fs.readFileSync(probeMarkerPath, 'utf8')) as Partial<ProbeValidationMarker>;
  if (!probeMarker.realSignInVerified || !probeMarker.cleanupVerified) {
    throw new Error('Continuación B1 bloqueada: la sonda dual no consta completada.');
  }

  const baselineAuthRaw = JSON.parse(
    fs.readFileSync(path.join(resolvedBackupDir, 'firebase_auth_export_previo.json'), 'utf8')
  );
  const baselineAuthUsers: ExistingFirebaseAuthUserSummary[] = Array.isArray(baselineAuthRaw?.users)
    ? baselineAuthRaw.users
    : [];

  const accessToken = String(options?.accessToken || '').trim() || getOwnerOAuthAccessToken();
  const fetchImpl = options?.fetchImpl || fetch;

  const [fbUsersLive, rawCuentas, rawAuthLinks] = await Promise.all([
    fetchAllFirebaseAuthUsers(cfg, accessToken, fetchImpl),
    fetchAllFirestoreCollectionDocs(cfg, 'cuentas', accessToken, fetchImpl),
    fetchAllFirestoreCollectionDocs(cfg, 'auth_links', accessToken, fetchImpl),
  ]);

  const cuentas = normalizeCuentasDocs(rawCuentas);
  const authLinks = normalizeAuthLinkDocs(rawAuthLinks);
  const activeCuentas = cuentas.filter((c) => c.activo !== false);

  // Planificar estrictamente SOLO las cuentas pendientes en Firebase Auth (strict direct UID)
  const plan = buildSafeB1MigrationPlan({
    cuentas,
    authLinks,
    existingFirebaseUsers: fbUsersLive,
    projectId: cfg.projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: false,
  });

  if (plan.collisions.length > 0) {
    throw new Error(
      `Continuación B1 detenida: ${plan.collisions.length} colisión(es) interna(s) detectadas.`
    );
  }

  const validatedAlgorithms = new Set<string>(
    Array.isArray(probeMarker.validatedAlgorithms) ? probeMarker.validatedAlgorithms : []
  );
  const validatedPbkdf2Rounds = new Set<number>(
    Array.isArray(probeMarker.validatedPbkdf2Rounds) ? probeMarker.validatedPbkdf2Rounds : []
  );
  for (const batch of plan.batches) {
    if (!validatedAlgorithms.has(batch.hashKind)) {
      throw new Error(`Continuación B1 bloqueada: el algoritmo ${batch.hashKind} no fue validado por la sonda.`);
    }
    if (batch.hashKind === 'PBKDF2_SHA256') {
      const m = batch.batchKey.match(/pbkdf2_sha256_(\d+)/);
      const rounds = m ? Number.parseInt(m[1], 10) : 100000;
      if (!validatedPbkdf2Rounds.has(rounds)) {
        throw new Error(`Continuación B1 bloqueada: rondas PBKDF2_SHA256 (${rounds}) no validadas por la sonda.`);
      }
    }
  }

  // Guardia absoluta anti-colisión contra las identidades previas originales (las 14) y actuales
  const existingLocalIds = new Set(fbUsersLive.map((u) => String(u.localId || '').trim()).filter(Boolean));
  const existingEmails = new Set(fbUsersLive.map((u) => String(u.email || '').trim().toLowerCase()).filter(Boolean));
  for (const batch of plan.batches) {
    for (const u of batch.users) {
      if (existingLocalIds.has(u.localId) || existingEmails.has(u.email.toLowerCase())) {
        throw new Error('Continuación B1 detenida: colisión contra identidad existente en Firebase Auth.');
      }
    }
  }

  // Contar cuántas cuentas activas ya estaban recuperadas antes de continuar
  const alreadyRecoveredSet = new Set<string>();
  const fbByLocalIdBefore = new Map(fbUsersLive.map((u) => [String(u.localId || '').trim(), u]));
  for (const acc of activeCuentas) {
    const uid = String(acc.uid || acc.id || '').trim();
    const expectedEmail = buildCanonicalTechnicalEmailForAccount(acc).toLowerCase();
    const u = fbByLocalIdBefore.get(uid);
    if (
      u &&
      String(u.email || '').trim().toLowerCase() === expectedEmail &&
      ((typeof u.passwordHash === 'string' && u.passwordHash.trim().length > 0) ||
        (Array.isArray(u.providerUserInfo) &&
          u.providerUserInfo.some((p) => String(p?.providerId || '').toLowerCase() === 'password')))
    ) {
      alreadyRecoveredSet.add(uid);
    }
  }

  // 1. Importar EXCLUSIVAMENTE las cuentas pendientes
  let newlyImportedInAuth = 0;
  let importErrors = 0;
  const newlyImportedLocalIds = new Set<string>();

  for (const batch of plan.batches) {
    for (let i = 0; i < batch.users.length; i += 100) {
      const slice = batch.users.slice(i, i + 100);
      const payload = buildBatchCreatePayload({ ...batch, users: slice });
      if (payload.allowOverwrite !== false) {
        throw new Error('Fallo de guardia interna: allowOverwrite debe ser false.');
      }
      const res = await identityToolkitBatchCreate(cfg, payload, accessToken, fetchImpl);
      const failedIndices = new Set(
        res.errors.map((e) => (typeof e.index === 'number' ? e.index : -1)).filter((n) => n >= 0)
      );
      importErrors += res.errors.length;
      slice.forEach((u, idx) => {
        if (!failedIndices.has(idx)) {
          newlyImportedInAuth += 1;
          newlyImportedLocalIds.add(u.localId);
        }
      });
    }
  }

  // 2. Crear EXCLUSIVAMENTE los /auth_links/{uid} faltantes para todas las cuentas directas ya presentes en Auth
  const recoveredAllSet = new Set<string>([...alreadyRecoveredSet, ...newlyImportedLocalIds]);
  const existingLinkByFbUid = new Map<string, AuthLinkRecord>();
  for (const l of authLinks) {
    if (l.firebaseUid) existingLinkByFbUid.set(l.firebaseUid, l);
  }

  const nowIso = new Date().toISOString();
  let authLinksCreated = 0;
  let authLinksAlreadyPresentSkipped = 0;
  let authLinksSkippedConflict = 0;

  for (const acc of activeCuentas) {
    const uid = String(acc.uid || acc.id || '').trim();
    if (!recoveredAllSet.has(uid)) continue;
    const prev = existingLinkByFbUid.get(uid);
    if (prev) {
      if (typeof prev.cuentaUid === 'string' && prev.cuentaUid.trim() === uid) {
        authLinksAlreadyPresentSkipped += 1;
      } else {
        authLinksSkippedConflict += 1;
      }
      continue;
    }
    const personaId =
      typeof acc.personaId === 'string' && acc.personaId.trim() ? acc.personaId.trim() : null;
    await patchFirestoreDocument(
      cfg,
      `auth_links/${encodeURIComponent(uid)}`,
      {
        firebaseUid: uid,
        cuentaUid: uid,
        personaId,
        authMethod: 'PASSWORD_LOCAL',
        technicalEmail: buildCanonicalTechnicalEmailForAccount(acc),
        vinculadoPorAdminUid: 'recuperacion-b1-propietario',
        fechaVinculacion: nowIso,
      },
      accessToken,
      { mustNotExist: true, fetchImpl }
    );
    authLinksCreated += 1;
  }

  // 3. Verificación post-continuación contra instantánea original previa (las 14) y total exacto
  const fbUsersAfter = await fetchAllFirebaseAuthUsers(cfg, accessToken, fetchImpl);
  const preservationOriginal = comparePreExistingFirebaseAuthIdentities(baselineAuthUsers, fbUsersAfter);
  if (!preservationOriginal.allPreservedIntact) {
    throw new Error(
      `ALERTA POST-CONTINUACIÓN B1: identidades originales preservadas=${preservationOriginal.preservedIntactCount}/${preservationOriginal.preExistingCount}, faltantes=${preservationOriginal.missingCount}, alteradas=${preservationOriginal.alteredCount}.`
    );
  }
  const expectedPostCount = fbUsersLive.length + newlyImportedInAuth;
  if (fbUsersAfter.length !== expectedPostCount) {
    throw new Error(
      `ALERTA POST-CONTINUACIÓN B1: total Auth (${fbUsersAfter.length}) != esperado (${expectedPostCount}).`
    );
  }

  const summary: B1ContinuationSummary = {
    schemaVersion: 1,
    executedAtIso: nowIso,
    projectId: cfg.projectId,
    alreadyRecoveredBeforeContinuation: alreadyRecoveredSet.size,
    newlyImportedInAuth,
    importErrors,
    totalRecoveredDirectUidAfter: recoveredAllSet.size,
    authLinksCreated,
    authLinksAlreadyPresentSkipped,
    authLinksSkippedConflict,
    preExistingOriginalPreserved: preservationOriginal.preservedIntactCount,
    preExistingOriginalTotal: preservationOriginal.preExistingCount,
    postFirebaseAuthCount: fbUsersAfter.length,
    firestoreCuentasModified: 0,
    firestorePersonasModified: 0,
  };

  writePrivateFile(
    path.join(resolvedBackupDir, 'B1_CONTINUATION_SUMMARY.json'),
    JSON.stringify(summary, null, 2),
    { forbiddenSubstrings: [accessToken] }
  );

  const outLines = [
    '=== CONTINUACIÓN IDEMPOTENTE B1 COMPLETADA ===',
    `  - Cuentas ya recuperadas antes de continuar (respetadas sin duplicar): ${alreadyRecoveredSet.size}`,
    `  - Cuentas pendientes importadas ahora (allowOverwrite=false): ${newlyImportedInAuth} (errores: ${importErrors})`,
    `  - Total cuentas activas recuperadas en Firebase Auth: ${recoveredAllSet.size} de ${activeCuentas.length}`,
    `  - Vínculos /auth_links creados ahora (currentDocument.exists=false): ${authLinksCreated} (ya presentes: ${authLinksAlreadyPresentSkipped}, conflictos omitidos: ${authLinksSkippedConflict})`,
    `  - Identidades originales preservadas intactas: ${preservationOriginal.preservedIntactCount}/${preservationOriginal.preExistingCount}`,
    `  - Total identidades en Firebase Auth: ${fbUsersAfter.length}`,
    '  - Documentos /cuentas y /personas modificados: 0',
  ];
  const writeOut = options?.outputWriter || ((text: string) => console.log(text));
  writeOut(outLines.join('\n'));
  return summary;
}

async function runFaseActivarB2(
  cfg: FirebaseProjectRuntimeConfig,
  backupDir: string,
  confirmed: boolean
): Promise<void> {
  if (!confirmed) {
    throw new Error('Activación B2 detenida: requiere confirmación explícita --confirmar-b2.');
  }
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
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
        accessToken,
        { mustNotExist: true }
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
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fullDeliveryPath = path.join(path.resolve(backupDir), `entrega_privada_b2_${stamp}.txt`);
    writePrivateFile(fullDeliveryPath, deliveryLines.join('\n') + '\n', {
      exclusive: true,
      forbiddenSubstrings: [accessToken],
    });
    deliveryPath = redactHomePath(fullDeliveryPath);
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
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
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

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const deliveryPath = path.join(path.resolve(backupDir), `entrega_privada_arquero_${stamp}.txt`);
  writePrivateFile(
    deliveryPath,
    [
      '=== CREDENCIAL TEMPORAL PRIVADA — ADMINISTRADOR ARQUERO (ELIMINAR TRAS PRIMER ACCESO) ===',
      `Generado: ${nowIso}`,
      'URL Producción: https://copia-ug-y-us.vercel.app',
      'Usuario: Arquero',
      `Contraseña temporal: ${tempPassword}`,
      'Acciones obligatorias en primer acceso:',
      '  1. Cambiar la contraseña temporal por una contraseña personal definitiva.',
      '  2. Aceptar el Aviso de Privacidad vigente (2026-11-27-v4).',
      '  3. Eliminar este archivo local inmediatamente después.',
    ].join('\n') + '\n',
    {
      exclusive: true,
      forbiddenSubstrings: [accessToken],
    }
  );

  console.log('=== CREACIÓN DE ADMINISTRADOR PRINCIPAL ARQUERO COMPLETADA ===');
  console.log('  - Rol asignado: ADMIN');
  console.log('  - personaId: null');
  console.log('  - Colisión de identificador: ninguna (verificado)');
  console.log('  - Cambio obligatorio de contraseña en primer acceso: SÍ');
  console.log('  - Aceptación obligatoria de Aviso de Privacidad v4: SÍ');
  console.log('  - Cuentas históricas modificadas: 0');
  console.log(`  - Archivo local privado de entrega (modo 600, fuera de Git): ${redactHomePath(deliveryPath)}`);
}

async function runFaseVerificarProd(cfg: FirebaseProjectRuntimeConfig, baseUrl: string): Promise<void> {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const healthResp = await fetch(`${cleanUrl}/api/health`, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
  const avisoResp = await fetch(`${cleanUrl}/api/proteccion-datos/aviso`, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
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
  path.basename(process.argv[1]) === 'operacionRecuperacionZeroIam.ts';

if (isDirectCli) {
  (async () => {
    const args = process.argv.slice(2);
    const fase = (readArg(args, '--fase') || '').trim().toLowerCase();
    const repoRoot = readArg(args, '--repo-root') || resolveDefaultRepoRoot();
    const workDir = readArg(args, '--work-dir') || undefined;
    const backupDir = readArg(args, '--backup-dir') || '';
    const cfg = loadFirebaseProjectRuntimeConfig(repoRoot);

    if (fase === 'diagnostico') {
      await runFaseDiagnostico(cfg, { workDir });
    } else if (fase === 'precheck-b1') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFasePrecheckB1(cfg, backupDir);
    } else if (fase === 'validar-sonda') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseValidarSonda(cfg, backupDir);
    } else if (fase === 'ejecutar-b1') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseEjecutarB1(cfg, backupDir, args.includes('--confirmar-b1'));
    } else if (fase === 'estado-b1') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseEstadoB1(cfg, backupDir);
    } else if (fase === 'continuar-b1') {
      if (!backupDir) throw new Error('Debes indicar --backup-dir=<ruta_del_respaldo>');
      await runFaseContinuarB1(cfg, backupDir, args.includes('--confirmar-b1'));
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
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=diagnostico [--work-dir=<dir_fuera_de_git>]');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=precheck-b1 --backup-dir=<dir>');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=validar-sonda --backup-dir=<dir>');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=ejecutar-b1 --backup-dir=<dir> --confirmar-b1');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=estado-b1 --backup-dir=<dir>');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=continuar-b1 --backup-dir=<dir> --confirmar-b1');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=activar-b2 --backup-dir=<dir> --confirmar-b2');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=crear-arquero --backup-dir=<dir> --confirmar-arquero');
      console.log('  npx --yes tsx@4.23.15 scripts/operacionRecuperacionZeroIam.ts --fase=verificar-prod --url=https://copia-ug-y-us.vercel.app');
    }
  })().catch((err) => {
    const envTok = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
    const safeErr = redactSecretFromText(String(err?.message || err), envTok ? [envTok] : []);
    console.error(`[ERROR] ${safeErr}`);
    process.exit(1);
  });
}
