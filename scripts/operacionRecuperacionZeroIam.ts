import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  buildIsolatedB1ProbeFixture,
  buildSafeB1MigrationPlan,
  diagnoseAccountRecoveryReadOnly,
  formatAnonymizedDiagnosticReport,
  type AccountRecoveryDiagnosticSummary,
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

async function runFaseValidarSonda(cfg: FirebaseProjectRuntimeConfig, backupDir: string): Promise<void> {
  assertPathOutsideGitRepository(backupDir);
  const integrity = verifyBackupManifestIntegrity(backupDir, {
    enforcePosixPermissions: true,
    requireCompleteDiagnosticSet: true,
  });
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
  writePrivateFile(path.join(path.resolve(backupDir), 'PROBE_VALIDATED.json'), JSON.stringify(marker, null, 2), {
    forbiddenSubstrings: [accessToken],
  });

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
      console.log('  npx --yes tsx scripts/operacionRecuperacionZeroIam.ts --fase=diagnostico [--work-dir=<dir_fuera_de_git>]');
      console.log('  npx --yes tsx scripts/operacionRecuperacionZeroIam.ts --fase=validar-sonda --backup-dir=<dir>');
      console.log('  npx --yes tsx scripts/operacionRecuperacionZeroIam.ts --fase=ejecutar-b1 --backup-dir=<dir> --confirmar-b1');
      console.log('  npx --yes tsx scripts/operacionRecuperacionZeroIam.ts --fase=activar-b2 --backup-dir=<dir> --confirmar-b2');
      console.log('  npx --yes tsx scripts/operacionRecuperacionZeroIam.ts --fase=crear-arquero --backup-dir=<dir> --confirmar-arquero');
      console.log('  npx --yes tsx scripts/operacionRecuperacionZeroIam.ts --fase=verificar-prod --url=https://copia-ug-y-us.vercel.app');
    }
  })().catch((err) => {
    const envTok = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
    const safeErr = redactSecretFromText(String(err?.message || err), envTok ? [envTok] : []);
    console.error(`[ERROR] ${safeErr}`);
    process.exit(1);
  });
}
