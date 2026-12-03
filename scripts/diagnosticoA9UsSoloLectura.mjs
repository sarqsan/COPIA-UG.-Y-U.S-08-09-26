#!/usr/bin/env node
/**
 * Diagnóstico acotado de seis afectados comunicados.
 *
 * ESTRICTAMENTE DE SOLO LECTURA Y SIN BARRIDOS:
 *   - Peticiones HTTP: únicamente GET a documentos exactos de Firestore.
 *   - Firestore: hasta 24 lecturas en total para seis casos. No se descargan
 *     colecciones completas.
 *   - Firebase Auth: se lee un snapshot local mínimo de los UID declarados.
 *     No se llama a endpoints Auth remotos. La lectura Auth puntual por GET no
 *     está disponible; si el snapshot no contiene el UID, queda NO_RESUELTO.
 *   - Identidad: se resuelve sólo por cuentas.uid === Auth.localId, o por un
 *     único auth_links válido, activo e inequívoco para la cuenta.
 *   - Salida: anónima por índice de caso, sin nombres, apellidos, UID,
 *     correos, usernames ni tokens. Puerta fail-closed antes de imprimir.
 *   - No existe modo operador ni flujo A9/precheck ejecutable.
 *
 * Uso (desde la raíz del repo en Cloud Shell, con `gcloud auth login`):
 *   node scripts/diagnosticoA9UsSoloLectura.mjs \
 *     --afectados \
 *     --censo-afectados=/ruta/fuera/del/repo/manifiesto.json \
 *     --auth-snapshot=/ruta/fuera/del/repo/auth-snapshot.json
 *
 * Validación offline SIN producción ni datos reales:
 *   node scripts/diagnosticoA9UsSoloLectura.mjs --selftest
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROJECT_CONFIG_FILE = 'firebase-applet-config.json';
const NETWORK_TIMEOUT_MS = 20000;
const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';
const AFECTADOS = ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'];
// Presupuesto: por caso, cuentas(1) + persona(0..1) + auth_links(0..2)
// = 6 cuentas + 6 personas + 12 vínculos = 24 lecturas como máximo.
const MAX_FIRESTORE_READS = 24;
const MAX_AUTH_SNAPSHOT_RECORDS = 18;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const MAX_OUTPUT_LINES = 260;
const MAX_CANDIDATE_AUTH_UIDS = 2;
const UID_PATTERN = /^[A-Za-z0-9._@:-]{1,128}$/;
const COLLECTION_PATTERN = /^[A-Za-z0-9_-]+$/;

const FORBIDDEN_ENDPOINT_FRAGMENTS = [
  ':batchCreate', ':signUp', ':signInWithPassword', ':signInWithCustomToken',
  ':sendPasswordResetEmail', ':setAccountInfo', ':update', ':delete',
  ':batchWrite', ':commit', ':write', ':import', ':upload', ':sendOobCode',
  ':accounts:create', ':accounts:delete', ':accounts:update', ':accounts:lookup',
  ':batchGet', 'auth:export', '/sessions', '/accounts:',
  ':runQuery', ':runAggregationQuery', ':listCollectionIds', ':listDocuments',
  ':partitionQuery', ':batchGetDocuments', ':listen', ':write',
];

const FIRESTORE_DOCUMENT_URL_PATTERN = /^https:\/\/firestore\.googleapis\.com\/v1\/projects\/[A-Za-z0-9-]+\/databases\/[A-Za-z0-9_()-]+\/documents\/[A-Za-z0-9_-]+\/(?:[A-Za-z0-9._@-]|%[0-9A-Fa-f]{2})+$/;

// --------------------------------------------------------------------------
// Envoltura estricta de SOLO LECTURA
// --------------------------------------------------------------------------
async function readOnlyFetch(input, init = {}) {
  const method = String(init?.method || 'GET').toUpperCase();
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : String(input?.url || '');
  if (method !== 'GET') {
    throw new Error('Operación detenida: método bloqueado. Esta comprobación es exclusivamente GET.');
  }
  if (!FIRESTORE_DOCUMENT_URL_PATTERN.test(url)) {
    throw new Error('Operación detenida: sólo se permite GET de documentos exactos de Firestore.');
  }
  const rawId = url.slice(url.lastIndexOf('/') + 1);
  let decodedId = '';
  try {
    decodedId = decodeURIComponent(rawId);
  } catch {
    throw new Error('Operación detenida: identificador URL inválido.');
  }
  if (!UID_PATTERN.test(decodedId) || decodedId.includes('/') || decodedId.includes('?') || decodedId.includes('#')) {
    throw new Error('Operación detenida: el documento exacto no admite rutas, acciones ni parámetros.');
  }
  for (const fragment of FORBIDDEN_ENDPOINT_FRAGMENTS) {
    if (url.includes(fragment)) {
      throw new Error(`Operación detenida: endpoint bloqueado (${fragment}).`);
    }
  }
  return fetch(input, {
    ...init,
    method: 'GET',
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
}

// --------------------------------------------------------------------------
// Normalización idéntica al helper de producción
// --------------------------------------------------------------------------
const CANONICAL_DOMAIN = 'grupo.local';
const LEGACY_DOMAINS = ['portal.local', 'portal.es'];

function normalizeAccountUsername(raw) {
  return String(raw ?? '')
    .trim()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function resolveHistoricalAccountUsername(account) {
  const fromUsername = normalizeAccountUsername(account?.username);
  if (fromUsername) return fromUsername.includes('@') ? fromUsername.split('@')[0] : fromUsername;
  const fromEmail = normalizeAccountUsername(account?.email);
  if (fromEmail) return fromEmail.includes('@') ? fromEmail.split('@')[0] : fromEmail;
  return normalizeAccountUsername(account?.uid);
}

function buildCanonicalTechnicalEmailForAccount(account) {
  const username = resolveHistoricalAccountUsername(account);
  const clean = normalizeAccountUsername(username);
  if (!clean) return '';
  const localPart = clean.includes('@') ? clean.split('@')[0] : clean;
  return localPart ? `${localPart}@${CANONICAL_DOMAIN}` : '';
}

function buildLegacyTechnicalEmailCandidates(usernameOrRaw) {
  const clean = normalizeAccountUsername(usernameOrRaw);
  if (!clean) return [];
  const localPart = clean.includes('@') ? clean.split('@')[0] : clean;
  if (!localPart || !/^[a-z0-9._-]+$/.test(localPart)) return [];
  const canonical = `${localPart}@${CANONICAL_DOMAIN}`;
  const out = [];
  const push = (email) => {
    if (email && email !== canonical && !out.includes(email)) out.push(email);
  };
  for (const domain of LEGACY_DOMAINS) push(`${localPart}@${domain}`);
  const rol = localPart.match(/^([a-z0-9_-]+?)(rol1|rol2)$/);
  if (rol && rol[1] && !rol[1].endsWith('.')) {
    const dotted = `${rol[1]}.${rol[2]}`;
    push(`${dotted}@${CANONICAL_DOMAIN}`);
    for (const domain of LEGACY_DOMAINS) push(`${dotted}@${domain}`);
  }
  const dottedRol = localPart.match(/^([a-z0-9_-]+)\.(rol1|rol2)$/);
  if (dottedRol && dottedRol[1]) {
    const compact = `${dottedRol[1]}${dottedRol[2]}`;
    push(`${compact}@${CANONICAL_DOMAIN}`);
    for (const domain of LEGACY_DOMAINS) push(`${compact}@${domain}`);
  }
  return out;
}

// --------------------------------------------------------------------------
// Decodificación Firestore (sólo documentos individuales)
// --------------------------------------------------------------------------
function decodeFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return Boolean(value.booleanValue);
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return String(value.timestampValue);
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) return (value.arrayValue?.values || []).map(decodeFirestoreValue);
  if ('mapValue' in value) {
    const out = {};
    for (const [key, nested] of Object.entries(value.mapValue?.fields || {})) {
      out[key] = decodeFirestoreValue(nested);
    }
    return out;
  }
  return null;
}

function decodeFirestoreDocument(doc) {
  const name = String(doc?.name || '');
  const id = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : '';
  const data = {};
  for (const [key, value] of Object.entries(doc?.fields || {})) {
    data[key] = decodeFirestoreValue(value);
  }
  return { id, data };
}

// --------------------------------------------------------------------------
// Utilidades de validación y presupuesto
// --------------------------------------------------------------------------
function parseUid(value, label) {
  const uid = String(value ?? '').trim();
  if (!UID_PATTERN.test(uid)) throw new Error(`${label} inválido.`);
  return uid;
}

function assertSafeLocalInput(filePath, label) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error(`Falta ${label}. La ruta --afectados exige ficheros locales fuera del repositorio.`);
  }
  const resolved = path.resolve(filePath);
  const relative = path.relative(process.cwd(), resolved);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    throw new Error(`${label} debe estar FUERA del repositorio para no versionar identificadores reales.`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`No encuentro ${label}. No se realiza ninguna consulta remota.`);
  }
  return resolved;
}

function parseAffectedManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Manifiesto inválido: se esperaba un objeto.');
  }
  const projectId = String(raw.projectId || '').trim();
  if (!projectId || !/^[a-z0-9-]{4,64}$/.test(projectId)) {
    throw new Error('Manifiesto inválido: projectId ausente o no válido.');
  }
  const list = Array.isArray(raw.casos) ? raw.casos : [];
  if (list.length !== AFECTADOS.length) {
    throw new Error(`El manifiesto debe contener exactamente ${AFECTADOS.length} casos.`);
  }
  const seenAccounts = new Set();
  const seenAuth = new Set();
  const errors = [];
  const casos = list.map((entry, index) => {
    const expectedCase = AFECTADOS[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`Caso ${index + 1} inválido.`);
      return {
        caso: expectedCase,
        cuentaUid: '',
        authUids: [],
        authUidsCompletos: false,
      };
    }
    const caseLabel = String(entry.caso || '').trim().toUpperCase();
    if (caseLabel !== expectedCase) errors.push(`Caso ${index + 1} fuera del orden requerido.`);
    let cuentaUid = '';
    let authUids = [];
    try {
      cuentaUid = parseUid(entry.cuentaUid, `cuentaUid del caso ${index + 1}`);
      if (seenAccounts.has(cuentaUid)) errors.push(`Cuenta duplicada en caso ${index + 1}.`);
      seenAccounts.add(cuentaUid);
      if (entry.authUids !== undefined && !Array.isArray(entry.authUids)) {
        errors.push(`authUids del caso ${index + 1} debe ser un array si se declara.`);
      }
      const rawAuthUids = Array.isArray(entry.authUids) ? entry.authUids : [];
      if (rawAuthUids.length > MAX_CANDIDATE_AUTH_UIDS) {
        errors.push(`Máximo ${MAX_CANDIDATE_AUTH_UIDS} authUids candidatos por caso.`);
      }
      authUids = rawAuthUids.map((uid, candidateIndex) =>
        parseUid(uid, `authUids[${candidateIndex}] del caso ${index + 1}`));
      for (const uid of authUids) {
        if (seenAuth.has(uid)) errors.push(`UID Auth candidato duplicado entre casos.`);
        seenAuth.add(uid);
      }
    } catch (error) {
      errors.push(String(error?.message || error));
    }
    const authUidsCompletos = entry.authUidsCompletos === true;
    return { caso: expectedCase, cuentaUid, authUids, authUidsCompletos };
  });
  if (errors.length > 0) throw new Error(`Manifiesto inválido: ${errors.join(' ')}`);
  return { projectId, casos };
}

function createReadBudget(limit = MAX_FIRESTORE_READS) {
  let used = 0;
  return {
    get used() { return used; },
    consume(count = 1) {
      used += count;
      if (used > limit) throw new Error('Presupuesto de lecturas agotado. Operación detenida sin barridos.');
    },
  };
}

function createFirestoreDocumentReader({ cfg, token, readOnly, budget }) {
  const base = `${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents`;
  const calls = [];
  const cache = new Map();
  const readDocument = async (collection, id) => {
    const safeCollection = String(collection || '').trim();
    const safeId = String(id || '').trim();
    if (!COLLECTION_PATTERN.test(safeCollection) || !UID_PATTERN.test(safeId)
      || safeId.includes('/') || safeId.includes('?') || safeId.includes('#')) {
      throw new Error('Identificador de documento no válido.');
    }
    const cacheKey = `${safeCollection}/${safeId}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    budget.consume(1);
    const url = `${base}/${safeCollection}/${encodeURIComponent(safeId)}`;
    calls.push({ method: 'GET', url });
    const pending = (async () => {
      let response;
      try {
        response = await readOnly(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': cfg.projectId },
        });
      } catch {
        throw new Error('CONSULTA_FALLIDA');
      }
      if (response.status === 404) return { exists: false, id: safeId, data: null };
      if (!response.ok) throw new Error(`CONSULTA_HTTP_${response.status}`);
      let json;
      try {
        json = await response.json();
      } catch {
        throw new Error('RESPUESTA_INVALIDA');
      }
      if (!json || typeof json !== 'object' || typeof json.name !== 'string') {
        throw new Error('RESPUESTA_INVALIDA');
      }
      const decoded = decodeFirestoreDocument(json);
      const expectedSuffix = `/${safeCollection}/${safeId}`;
      if (!String(json.name).endsWith(expectedSuffix)) throw new Error('DOCUMENTO_NO_ESPERADO');
      return { exists: true, id: decoded.id, data: decoded.data };
    })();
    cache.set(cacheKey, pending);
    try {
      return await pending;
    } catch (error) {
      cache.delete(cacheKey);
      throw error;
    }
  };
  return { readDocument, calls };
}

function parseAuthSnapshot(raw, manifest) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('El snapshot Auth debe ser un objeto con projectId y records.');
  }
  if (String(raw.projectId || '').trim() !== String(manifest.projectId || '').trim()) {
    throw new Error('El snapshot Auth declara un proyecto distinto del manifiesto.');
  }
  if (!Array.isArray(raw.records)) throw new Error('El snapshot Auth debe contener records[].');
  if (raw.records.length > MAX_AUTH_SNAPSHOT_RECORDS) {
    throw new Error(`El snapshot Auth supera el máximo de ${MAX_AUTH_SNAPSHOT_RECORDS} registros.`);
  }

  const allowedUids = new Set();
  for (const caso of manifest.casos) {
    allowedUids.add(caso.cuentaUid);
    for (const uid of caso.authUids) allowedUids.add(uid);
  }
  const byUid = new Map();
  for (const record of raw.records) {
    const uid = parseUid(record?.localId, 'localId del snapshot Auth');
    if (byUid.has(uid)) throw new Error('El snapshot Auth contiene UID duplicados.');
    if (!allowedUids.has(uid)) {
      throw new Error('El snapshot Auth contiene un UID ajeno a los seis casos declarados. Entrada rechazada.');
    }
    const emailSha256 = String(record?.emailSha256 || '').trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(emailSha256)) {
      throw new Error('Cada registro Auth exige emailSha256 (hash del correo normalizado).');
    }
    if (typeof record?.disabled !== 'boolean') {
      throw new Error('Cada registro Auth exige disabled booleano.');
    }
    if (!Number.isInteger(record?.passwordConfigured) || ![0, 1].includes(record.passwordConfigured)) {
      throw new Error('Cada registro Auth exige passwordConfigured 0/1.');
    }
    for (const field of ['googleLinked', 'phoneLinked', 'otherProvider']) {
      if (!Number.isInteger(record?.[field]) || ![0, 1].includes(record[field])) {
        throw new Error(`Cada registro Auth exige ${field} 0/1.`);
      }
    }
    byUid.set(uid, {
      localId: uid,
      emailSha256,
      disabled: record.disabled,
      passwordConfigured: record.passwordConfigured === 1,
      googleLinked: record.googleLinked === 1,
      phoneLinked: record.phoneLinked === 1,
      otherProvider: record.otherProvider === 1,
      emailLocalPartLength: Number.isInteger(record.emailLocalPartLength)
        && record.emailLocalPartLength >= 0
        && record.emailLocalPartLength <= 320
        ? record.emailLocalPartLength
        : null,
    });
  }
  return { byUid, total: byUid.size, projectId: String(raw.projectId).trim() };
}

function loadAuthSnapshot(filePath, manifest, label = 'el snapshot Auth') {
  const resolved = assertSafeLocalInput(filePath, label);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error('El snapshot Auth local no es JSON válido.');
  }
  return parseAuthSnapshot(raw, manifest);
}

function authRecordProviderFlags(record) {
  return {
    password: record?.passwordConfigured === true,
    google: record?.googleLinked === true,
    phone: record?.phoneLinked === true,
    other: record?.otherProvider === true,
  };
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function resolveAuthEmailAgainstLocal(record, canonical, fallbacks) {
  const expected = [canonical, ...fallbacks]
    .map((email) => String(email || '').trim().toLowerCase())
    .filter(Boolean);
  const hash = String(record?.emailSha256 || '').trim().toLowerCase();
  for (let index = 0; index < expected.length; index += 1) {
    if (sha256Hex(expected[index]) === hash) {
      return {
        exact: index === 0,
        fallbackIndex: index === 0 ? -1 : index - 1,
        matched: true,
      };
    }
  }
  return { exact: false, fallbackIndex: -1, matched: false };
}

function uniqueLinkResolution(links, expectedCuentaUid) {
  const valid = [];
  const invalid = [];
  for (const link of links) {
    if (!link?.exists) continue;
    const linkCuentaUid = String(link.data?.cuentaUid || '').trim();
    const active = link.data?.activo !== false;
    const matches = linkCuentaUid === expectedCuentaUid;
    if (active && matches) valid.push(link);
    else invalid.push({ active, matches });
  }
  if (valid.length > 1) return { kind: 'AMBIGUO', reason: 'VINCULOS_DUPLICADOS' };
  if (valid.length === 1 && invalid.length > 0) {
    return { kind: 'AMBIGUO', reason: 'VINCULOS_CONTRADICTORIOS' };
  }
  if (valid.length === 0) {
    return {
      kind: 'NO_RESUELTO',
      reason: invalid.length
        ? 'VINCULO_INVALIDO_ENTRE_CANDIDATOS'
        : 'SIN_CANDIDATOS_AUTH_DECLARADOS',
    };
  }
  return { kind: 'OK', link: valid[0] };
}

function noIdentityLines(reason) {
  return [
    `  diagnostico: ${reason}`,
    '  identidadAuthResueltaEnVivo: false',
    '  q5_viaResolucion: ninguna',
    '  q1_authEmailCoincideCanonicoNormalizado: no_verificable',
    '  qX_ningunCandidatoCoincide: no_verificable',
    '  q2_dominioBucket: no_verificable',
    '  q4_fallbacksCoinciden: no_verificable',
    '  q4_fallbackCoincidenteIndex: -1',
    '  q5_passwordConfigurada_declarada: no_verificable',
    '  q5_googleVinculado_declarado: no_verificable',
    '  q5_authDisabled_declarado: no_verificable',
    '  q5_vinculoAuthLinkActivo: n/a',
    '  q5_vinculoApuntaAEstaCuenta: n/a',
    '  q5_vinculoUnicoEntreCandidatosDeclarados: false',
  ];
}

async function buildAffectedCaseReport(caso, index, deps) {
  const { readDocument, authSnapshot, budget } = deps;
  const lines = [`afectado_${index + 1}: caso_${index + 1}`];
  const sensitive = [caso.caso, caso.cuentaUid, ...(caso.authUids || [])];
  const readsAtStart = budget.used;
  const readsForCase = () => budget.used - readsAtStart;

  const accountDoc = await readDocument('cuentas', caso.cuentaUid);
  if (!accountDoc.exists) {
    lines.push(...noIdentityLines('NO_RESUELTO_CUENTA_INEXISTENTE'));
    return { lines, sensitive };
  }
  const cuenta = { id: accountDoc.id, ...accountDoc.data };
  const cuentaUid = String(cuenta.uid || accountDoc.id || '').trim();
  if (cuentaUid !== caso.cuentaUid) {
    lines.push(...noIdentityLines('AMBIGUO_UID_CUENTA_NO_COINCIDE'));
    return { lines, sensitive };
  }

  let persona = null;
  const personaId = String(cuenta.personaId || '').trim();
  if (personaId) {
    const personaDoc = await readDocument('personas', personaId);
    if (personaDoc.exists) persona = { id: personaDoc.id, ...personaDoc.data };
    sensitive.push(personaId);
  }
  const isUsDirect = String(cuenta.tipoServicio || '').toUpperCase() === 'US';
  const isUsPersona = String(persona?.tipoServicio || '').toUpperCase() === 'US'
    || String(persona?.grupo || '').toUpperCase() === 'US_SEGURIDAD';
  const personaDocumentoResuelto = !personaId ? 'n/a' : Boolean(persona);
  const unidad = isUsDirect
    ? 'US'
    : persona
      ? (isUsPersona ? 'US' : 'UG')
      : 'no_verificable_sin_persona';
  const cuentaActivo = cuenta.activo !== false;
  const accesoSuspendido = cuenta.accesoSuspendido === true;
  const requiereCambioCredenciales = cuenta.requiereCambioCredenciales === true;
  const tokenValidAfterPresente = cuenta.tokenValidAfter !== undefined
    && cuenta.tokenValidAfter !== null
    && cuenta.tokenValidAfter !== '';
  const tokenValidAfterPresenteOut = tokenValidAfterPresente === true;

  const directAuth = authSnapshot.byUid.get(cuentaUid) || null;
  let authRecord = null;
  let via = 'ninguna';
  let link = null;

  if (directAuth) {
    if (String(directAuth.localId || '').trim() !== cuentaUid) {
      lines.push(...noIdentityLines('AMBIGUO_UID_AUTH_NO_COINCIDE'));
      return { lines, sensitive };
    }
    authRecord = directAuth;
    via = 'directo';
  } else {
    const expectedAuthCandidates = Array.from(new Set(caso.authUids || []));
    if (expectedAuthCandidates.length === 0) {
      lines.push(...noIdentityLines('NO_RESUELTO_SIN_REGISTRO_AUTH_DIRECTO_EN_SNAPSHOT'));
      lines.push('  causa: SNAPSHOT_SIN_REGISTRO_PARA_CUENTA_UID');
      lines.push(`  unidad: ${unidad}`);
      lines.push(`  personaDocumentoResuelto: ${personaDocumentoResuelto}`);
      lines.push(`  cuentaActivo: ${cuentaActivo}`);
      lines.push(`  accesoSuspendido: ${accesoSuspendido}`);
      lines.push(`  requiereCambioCredenciales: ${requiereCambioCredenciales}`);
      lines.push(`  tokenValidAfterPresente: ${tokenValidAfterPresenteOut}`);
      lines.push(`  lecturasFirestoreCaso: ${readsForCase()}`);
      return { lines, sensitive };
    }
    if (!caso.authUidsCompletos) {
      lines.push(...noIdentityLines('NO_RESUELTO_CANDIDATOS_AUTH_NO_CERTIFICADOS'));
      lines.push('  causa: CANDIDATOS_AUTH_SIN_CERTIFICACION_DE_COMPLETITUD');
      lines.push('  q5_vinculosUnicosSoloEntreCandidatosDeclarados: false');
      lines.push(`  unidad: ${unidad}`);
      lines.push(`  personaDocumentoResuelto: ${personaDocumentoResuelto}`);
      lines.push(`  cuentaActivo: ${cuentaActivo}`);
      lines.push(`  accesoSuspendido: ${accesoSuspendido}`);
      lines.push(`  requiereCambioCredenciales: ${requiereCambioCredenciales}`);
      lines.push(`  tokenValidAfterPresente: ${tokenValidAfterPresenteOut}`);
      lines.push(`  lecturasFirestoreCaso: ${readsForCase()}`);
      return { lines, sensitive };
    }
    const candidateLinks = [];
    for (const uid of Array.from(new Set(caso.authUids || [])).slice(0, MAX_CANDIDATE_AUTH_UIDS)) {
      candidateLinks.push(await readDocument('auth_links', uid));
    }
    const resolution = uniqueLinkResolution(candidateLinks, cuentaUid);
    if (resolution.kind !== 'OK') {
      lines.push(...noIdentityLines(resolution.kind));
      lines.push(`  causa: ${resolution.reason}`);
      lines.push(`  unidad: ${unidad}`);
      lines.push(`  personaDocumentoResuelto: ${personaDocumentoResuelto}`);
      lines.push(`  cuentaActivo: ${cuentaActivo}`);
      lines.push(`  accesoSuspendido: ${accesoSuspendido}`);
      lines.push(`  requiereCambioCredenciales: ${requiereCambioCredenciales}`);
      lines.push(`  tokenValidAfterPresente: ${tokenValidAfterPresenteOut}`);
      lines.push(`  lecturasFirestoreCaso: ${readsForCase()}`);
      return { lines, sensitive };
    }
    link = resolution.link;
    const linkedUid = String(link.id || '').trim();
    if (!UID_PATTERN.test(linkedUid)) {
      lines.push(...noIdentityLines('NO_RESUELTO_UID_VINCULO_INVALIDO'));
      return { lines, sensitive };
    }
    const linkedAuth = authSnapshot.byUid.get(linkedUid) || null;
    if (!linkedAuth) {
      lines.push(...noIdentityLines('NO_RESUELTO_IDENTIDAD_AUTH_AUSENTE'));
      lines.push('  q5_vinculoAuthLinkActivo: true');
      lines.push('  q5_vinculoApuntaAEstaCuenta: true');
      lines.push(`  unidad: ${unidad}`);
      lines.push(`  personaDocumentoResuelto: ${personaDocumentoResuelto}`);
      lines.push(`  cuentaActivo: ${cuentaActivo}`);
      lines.push(`  accesoSuspendido: ${accesoSuspendido}`);
      lines.push(`  requiereCambioCredenciales: ${requiereCambioCredenciales}`);
      lines.push(`  tokenValidAfterPresente: ${tokenValidAfterPresenteOut}`);
      lines.push(`  lecturasFirestoreCaso: ${readsForCase()}`);
      return { lines, sensitive };
    }
    authRecord = linkedAuth;
    via = 'auth_link';
  }

  const canonical = buildCanonicalTechnicalEmailForAccount(cuenta).toLowerCase();
  const fallbacks = buildLegacyTechnicalEmailCandidates(
    resolveHistoricalAccountUsername(cuenta)
  ).map((fallback) => fallback.toLowerCase());
  const emailMatch = resolveAuthEmailAgainstLocal(authRecord, canonical, fallbacks);
  const authLocalLength = Number.isInteger(authRecord?.emailLocalPartLength)
    ? authRecord.emailLocalPartLength
    : null;
  const canonLocal = canonical.split('@')[0] || '';
  const storedUsername = String(cuenta.username ?? '');
  const providers = authRecordProviderFlags(authRecord);
  const authDisabled = authRecord?.disabled === true;

  sensitive.push(
    authRecord?.localId,
    canonical,
    cuenta.username,
    cuenta.email,
    cuenta.nombre,
    link?.id,
    link?.data?.cuentaUid,
    link?.data?.technicalEmail
  );

  lines.push(
    '  diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO',
    '  identidadAuthResueltaEnVivo: false',
    '  identidadDeclaradaEnSnapshot: true',
    '  authFuente: SNAPSHOT_LOCAL_DECLARADO',
    '  authVerificadoEnVivo: false',
    `  q5_viaResolucion: ${via}`,
    `  unidad: ${unidad}`,
    `  personaDocumentoResuelto: ${personaDocumentoResuelto}`,
    `  q1_authEmailCoincideCanonicoNormalizado: ${emailMatch.exact}`,
    `  qX_ningunCandidatoCoincide: ${!emailMatch.matched}`,
    `  q2_longitudLocalPartIgualNoCanonico: ${
      authLocalLength !== null && authLocalLength === canonLocal.length && !emailMatch.exact
    }`,
    `  q2_dominioBucket: ${
      emailMatch.matched
        ? (emailMatch.exact ? canonical : fallbacks[emailMatch.fallbackIndex]).split('@')[1]
        : 'no_verificable'
    }`,
    `  q3_coincideTrasNfdSinDiacriticos: no_verificable_sin_email`,
    `  q3_soloMayusculas: no_verificable_sin_email`,
    `  q3_coincideTrasQuitarPuntos: no_verificable_sin_email`,
    `  q3_localPartNoAscii: no_verificable_sin_email`,
    `  q3_localPartContieneEnyeOCombinatorios: no_verificable_sin_email`,
    `  q3_usernameAlmacenadoTeniaEspacios: ${
      /\s/.test(storedUsername.trim())
    }`,
    `  q3_usernameAlmacenadoTeniaDiacriticos: ${
      /[^\x00-\x7F]/.test(storedUsername)
      || /[̀-ͯ]/.test(storedUsername.normalize('NFD'))
    }`,
    `  q3_longitudLocalPartDelta: ${
      authLocalLength === null ? 'no_verificable_sin_email' : authLocalLength - canonLocal.length
    }`,
    `  q4_fallbacksCoinciden: [${fallbacks.map((_, index) => emailMatch.fallbackIndex === index).join(',')}]`,
    `  q4_fallbacksEvaluados: ${fallbacks.length}`,
    `  q4_fallbackCoincidenteIndex: ${emailMatch.fallbackIndex}`,
    `  q5_passwordConfigurada_declarada: ${providers.password}`,
    `  q5_googleVinculado_declarado: ${providers.google}`,
    `  q5_authDisabled_declarado: ${authDisabled}`,
    `  q5_vinculoAuthLinkActivo: ${link ? link.data?.activo !== false : 'n/a'}`,
    `  q5_vinculoUnicoEntreCandidatosDeclarados: ${
      via === 'auth_link' ? true : 'n/a'
    }`,
    `  q5_vinculoApuntaAEstaCuenta: ${
      link ? String(link.data?.cuentaUid || '').trim() === cuentaUid : 'n/a'
    }`,
    `  cuentaActivo: ${cuentaActivo}`,
    `  accesoSuspendido: ${accesoSuspendido}`,
    `  requiereCambioCredenciales: ${requiereCambioCredenciales}`,
    `  tokenValidAfterPresente: ${tokenValidAfterPresenteOut}`,
    `  bloqueoAccesoSegunCuenta: ${
      !cuentaActivo || accesoSuspendido ? 'SI' : 'NO_SEGUN_CUENTA_AUTH_NO_VERIFICADO'
    }`,
    `  lecturasFirestoreCaso: ${readsForCase()}`
  );
  return { lines, sensitive };
}

async function affectedAnalysis({ manifest, authSnapshot, cfg, token, readOnly, budget }) {
  if (String(manifest?.projectId || '') !== String(cfg?.projectId || '')) {
    throw new Error('El projectId del manifiesto no coincide con la configuración. Sin consultas remotas.');
  }
  if (String(authSnapshot?.projectId || '') !== String(manifest?.projectId || '')) {
    throw new Error('El projectId del snapshot no coincide con el manifiesto. Sin consultas remotas.');
  }
  const { readDocument, calls } = createFirestoreDocumentReader({ cfg, token, readOnly, budget });
  const lines = [
    'DIAGNÓSTICO DE AFECTADOS — 6 casos comunicados (identidad anónima por índice)',
    'MODO: SOLO LECTURA · SIN BARRIDOS · SALIDA ANONIMIZADA',
    `maximoLecturasFirestore: ${MAX_FIRESTORE_READS}`,
    `afectados_total: ${AFECTADOS.length}`,
  ];
  const sensitive = [];
  const seenAccounts = new Set();
  for (let index = 0; index < manifest.casos.length; index += 1) {
    const caso = manifest.casos[index];
    if (seenAccounts.has(caso.cuentaUid)) {
      lines.push(
        `afectado_${index + 1}: caso_${index + 1}`,
        '  diagnostico: AMBIGUO_CUENTA_DUPLICADA_EN_MANIFIESTO'
      );
      continue;
    }
    seenAccounts.add(caso.cuentaUid);
    const probe = await buildAffectedCaseReport(caso, index, {
      readDocument,
      authSnapshot,
      budget,
    });
    lines.push(...probe.lines);
    sensitive.push(...probe.sensitive);
    if (lines.length > MAX_OUTPUT_LINES) {
      throw new Error('Límite de salida superado. Resultado inesperado; se suprime.');
    }
  }
  if (budget.used > MAX_FIRESTORE_READS) throw new Error('Límite de lecturas superado.');
  if (calls.some((call) => call.method !== 'GET')) throw new Error('Método inesperado.');
  lines.push(`lecturasFirestoreTotales: ${budget.used}`);
  return { text: lines.join('\n'), sensible: sensitive, calls };
}

// --------------------------------------------------------------------------
// Puerta de anonimización fail-closed
// --------------------------------------------------------------------------
function assertAnonymized(text, sensitiveNeedles) {
  const lower = text.toLowerCase();
  if (/[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]{2,}\.[A-Za-z]{2,}/.test(text)) {
    throw new Error('PUERTA DE ANONIMIZACIÓN: la salida contiene una dirección de correo. Salida suprimida.');
  }
  for (const needle of sensitiveNeedles) {
    const normalized = String(needle || '').trim().toLowerCase();
    if (normalized.length >= 4 && lower.includes(normalized)) {
      throw new Error('PUERTA DE ANONIMIZACIÓN: la salida contiene un identificador real. Salida suprimida.');
    }
  }
  for (const caso of AFECTADOS) {
    if (lower.includes(caso.toLowerCase())) {
      throw new Error('PUERTA DE ANONIMIZACIÓN: la salida contiene un apellido. Salida suprimida.');
    }
  }
}

// --------------------------------------------------------------------------
// Selftest offline (fixture sintética; NO toca red ni producción)
// --------------------------------------------------------------------------
function syntheticFirestoreDoc(collection, id, fields) {
  return {
    name: `projects/synthetic/databases/(default)/documents/${collection}/${id}`,
    fields: Object.fromEntries(
      Object.entries(fields).map(([key, value]) => {
        if (value === null) return [key, { nullValue: null }];
        if (typeof value === 'boolean') return [key, { booleanValue: value }];
        if (typeof value === 'number') return [key, { integerValue: String(value) }];
        return [key, { stringValue: String(value) }];
      })
    ),
  };
}

async function selftest() {
  let failed = false;
  const expect = (condition, label) => {
    if (!condition) {
      console.error(`SELFTEST FAIL: ${label}`);
      failed = true;
    }
  };
  const expectThrows = (fn, label) => {
    try {
      fn();
      expect(false, `${label} (no lanzó)`);
    } catch {
      expect(true, label);
    }
  };

  // Normalización equivalente al helper de producción.
  expect(buildCanonicalTechnicalEmailForAccount({ username: 'García Rol1' }) === 'garciarol1@grupo.local', 'canónico NFD+minúsculas+sin espacios');
  expect(JSON.stringify(buildLegacyTechnicalEmailCandidates('garciarol1')) === JSON.stringify(['garciarol1@portal.local', 'garciarol1@portal.es', 'garcia.rol1@grupo.local', 'garcia.rol1@portal.local', 'garcia.rol1@portal.es']), 'fallbacks sintéticos');
  expect(normalizeAccountUsername('Niño ROL2') === 'ninorol2', 'ñ y espacios');

  // Manifiesto sintético: seis casos con identificadores inequívocos.
  const syntheticCaseNames = ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'];
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: syntheticCaseNames.map((caso, index) => ({
      caso,
      cuentaUid: `syn-account-${index + 1}`,
      authUids: index === 1 ? ['syn-auth-candidate-2'] : [],
    })),
  });
  expect(manifest.casos.length === 6, 'manifiesto seis casos');
  expectThrows(() => parseAffectedManifest({ casos: manifest.casos.slice(0, 5) }), 'manifiesto incompleto bloqueado');
  expectThrows(() => parseAffectedManifest({ projectId: 'synthetic-project', casos: manifest.casos.slice(0, 5) }), 'manifiesto incompleto con proyecto bloqueado');
  expectThrows(() => parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: manifest.casos.map((caso, index) => index === 1
      ? { ...caso, cuentaUid: manifest.casos[0].cuentaUid }
      : caso),
  }), 'cuenta duplicada bloqueada en manifiesto');

  const authSnapshot = {
    projectId: 'synthetic-project',
    byUid: new Map([
      ['syn-account-1', {
        localId: 'syn-account-1',
        emailSha256: sha256Hex('synthetic.uno@portal.local'),
        emailLocalPartLength: 'synthetic.uno'.length,
        disabled: false,
        passwordConfigured: true,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }],
      ['syn-auth-candidate-2', {
        localId: 'syn-auth-candidate-2',
        emailSha256: sha256Hex('syntheticdos@portal.es'),
        emailLocalPartLength: 'syntheticdos'.length,
        disabled: false,
        passwordConfigured: true,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }],
      ['syn-account-6', {
        localId: 'syn-account-6',
        emailSha256: sha256Hex('syntheticsix@grupo.local'),
        emailLocalPartLength: 'syntheticsix'.length,
        disabled: false,
        passwordConfigured: true,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }],
    ]),
    total: 3,
  };

  const cuentas = new Map([
    ['syn-account-1', { uid: 'syn-account-1', username: 'synthetic.uno', tipoServicio: 'US', activo: true }],
    ['syn-account-2', { uid: 'syn-account-2', username: 'syntheticdos', personaId: 'syn-person-2', tipoServicio: 'UG', activo: true }],
    ['syn-account-3', { uid: 'syn-account-3', username: 'synthetictres', tipoServicio: 'US', activo: true }],
    ['syn-account-4', { uid: 'syn-account-4', username: 'synthetichu', tipoServicio: 'US', activo: true }],
    ['syn-account-5', { uid: 'syn-account-5', username: 'synthetichu', tipoServicio: 'US', activo: true, accesoSuspendido: true }],
    ['syn-account-6', { uid: 'syn-account-6', username: 'syntheticsix', tipoServicio: 'UG', activo: false }],
  ]);
  const personas = new Map([
    ['syn-person-2', { tipoServicio: 'UG', grupo: 'GUARDIA' }],
  ]);
  const authLinks = new Map([
    ['syn-auth-candidate-2', { cuentaUid: 'syn-account-2', activo: true }],
    ['syn-auth-duplicate-a', { cuentaUid: 'syn-account-4', activo: true }],
    ['syn-auth-duplicate-b', { cuentaUid: 'syn-account-4', activo: true }],
    ['syn-auth-contradictory', { cuentaUid: 'syn-account-5', activo: true }],
    ['syn-auth-contradictory-2', { cuentaUid: 'syn-account-5', activo: false }],
  ]);

  const seenReads = [];
  const readOnly = async (url, init) => {
    if (init?.method !== 'GET') throw new Error('método no GET en selftest');
    seenReads.push(url);
    if (url.includes('/documents/cuentas/')) {
      const id = decodeURIComponent(url.split('/documents/cuentas/')[1]);
      const data = cuentas.get(id);
      if (!data) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(syntheticFirestoreDoc('cuentas', id, data)), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/documents/personas/')) {
      const id = decodeURIComponent(url.split('/documents/personas/')[1]);
      const data = personas.get(id);
      if (!data) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(syntheticFirestoreDoc('personas', id, data)), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/documents/auth_links/')) {
      const id = decodeURIComponent(url.split('/documents/auth_links/')[1]);
      const data = authLinks.get(id);
      if (!data) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(syntheticFirestoreDoc('auth_links', id, data)), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('URL inesperada en selftest');
  };

  const affectedManifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: [
      { caso: 'PARRES', cuentaUid: 'syn-account-1' },
      { caso: 'GALLEGO', cuentaUid: 'syn-account-2', authUids: ['syn-auth-candidate-2'], authUidsCompletos: true },
      { caso: 'LEON_SALAS', cuentaUid: 'syn-account-3' },
      { caso: 'MIRA', cuentaUid: 'syn-account-4', authUids: ['syn-auth-duplicate-a', 'syn-auth-duplicate-b'], authUidsCompletos: true },
      { caso: 'GIMENEZ', cuentaUid: 'syn-account-5', authUids: ['syn-auth-contradictory', 'syn-auth-contradictory-2'], authUidsCompletos: true },
      { caso: 'RAMOS', cuentaUid: 'syn-account-6' },
    ],
  });
  const budget = createReadBudget(MAX_FIRESTORE_READS);
  const result = await affectedAnalysis({
    manifest: affectedManifest,
    authSnapshot,
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    readOnly,
    budget,
  });
  assertAnonymized(result.text, [...result.sensible, 'synthetic-token']);
  expect(result.text.includes('afectado_1: caso_1'), 'índice caso 1');
  expect(result.text.includes('afectado_1: caso_1\n  diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO\n  identidadAuthResueltaEnVivo: false\n  identidadDeclaradaEnSnapshot: true\n  authFuente: SNAPSHOT_LOCAL_DECLARADO\n  authVerificadoEnVivo: false\n  q5_viaResolucion: directo'), 'UID directo correcto');
  expect(result.text.includes('afectado_2: caso_2\n  diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO\n  identidadAuthResueltaEnVivo: false\n  identidadDeclaradaEnSnapshot: true\n  authFuente: SNAPSHOT_LOCAL_DECLARADO\n  authVerificadoEnVivo: false\n  q5_viaResolucion: auth_link'), 'vínculo único activo correcto');
  expect(result.text.includes('afectado_3: caso_3\n  diagnostico: NO_RESUELTO'), 'cuenta sin identidad Auth bloqueada');
  expect(result.text.includes('afectado_4: caso_4\n  diagnostico: AMBIGUO'), 'duplicados bloqueados');
  expect(result.text.includes('causa: VINCULOS_DUPLICADOS'), 'causa duplicados');
  expect(result.text.includes('afectado_5: caso_5\n  diagnostico: AMBIGUO'), 'contradictorios bloqueados');
  expect(result.text.includes('causa: VINCULOS_CONTRADICTORIOS'), 'causa contradictorios');
  expect(result.text.includes('afectado_6: caso_6\n  diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO\n  identidadAuthResueltaEnVivo: false\n  identidadDeclaradaEnSnapshot: true\n  authFuente: SNAPSHOT_LOCAL_DECLARADO\n  authVerificadoEnVivo: false\n  q5_viaResolucion: directo'), 'directo con cuenta inactiva resuelto sin heredar identidad ajena');
  expect(result.text.includes('unidad: UG'), 'apellidos compartidos no seleccionan otra cuenta');
  expect(result.calls.every((call) => call.method === 'GET'), 'todas las consultas son GET');
  expect(result.calls.every((call) => /\/documents\/(cuentas|personas|auth_links)\/[^/]+$/.test(call.url)), 'sólo documentos exactos');
  expect(result.calls.every((call) => !call.url.includes('batchGet') && !call.url.includes('accounts:lookup')), 'sin barridos Auth ni lookup');
  expect(!result.text.includes('syn-account-'), 'sin UID en salida');
  expect(!/synthetic(?:uno|dos|tres|cuatro|cinco|seis)@/i.test(result.text), 'sin correos en salida');
  expect(result.calls.length === budget.used, 'presupuesto coincide con llamadas');
  expect(budget.used <= MAX_FIRESTORE_READS, 'máximo de lecturas respetado');

  // La puerta debe fallar si se cuela un identificador, un apellido o un correo.
  const gate = () => assertAnonymized('afectado_1: caso_1\n  uid: syn-account-1', ['syn-account-1']);
  let gateFailed = false;
  try { gate(); } catch { gateFailed = true; }
  expect(gateFailed, 'puerta de anonimización obligatoria');
  let surnameGateFailed = false;
  try { assertAnonymized('PARRES', []); } catch { surnameGateFailed = true; }
  expect(surnameGateFailed, 'apellidos suprimidos');
  let emailGateFailed = false;
  try { assertAnonymized('correo synthetic.person@example.com', []); } catch { emailGateFailed = true; }
  let technicalEmailGateFailed = false;
  try { assertAnonymized('correo synthetic.person@portal.local', []); } catch { technicalEmailGateFailed = true; }
  expect(technicalEmailGateFailed, 'correos con dominio técnico suprimidos');
  expect(emailGateFailed, 'correos suprimidos');

  // Sin barridos en el código ejecutable.
  const source = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const forbiddenA = 'accounts:' + 'batchGet';
  const forbiddenB = 'fetchAll' + 'AuthUsers';
  const forbiddenC = 'operador' + 'Flow';
  expect(source.indexOf(forbiddenA) === source.lastIndexOf(forbiddenA), 'batchGet sólo aparece en el bloqueo, sin llamada');
  expect(!source.includes(forbiddenB), 'sin función barrido Auth');
  expect(!source.includes(forbiddenC), 'sin flujo operador');
  expect(source.includes("'--afectados'"), 'modo afectados activo');

  if (failed) process.exit(1);
  console.log('SELFTEST OK');
  console.log('fixture: 6 casos sintéticos; UID directo, auth_link único, duplicados, contradictorios y ausente');
  console.log(`consultasFirestore: ${result.calls.length} GET de documentos exactos; máximo ${MAX_FIRESTORE_READS}`);
  console.log('puertaAnonimizacion: OK (UID, apellidos y correos bloqueados)');
  console.log('sinRed: true; sinProduccion: true; sinEscrituras: true');
}

// --------------------------------------------------------------------------
// Main: sólo --selftest o --afectados
// --------------------------------------------------------------------------
async function main() {
  if (process.argv.includes('--selftest')) {
    await selftest();
    return;
  }

  const affectedMode = process.argv.includes('--afectados');
  const hasRejectedFlag = [
    '--precheck-b',
    '--modo-operador',
    '--confirmo-operador',
    '--unidad',
    '--unidad=ug',
    '--unidad=todas',
  ].some((flag) => process.argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`)));
  if (!affectedMode || hasRejectedFlag) {
    throw new Error(
      'Sólo se permite --afectados con sus dos ficheros locales, o --selftest. ' +
        'Los modos A9, precheck y operador están retirados para evitar barridos y salida confidencial.'
    );
  }

  const manifestPath = (process.argv.find((arg) => arg.startsWith('--censo-afectados=')) || '')
    .slice('--censo-afectados='.length);
  const authSnapshotPath = (process.argv.find((arg) => arg.startsWith('--auth-snapshot=')) || '')
    .slice('--auth-snapshot='.length);

  const manifestFile = assertSafeLocalInput(manifestPath, 'el manifiesto de afectados');
  let manifestRaw;
  try {
    manifestRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch {
    throw new Error('El manifiesto de afectados no es JSON válido. Sin consultas remotas.');
  }
  const manifest = parseAffectedManifest(manifestRaw);
  const authSnapshot = loadAuthSnapshot(authSnapshotPath, manifest);

  const cfgPath = path.resolve(process.cwd(), PROJECT_CONFIG_FILE);
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`No encuentro ${PROJECT_CONFIG_FILE} en el directorio actual. Ejecuta desde la raíz del repo en Cloud Shell.`);
  }
  let rawCfg;
  try {
    rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    throw new Error(`${PROJECT_CONFIG_FILE} no es JSON válido.`);
  }
  const cfg = {
    projectId: String(rawCfg.projectId || '').trim(),
    firestoreDatabaseId: String(rawCfg.firestoreDatabaseId || '(default)').trim(),
  };
  if (!cfg.projectId) throw new Error('firebase-applet-config.json incompleto: falta projectId.');
  if (manifest.projectId !== cfg.projectId) {
    throw new Error('El projectId del manifiesto no coincide con firebase-applet-config.json.');
  }

  let accessToken = '';
  try {
    accessToken = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }).trim();
  } catch {
    throw new Error('No se pudo obtener el token OAuth2 vía `gcloud auth print-access-token`. Ejecuta `gcloud auth login` en Cloud Shell y reintenta.');
  }
  if (!accessToken) throw new Error('Token OAuth2 vacío. Ejecuta `gcloud auth login`.');

  const budget = createReadBudget(MAX_FIRESTORE_READS);
  const { text, sensible } = await affectedAnalysis({
    manifest,
    authSnapshot,
    cfg,
    token: accessToken,
    readOnly: readOnlyFetch,
    budget,
  });

  // PUERTA FAIL-CLOSED: si lanza, main().catch no emite resultado diagnóstico.
  assertAnonymized(text, [...sensible, accessToken]);
  console.log(text);
  console.log('PUERTA DE ANONIMIZACIÓN: OK');
  console.log('FIN: diagnóstico acotado; sin escrituras; sin barridos.');
}

const isDirectRun = (() => {
  try {
    const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
    return import.meta.url === entry;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((error) => {
    console.error(`OPERACIÓN DETENIDA (solo lectura): ${String(error?.message || error).slice(0, 300)}`);
    process.exit(1);
  });
}

export {
  normalizeAccountUsername,
  parseAuthSnapshot,
  assertAnonymized,
  createFirestoreDocumentReader,
  createReadBudget,
  resolveHistoricalAccountUsername,
  buildCanonicalTechnicalEmailForAccount,
  buildLegacyTechnicalEmailCandidates,
  parseAffectedManifest,
  uniqueLinkResolution,
  affectedAnalysis,
  readOnlyFetch,
};
