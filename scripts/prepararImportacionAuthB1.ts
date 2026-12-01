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
  personaId?: string | null;
  username?: string;
  email?: string;
  nombre?: string;
  rol?: string;
  tipoServicio?: string;
  activo?: boolean;
  requiereCambioCredenciales?: boolean;
  passwordHash?: string;
  passwordSalt?: string;
  tokenValidAfter?: number;
}

export interface PersonaSummaryInput {
  id: string;
  empleo?: string | null;
  grupo?: string | null;
  tipoServicio?: string | null;
  activo?: boolean;
}

export interface ExistingFirebaseAuthUserSummary {
  localId: string;
  email?: string;
  displayName?: string;
  phoneNumber?: string;
  disabled?: boolean;
  passwordHash?: string;
  salt?: string;
  createdAt?: string;
  lastSignedInAt?: string;
  lastLoginAt?: string;
  customAuth?: boolean;
  providerUserInfo?: Array<{ providerId?: string; email?: string; rawId?: string }>;
}

export type FirebaseAuthProviderClassification =
  | 'PASSWORD'
  | 'GOOGLE_ONLY'
  | 'PHONE_ONLY'
  | 'FEDERATED_OTHER'
  | 'NO_PROVIDER_NO_EMAIL'
  | 'EMAIL_NO_PASSWORD_NO_PROVIDER';

export interface AuthLinkRecord {
  firebaseUid: string;
  cuentaUid?: unknown;
  personaId?: string | null;
  authMethod?: string;
  activo?: boolean;
  technicalEmail?: string;
}

export interface PlannedB1AuthLink {
  firebaseUid: string;
  cuentaUid: string;
  personaId: string | null;
  technicalEmail: string;
  authMethod: 'PASSWORD_LOCAL';
  mode: 'DIRECT_UID' | 'LINKED_NON_OVERWRITE_UID';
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
  authLinksToCreate: PlannedB1AuthLink[];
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
    reason: 'EXISTING_LOCAL_ID' | 'EXISTING_EMAIL' | 'EXISTING_AUTH_LINK_PASSWORD';
    existingFirebaseProvider?: FirebaseAuthProviderClassification;
    existingFirebaseHasPassword?: boolean;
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

export function classifyFirebaseAuthUserProvider(
  u: ExistingFirebaseAuthUserSummary
): FirebaseAuthProviderClassification {
  const providers = Array.isArray(u.providerUserInfo)
    ? u.providerUserInfo
        .map((p) => String(p?.providerId || '').trim().toLowerCase())
        .filter(Boolean)
    : [];
  const email = String(u.email || '').trim().toLowerCase();
  const phone = String(u.phoneNumber || '').trim();
  const hasPasswordHash =
    typeof u.passwordHash === 'string' &&
    u.passwordHash.trim().length > 0 &&
    u.passwordHash.trim().toUpperCase() !== 'REDACTED';

  if (hasPasswordHash || providers.includes('password')) {
    return 'PASSWORD';
  }
  if (providers.includes('google.com')) {
    return 'GOOGLE_ONLY';
  }
  if (providers.includes('phone') || phone.length > 0) {
    return 'PHONE_ONLY';
  }
  if (providers.length > 0) {
    return 'FEDERATED_OTHER';
  }
  // Sin providerUserInfo explícito: clasificar estrictamente por presencia técnica de correo
  if (!email) {
    return 'NO_PROVIDER_NO_EMAIL';
  }
  // Cuando el resumen mínimo solo aporta email sin providerUserInfo (ej. fixture reducido)
  if (!Array.isArray(u.providerUserInfo)) {
    if (
      email.endsWith('@grupo.local') ||
      email.endsWith('@portal.local') ||
      email.endsWith('@portal.es')
    ) {
      return 'PASSWORD';
    }
    if (email.endsWith('@gmail.com') || email.endsWith('@googlemail.com')) {
      return 'GOOGLE_ONLY';
    }
  }
  return 'EMAIL_NO_PASSWORD_NO_PROVIDER';
}

function firebaseUserHasPasswordCredential(u: ExistingFirebaseAuthUserSummary): boolean {
  return classifyFirebaseAuthUserProvider(u) === 'PASSWORD';
}

function firebaseUserHasGoogleProvider(u: ExistingFirebaseAuthUserSummary): boolean {
  return classifyFirebaseAuthUserProvider(u) === 'GOOGLE_ONLY';
}

export function buildDeterministicLinkedB1Uid(cuentaUid: string): string {
  const digest = crypto.createHash('sha256').update(`b1-link:${cuentaUid}`, 'utf8').digest('hex');
  return `b1link-${digest.slice(0, 24)}`;
}

/**
 * Genera el plan de migración B1 seguro con protección estricta anti-sobrescritura:
 * - Excluye cualquier cuenta cuyo `uid` (`localId`), `email` o vínculo activo de
 *   contraseña en `/auth_links` ya exista en Firebase Auth.
 * - Opcionalmente (`allowLinkedUidWhenLocalIdHasNoPassword: true`), cuando un `localId`
 *   ya existe en Firebase Auth SIN correo ni contraseña (p. ej. identidad sin proveedor),
 *   emite una identidad B1 independiente no colisionante + su vínculo `/auth_links` hacia
 *   el `cuentaUid` histórico sin sobrescribir la identidad existente.
 * - Detecta colisiones internas de correo canónico antes de emitir ningún lote.
 * - Separa explícitamente las cuentas activas sin hash hacia activación controlada B2.
 */
export function buildSafeB1MigrationPlan(params: {
  cuentas: HistoricalAccountInput[];
  existingFirebaseUsers: ExistingFirebaseAuthUserSummary[];
  authLinks?: AuthLinkRecord[];
  projectId?: string;
  allowLinkedUidWhenLocalIdHasNoPassword?: boolean;
}): B1MigrationPlan {
  const projectId = (params.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const allowLinkedForPasswordlessUid = Boolean(params.allowLinkedUidWhenLocalIdHasNoPassword);
  const existingByLocalId = new Map<string, ExistingFirebaseAuthUserSummary>();
  const existingLocalIds = new Set<string>();
  const existingEmails = new Set<string>();
  for (const u of params.existingFirebaseUsers || []) {
    const lid = String(u.localId || '').trim();
    if (lid) {
      existingLocalIds.add(lid);
      existingByLocalId.set(lid, u);
    }
    const em = String(u.email || '').trim().toLowerCase();
    if (em) existingEmails.add(em);
  }

  // Cuentas que ya disponen de acceso con contraseña vigente a través de /auth_links
  const linkedPasswordCuentaUids = new Set<string>();
  for (const link of params.authLinks || []) {
    if (link.activo === false) continue;
    if (typeof link.cuentaUid !== 'string') continue;
    const rawCuentaUid = link.cuentaUid;
    if (!rawCuentaUid || rawCuentaUid !== rawCuentaUid.trim()) continue;
    const fbUid = String(link.firebaseUid || '').trim();
    if (!fbUid) continue;
    const fbUser = existingByLocalId.get(fbUid);
    if (fbUser && firebaseUserHasPasswordCredential(fbUser)) {
      linkedPasswordCuentaUids.add(rawCuentaUid);
    }
  }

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
  const authLinksToCreate: PlannedB1AuthLink[] = [];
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

    if (linkedPasswordCuentaUids.has(uid)) {
      skippedExistingInFirebaseAuth.push({
        cuentaUid: uid,
        username,
        canonicalEmail,
        reason: 'EXISTING_AUTH_LINK_PASSWORD',
        existingFirebaseProvider: 'PASSWORD',
        existingFirebaseHasPassword: true,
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

    let targetImportLocalId = uid;
    let linkMode: 'DIRECT_UID' | 'LINKED_NON_OVERWRITE_UID' = 'DIRECT_UID';

    if (existingLocalIds.has(uid)) {
      const existingUser = existingByLocalId.get(uid)!;
      const existingProvider = classifyFirebaseAuthUserProvider(existingUser);
      const existingHasPwd = existingProvider === 'PASSWORD';
      if (
        !allowLinkedForPasswordlessUid ||
        existingHasPwd ||
        existingProvider !== 'NO_PROVIDER_NO_EMAIL'
      ) {
        skippedExistingInFirebaseAuth.push({
          cuentaUid: uid,
          username,
          canonicalEmail,
          reason: 'EXISTING_LOCAL_ID',
          existingFirebaseProvider: existingProvider,
          existingFirebaseHasPassword: existingHasPwd,
        });
        continue;
      }
      // Identidad existente sin proveedor ni correo: NO se sobrescribe su localId;
      // se crea una identidad B1 independiente vinculada al cuentaUid histórico vía /auth_links.
      let candidateUid = buildDeterministicLinkedB1Uid(uid);
      let suffix = 1;
      while (existingLocalIds.has(candidateUid)) {
        candidateUid = `${buildDeterministicLinkedB1Uid(uid)}-${suffix++}`;
      }
      targetImportLocalId = candidateUid;
      linkMode = 'LINKED_NON_OVERWRITE_UID';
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

    const converted = convertHistoricalAccountToFirebaseAuthImportRecord({
      ...acc,
      uid: targetImportLocalId,
      username,
    });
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
    authLinksToCreate.push({
      firebaseUid: targetImportLocalId,
      cuentaUid: uid,
      personaId: typeof acc.personaId === 'string' && acc.personaId.trim() ? acc.personaId.trim() : null,
      technicalEmail: converted.record.email,
      authMethod: 'PASSWORD_LOCAL',
      mode: linkMode,
    });
  }

  return {
    projectId,
    totalInputAccounts: params.cuentas.length,
    batches: Array.from(batchMap.values()),
    authLinksToCreate,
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

/**
 * Construye una prueba aislada 100 % sintética para validar `accounts:batchCreate`
 * con `PBKDF2_SHA256` (p. ej. `rounds=100000`, formato `pbkdf2_sha256$<rounds>$<64-hex>`)
 * SIN afectar a ninguna cuenta real.
 */
export function buildIsolatedB1Pbkdf2ProbeFixture(options?: {
  projectId?: string;
  syntheticPassword?: string;
  rounds?: number;
}): {
  localId: string;
  email: string;
  rounds: number;
  syntheticSalt: string;
  legacyPbkdf2Hash: string;
  firebaseImportPayload: { users: FirebaseAuthImportUserRecord[] };
  importCommand: string;
  cleanupInstruction: string;
  equivalenceVerified: boolean;
} {
  const projectId = (options?.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const rounds =
    typeof options?.rounds === 'number' && Number.isInteger(options.rounds)
      ? options.rounds
      : 100000;
  if (rounds < 1 || rounds > 120000) {
    throw new Error(
      `Número de rondas PBKDF2_SHA256 fuera del rango soportado por Firebase Auth (1..120000): ${rounds}`
    );
  }
  const localId =
    rounds === 100000
      ? 'probe-b1-pbkdf2-isolated-only'
      : `probe-b1-pbkdf2-r${rounds}-isolated`;
  const email =
    rounds === 100000
      ? 'probe.b1.pbkdf2@grupo.local'
      : `probe.b1.pbkdf2.r${rounds}@grupo.local`;
  const syntheticPassword =
    options?.syntheticPassword || `ProbeB1Pbk#${crypto.randomBytes(8).toString('hex')}!`;
  const syntheticSalt = crypto.randomBytes(16).toString('hex');

  // Fórmula exacta de src/utils/cryptoHelper.ts (hashPasswordPbkdf2):
  // PBKDF2-HMAC-SHA256, 256 bits (32 bytes), salt UTF-8, formato `pbkdf2_sha256$<rounds>$<64-hex>`
  const derivedHex = crypto
    .pbkdf2Sync(syntheticPassword, syntheticSalt, rounds, 32, 'sha256')
    .toString('hex');
  const legacyPbkdf2Hash = `pbkdf2_sha256$${rounds}$${derivedHex}`;

  const converted = convertHistoricalAccountToFirebaseAuthImportRecord({
    uid: localId,
    username: email.split('@')[0],
    email,
    nombre: 'Prueba Aislada B1 PBKDF2 (NO REAL)',
    rol: 'USUARIO',
    activo: true,
    passwordHash: legacyPbkdf2Hash,
    passwordSalt: syntheticSalt,
  });

  if (!converted.ok || !converted.record) {
    throw new Error('No se pudo construir la sonda aislada B1 PBKDF2_SHA256.');
  }

  const equivalenceVerified = verifyFirebaseAuthImportEquivalence({
    record: converted.record,
    classification: converted.classification,
    candidatePassword: syntheticPassword,
  });

  return {
    localId,
    email,
    rounds,
    syntheticSalt,
    legacyPbkdf2Hash,
    firebaseImportPayload: { users: [converted.record] },
    importCommand: `firebase auth:import probe_b1_pbkdf2_r${rounds}.json --project ${projectId} --hash-algo=PBKDF2_SHA256 --rounds=${rounds}`,
    cleanupInstruction: `Eliminar únicamente el usuario de prueba "${email}" (UID: ${localId}) tras validar el inicio de sesión.`,
    equivalenceVerified,
  };
}

export interface B1ProductionCompatibilityRisks {
  activeAccountsTotal: number;
  activeWithMsTokenValidAfter: number;
  activeWithLegacyEmailDomain: number;
  activeWithAccentedOrSpacedUsername: number;
  pbkdf2RoundsSet: number[];
  pbkdf2OutOfRangeRoundsCount: number;
  allActiveUidDisjointFromExistingAuth: boolean;
  allActiveEmailDisjointFromExistingAuth: boolean;
  internalUidCollisions: number;
  internalCanonicalEmailCollisions: number;
}

/**
 * Evalúa riesgos de compatibilidad previos a B1 devolviendo EXCLUSIVAMENTE
 * recuentos anonimizados y booleanos (cero PII, cero correos, cero UIDs).
 */
export function diagnoseB1ProductionCompatibilityRisks(params: {
  cuentas: HistoricalAccountInput[];
  existingFirebaseUsers: ExistingFirebaseAuthUserSummary[];
}): B1ProductionCompatibilityRisks {
  const existingLocalIds = new Set<string>();
  const existingEmails = new Set<string>();
  for (const u of params.existingFirebaseUsers || []) {
    const lid = String(u.localId || '').trim();
    if (lid) existingLocalIds.add(lid);
    const em = String(u.email || '').trim().toLowerCase();
    if (em) existingEmails.add(em);
  }

  let activeAccountsTotal = 0;
  let activeWithMsTokenValidAfter = 0;
  let activeWithLegacyEmailDomain = 0;
  let activeWithAccentedOrSpacedUsername = 0;
  let pbkdf2OutOfRangeRoundsCount = 0;
  const pbkdf2Rounds = new Set<number>();

  let allActiveUidDisjointFromExistingAuth = true;
  let allActiveEmailDisjointFromExistingAuth = true;

  const uidCounts = new Map<string, number>();
  const emailCounts = new Map<string, number>();

  for (const acc of params.cuentas || []) {
    if (acc.activo === false) continue;
    activeAccountsTotal += 1;

    const uid = String(acc.uid || acc.id || '').trim();
    if (uid) {
      uidCounts.set(uid, (uidCounts.get(uid) || 0) + 1);
      if (existingLocalIds.has(uid)) allActiveUidDisjointFromExistingAuth = false;
    }

    const canonicalEmail = buildCanonicalTechnicalEmailForAccount(acc);
    if (canonicalEmail) {
      const lowerEmail = canonicalEmail.toLowerCase();
      emailCounts.set(lowerEmail, (emailCounts.get(lowerEmail) || 0) + 1);
      if (existingEmails.has(lowerEmail)) allActiveEmailDisjointFromExistingAuth = false;
    }

    const rawTva = (acc as Record<string, any>).tokenValidAfter;
    const numTva = typeof rawTva === 'number' ? rawTva : Number(rawTva);
    if (Number.isFinite(numTva) && numTva >= 1e12) {
      activeWithMsTokenValidAfter += 1;
    }

    const rawEmail = String(acc.email || '').trim().toLowerCase();
    if (rawEmail.endsWith('@portal.es') || rawEmail.endsWith('@portal.local')) {
      activeWithLegacyEmailDomain += 1;
    }

    const rawUsername = String(acc.username || '').trim();
    if (rawUsername && rawUsername !== resolveHistoricalAccountUsername(acc)) {
      activeWithAccentedOrSpacedUsername += 1;
    }

    const cls = classifyHistoricalPasswordHash(acc);
    if (cls.kind === 'PBKDF2_SHA256') {
      const rounds = cls.rounds || 0;
      if (rounds >= 1 && rounds <= 120000) {
        pbkdf2Rounds.add(rounds);
      } else {
        pbkdf2OutOfRangeRoundsCount += 1;
      }
    }
  }

  let internalUidCollisions = 0;
  uidCounts.forEach((count) => {
    if (count > 1) internalUidCollisions += 1;
  });
  let internalCanonicalEmailCollisions = 0;
  emailCounts.forEach((count) => {
    if (count > 1) internalCanonicalEmailCollisions += 1;
  });

  return {
    activeAccountsTotal,
    activeWithMsTokenValidAfter,
    activeWithLegacyEmailDomain,
    activeWithAccentedOrSpacedUsername,
    pbkdf2RoundsSet: Array.from(pbkdf2Rounds).sort((a, b) => a - b),
    pbkdf2OutOfRangeRoundsCount,
    allActiveUidDisjointFromExistingAuth,
    allActiveEmailDisjointFromExistingAuth,
    internalUidCollisions,
    internalCanonicalEmailCollisions,
  };
}

export interface AccountRecoveryDiagnosticSummary {
  projectId: string;
  totals: {
    firestoreCuentasTotal: number;
    firestoreCuentasActive: number;
    firestoreCuentasDisabled: number;
    firestoreAdminActive: number;
    firestoreUserActive: number;
    firestoreUgActive: number;
    firestoreUsActive: number;
    firebaseAuthTotal: number;
    firebaseAuthPasswordCount: number;
    firebaseAuthGoogleOnlyCount: number;
    authLinksTotal: number;
  };
  firebaseAuthBreakdown: {
    password: number;
    googleOnly: number;
    phoneOnly: number;
    federatedOther: number;
    noProviderNoEmailTotal: number;
    noProviderNoEmailMatchingCuentaUid: number;
    noProviderNoEmailMatchingAuthLink: number;
    noProviderNoEmailUnlinked: number;
    emailNoPasswordNoProvider: number;
    disabledInFirebaseAuth: number;
  };
  roleBreakdownActive: {
    ADMIN: number;
    ROL_1: number;
    ROL_2: number;
    OTRO: number;
  };
  roleRecoveryBreakdown: Record<
    'ADMIN' | 'ROL_1' | 'ROL_2' | 'OTRO',
    {
      activeTotal: number;
      alreadyActivePassword: number;
      recoverableB1: number;
      requiresB2: number;
      otherOrBlocked: number;
    }
  >;
  emailDomainBuckets: {
    canonicalTechnical: number;
    legacyTechnical: number;
    externalNonTechnical: number;
    withoutEmail: number;
  };
  firebaseAuthDomains: Record<string, number>;
  hashesInFirestore: {
    sha256V1: number;
    pbkdf2Sha256: number;
    standardScrypt: number;
    noHash: number;
    unsupportedHash: number;
  };
  recoveryStateActiveAccounts: {
    alreadyActivePasswordDirect: number;
    alreadyActivePasswordViaAuthLink: number;
    recoverableB1PreservingPassword: number;
    recoverableB1DirectUid: number;
    recoverableB1ViaAuthLink: number;
    requiresB2IndividualReset: number;
    existingLocalIdWithoutPassword: number;
    blockedCollisions: number;
  };
  discrepancies: {
    authLinkMissingCuentaUid: number;
    authLinkWhitespaceCuentaUid: number;
    authLinkDisabled: number;
    authLinkDanglingCuenta: number;
    authLinkOrphanFirebaseUid: number;
    googleOnlyLinkedWithoutPassword: number;
    legacyMsTokenValidAfter: number;
    legacyUsernameNeedsNormalization: number;
    legacyInternalDomainInAuth: number;
    legacyInternalDomainInFirestoreCuentas: number;
  };
  b1BatchesPreview: Array<{
    batchKey: string;
    hashKind: string;
    userCount: number;
    cliCommand: string;
  }>;
}

/**
 * Diagnóstico integral de SOLO LECTURA y 100 % ANONIMIZADO que cruza `/cuentas`,
 * `/auth_links`, opcionalmente `/personas`, y `firebase auth:export` / `accounts:batchGet`
 * sin imprimir ni exponer contraseñas, hashes, sales, correos, nombres de usuario ni UIDs.
 */
export function diagnoseAccountRecoveryReadOnly(params: {
  cuentas: HistoricalAccountInput[];
  authLinks: AuthLinkRecord[];
  existingFirebaseUsers: ExistingFirebaseAuthUserSummary[];
  personas?: PersonaSummaryInput[];
  projectId?: string;
}): AccountRecoveryDiagnosticSummary {
  const projectId = (params.projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const cuentasByUid = new Map<string, HistoricalAccountInput>();
  for (const c of params.cuentas || []) {
    const uid = String(c.uid || c.id || '').trim();
    if (uid) cuentasByUid.set(uid, c);
  }

  const personasById = new Map<string, PersonaSummaryInput>();
  for (const p of params.personas || []) {
    const pid = String(p.id || '').trim();
    if (pid) personasById.set(pid, p);
  }

  const authLinkByFirebaseUid = new Map<string, AuthLinkRecord>();
  for (const link of params.authLinks || []) {
    const fbUid = String(link.firebaseUid || '').trim();
    if (fbUid) authLinkByFirebaseUid.set(fbUid, link);
  }

  const fbByLocalId = new Map<string, ExistingFirebaseAuthUserSummary>();
  const firebaseAuthDomains: Record<string, number> = {};
  const emailDomainBuckets = {
    canonicalTechnical: 0,
    legacyTechnical: 0,
    externalNonTechnical: 0,
    withoutEmail: 0,
  };
  let legacyInternalDomainInAuth = 0;

  const firebaseAuthBreakdown = {
    password: 0,
    googleOnly: 0,
    phoneOnly: 0,
    federatedOther: 0,
    noProviderNoEmailTotal: 0,
    noProviderNoEmailMatchingCuentaUid: 0,
    noProviderNoEmailMatchingAuthLink: 0,
    noProviderNoEmailUnlinked: 0,
    emailNoPasswordNoProvider: 0,
    disabledInFirebaseAuth: 0,
  };

  for (const u of params.existingFirebaseUsers || []) {
    const lid = String(u.localId || '').trim();
    if (lid) fbByLocalId.set(lid, u);
    if (u.disabled === true) firebaseAuthBreakdown.disabledInFirebaseAuth += 1;

    const classification = classifyFirebaseAuthUserProvider(u);
    if (classification === 'PASSWORD') {
      firebaseAuthBreakdown.password += 1;
    } else if (classification === 'GOOGLE_ONLY') {
      firebaseAuthBreakdown.googleOnly += 1;
    } else if (classification === 'PHONE_ONLY') {
      firebaseAuthBreakdown.phoneOnly += 1;
    } else if (classification === 'FEDERATED_OTHER') {
      firebaseAuthBreakdown.federatedOther += 1;
    } else if (classification === 'NO_PROVIDER_NO_EMAIL') {
      firebaseAuthBreakdown.noProviderNoEmailTotal += 1;
      const matchesCuenta = Boolean(lid && cuentasByUid.has(lid));
      const matchesLink = Boolean(lid && authLinkByFirebaseUid.has(lid));
      if (matchesCuenta) firebaseAuthBreakdown.noProviderNoEmailMatchingCuentaUid += 1;
      if (matchesLink) firebaseAuthBreakdown.noProviderNoEmailMatchingAuthLink += 1;
      if (!matchesCuenta && !matchesLink) firebaseAuthBreakdown.noProviderNoEmailUnlinked += 1;
    } else {
      firebaseAuthBreakdown.emailNoPasswordNoProvider += 1;
    }

    const email = String(u.email || '').trim().toLowerCase();
    const domain = email.includes('@') ? `@${email.split('@')[1]}` : '(sin_correo)';
    firebaseAuthDomains[domain] = (firebaseAuthDomains[domain] || 0) + 1;
    if (domain === '(sin_correo)') {
      emailDomainBuckets.withoutEmail += 1;
    } else if (domain === '@grupo.local') {
      emailDomainBuckets.canonicalTechnical += 1;
    } else if (domain === '@portal.local' || domain === '@portal.es') {
      emailDomainBuckets.legacyTechnical += 1;
      legacyInternalDomainInAuth += 1;
    } else {
      emailDomainBuckets.externalNonTechnical += 1;
    }
  }

  let authLinkMissingCuentaUid = 0;
  let authLinkWhitespaceCuentaUid = 0;
  let authLinkDisabled = 0;
  let authLinkDanglingCuenta = 0;
  let authLinkOrphanFirebaseUid = 0;
  let googleOnlyLinkedWithoutPassword = 0;

  const validPasswordLinkCuentaUids = new Set<string>();
  const validGoogleLinkCuentaUids = new Set<string>();

  for (const link of params.authLinks || []) {
    const fbUid = String(link.firebaseUid || '').trim();
    if (link.activo === false) {
      authLinkDisabled += 1;
      continue;
    }
    if (typeof link.cuentaUid !== 'string' || link.cuentaUid.trim().length === 0) {
      authLinkMissingCuentaUid += 1;
      continue;
    }
    if (link.cuentaUid !== link.cuentaUid.trim()) {
      authLinkWhitespaceCuentaUid += 1;
      continue;
    }
    const targetCuentaUid = link.cuentaUid;
    if (!cuentasByUid.has(targetCuentaUid)) {
      authLinkDanglingCuenta += 1;
      continue;
    }
    const fbUser = fbByLocalId.get(fbUid);
    if (!fbUser) {
      authLinkOrphanFirebaseUid += 1;
      continue;
    }
    if (firebaseUserHasPasswordCredential(fbUser)) {
      validPasswordLinkCuentaUids.add(targetCuentaUid);
    } else if (firebaseUserHasGoogleProvider(fbUser)) {
      validGoogleLinkCuentaUids.add(targetCuentaUid);
    }
  }

  let firestoreCuentasActive = 0;
  let firestoreCuentasDisabled = 0;
  let firestoreAdminActive = 0;
  let firestoreUserActive = 0;
  let firestoreUgActive = 0;
  let firestoreUsActive = 0;
  let legacyMsTokenValidAfter = 0;
  let legacyUsernameNeedsNormalization = 0;
  let legacyInternalDomainInFirestoreCuentas = 0;

  const roleBreakdownActive = {
    ADMIN: 0,
    ROL_1: 0,
    ROL_2: 0,
    OTRO: 0,
  };
  const roleByCuentaUid = new Map<string, 'ADMIN' | 'ROL_1' | 'ROL_2' | 'OTRO'>();
  const alreadyPasswordCuentaUids = new Set<string>();

  const hashesInFirestore = {
    sha256V1: 0,
    pbkdf2Sha256: 0,
    standardScrypt: 0,
    noHash: 0,
    unsupportedHash: 0,
  };

  let alreadyActivePasswordDirect = 0;
  let alreadyActivePasswordViaAuthLink = 0;

  for (const acc of params.cuentas || []) {
    const uid = String(acc.uid || acc.id || '').trim();
    if (acc.activo === false) {
      firestoreCuentasDisabled += 1;
      continue;
    }
    firestoreCuentasActive += 1;
    const isAdminAcc = String(acc.rol || '').toUpperCase() === 'ADMIN';
    let roleKey: 'ADMIN' | 'ROL_1' | 'ROL_2' | 'OTRO' = 'OTRO';
    if (isAdminAcc) {
      firestoreAdminActive += 1;
      roleKey = 'ADMIN';
    } else {
      firestoreUserActive += 1;
      const persona = acc.personaId ? personasById.get(String(acc.personaId)) : undefined;
      const empleo = String(persona?.empleo || '').trim().toUpperCase();
      if (empleo === 'ROL 1' || empleo === 'ROL1') {
        roleKey = 'ROL_1';
      } else if (empleo === 'ROL 2' || empleo === 'ROL2') {
        roleKey = 'ROL_2';
      } else {
        const uNorm = resolveHistoricalAccountUsername(acc);
        if (uNorm.endsWith('rol1')) roleKey = 'ROL_1';
        else if (uNorm.endsWith('rol2')) roleKey = 'ROL_2';
        else roleKey = 'OTRO';
      }
    }
    roleBreakdownActive[roleKey] += 1;
    if (uid) roleByCuentaUid.set(uid, roleKey);

    const personaForUnit = acc.personaId ? personasById.get(String(acc.personaId)) : undefined;
    const isUs =
      String(acc.tipoServicio || '').toUpperCase() === 'US' ||
      String(personaForUnit?.tipoServicio || '').toUpperCase() === 'US' ||
      String(personaForUnit?.grupo || '').toUpperCase() === 'US_SEGURIDAD';
    if (isUs) firestoreUsActive += 1;
    else firestoreUgActive += 1;

    const accEmailLower = String(acc.email || '').trim().toLowerCase();
    if (accEmailLower.endsWith('@portal.local') || accEmailLower.endsWith('@portal.es')) {
      legacyInternalDomainInFirestoreCuentas += 1;
    }

    if (typeof acc.tokenValidAfter === 'number' && acc.tokenValidAfter >= 1e11) {
      legacyMsTokenValidAfter += 1;
    }
    if (typeof acc.username === 'string' && acc.username.trim().length > 0) {
      const normalized = resolveHistoricalAccountUsername({ username: acc.username });
      if (acc.username.trim() !== normalized) {
        legacyUsernameNeedsNormalization += 1;
      }
    }

    const cls = classifyHistoricalPasswordHash(acc);
    if (cls.kind === 'SHA256_V1') hashesInFirestore.sha256V1 += 1;
    else if (cls.kind === 'PBKDF2_SHA256') hashesInFirestore.pbkdf2Sha256 += 1;
    else if (cls.kind === 'STANDARD_SCRYPT') hashesInFirestore.standardScrypt += 1;
    else if (cls.kind === 'NO_HASH') hashesInFirestore.noHash += 1;
    else hashesInFirestore.unsupportedHash += 1;

    const directFb = fbByLocalId.get(uid);
    const hasDirectPassword = Boolean(directFb && firebaseUserHasPasswordCredential(directFb));
    const hasLinkedPassword = validPasswordLinkCuentaUids.has(uid);

    if (hasDirectPassword) {
      alreadyActivePasswordDirect += 1;
      if (uid) alreadyPasswordCuentaUids.add(uid);
    } else if (hasLinkedPassword) {
      alreadyActivePasswordViaAuthLink += 1;
      if (uid) alreadyPasswordCuentaUids.add(uid);
    } else if (validGoogleLinkCuentaUids.has(uid)) {
      googleOnlyLinkedWithoutPassword += 1;
    }
  }

  // Evaluamos con allowLinkedUidWhenLocalIdHasNoPassword=true para saber cuántas cuentas
  // conservan su contraseña incluso si un localId sin proveedor/sin correo ocupa el UID.
  const planStrict = buildSafeB1MigrationPlan({
    cuentas: params.cuentas || [],
    authLinks: params.authLinks || [],
    existingFirebaseUsers: params.existingFirebaseUsers || [],
    projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: false,
  });
  const planWithSafeLinks = buildSafeB1MigrationPlan({
    cuentas: params.cuentas || [],
    authLinks: params.authLinks || [],
    existingFirebaseUsers: params.existingFirebaseUsers || [],
    projectId,
    allowLinkedUidWhenLocalIdHasNoPassword: true,
  });

  const recoverableB1DirectUid = planStrict.batches.reduce((sum, b) => sum + b.users.length, 0);
  const recoverableB1Total = planWithSafeLinks.batches.reduce((sum, b) => sum + b.users.length, 0);
  const recoverableB1ViaAuthLink = Math.max(0, recoverableB1Total - recoverableB1DirectUid);

  const b1CuentaUids = new Set(planWithSafeLinks.authLinksToCreate.map((l) => l.cuentaUid));
  const b2CuentaUids = new Set(planWithSafeLinks.requiresB2Activation.map((r) => r.cuentaUid));

  const roleRecoveryBreakdown: AccountRecoveryDiagnosticSummary['roleRecoveryBreakdown'] = {
    ADMIN: { activeTotal: 0, alreadyActivePassword: 0, recoverableB1: 0, requiresB2: 0, otherOrBlocked: 0 },
    ROL_1: { activeTotal: 0, alreadyActivePassword: 0, recoverableB1: 0, requiresB2: 0, otherOrBlocked: 0 },
    ROL_2: { activeTotal: 0, alreadyActivePassword: 0, recoverableB1: 0, requiresB2: 0, otherOrBlocked: 0 },
    OTRO: { activeTotal: 0, alreadyActivePassword: 0, recoverableB1: 0, requiresB2: 0, otherOrBlocked: 0 },
  };
  for (const [uid, roleKey] of roleByCuentaUid.entries()) {
    const bucket = roleRecoveryBreakdown[roleKey];
    bucket.activeTotal += 1;
    if (alreadyPasswordCuentaUids.has(uid)) bucket.alreadyActivePassword += 1;
    else if (b1CuentaUids.has(uid)) bucket.recoverableB1 += 1;
    else if (b2CuentaUids.has(uid)) bucket.requiresB2 += 1;
    else bucket.otherOrBlocked += 1;
  }

  // Cuentas activas cuyo uid existe en Firebase Auth SIN contraseña y SIN ser cubiertas por B1 ni B2
  const existingLocalIdWithoutPassword = planWithSafeLinks.skippedExistingInFirebaseAuth.filter(
    (s) => s.reason === 'EXISTING_LOCAL_ID' && s.existingFirebaseHasPassword === false
  ).length;

  return {
    projectId,
    totals: {
      firestoreCuentasTotal: (params.cuentas || []).length,
      firestoreCuentasActive,
      firestoreCuentasDisabled,
      firestoreAdminActive,
      firestoreUserActive,
      firestoreUgActive,
      firestoreUsActive,
      firebaseAuthTotal: (params.existingFirebaseUsers || []).length,
      firebaseAuthPasswordCount: firebaseAuthBreakdown.password,
      firebaseAuthGoogleOnlyCount: firebaseAuthBreakdown.googleOnly,
      authLinksTotal: (params.authLinks || []).length,
    },
    firebaseAuthBreakdown,
    roleBreakdownActive,
    roleRecoveryBreakdown,
    emailDomainBuckets,
    firebaseAuthDomains,
    hashesInFirestore,
    recoveryStateActiveAccounts: {
      alreadyActivePasswordDirect,
      alreadyActivePasswordViaAuthLink,
      recoverableB1PreservingPassword: recoverableB1Total,
      recoverableB1DirectUid,
      recoverableB1ViaAuthLink,
      requiresB2IndividualReset: planWithSafeLinks.requiresB2Activation.length,
      existingLocalIdWithoutPassword,
      blockedCollisions: planWithSafeLinks.collisions.length,
    },
    discrepancies: {
      authLinkMissingCuentaUid,
      authLinkWhitespaceCuentaUid,
      authLinkDisabled,
      authLinkDanglingCuenta,
      authLinkOrphanFirebaseUid,
      googleOnlyLinkedWithoutPassword,
      legacyMsTokenValidAfter,
      legacyUsernameNeedsNormalization,
      legacyInternalDomainInAuth,
      legacyInternalDomainInFirestoreCuentas,
    },
    b1BatchesPreview: planWithSafeLinks.batches.map((b) => ({
      batchKey: b.batchKey,
      hashKind: b.hashKind,
      userCount: b.users.length,
      cliCommand: b.cliCommand,
    })),
  };
}

/**
 * Formatea un resumen 100 % anonimizado (únicamente totales agregados y clasificación
 * por tipo de autenticación y perfil; cero contraseñas, cero hashes, cero sales,
 * cero correos, cero dominios externos personales, cero nombres ni UIDs).
 */
export function formatAnonymizedDiagnosticReport(summary: AccountRecoveryDiagnosticSummary): string {
  const roleRows: Array<{ label: string; key: 'ADMIN' | 'ROL_1' | 'ROL_2' | 'OTRO' }> = [
    { label: 'ADMIN', key: 'ADMIN' },
    { label: 'ROL 1', key: 'ROL_1' },
    { label: 'ROL 2', key: 'ROL_2' },
    { label: 'OTRO', key: 'OTRO' },
  ];
  const roleRecoveryLines = roleRows.map(({ label, key }) => {
    const r = summary.roleRecoveryBreakdown[key];
    return `  - ${label}: activas=${r.activeTotal} | ya_password=${r.alreadyActivePassword} | B1_conserva_clave=${r.recoverableB1} | B2_individual=${r.requiresB2} | otras_o_bloqueadas=${r.otherOrBlocked}`;
  });

  const batchLines =
    summary.b1BatchesPreview.length > 0
      ? summary.b1BatchesPreview.map(
          (b) => `  - Algoritmo ${b.hashKind}: ${b.userCount} cuentas (simulación solo lectura; sin ejecución)`
        )
      : ['  - Ningún lote B1 aplicable (0 cuentas activas pendientes con hash importable).'];

  return [
    '=== DIAGNÓSTICO DE SOLO LECTURA (ANONIMIZADO — CERO DATOS PERSONALES) ===',
    `Proyecto: ${summary.projectId}`,
    '',
    '1. Totales agregados y clasificación por tipo de autenticación:',
    `  - Firestore /cuentas: ${summary.totals.firestoreCuentasTotal} total (${summary.totals.firestoreCuentasActive} activas, ${summary.totals.firestoreCuentasDisabled} desactivadas)`,
    `    · Por perfil (activas): ADMIN=${summary.roleBreakdownActive.ADMIN}, ROL 1=${summary.roleBreakdownActive.ROL_1}, ROL 2=${summary.roleBreakdownActive.ROL_2}, OTRO=${summary.roleBreakdownActive.OTRO}`,
    `    · Por unidad (activas): U.G.=${summary.totals.firestoreUgActive}, U.S.=${summary.totals.firestoreUsActive}`,
    `  - Firebase Authentication: ${summary.totals.firebaseAuthTotal} identidades (${summary.firebaseAuthBreakdown.disabledInFirebaseAuth} deshabilitadas)`,
    `    · Proveedor contraseña (Email/Password): ${summary.firebaseAuthBreakdown.password}`,
    `    · Solo Google (google.com): ${summary.firebaseAuthBreakdown.googleOnly}`,
    `    · Solo teléfono (phone): ${summary.firebaseAuthBreakdown.phoneOnly}`,
    `    · Otro proveedor federado: ${summary.firebaseAuthBreakdown.federatedOther}`,
    `    · Sin proveedor y sin correo (providerUserInfo=[] sin email/teléfono): ${summary.firebaseAuthBreakdown.noProviderNoEmailTotal}`,
    `        - Coinciden con UID de /cuentas: ${summary.firebaseAuthBreakdown.noProviderNoEmailMatchingCuentaUid}`,
    `        - Coinciden con /auth_links: ${summary.firebaseAuthBreakdown.noProviderNoEmailMatchingAuthLink}`,
    `        - Sin vínculo en /cuentas ni /auth_links: ${summary.firebaseAuthBreakdown.noProviderNoEmailUnlinked}`,
    `    · Con correo pero sin contraseña ni proveedor: ${summary.firebaseAuthBreakdown.emailNoPasswordNoProvider}`,
    `    · Categorías de dominio en Firebase Auth (anonimizadas):`,
    `        - Técnico canónico (@grupo.local): ${summary.emailDomainBuckets.canonicalTechnical}`,
    `        - Técnico heredado (@portal.local / @portal.es): ${summary.emailDomainBuckets.legacyTechnical}`,
    `        - Dominio externo (no técnico): ${summary.emailDomainBuckets.externalNonTechnical}`,
    `        - Sin correo: ${summary.emailDomainBuckets.withoutEmail}`,
    `  - Firestore /auth_links: ${summary.totals.authLinksTotal} documentos`,
    '',
    '2. Clasificación por perfil (cuentas activas):',
    ...roleRecoveryLines,
    '',
    '3. Hashes históricos en cuentas activas de /cuentas (solo recuentos):',
    `  - SHA-256 v1 (salt:password): ${summary.hashesInFirestore.sha256V1}`,
    `  - PBKDF2-SHA256: ${summary.hashesInFirestore.pbkdf2Sha256}`,
    `  - STANDARD_SCRYPT: ${summary.hashesInFirestore.standardScrypt}`,
    `  - Sin hash almacenado: ${summary.hashesInFirestore.noHash}`,
    `  - Formato no soportado: ${summary.hashesInFirestore.unsupportedHash}`,
    '',
    '4. Estado agregado de recuperación (cuentas activas):',
    `  - Ya activas con contraseña directa (localId === uid): ${summary.recoveryStateActiveAccounts.alreadyActivePasswordDirect}`,
    `  - Ya activas con contraseña vía /auth_links válido: ${summary.recoveryStateActiveAccounts.alreadyActivePasswordViaAuthLink}`,
    `  - Recuperables vía B1 conservando contraseña habitual: ${summary.recoveryStateActiveAccounts.recoverableB1PreservingPassword} (UID directo=${summary.recoveryStateActiveAccounts.recoverableB1DirectUid}, vía /auth_links sin sobrescribir=${summary.recoveryStateActiveAccounts.recoverableB1ViaAuthLink})`,
    `  - Requieren restablecimiento individual controlado (B2): ${summary.recoveryStateActiveAccounts.requiresB2IndividualReset}`,
    `  - Con UID existente en Firebase Auth sin contraseña (no B1): ${summary.recoveryStateActiveAccounts.existingLocalIdWithoutPassword}`,
    `  - Bloqueadas por colisión interna (revisión previa): ${summary.recoveryStateActiveAccounts.blockedCollisions}`,
    '',
    '5. Discrepancias agregadas detectadas entre /cuentas, /auth_links y Firebase Auth:',
    `  - auth_links sin cuentaUid: ${summary.discrepancies.authLinkMissingCuentaUid}`,
    `  - auth_links con espacios en cuentaUid: ${summary.discrepancies.authLinkWhitespaceCuentaUid}`,
    `  - auth_links desactivados (activo=false): ${summary.discrepancies.authLinkDisabled}`,
    `  - auth_links apuntando a cuenta inexistente: ${summary.discrepancies.authLinkDanglingCuenta}`,
    `  - auth_links huérfanos sin usuario en Firebase Auth: ${summary.discrepancies.authLinkOrphanFirebaseUid}`,
    `  - Cuentas vinculadas solo a Google sin identidad contraseña: ${summary.discrepancies.googleOnlyLinkedWithoutPassword}`,
    `  - tokenValidAfter heredado en milisegundos (13 dígitos): ${summary.discrepancies.legacyMsTokenValidAfter}`,
    `  - username con tildes/mayúsculas/espacios a normalizar: ${summary.discrepancies.legacyUsernameNeedsNormalization}`,
    `  - Identidades con dominio interno heredado en Firebase Auth (@portal.local / @portal.es): ${summary.discrepancies.legacyInternalDomainInAuth}`,
    `  - Cuentas con dominio interno heredado en Firestore /cuentas (@portal.local / @portal.es): ${summary.discrepancies.legacyInternalDomainInFirestoreCuentas}`,
    '',
    '6. Simulación de lotes B1 (solo memoria; sin ejecutar importación):',
    ...batchLines,
  ].join('\n');
}

function readCliArgValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function loadJsonArrayFile<T>(filePath: string, nestedKey?: string): T[] {
  const raw = JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
  if (Array.isArray(raw)) return raw as T[];
  if (nestedKey && Array.isArray(raw?.[nestedKey])) return raw[nestedKey] as T[];
  throw new Error(`El archivo ${filePath} no contiene un array JSON válido.`);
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
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(outDir, 0o700);
    } catch {
      // entornos sin POSIX chmod
    }
    const probe = buildIsolatedB1ProbeFixture();
    const outPath = path.join(outDir, 'probe_b1_isolated.json');
    fs.writeFileSync(outPath, JSON.stringify(probe.firebaseImportPayload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(outPath, 0o600);
    } catch {
      // entornos sin POSIX chmod
    }
    console.log('Sonda aislada B1 generada (sin tocar cuentas reales):', outPath);
    console.log('Equivalencia criptográfica local verificada:', probe.equivalenceVerified);
    console.log('Comando:', probe.importCommand);
    console.log('Limpieza posterior:', probe.cleanupInstruction);
  } else if (args.includes('--diagnose') || args.includes('--simulate')) {
    const cuentasPath = readCliArgValue(args, '--cuentas');
    const authExportPath = readCliArgValue(args, '--auth-export');
    const authLinksPath = readCliArgValue(args, '--auth-links');
    if (!cuentasPath || !authExportPath) {
      console.error(
        'Faltan parámetros obligatorios: --cuentas <archivo.json> --auth-export <auth_export_previo.json> [--auth-links <auth_links.json>]'
      );
      process.exit(1);
    }
    const cuentas = loadJsonArrayFile<HistoricalAccountInput>(cuentasPath, 'cuentas');
    const existingFirebaseUsers = loadJsonArrayFile<ExistingFirebaseAuthUserSummary>(
      authExportPath,
      'users'
    );
    const authLinks = authLinksPath
      ? loadJsonArrayFile<AuthLinkRecord>(authLinksPath, 'authLinks')
      : [];
    const summary = diagnoseAccountRecoveryReadOnly({
      cuentas,
      authLinks,
      existingFirebaseUsers,
    });
    console.log(formatAnonymizedDiagnosticReport(summary));

    if (args.includes('--simulate')) {
      const outDir = path.resolve(
        process.cwd(),
        readCliArgValue(args, '--out-dir') || 'tmp_b1_simulacion'
      );
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(outDir, 0o700);
      } catch {
        // entornos sin POSIX chmod
      }
      const plan = buildSafeB1MigrationPlan({
        cuentas,
        authLinks,
        existingFirebaseUsers,
      });
      for (const batch of plan.batches) {
        const dest = path.join(outDir, batch.fileName);
        fs.writeFileSync(dest, JSON.stringify({ users: batch.users }, null, 2), {
          encoding: 'utf8',
          mode: 0o600,
        });
        try {
          fs.chmodSync(dest, 0o600);
        } catch {
          // entornos sin POSIX chmod
        }
        console.log(`\n[SIMULACIÓN] Lote generado localmente (${batch.users.length} usuarios): ${dest}`);
      }
    }
  } else {
    console.log('Uso offline seguro:');
    console.log('  npx tsx scripts/prepararImportacionAuthB1.ts --generate-probe');
    console.log(
      '  npx tsx scripts/prepararImportacionAuthB1.ts --diagnose --cuentas <cuentas.json> --auth-export <auth_export.json> [--auth-links <auth_links.json>]'
    );
    console.log(
      '  npx tsx scripts/prepararImportacionAuthB1.ts --simulate --cuentas <cuentas.json> --auth-export <auth_export.json> [--auth-links <auth_links.json>]'
    );
  }
}

