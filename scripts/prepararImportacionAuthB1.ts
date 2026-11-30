import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  buildCanonicalTechnicalEmailForAccount,
  resolveHistoricalAccountUsername,
} from '../src/utils/authIdentifierHelper.js';

/**
 * Utilidad OFFLINE de preparación y verificación criptográfica para la vía B1
 * (`firebase auth:import` en plan Firebase Spark 0 €, sin clave IAM ni Service Account).
 *
 * REGLAS DE SEGURIDAD:
 * - No realiza ninguna conexión de red ni accede a Firestore o Firebase en producción.
 * - Nunca sobrescribe cuentas existentes en Firebase Auth: exige cruzar previamente con
 *   `firebase auth:export` para excluir cualquier `localId` o `email` ya presente.
 * - Nunca escribe ni imprime contraseñas en claro ni hashes en stdout/logs.
 * - Incluye generador de prueba aislada (`buildIsolatedB1ProbeFixture`) que NO toca
 *   ninguna cuenta real.
 */

export const DEFAULT_FIREBASE_PROJECT_ID = 'startup-sanctuary-sln7n';

export interface HistoricalAccountInput {
  uid: string;
  id?: string;
  username?: string;
  email?: string;
  nombre?: string;
  rol?: string;
  activo?: boolean;
  requiereCambioCredenciales?: boolean;
  passwordHash?: string;
  passwordSalt?: string;
}

export interface ExistingFirebaseAuthUserSummary {
  localId: string;
  email?: string;
}

export type HistoricalHashKind =
  | 'SHA256_V1'
  | 'PBKDF2_SHA256'
  | 'STANDARD_SCRYPT'
  | 'NO_HASH'
  | 'UNSUPPORTED_HASH';

export interface ClassifiedHashInfo {
  kind: HistoricalHashKind;
  rawHashHex?: string;
  saltUtf8?: string;
  rounds?: number;
  memCost?: number;
  blockSize?: number;
  parallelization?: number;
  dkLen?: number;
  reason?: string;
}

export interface FirebaseAuthImportUserRecord {
  localId: string;
  email: string;
  emailVerified: boolean;
  passwordHash: string;
  salt: string;
  displayName?: string;
  disabled: boolean;
}

export interface B1ImportBatch {
  batchKey: string;
  hashKind: 'SHA256_V1' | 'PBKDF2_SHA256' | 'STANDARD_SCRYPT';
  cliCommand: string;
  fileName: string;
  users: FirebaseAuthImportUserRecord[];
}

export interface B1MigrationPlan {
  projectId: string;
  totalInputAccounts: number;
  batches: B1ImportBatch[];
  requiresB2Activation: Array<{
    cuentaUid: string;
    username: string;
    canonicalEmail: string;
    rol: string;
    reason: string;
  }>;
  skippedExistingInFirebaseAuth: Array<{
    cuentaUid: string;
    username: string;
    canonicalEmail: string;
    reason: 'EXISTING_LOCAL_ID' | 'EXISTING_EMAIL';
  }>;
  skippedDisabled: Array<{
    cuentaUid: string;
    username: string;
  }>;
  collisions: Array<{
    cuentaUid: string;
    username: string;
    canonicalEmail: string;
    reason: string;
  }>;
}

/**
 * Clasifica el formato exacto de `passwordHash` y `passwordSalt` de una cuenta histórica.
 * Formatos históricos documentados en el repositorio:
 * - SHA256_V1 (commit 6c17fe0): `SHA-256("${passwordSalt}:${password}")` -> 64 hex chars.
 * - PBKDF2_SHA256: `pbkdf2_sha256$<rounds>$<64-hex>` con sal UTF-8 directa (sin `:`).
 * - STANDARD_SCRYPT: `scrypt$<N>$<r>$<p>$<128-hex>` con sal UTF-8 directa (sin `:`).
 */
export function classifyHistoricalPasswordHash(
  account: Pick<HistoricalAccountInput, 'passwordHash' | 'passwordSalt'>
): ClassifiedHashInfo {
  const hash = typeof account.passwordHash === 'string' ? account.passwordHash.trim() : '';
  const salt = typeof account.passwordSalt === 'string' ? account.passwordSalt : '';

  if (!hash || !salt) {
    return {
      kind: 'NO_HASH',
      reason: 'La cuenta no dispone de passwordHash y passwordSalt en Firestore (p. ej. primer acceso pendiente pre-PR#1).',
    };
  }

  // 1. Formato scrypt$N$r$p$hex (server/securityConfig.ts)
  const scryptMatch = hash.match(/^scrypt\$(\d+)\$(\d+)\$(\d+)\$([a-f0-9]+)$/i);
  if (scryptMatch) {
    const N = Number.parseInt(scryptMatch[1], 10);
    const r = Number.parseInt(scryptMatch[2], 10);
    const p = Number.parseInt(scryptMatch[3], 10);
    const hex = scryptMatch[4];
    if (hex.length % 2 !== 0 || hex.length < 32 || !Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) {
      return { kind: 'UNSUPPORTED_HASH', reason: 'Parámetros scrypt inválidos.' };
    }
    return {
      kind: 'STANDARD_SCRYPT',
      rawHashHex: hex.toLowerCase(),
      saltUtf8: salt,
      memCost: N,
      blockSize: r,
      parallelization: p,
      dkLen: hex.length / 2,
    };
  }

  // 2. Formato pbkdf2_sha256$iterations$hex (src/utils/cryptoHelper.ts)
  const pbkdfMatch = hash.match(/^pbkdf2_sha256\$(\d+)\$([a-f0-9]+)$/i);
  if (pbkdfMatch) {
    const rounds = Number.parseInt(pbkdfMatch[1], 10);
    const hex = pbkdfMatch[2];
    if (!Number.isFinite(rounds) || rounds < 1 || rounds > 120000 || hex.length % 2 !== 0) {
      return { kind: 'UNSUPPORTED_HASH', reason: 'Parámetros PBKDF2-SHA256 fuera de rango admitido por Firebase Auth.' };
    }
    return {
      kind: 'PBKDF2_SHA256',
      rawHashHex: hex.toLowerCase(),
      saltUtf8: salt,
      rounds,
    };
  }

  // 3. Formato legado SHA-256 v1 (6c17fe0): exactamente 64 dígitos hexadecimales (32 bytes)
  if (/^[a-f0-9]{64}$/i.test(hash)) {
    return {
      kind: 'SHA256_V1',
      rawHashHex: hash.toLowerCase(),
      saltUtf8: salt,
      rounds: 1,
    };
  }

  return {
    kind: 'UNSUPPORTED_HASH',
    reason: 'Formato de hash no reconocido para importación automática segura.',
  };
}

/**
 * Convierte una cuenta histórica con hash compatible al registro JSON exacto de
 * `firebase auth:import`.
 *
 * CRÍTICO PARA SHA256_V1 (`6c17fe0`):
 * - `passwordHash`: los 32 bytes crudos del digest (`Buffer.from(hex, 'hex').toString('base64')`),
 *   NUNCA Base64 del texto hexadecimal ASCII.
 * - `salt`: los bytes UTF-8 de `${passwordSalt}:` en Base64, incorporando el separador `:`
 *   al final de la sal para que Firebase Auth con `--hash-algo=SHA256 --rounds=1 --hash-input-order=SALT_FIRST`
 *   calcule exactamente `SHA-256(UTF8(passwordSalt + ":") || UTF8(password))` = `SHA-256("${passwordSalt}:${password}")`.
 */
export function convertHistoricalAccountToFirebaseAuthImportRecord(
  account: HistoricalAccountInput
): {
  ok: boolean;
  classification: ClassifiedHashInfo;
  record?: FirebaseAuthImportUserRecord;
  canonicalEmail: string;
  username: string;
  error?: string;
} {
  const uid = String(account.uid || account.id || '').trim();
  const username = resolveHistoricalAccountUsername(account);
  const canonicalEmail = buildCanonicalTechnicalEmailForAccount(account);
  const classification = classifyHistoricalPasswordHash(account);

  if (!uid || uid.length > 128) {
    return {
      ok: false,
      classification,
      canonicalEmail,
      username,
      error: 'UID histórico ausente o superior a 128 caracteres.',
    };
  }
  if (!canonicalEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(canonicalEmail)) {
    return {
      ok: false,
      classification,
      canonicalEmail,
      username,
      error: 'No se pudo construir un identificador técnico canónico válido.',
    };
  }
  if (
    classification.kind !== 'SHA256_V1' &&
    classification.kind !== 'PBKDF2_SHA256' &&
    classification.kind !== 'STANDARD_SCRYPT'
  ) {
    return {
      ok: false,
      classification,
      canonicalEmail,
      username,
      error: classification.reason || 'Hash no importable.',
    };
  }

  const rawHashBytes = Buffer.from(classification.rawHashHex!, 'hex');
  const saltBytes =
    classification.kind === 'SHA256_V1'
      ? Buffer.from(`${classification.saltUtf8!}:`, 'utf8')
      : Buffer.from(classification.saltUtf8!, 'utf8');

  const record: FirebaseAuthImportUserRecord = {
    localId: uid,
    email: canonicalEmail,
    emailVerified: false,
    passwordHash: rawHashBytes.toString('base64'),
    salt: saltBytes.toString('base64'),
    ...(account.nombre ? { displayName: String(account.nombre).trim().slice(0, 80) } : {}),
    disabled: account.activo === false,
  };

  return {
    ok: true,
    classification,
    record,
    canonicalEmail,
    username,
  };
}

/**
 * Verifica matemáticamente que el algoritmo exacto de Firebase Authentication
 * (`SHA256` + `SALT_FIRST` + `rounds=1`, `PBKDF2_SHA256` o `STANDARD_SCRYPT`)
 * aceptará la contraseña original del usuario contra el registro generado.
 */
export function verifyFirebaseAuthImportEquivalence(params: {
  record: FirebaseAuthImportUserRecord;
  classification: ClassifiedHashInfo;
  candidatePassword: string;
}): boolean {
  const expectedHashBytes = Buffer.from(params.record.passwordHash, 'base64');
  const saltBytes = Buffer.from(params.record.salt, 'base64');
  const passwordBytes = Buffer.from(params.candidatePassword, 'utf8');

  if (params.classification.kind === 'SHA256_V1') {
    // Firebase Auth SHA256 + rounds=1 + SALT_FIRST -> SHA256(saltBytes || passwordBytes)
    const computed = crypto
      .createHash('sha256')
      .update(Buffer.concat([saltBytes, passwordBytes]))
      .digest();
    return (
      computed.length === expectedHashBytes.length &&
      crypto.timingSafeEqual(computed, expectedHashBytes)
    );
  }

  if (params.classification.kind === 'PBKDF2_SHA256') {
    const computed = crypto.pbkdf2Sync(
      passwordBytes,
      saltBytes,
      params.classification.rounds || 100000,
      expectedHashBytes.length,
      'sha256'
    );
    return (
      computed.length === expectedHashBytes.length &&
      crypto.timingSafeEqual(computed, expectedHashBytes)
    );
  }

  if (params.classification.kind === 'STANDARD_SCRYPT') {
    const computed = crypto.scryptSync(
      passwordBytes,
      saltBytes,
      params.classification.dkLen || expectedHashBytes.length,
      {
        N: params.classification.memCost || 16384,
        r: params.classification.blockSize || 8,
        p: params.classification.parallelization || 1,
      }
    );
    return (
      computed.length === expectedHashBytes.length &&
      crypto.timingSafeEqual(computed, expectedHashBytes)
    );
  }

  return false;
}

/**
 * Genera el plan de migración B1 seguro con protección estricta anti-sobrescritura:
 * - Excluye cualquier cuenta cuyo `uid` (`localId`) o `email` ya exista en `existingFirebaseUsers`.
 * - Detecta colisiones internas de correo canónico antes de emitir ningún lote.
 * - Separa explícitamente las cuentas activas sin hash hacia activación controlada B2.
 */
export function buildSafeB1MigrationPlan(params: {
  cuentas: HistoricalAccountInput[];
  existingFirebaseUsers: ExistingFirebaseAuthUserSummary[];
  projectId?: string;
}): B1MigrationPlan {
  const projectId = (params.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const existingLocalIds = new Set(
    (params.existingFirebaseUsers || [])
      .map((u) => String(u.localId || '').trim())
      .filter(Boolean)
  );
  const existingEmails = new Set(
    (params.existingFirebaseUsers || [])
      .map((u) => String(u.email || '').trim().toLowerCase())
      .filter(Boolean)
  );

  // Detectar colisiones de email canónico entre cuentas activas de Firestore
  const emailOwners = new Map<string, string[]>();
  for (const acc of params.cuentas) {
    if (acc.activo === false) continue;
    const uid = String(acc.uid || acc.id || '').trim();
    const canonicalEmail = buildCanonicalTechnicalEmailForAccount(acc);
    if (!canonicalEmail) continue;
    const list = emailOwners.get(canonicalEmail) || [];
    list.push(uid);
    emailOwners.set(canonicalEmail, list);
  }

  const batchMap = new Map<string, B1ImportBatch>();
  const requiresB2Activation: B1MigrationPlan['requiresB2Activation'] = [];
  const skippedExistingInFirebaseAuth: B1MigrationPlan['skippedExistingInFirebaseAuth'] = [];
  const skippedDisabled: B1MigrationPlan['skippedDisabled'] = [];
  const collisions: B1MigrationPlan['collisions'] = [];

  for (const acc of params.cuentas) {
    const uid = String(acc.uid || acc.id || '').trim();
    const username = resolveHistoricalAccountUsername(acc);
    const canonicalEmail = buildCanonicalTechnicalEmailForAccount(acc);
    const rol = String(acc.rol || 'USUARIO');

    if (acc.activo === false) {
      skippedDisabled.push({ cuentaUid: uid, username });
      continue;
    }

    if (existingLocalIds.has(uid)) {
      skippedExistingInFirebaseAuth.push({
        cuentaUid: uid,
        username,
        canonicalEmail,
        reason: 'EXISTING_LOCAL_ID',
      });
      continue;
    }

    if (canonicalEmail && existingEmails.has(canonicalEmail.toLowerCase())) {
      skippedExistingInFirebaseAuth.push({
        cuentaUid: uid,
        username,
        canonicalEmail,
        reason: 'EXISTING_EMAIL',
      });
      continue;
    }

    const ownersForEmail = canonicalEmail ? emailOwners.get(canonicalEmail) || [] : [];
    if (ownersForEmail.length > 1) {
      collisions.push({
        cuentaUid: uid,
        username,
        canonicalEmail,
        reason: `Colisión interna: ${ownersForEmail.length} cuentas activas comparten ${canonicalEmail} (${ownersForEmail.join(', ')}).`,
      });
      continue;
    }

    const converted = convertHistoricalAccountToFirebaseAuthImportRecord(acc);
    if (!converted.ok || !converted.record) {
      requiresB2Activation.push({
        cuentaUid: uid,
        username,
        canonicalEmail,
        rol,
        reason: converted.error || 'Sin hash importable; requiere activación controlada B2.',
      });
      continue;
    }

    const cls = converted.classification;
    let batchKey = '';
    let fileName = '';
    let cliCommand = '';

    if (cls.kind === 'SHA256_V1') {
      batchKey = 'sha256_v1';
      fileName = 'b1_import_sha256_v1.json';
      cliCommand = `firebase auth:import ${fileName} --project ${projectId} --hash-algo=SHA256 --rounds=1 --hash-input-order=SALT_FIRST`;
    } else if (cls.kind === 'PBKDF2_SHA256') {
      const rounds = cls.rounds || 100000;
      batchKey = `pbkdf2_sha256_${rounds}`;
      fileName = `b1_import_pbkdf2_r${rounds}.json`;
      cliCommand = `firebase auth:import ${fileName} --project ${projectId} --hash-algo=PBKDF2_SHA256 --rounds=${rounds}`;
    } else if (cls.kind === 'STANDARD_SCRYPT') {
      const N = cls.memCost || 16384;
      const r = cls.blockSize || 8;
      const p = cls.parallelization || 1;
      const dk = cls.dkLen || 64;
      batchKey = `standard_scrypt_${N}_${r}_${p}_${dk}`;
      fileName = `b1_import_scrypt_${N}_${r}_${p}.json`;
      cliCommand = `firebase auth:import ${fileName} --project ${projectId} --hash-algo=STANDARD_SCRYPT --mem-cost=${N} --block-size=${r} --parallelization=${p} --dk-len=${dk}`;
    }

    let batch = batchMap.get(batchKey);
    if (!batch) {
      batch = {
        batchKey,
        hashKind: cls.kind as 'SHA256_V1' | 'PBKDF2_SHA256' | 'STANDARD_SCRYPT',
        cliCommand,
        fileName,
        users: [],
      };
      batchMap.set(batchKey, batch);
    }
    batch.users.push(converted.record);
  }

  return {
    projectId,
    totalInputAccounts: params.cuentas.length,
    batches: Array.from(batchMap.values()),
    requiresB2Activation,
    skippedExistingInFirebaseAuth,
    skippedDisabled,
    collisions,
  };
}

/**
 * Construye una prueba aislada 100 % sintética para validar `firebase auth:import`
 * con `SHA256` + `SALT_FIRST` + `rounds=1` SIN afectar a ninguna cuenta real.
 */
export function buildIsolatedB1ProbeFixture(options?: {
  projectId?: string;
  syntheticPassword?: string;
}): {
  localId: string;
  email: string;
  syntheticSalt: string;
  legacySha256Hex: string;
  firebaseImportPayload: { users: FirebaseAuthImportUserRecord[] };
  importCommand: string;
  cleanupInstruction: string;
  equivalenceVerified: boolean;
} {
  const projectId = (options?.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const localId = 'probe-b1-isolated-test-only';
  const email = 'probe.b1.isolated@grupo.local';
  const syntheticPassword =
    options?.syntheticPassword || `ProbeB1#${crypto.randomBytes(8).toString('hex')}!`;
  const syntheticSalt = crypto.randomBytes(16).toString('hex');

  // Fórmula exacta de 6c17fe0 (src/utils/cryptoHelper.ts): SHA-256(`${salt}:${password}`)
  const legacySha256Hex = crypto
    .createHash('sha256')
    .update(`${syntheticSalt}:${syntheticPassword}`, 'utf8')
    .digest('hex');

  const converted = convertHistoricalAccountToFirebaseAuthImportRecord({
    uid: localId,
    username: 'probe.b1.isolated',
    email,
    nombre: 'Prueba Aislada B1 (NO REAL)',
    rol: 'USUARIO',
    activo: true,
    passwordHash: legacySha256Hex,
    passwordSalt: syntheticSalt,
  });

  if (!converted.ok || !converted.record) {
    throw new Error('No se pudo construir la sonda aislada B1.');
  }

  const equivalenceVerified = verifyFirebaseAuthImportEquivalence({
    record: converted.record,
    classification: converted.classification,
    candidatePassword: syntheticPassword,
  });

  return {
    localId,
    email,
    syntheticSalt,
    legacySha256Hex,
    firebaseImportPayload: { users: [converted.record] },
    importCommand: `firebase auth:import probe_b1_isolated.json --project ${projectId} --hash-algo=SHA256 --rounds=1 --hash-input-order=SALT_FIRST`,
    cleanupInstruction: `Eliminar únicamente el usuario de prueba "${email}" (UID: ${localId}) desde Firebase Console → Authentication → Users tras validar el inicio de sesión.`,
    equivalenceVerified,
  };
}

// Ejecución CLI offline (solo si se invoca directamente)
const isDirectCli =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  process.argv[1].endsWith('prepararImportacionAuthB1.ts');

if (isDirectCli) {
  const args = process.argv.slice(2);
  if (args.includes('--generate-probe')) {
    const outDir = path.resolve(process.cwd(), 'tmp_b1_probe');
    fs.mkdirSync(outDir, { recursive: true });
    const probe = buildIsolatedB1ProbeFixture();
    const outPath = path.join(outDir, 'probe_b1_isolated.json');
    fs.writeFileSync(outPath, JSON.stringify(probe.firebaseImportPayload, null, 2), 'utf8');
    console.log('Sonda aislada B1 generada (sin tocar cuentas reales):', outPath);
    console.log('Equivalencia criptográfica local verificada:', probe.equivalenceVerified);
    console.log('Comando:', probe.importCommand);
    console.log('Limpieza posterior:', probe.cleanupInstruction);
  } else {
    console.log('Uso offline seguro:');
    console.log('  npx tsx scripts/prepararImportacionAuthB1.ts --generate-probe');
  }
}
