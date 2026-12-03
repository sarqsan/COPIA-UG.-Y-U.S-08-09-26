#!/usr/bin/env node
/**
 * DIAGNÓSTICO A9-41807 — Cuenta(s) U.S. con correo de Firebase Auth incompatible
 * con el identificador que genera el login de producción 418af07.
 *
 * ESTRICTAMENTE DE SOLO LECTURA (verificado antes de entregar):
 *   - Únicamente peticiones HTTP GET (cualquier otro método aborta).
 *   - Endpoints de escritura bloqueados por fragmento (batchCreate, signUp,
 *     delete, update, commit, batchWrite, write, signInWithPassword, ...).
 *   - Usa el token OAuth2 del propietario vía `gcloud auth print-access-token`
 *     solo en memoria; nunca se imprime ni se persiste.
 *   - NO ejecuta signInWithPassword ni ninguna otra autenticación.
 *   - NO escribe en Firestore, Auth, ni ninguna API.
 *   - Salida EXCLUSIVAMENTE booleana / numérica / enumeraciones cerradas.
 *     Puerta fail-closed: si la salida contuviera cualquier dato real
 *     (correo, localPart, UID, username almacenado), se suprime entera.
 *
 * Preguntas que responde (una línea por candidata A9; se espera 1):
 *   Q1. ¿El correo Auth coincide exactamente con el canónico `<username_norm>@grupo.local`?
 *   Q2. ¿La única diferencia está en el dominio? ¿En qué bucket de dominio cae?
 *   Q3. ¿La diferencia se explica por tildes/ñ (NFD/NFC), mayúsculas, puntos, espacios u otra transformación?
 *   Q4. ¿Coincide con alguno de los identificadores legacy que el login 418af07 sí acepta?
 *   Q5. ¿La identidad tiene credencial de contraseña configurada y está correctamente vinculada a /cuentas?
 *
 * Alcance real del código 418af07 (verificado en src/utils/authIdentifierHelper.ts):
 *   el login prueba 1 canónico + hasta 5 legacy (2 dominios heredados + variante
 *   con/sin punto en el sufijo rolN, en esos 2 dominios y en el canónico).
 *
 * Selección de candidatas (documentada): cuenta clasificada como U.S. (cuenta
 * tipoServicio=US, o persona vinculada tipoServicio=US o grupo=US_SEGURIDAD) cuyo
 * correo de Firebase Auth resuelto NO coincide con el canónico. Q4 indica si,
 * aun así, el login entraría vía un fallback legacy. Se informa SIEMPRE
 * `cuentasUsA9_ningunCandidato` (ninguna vía de acceso por contraseña) para que
 * el resultado no dependa de la definición exacta con que tu diagnóstico etiquetó
 * `A9_authEmailIncompatible418`. Si no hay candidatas, se informa 0 y se detiene.
 *
 * Uso (Google Cloud Shell, desde la raíz del repo, con `gcloud auth login` hecho):
 *   node diagnosticoA9UsSoloLectura.mjs                  # sondeo A9 (como antes)
 *   node diagnosticoA9UsSoloLectura.mjs --unidad=ug      # sondeo solo U.G.; --unidad=todas barre todas las cuentas
 *   node diagnosticoA9UsSoloLectura.mjs --precheck-b     # PRECHECK Opción B (¿destino libre?), GET-only
 *   node diagnosticoA9UsSoloLectura.mjs --modo-operador --confirmo-operador
 *      # localiza US-A9-1 e imprime LOS VALORES (uid, correos, username) ÚNICAMENTE
 *      # en el terminal del administrador ejecutor. NUNCA pegar la salida en
 *      # chats, tickets, informes ni Git. Uso único: ejecutar Opción B autorizada.
 * Diagnóstico individual de los seis casos comunicados (sin imprimir identidad):
 *   node diagnosticoA9UsSoloLectura.mjs --afectados
 *   node diagnosticoA9UsSoloLectura.mjs --afectados --app-url=https://copia-ug-y-us.vercel.app
 *   Evalúa PARRES, GALLEGO, LEON_SALAS, MIRA, GIMENEZ y RAMOS en el censo y
 *   devuelve SÓLO booleanos/conteos por índice (afectado_1..afectado_6), estado
 *   de suspensión y disponibilidad del endpoint público. Nunca imprime nombres,
 *   correos, UIDs, usernames ni tokens.
 *
 * Validación offline SIN producción (fixture sintética embebida):
 *   node diagnosticoA9UsSoloLectura.mjs --selftest
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PROJECT_CONFIG_FILE = 'firebase-applet-config.json';
const NETWORK_TIMEOUT_MS = 20000;
const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';
const IDENTITY_TOOLKIT_V1 = 'https://identitytoolkit.googleapis.com/v1';
const DEFAULT_APP_URL = 'https://copia-ug-y-us.vercel.app';
const AFECTADOS = ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'];
const AVAILABILITY_MODES = ['ACTIVA', 'MANTENIMIENTO', 'CONTINGENCIA_CUOTA'];

const FORBIDDEN_ENDPOINT_FRAGMENTS = [
  ':batchCreate', ':signUp', ':signInWithPassword', ':signInWithCustomToken',
  ':sendPasswordResetEmail', ':setAccountInfo', ':update', ':delete',
  ':batchWrite', ':commit', ':write', ':import', ':upload', ':sendOobCode',
  ':accounts:create', ':accounts:delete', ':accounts:update', ':accounts:lookup',
];

// --------------------------------------------------------------------------
// Envoltura estricta de SOLO LECTURA
// --------------------------------------------------------------------------
async function readOnlyFetch(input, init = {}) {
  const method = String(init?.method || 'GET').toUpperCase();
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url || '');
  if (method !== 'GET') {
    throw new Error(`Operación detenida: método bloqueado (${method}). Esta comprobación es exclusivamente de lectura.`);
  }
  for (const frag of FORBIDDEN_ENDPOINT_FRAGMENTS) {
    if (url.includes(frag)) {
      throw new Error(`Operación detenida: endpoint bloqueado (${frag}).`);
    }
  }
  return fetch(input, { ...init, method: 'GET', signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
}

// --------------------------------------------------------------------------
// Normalización IDÉNTICA a producción 418af07 (src/utils/authIdentifierHelper.ts)
// Verificada contra el módulo real con tsx sobre matriz sintética.
// --------------------------------------------------------------------------
const CANONICAL_DOMAIN = 'grupo.local';
const LEGACY_DOMAINS = ['portal.local', 'portal.es'];
const COMBINING = /[̀-ͯ]/g;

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
  for (const d of LEGACY_DOMAINS) push(`${localPart}@${d}`);
  const rol = localPart.match(/^([a-z0-9_-]+?)(rol1|rol2)$/);
  if (rol && rol[1] && !rol[1].endsWith('.')) {
    const dotted = `${rol[1]}.${rol[2]}`;
    push(`${dotted}@${CANONICAL_DOMAIN}`);
    for (const d of LEGACY_DOMAINS) push(`${dotted}@${d}`);
  }
  const dottedRol = localPart.match(/^([a-z0-9_-]+)\.(rol1|rol2)$/);
  if (dottedRol && dottedRol[1]) {
    const compact = `${dottedRol[1]}${dottedRol[2]}`;
    push(`${compact}@${CANONICAL_DOMAIN}`);
    for (const d of LEGACY_DOMAINS) push(`${compact}@${d}`);
  }
  return out;
}

// --------------------------------------------------------------------------
// Firestore REST (GET, paginado) con decodificado mínimo
// --------------------------------------------------------------------------
function decodeFirestoreValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return String(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(decodeFirestoreValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, vv] of Object.entries(v.mapValue?.fields || {})) out[k] = decodeFirestoreValue(vv);
    return out;
  }
  return null;
}
function decodeFirestoreDocument(doc) {
  const name = String(doc?.name || '');
  const id = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : '';
  const data = {};
  for (const [k, v] of Object.entries(doc?.fields || {})) data[k] = decodeFirestoreValue(v);
  return { id, data };
}

async function fetchCollection(cfg, collection, token, readOnly) {
  const docs = [];
  let pageToken = '';
  do {
    const url = new URL(`${FIRESTORE_V1}/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/${encodeURIComponent(collection)}`);
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const resp = await readOnly(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': cfg.projectId },
    });
    if (!resp.ok) throw new Error(`Firestore /${collection} respondió HTTP ${resp.status}. Operación detenida (solo lectura, sin detalles para no exponer datos).`);
    const json = await resp.json();
    for (const raw of json.documents || []) docs.push(decodeFirestoreDocument(raw));
    pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (pageToken);
  return docs;
}

async function fetchAllAuthUsers(cfg, token, readOnly) {
  const users = [];
  let nextPageToken = '';
  do {
    const url = new URL(`${IDENTITY_TOOLKIT_V1}/projects/${encodeURIComponent(cfg.projectId)}/accounts:batchGet`);
    url.searchParams.set('maxResults', '1000');
    if (nextPageToken) url.searchParams.set('nextPageToken', nextPageToken);
    const resp = await readOnly(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': cfg.projectId },
    });
    if (!resp.ok) throw new Error(`Firebase Auth accounts:batchGet respondió HTTP ${resp.status}. Operación detenida (solo lectura, sin detalles).`);
    const json = await resp.json();
    for (const u of json.users || []) users.push(u);
    nextPageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (nextPageToken);
  return users;
}

// Clasificación de proveedor IDÉNTICA a classifyFirebaseAuthUserProvider del repo.
function authUserHasPasswordCredential(u) {
  const providers = (Array.isArray(u?.providerUserInfo) ? u.providerUserInfo : [])
    .map((p) => String(p?.providerId ?? p?.providerId?.toLowerCase?.() ?? '').trim().toLowerCase())
    .filter(Boolean);
  const hash = typeof u?.passwordHash === 'string' ? u.passwordHash.trim() : '';
  const hasPasswordHash = hash.length > 0 && hash.toUpperCase() !== 'REDACTED';
  return hasPasswordHash || providers.includes('password');
}
function authUserHasGoogleProvider(u) {
  const providers = (Array.isArray(u?.providerUserInfo) ? u.providerUserInfo : [])
    .map((p) => String(p?.providerId ?? '').trim().toLowerCase());
  return providers.includes('google.com');
}

// --------------------------------------------------------------------------
// Probes booleanas por candidata A9 (NUNCA devuelven valores reales)
// --------------------------------------------------------------------------
function probeCandidate(cuenta, persona, authUser, authLinks) {
  const canonicalEmail = buildCanonicalTechnicalEmailForAccount(cuenta);
  const fallbacks = buildLegacyTechnicalEmailCandidates(resolveHistoricalAccountUsername(cuenta));
  const storedUsernameRaw = String(cuenta?.username ?? '');
  const canonLocal = canonicalEmail.split('@')[0] || '';
  const authEmailRaw = String(authUser?.email ?? '');
  const authEmail = authEmailRaw.trim().toLowerCase();
  const authLocal = authEmail.includes('@') ? authEmail.split('@')[0] : '';
  const authDomain = authEmail.includes('@') ? authEmail.split('@')[1] : '';
  const nfdStrip = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  const link = authLinks.get(String(authUser?.localId ?? '').trim());
  const linkCuentaUid = link && typeof link.data?.cuentaUid === 'string' ? link.data.cuentaUid : null;
  const via = authUser && String(authUser.localId || '').trim() === String(cuenta?.uid || cuenta?.id || '').trim()
    ? 'directo'
    : (link && linkCuentaUid === String(cuenta?.uid || cuenta?.id || '').trim() ? 'auth_link' : 'ninguna');

  const nfdAuthLocal = nfdStrip(authLocal);
  const minuscOnly = authLocal !== canonLocal && authLocal.toLowerCase() === canonLocal;
  const nfdExplains = nfdAuthLocal === canonLocal && authLocal !== canonLocal
    || nfdStrip(authEmailRaw.trim()) === canonicalEmail;
  const enyeOrCombining = /[ñÑ]|ñ/i.test(authEmailRaw) || /[̀-ͯ]/.test(authEmailRaw);
  const dotsExplain = authLocal.replace(/\./g, '') === canonLocal && authLocal !== canonLocal;
  const underscoreExplain = authLocal.replace(/_/g, '.') === (canonLocal.match(/^([a-z0-9_-]+?)(rol[12])$/) ? `${canonLocal.match(/^([a-z0-9_-]+?)(rol[12])$/)[1]}.${canonLocal.match(/^([a-z0-9_-]+?)(rol[12])$/)[2]}` : '\u0000')
    || authLocal.replace(/_/g, '') === canonLocal;
  const storedHadSpaces = /\s/.test(storedUsernameRaw.trim());
  const storedHadDiacritics = /[^\x00-\x7F]/.test(storedUsernameRaw) || /[̀-ͯ]/.test(storedUsernameRaw.normalize('NFD'));
  const nonAsciiAuth = /[^\x20-\x7e]/.test(authEmailRaw);

  const fallbackMatches = fallbacks.map((f) => String(f).toLowerCase() === authEmail);

  const domainBucket = authDomain === CANONICAL_DOMAIN ? 'grupo.local'
    : authDomain === 'portal.local' ? 'portal.local'
    : authDomain === 'portal.es' ? 'portal.es'
    : (authDomain ? 'otro' : 'sin_dominio');

  return {
    q1_authEmailCoincideCanonico: authEmail === canonicalEmail,
    q2_mismaLocalPartDominioDistinto: authLocal === canonLocal && authDomain !== CANONICAL_DOMAIN,
    q2_dominioBucket: domainBucket,
    q3_coincideTrasNfdSinDiacriticos: nfdExplains,
    q3_soloMayusculas: minuscOnly,
    q3_coincideTrasQuitarPuntos: dotsExplain,
    q3_coincideTrasGuionBajoAPuntoOVacio: underscoreExplain,
    q3_localPartNoAscii: nonAsciiAuth,
    q3_localPartContieneEnyeOCombinatorios: enyeOrCombining,
    q3_usernameAlmacenadoTeniaEspacios: storedHadSpaces,
    q3_usernameAlmacenadoTeniaDiacriticos: storedHadDiacritics,
    q3_longitudLocalPartDelta: authLocal.length - canonLocal.length,
    q4_fallbacksCoinciden: fallbackMatches,
    q4_fallbackCoincidenteIndex: fallbackMatches.findIndex(Boolean),
    q5_viaResolucion: via,
    q5_passwordConfigurada: authUser ? authUserHasPasswordCredential(authUser) : false,
    q5_googleVinculado: authUser ? authUserHasGoogleProvider(authUser) : false,
    q5_authDisabled: Boolean(authUser?.disabled === true),
    q5_vinculoAuthLinkActivo: link ? link.data?.activo !== false : 'n/a',
    q5_vinculoApuntaAEstaCuenta: link ? linkCuentaUid === String(cuenta?.uid || cuenta?.id || '').trim() : 'n/a',
    q5_accesoSuspendido: cuenta?.accesoSuspendido === true,
    q5_requiereCambioCredenciales: cuenta?.requiereCambioCredenciales === true,
    q5_tokenValidAfterPresente:
      cuenta?.tokenValidAfter !== undefined &&
      cuenta?.tokenValidAfter !== null &&
      cuenta?.tokenValidAfter !== '',
    cuentaActivo: cuenta?.activo !== false,
  };
}

// --------------------------------------------------------------------------
// Puerta de anonimización fail-closed
// --------------------------------------------------------------------------
function assertAnonymized(text, sensitiveNeedles) {
  const lower = text.toLowerCase();
  // Ningún correo completo, nunca
  if (/[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]{2,}\.[A-Za-z]{2,}/.test(text)) {
    // Excepción permitida: los buckets de dominio cerrados (grupo.local, portal.local, portal.es) no llevan localPart.
    const withoutBuckets = text.replace(/grupo\.local|portal\.local|portal\.es/g, '');
    if (/[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]{2,}\.[A-Za-z]{2,}/.test(withoutBuckets)) {
      throw new Error('PUERTA DE ANONIMIZACIÓN: la salida contiene una dirección de correo. Salida suprimida.');
    }
  }
  for (const needle of sensitiveNeedles) {
    const n = String(needle || '').trim().toLowerCase();
    if (n.length >= 6 && lower.includes(n)) {
      throw new Error('PUERTA DE ANONIMIZACIÓN: la salida contiene un identificador real. Salida suprimida.');
    }
  }
}

// --------------------------------------------------------------------------
// AFECTADOS — seis apellidos comunicados por el propietario
// Salida exclusivamente anónima: índice, conteos, booleanos y enumeraciones.
// --------------------------------------------------------------------------
function normalizePersonName(raw) {
  return String(raw ?? '')
    .trim()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function targetNameTokens(target) {
  return normalizePersonName(target).split(' ').filter(Boolean);
}

function personMatchesTarget(persona, target) {
  const needle = targetNameTokens(target);
  if (needle.length === 0) return false;
  const haystacks = [
    normalizePersonName(persona?.nombre),
    normalizePersonName(persona?.nombreCompleto),
    normalizePersonName(persona?.displayName),
    normalizePersonName(persona?.apellidos),
  ].filter(Boolean);
  return haystacks.some((h) => {
    const tokens = new Set(h.split(' ').filter(Boolean));
    return needle.every((t) => tokens.has(t));
  });
}

function resolveAuthUserForAccount(cuenta, authLinks, fbUsers) {
  const cuentaUid = String(cuenta?.uid || cuenta?.id || '').trim();
  const byLocalId = new Map(
    fbUsers.map((u) => [String(u?.localId || '').trim(), u]).filter(([uid]) => Boolean(uid))
  );
  const direct = byLocalId.get(cuentaUid);
  if (direct) return { authUser: direct, via: 'directo' };
  const link = authLinks.find(
    (l) => String(l?.data?.cuentaUid || '').trim() === cuentaUid
  );
  if (!link) return { authUser: null, via: 'ninguna' };
  const linked = byLocalId.get(String(link.id || '').trim());
  return { authUser: linked || null, via: linked ? 'auth_link' : 'ninguna' };
}

function candidateMatchesAccountTarget(cuenta, persona, target) {
  if (personMatchesTarget(persona, target)) return true;
  const normalized = normalizePersonName(target);
  const compactTarget = normalized.replace(/\s+/g, '');
  const accountValues = [
    normalizePersonName(cuenta?.nombre),
    normalizePersonName(cuenta?.username),
    normalizePersonName(cuenta?.email),
  ].filter(Boolean);
  return accountValues.some((value) => {
    const compact = value.replace(/\s+/g, '');
    return compact === compactTarget || compact.startsWith(`${compactTarget}ROL`);
  });
}

function buildAfectadoProbe(target, index, cuentas, personas, authLinks, fbUsers) {
  const personasById = new Map(personas.map((p) => [String(p.id), p.data]));
  const authLinkByFirebaseUid = new Map(authLinks.map((l) => [String(l.id), l]));
  const matched = [];
  for (const c of cuentas) {
    const persona = c.data?.personaId ? personasById.get(String(c.data.personaId)) : undefined;
    if (candidateMatchesAccountTarget(c.data, persona, target)) {
      matched.push({ cuenta: c.data, persona });
    }
  }
  const linePrefix = `afectado_${index + 1}`;
  if (matched.length !== 1) {
    return {
      lines: [
        `${linePrefix}: caso_${index + 1}`,
        `  coincidenciasCenso: ${matched.length}`,
        `  diagnostico: ${
          matched.length === 0 ? 'SIN_COINCIDENCIA_UNICA' : 'COINCIDENCIAS_MULTIPLES'
        }`,
      ],
      sensitive: [],
    };
  }

  const { cuenta, persona } = matched[0];
  const { authUser, via } = resolveAuthUserForAccount(cuenta, authLinks, fbUsers);
  const link = authUser
    ? authLinkByFirebaseUid.get(String(authUser.localId || '').trim())
    : null;
  const cuentaUid = String(cuenta?.uid || cuenta?.id || '').trim();
  const authLocalId = String(authUser?.localId || '').trim();
  const canonical = buildCanonicalTechnicalEmailForAccount(cuenta).toLowerCase();
  const authEmail = String(authUser?.email || '').trim().toLowerCase();
  const fallbacks = buildLegacyTechnicalEmailCandidates(
    resolveHistoricalAccountUsername(cuenta)
  ).map((f) => f.toLowerCase());
  const fallbackMatches = fallbacks.map((f) => f === authEmail);
  const authLocal = authEmail.includes('@') ? authEmail.split('@')[0] : '';
  const authDomain = authEmail.includes('@') ? authEmail.split('@')[1] : '';
  const canonLocal = canonical.split('@')[0] || '';
  const nfdStrip = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const linkCuentaUid =
    link && typeof link.data?.cuentaUid === 'string' ? link.data.cuentaUid : null;
  const cuentaActivo = cuenta?.activo !== false;
  const accesoSuspendido = cuenta?.accesoSuspendido === true;
  const tokenValidAfterPresente =
    cuenta?.tokenValidAfter !== undefined &&
    cuenta?.tokenValidAfter !== null &&
    cuenta?.tokenValidAfter !== '';

  const sensitive = [
    cuenta?.id,
    cuenta?.uid,
    cuenta?.username,
    cuenta?.email,
    cuenta?.nombre,
    authUser?.localId,
    authUser?.email,
    authUser?.displayName,
    persona?.nombre,
    canonical,
    authEmail,
    link?.id,
    link?.data?.cuentaUid,
    link?.data?.technicalEmail,
  ];

  const lines = [
    `${linePrefix}: caso_${index + 1}`,
    `  coincidenciasCenso: 1`,
    `  unidad: ${isUsCuenta(cuenta, personasById).isUs ? 'US' : 'UG'}`,
    `  identidadAuthResuelta: ${Boolean(authUser)}`,
    `  q5_viaResolucion: ${via}`,
    `  q1_authEmailCoincideCanonico: ${Boolean(authUser) && authEmail === canonical}`,
    `  qX_ningunCandidatoCoincide: ${
      Boolean(authUser) && authEmail !== canonical && !fallbackMatches.some(Boolean)
    }`,
    `  q2_mismaLocalPartDominioDistinto: ${
      Boolean(authUser) && authLocal === canonLocal && authDomain !== CANONICAL_DOMAIN
    }`,
    `  q2_dominioBucket: ${
      !authUser
        ? 'sin_identidad'
        : authDomain === CANONICAL_DOMAIN
          ? 'grupo.local'
          : authDomain === 'portal.local'
            ? 'portal.local'
            : authDomain === 'portal.es'
              ? 'portal.es'
              : authDomain
                ? 'otro'
                : 'sin_dominio'
    }`,
    `  q3_coincideTrasNfdSinDiacriticos: ${
      Boolean(authUser) &&
      ((nfdStrip(authLocal) === canonLocal && authLocal !== canonLocal) ||
        nfdStrip(String(authUser?.email || '').trim()) === canonical)
    }`,
    `  q3_coincideTrasQuitarPuntos: ${
      Boolean(authUser) && authLocal.replace(/\./g, '') === canonLocal && authLocal !== canonLocal
    }`,
    `  q4_fallbacksCoinciden: [${fallbackMatches.map(Boolean).join(',')}]`,
    `  q4_fallbackCoincidenteIndex: ${fallbackMatches.findIndex(Boolean)}`,
    `  q5_passwordConfigurada: ${authUser ? authUserHasPasswordCredential(authUser) : false}`,
    `  q5_googleVinculado: ${authUser ? authUserHasGoogleProvider(authUser) : false}`,
    `  q5_authDisabled: ${Boolean(authUser?.disabled === true)}`,
    `  q5_vinculoAuthLinkActivo: ${link ? link.data?.activo !== false : 'n/a'}`,
    `  q5_vinculoApuntaAEstaCuenta: ${link ? linkCuentaUid === cuentaUid : 'n/a'}`,
    `  cuentaActivo: ${cuentaActivo}`,
    `  accesoSuspendido: ${accesoSuspendido}`,
    `  requiereCambioCredenciales: ${cuenta?.requiereCambioCredenciales === true}`,
    `  tokenValidAfterPresente: ${tokenValidAfterPresente}`,
    `  bloqueoAcceso: ${
      !cuentaActivo || accesoSuspendido || Boolean(authUser?.disabled === true)
        ? 'SI'
        : 'NO'
    }`,
  ];
  return { lines, sensitive };
}

async function fetchAvailability(readOnly, appUrl) {
  const base = String(appUrl || DEFAULT_APP_URL).replace(/\/+$/, '');
  const safeUrl = /^https:\/\/[^\s]+$/i.test(base) ? `${base}/api/availability` : '';
  if (!safeUrl) {
    return {
      lines: [
        'disponibilidad_consulta: false',
        'disponibilidad_modo: n/d',
        'disponibilidad_readOnly: n/d',
      ],
      sensitive: [],
    };
  }
  try {
    const resp = await readOnly(safeUrl, { method: 'GET' });
    if (!resp.ok) {
      return {
        lines: [
          'disponibilidad_consulta: false',
          `disponibilidad_http: ${resp.status}`,
          'disponibilidad_modo: n/d',
          'disponibilidad_readOnly: n/d',
        ],
        sensitive: [],
      };
    }
    const json = await resp.json();
    const mode = String(json?.availability?.mode || '').trim().toUpperCase();
    const safeMode = AVAILABILITY_MODES.includes(mode) ? mode : 'DESCONOCIDO';
    return {
      lines: [
        'disponibilidad_consulta: true',
        `disponibilidad_modo: ${safeMode}`,
        `disponibilidad_readOnly: ${Boolean(json?.readOnly)}`,
      ],
      sensitive: [],
    };
  } catch {
    return {
      lines: [
        'disponibilidad_consulta: false',
        'disponibilidad_modo: n/d',
        'disponibilidad_readOnly: n/d',
      ],
      sensitive: [],
    };
  }
}

async function affectedAnalysis({ cuentas, personas, authLinks, fbUsers }, options = {}) {
  const readOnly = options.readOnly || readOnlyFetch;
  const availability = await fetchAvailability(readOnly, options.appUrl);
  const lines = [
    'DIAGNÓSTICO DE AFECTADOS — 6 casos comunicados (identidad anónima por índice)',
    'MODO: SOLO LECTURA · SALIDA ANONIMIZADA (sin nombres, correos, UIDs ni usernames)',
    ...availability.lines,
    `afectados_total: ${AFECTADOS.length}`,
  ];
  const sensitive = [...availability.sensitive];
  AFECTADOS.forEach((target, index) => {
    const probe = buildAfectadoProbe(target, index, cuentas, personas, authLinks, fbUsers);
    lines.push(...probe.lines);
    sensitive.push(...probe.sensitive);
  });
  return { text: lines.join('\n'), sensible: sensitive };
}

// --------------------------------------------------------------------------
// Análisis principal
// --------------------------------------------------------------------------
function isUsCuenta(cuenta, personasById) {
  const isUsDirect = String(cuenta?.tipoServicio || '').toUpperCase() === 'US';
  const persona = cuenta?.personaId ? personasById.get(String(cuenta.personaId)) : undefined;
  const isUsPersona = String(persona?.tipoServicio || '').toUpperCase() === 'US'
    || String(persona?.grupo || '').toUpperCase() === 'US_SEGURIDAD';
  return { isUs: isUsDirect || isUsPersona, persona };
}

function normalizeUnitArg(argv = []) {
  const raw = String((argv.find((a) => String(a).startsWith('--unidad=')) || '').split('=')[1] || 'us').toLowerCase();
  if (raw === 'guard' || raw === 'ug') return 'ug';
  if (raw === 'todas' || raw === 'all') return 'todas';
  return 'us';
}
const UNIT_LABELS = { us: 'cuentasUs', ug: 'cuentasUG', todas: 'cuentasTodas' };

function buildUsRows(cuentas, personas, authLinks, fbUsers, unit = 'us') {
  const personasById = new Map(personas.map((p) => [String(p.id), p.data]));
  const authLinkByFirebaseUid = new Map(authLinks.map((l) => [String(l.id), l]));
  const fbByLocalId = new Map(fbUsers.map((u) => [String(u?.localId || '').trim(), u]));

  const usRows = [];
  for (const c of cuentas) {
    const { isUs, persona } = isUsCuenta(c.data, personasById);
    if (unit === 'us' && !isUs) continue;
    if (unit === 'ug' && isUs) continue;
    if (!['us', 'ug', 'todas'].includes(unit)) continue;
    const cuentaUid = String(c.data?.uid || c.id || '').trim();
    let authUser = fbByLocalId.get(cuentaUid);
    let viaDirect = Boolean(authUser);
    if (!authUser) {
      for (const [fbUid, link] of authLinkByFirebaseUid) {
        if (String(link.data?.cuentaUid || '').trim() === cuentaUid) { authUser = fbByLocalId.get(fbUid); break; }
      }
    }
    usRows.push({ cuenta: c.data, persona, authUser: authUser || null, viaDirect });
  }
  return usRows;
}

function collectSensitiveNeedles(cuentas, authLinks, fbUsers) {
  const sensible = [];
  for (const u of fbUsers) {
    sensible.push(u?.email, u?.localId, u?.displayName, u?.phoneNumber);
  }
  for (const c of cuentas) sensible.push(c.id, c.data?.uid, c.data?.username, c.data?.email, c.data?.nombre);
  for (const l of authLinks) sensible.push(l.id, l.data?.cuentaUid, l.data?.technicalEmail);
  return sensible;
}

function analyze({ cuentas, personas, authLinks, fbUsers }, unit = 'us') {
  const label = UNIT_LABELS[unit] || UNIT_LABELS.us;
  const sensible = collectSensitiveNeedles(cuentas, authLinks, fbUsers);
  const usRows = buildUsRows(cuentas, personas, authLinks, fbUsers, unit);
  const authLinkByFirebaseUid = new Map(authLinks.map((l) => [String(l.id), l]));

  const candidates = [];
  let cuentasUsNoCanonico = 0;
  let cuentasUsNingunCandidato = 0;
  for (const row of usRows) {
    if (!row.authUser || !row.authUser.email) { candidates.push({ row, unresolved: true }); continue; }
    const canonicalEmail = buildCanonicalTechnicalEmailForAccount(row.cuenta).toLowerCase();
    const fallbacks = buildLegacyTechnicalEmailCandidates(resolveHistoricalAccountUsername(row.cuenta)).map((f) => f.toLowerCase());
    const authEmail = String(row.authUser.email).trim().toLowerCase();
    const canonicalMatch = authEmail === canonicalEmail;
    const anyMatch = canonicalMatch || fallbacks.includes(authEmail);
    if (!canonicalMatch) cuentasUsNoCanonico += 1;
    if (!anyMatch) cuentasUsNingunCandidato += 1;
    // Se detallan las que NO coinciden con el canónico (ni siquiera entrando vía legacy);
    // así Q4 revela si el login SÍ podría entrar por un fallback.
    if (!canonicalMatch) candidates.push({ row, unresolved: false });
  }

  const lines = [];
  lines.push('DIAGNÓSTICO A9-41807 — cuentas incompatible(s) con el canónico del login de producción 418af07');
  lines.push('MODO: SOLO LECTURA · NINGÚN VALOR REAL IMPRESO');
  lines.push(`unidad: ${unit}`);
  lines.push(`${label}Evaluadas: ${usRows.length}`);
  lines.push(`${label}A9_noCanonico: ${cuentasUsNoCanonico}`);
  lines.push(`${label}A9_ningunCandidato: ${cuentasUsNingunCandidato}`);
  lines.push('(el login de producción 418af07 acepta 1 canónico + hasta 5 legacy; ver q4)');
  candidates.forEach((cand, i) => {
    lines.push(`== candidata A9 n.º ${i + 1} ==`);
    if (cand.unresolved) {
      lines.push('q1_authEmailCoincideCanonico: n/d (sin correo Auth resuelto para esta cuenta)');
      lines.push('q2_mismaLocalPartDominioDistinto: n/d');
      lines.push('q4_fallbacksCoinciden: n/d');
      lines.push('q5_viaResolucion: ninguna');
      lines.push('q5_passwordConfigurada: false');
      lines.push(`q5_accesoSuspendido: ${cand.row.cuenta?.accesoSuspendido === true}`);
      lines.push(`q5_requiereCambioCredenciales: ${cand.row.cuenta?.requiereCambioCredenciales === true}`);
      lines.push(`q5_tokenValidAfterPresente: ${
        cand.row.cuenta?.tokenValidAfter !== undefined &&
        cand.row.cuenta?.tokenValidAfter !== null &&
        cand.row.cuenta?.tokenValidAfter !== ''
      }`);
      return;
    }
    const p = probeCandidate(cand.row.cuenta, cand.row.persona, cand.row.authUser, authLinkByFirebaseUid);
    const fallbackMatches = p.q4_fallbacksCoinciden.map(Boolean);
    const anyCandidate = p.q1_authEmailCoincideCanonico || fallbackMatches.some(Boolean);
    lines.push(`q1_authEmailCoincideCanonico: ${p.q1_authEmailCoincideCanonico}`);
    lines.push(`qX_ningunCandidatoCoincide: ${!anyCandidate}`);
    lines.push(`q2_mismaLocalPartDominioDistinto: ${p.q2_mismaLocalPartDominioDistinto}`);
    lines.push(`q2_dominioBucket: ${p.q2_dominioBucket}`);
    lines.push(`q3_coincideTrasNfdSinDiacriticos: ${p.q3_coincideTrasNfdSinDiacriticos}`);
    lines.push(`q3_soloMayusculas: ${p.q3_soloMayusculas}`);
    lines.push(`q3_coincideTrasQuitarPuntos: ${p.q3_coincideTrasQuitarPuntos}`);
    lines.push(`q3_coincideTrasGuionBajoAPuntoOColapsado: ${p.q3_coincideTrasGuionBajoAPuntoOVacio}`);
    lines.push(`q3_localPartNoAscii: ${p.q3_localPartNoAscii}`);
    lines.push(`q3_localPartContieneEnyeOCombinatorios: ${p.q3_localPartContieneEnyeOCombinatorios}`);
    lines.push(`q3_usernameAlmacenadoTeniaEspacios: ${p.q3_usernameAlmacenadoTeniaEspacios}`);
    lines.push(`q3_usernameAlmacenadoTeniaDiacriticos: ${p.q3_usernameAlmacenadoTeniaDiacriticos}`);
    lines.push(`q3_longitudLocalPartDelta: ${p.q3_longitudLocalPartDelta}`);
    lines.push(`q4_fallbacksCoinciden: [${p.q4_fallbacksCoinciden.map(Boolean).join(',')}]`);
    lines.push(`q4_fallbackCoincidenteIndex: ${p.q4_fallbackCoincidenteIndex}`);
    lines.push(`q5_viaResolucion: ${p.q5_viaResolucion}`);
    lines.push(`q5_passwordConfigurada: ${p.q5_passwordConfigurada}`);
    lines.push(`q5_googleVinculado: ${p.q5_googleVinculado}`);
    lines.push(`q5_authDisabled: ${p.q5_authDisabled}`);
    lines.push(`q5_vinculoAuthLinkActivo: ${p.q5_vinculoAuthLinkActivo}`);
    lines.push(`q5_vinculoApuntaAEstaCuenta: ${p.q5_vinculoApuntaAEstaCuenta}`);
    lines.push(`q5_accesoSuspendido: ${p.q5_accesoSuspendido}`);
    lines.push(`q5_requiereCambioCredenciales: ${p.q5_requiereCambioCredenciales}`);
    lines.push(`q5_tokenValidAfterPresente: ${p.q5_tokenValidAfterPresente}`);
    lines.push(`cuentaActivo: ${p.cuentaActivo}`);
  });
  return { text: lines.join('\n'), sensible };
}

// --------------------------------------------------------------------------
// PRECHECK OPCIÓN B — ¿el destino canónico está libre y la operación está acotada?
// Estrictamente GET. Salida booleana/numérica/enum. Referencia interna: US-A9-1.
// --------------------------------------------------------------------------
function precheckB({ cuentas, personas, authLinks, fbUsers }) {
  const sensible = collectSensitiveNeedles(cuentas, authLinks, fbUsers);
  const usRows = buildUsRows(cuentas, personas, authLinks, fbUsers);

  const a9 = [];
  for (const row of usRows) {
    if (!row.authUser || !row.authUser.email) { a9.push({ row, unresolved: true }); continue; }
    const canonical = buildCanonicalTechnicalEmailForAccount(row.cuenta).toLowerCase();
    if (String(row.authUser.email).trim().toLowerCase() !== canonical) a9.push({ row, unresolved: false });
  }

  const lines = [];
  lines.push('PRECHECK OPCIÓN B — destino canónico (SOLO LECTURA · NINGÚN VALOR IMPRESO)');
  lines.push('referencia interna: US-A9-1 (única U.S. con A9_authEmailIncompatible418)');
  lines.push(`candidatasA9: ${a9.length}`);

  const blockers = [];
  if (a9.length !== 1 || a9[0].unresolved) {
    if (a9.length !== 1) blockers.push('CANDIDATAS_DISTINTAS_DE_1');
    if (a9[0]?.unresolved) blockers.push('SIN_CORREO_AUTH_RESUELTO');
    blockers.forEach((b) => lines.push(`bloqueo: ${b}`));
    lines.push('resumen: BLOQUEADO');
    return { text: lines.join('\n'), sensible, exitCode: 4 };
  }

  const row = a9[0].row;
  const cuenta = row.cuenta;
  const authUser = row.authUser;
  const cuentaUid = String(cuenta?.uid || cuenta?.id || '').trim();
  const localId = String(authUser?.localId || '').trim();
  const canonical = buildCanonicalTechnicalEmailForAccount(cuenta);
  const canonicalLower = canonical.toLowerCase();
  const authEmailLower = String(authUser.email).trim().toLowerCase();
  sensible.push(canonical, authEmailLower, cuentaUid, localId);

  // ¿Existe identidad Auth propietaria del canónico destino?
  let canonicalOwnerLocalId = null;
  for (const u of fbUsers) {
    if (String(u?.email || '').trim().toLowerCase() === canonicalLower) {
      canonicalOwnerLocalId = String(u?.localId || '').trim();
      break;
    }
  }
  const canonicalLibreEnAuth = canonicalOwnerLocalId === null;
  const canonicalOcupadoPorOtraIdentidad =
    canonicalOwnerLocalId !== null && canonicalOwnerLocalId !== localId;

  // ¿Otras cuentas referencian el canónico destino en /cuentas.email? (la propia no cuenta)
  let canonicalReferenciadoPorOtrasCuentas = false;
  for (const c of cuentas) {
    const cUid = String(c.data?.uid || c.id || '').trim();
    if (cUid === cuentaUid) continue;
    if (normalizeAccountUsername(c.data?.email) === canonicalLower) {
      canonicalReferenciadoPorOtrasCuentas = true;
      break;
    }
  }
  // ¿Cuántos /auth_links ya llevan ese technicalEmail?
  let canonicalTechnicalEmailEnAuthLinks = 0;
  for (const l of authLinks) {
    if (normalizeAccountUsername(l.data?.technicalEmail) === canonicalLower) {
      canonicalTechnicalEmailEnAuthLinks += 1;
    }
  }
  const cuentaEmailPropioCoincideCanonico = normalizeAccountUsername(cuenta?.email) === canonicalLower;

  const providers = (Array.isArray(authUser?.providerUserInfo) ? authUser.providerUserInfo : [])
    .map((p) => String(p?.providerId || '').trim().toLowerCase())
    .filter(Boolean);
  const hash = typeof authUser?.passwordHash === 'string' ? authUser.passwordHash.trim() : '';
  const tieneHashPassword = hash.length > 0 && hash.toUpperCase() !== 'REDACTED';
  const proveedorPassword = providers.includes('password') || tieneHashPassword;
  const proveedorGoogle = providers.includes('google.com');
  const proveedorTelefono = providers.includes('phone');
  const proveedorFederadoOtro = providers.some((p) => p !== 'password' && p !== 'google.com' && p !== 'phone');

  const authLinkByFirebaseUid = new Map(authLinks.map((l) => [String(l.id), l]));
  const link = authLinkByFirebaseUid.get(localId);
  const linkCuentaUid = link && typeof link.data?.cuentaUid === 'string' ? link.data.cuentaUid.trim() : null;
  const vinculoDirecto = localId === cuentaUid;
  const vinculoAuthLinkPresenteYActivo = Boolean(link) && link.data?.activo !== false;
  const vinculoAuthLinkApuntaAEstaCuenta = Boolean(link) && linkCuentaUid === cuentaUid;

  const cuentaActiva = cuenta?.activo !== false;
  const accesoSuspendido = cuenta?.accesoSuspendido === true;
  const authDisabled = authUser?.disabled === true;
  const requiereCambioCredenciales = cuenta?.requiereCambioCredenciales === true;
  const tokenValidAfterPresente =
    cuenta?.tokenValidAfter !== undefined &&
    cuenta?.tokenValidAfter !== null &&
    cuenta?.tokenValidAfter !== '';
  const destinoDominioGrupoLocal = canonicalLower.endsWith(`@${CANONICAL_DOMAIN}`);
  // buildUsRows solo devuelve filas ya clasificadas como U.S.; estas líneas se
  // imprimen por transparencia y siempre serán true en esta ruta.
  const tipoUS = true;

  if (canonicalOcupadoPorOtraIdentidad) blockers.push('DESTINO_OCUPADO_POR_OTRA_IDENTIDAD');
  if (canonicalReferenciadoPorOtrasCuentas) blockers.push('DESTINO_REFERENCIADO_POR_CUENTAS');
  if (!proveedorPassword) blockers.push('SIN_PROVEEDOR_PASSWORD');
  if (proveedorGoogle || proveedorTelefono || proveedorFederadoOtro) blockers.push('PROVEEDOR_ADICIONAL_PRESENTE');
  if (authDisabled) blockers.push('AUTH_DESHABILITADA');
  if (!cuentaActiva) blockers.push('CUENTA_INACTIVA');
  if (accesoSuspendido) blockers.push('ACCESO_SUSPENDIDO');
  if (!vinculoDirecto && !vinculoAuthLinkApuntaAEstaCuenta) blockers.push('SIN_VINCULO_RESOLUBLE');
  if (!destinoDominioGrupoLocal) blockers.push('DESTINO_DOMINIO_INESPERADO');
  if (!tipoUS) blockers.push('NO_ES_UNIDAD_US');

  lines.push('precheck_q1_identidadUnicaA9: true');
  lines.push(`precheck_q2_vinculoDirectoPropio: ${vinculoDirecto}`);
  lines.push(`precheck_q3_authLinkActivoApuntaAEstaCuenta: ${vinculoAuthLinkPresenteYActivo && vinculoAuthLinkApuntaAEstaCuenta}`);
  lines.push(`precheck_q4_canonicalLibreEnAuth: ${canonicalLibreEnAuth}`);
  lines.push(`precheck_q5_canonicalNoOcupadoPorOtraIdentidad: ${!canonicalOcupadoPorOtraIdentidad}`);
  lines.push(`precheck_q6_canonicalNoReferenciadoPorOtrasCuentas: ${!canonicalReferenciadoPorOtrasCuentas}`);
  lines.push(`precheck_q7_canonicalTechnicalEmailEnAuthLinks: ${canonicalTechnicalEmailEnAuthLinks}`);
  lines.push(`precheck_q8_proveedorPassword: ${proveedorPassword}`);
  lines.push(`precheck_q9_proveedorGoogle: ${proveedorGoogle}`);
  lines.push(`precheck_q10_proveedorTelefono: ${proveedorTelefono}`);
  lines.push(`precheck_q11_proveedorFederadoOtro: ${proveedorFederadoOtro}`);
  lines.push(`precheck_q12_emailAlmacenadoEstaCuentaCoincideCanonico: ${cuentaEmailPropioCoincideCanonico}`);
  lines.push(`precheck_q13_requiereCambioCredenciales: ${requiereCambioCredenciales}`);
  lines.push(`precheck_q14_cuentaActiva: ${cuentaActiva}`);
  lines.push(`precheck_q15_authNoDeshabilitada: ${!authDisabled}`);
  lines.push(`precheck_q16_destinoDominioGrupoLocal: ${destinoDominioGrupoLocal}`);
  lines.push(`precheck_q17_accesoNoSuspendido: ${!accesoSuspendido}`);
  lines.push(`precheck_q18_tokenValidAfterPresente: ${tokenValidAfterPresente}`);
  for (const b of blockers) lines.push(`bloqueo: ${b}`);
  lines.push(`resumen: ${blockers.length === 0 ? 'LISTO' : 'BLOQUEADO'}`);
  return { text: lines.join('\n'), sensible, exitCode: blockers.length === 0 ? 0 : 4 };
}

// --------------------------------------------------------------------------
// MODO OPERADOR — SOLO para el administrador ejecutor de la Opción B autorizada.
// Imprime los valores (localId, correo actual, correo destino, username) ÚNICAMENTE
// en el terminal donde se ejecuta. Nunca en chats, tickets, informes ni Git.
// Requiere DOBLE flag: --modo-operador --confirmo-operador. Solo lectura.
// --------------------------------------------------------------------------
function operadorFlow({ cuentas, personas, authLinks, fbUsers }) {
  const usRows = buildUsRows(cuentas, personas, authLinks, fbUsers);
  const a9 = [];
  for (const row of usRows) {
    if (!row.authUser || !row.authUser.email) { a9.push({ row, unresolved: true }); continue; }
    const canonical = buildCanonicalTechnicalEmailForAccount(row.cuenta).toLowerCase();
    if (String(row.authUser.email).trim().toLowerCase() !== canonical) a9.push({ row, unresolved: false });
  }
  const lines = [];
  lines.push('*** MODO OPERADOR — SALIDA CONFIDENCIAL PARA EL ADMINISTRADOR EJECUTOR ***');
  lines.push('*** NO pegar esta salida en chats, tickets, informes ni Git. Borrarla al terminar. ***');
  lines.push(`candidatasA9: ${a9.length}`);
  if (a9.length !== 1 || a9[0].unresolved) {
    lines.push('*** OPERACIÓN DETENIDA: no hay exactamente una candidata A9. No continuar. ***');
    return { text: lines.join('\n'), exitCode: 4 };
  }
  const { cuenta, authUser } = a9[0].row;
  const cuentaUid = String(cuenta?.uid || cuenta?.id || '').trim();
  const cuentaDocId = String(cuenta?.id || cuentaUid).trim();
  const canonical = buildCanonicalTechnicalEmailForAccount(cuenta);
  const authEmail = String(authUser.email).trim().toLowerCase();
  lines.push(`cuenta_documentId_firestore: ${cuentaDocId}`);
  lines.push(`localId_identidad_auth: ${String(authUser.localId || '').trim()}`);
  lines.push(`correo_auth_actual: ${authEmail}`);
  lines.push(`correo_destino_objetivo: ${canonical}`);
  lines.push(`correo_destino_almacenado_en_cuentas: ${String(cuenta?.email || '').trim()}`);
  lines.push(`username_almacenado_en_cuentas: ${String(cuenta?.username || '').trim()}`);
  lines.push(`emails_destino_coinciden_canonico: ${canonical.toLowerCase() === String(cuenta?.email || '').trim().toLowerCase()}`);
  lines.push('*** Fin de la salida confidencial. No distribuir. ***');
  return { text: lines.join('\n'), exitCode: 0 };
}

// --------------------------------------------------------------------------
// Selftest offline (fixture sintética; NO toca red ni producción)
// --------------------------------------------------------------------------
async function selftest() {
  const expect = (cond, label) => {
    if (!cond) { console.error(`SELFTEST FAIL: ${label}`); process.exit(1); }
  };
  expect(buildCanonicalTechnicalEmailForAccount({ username: 'García Rol1' }) === 'garciarol1@grupo.local', 'canónico NFD+minúsculas+sin espacios');
  expect(JSON.stringify(buildLegacyTechnicalEmailCandidates('garciarol1')) === JSON.stringify(['garciarol1@portal.local', 'garciarol1@portal.es', 'garcia.rol1@grupo.local', 'garcia.rol1@portal.local', 'garcia.rol1@portal.es']), 'fallbacks de cuenta puntiada');
  expect(JSON.stringify(buildLegacyTechnicalEmailCandidates('garcia.rol1')) === JSON.stringify(['garcia.rol1@portal.local', 'garcia.rol1@portal.es', 'garciarol1@grupo.local', 'garciarol1@portal.local', 'garciarol1@portal.es']), 'fallbacks inversos');
  expect(normalizeAccountUsername('Niño ROL2') === 'ninorol2', 'ñ→n, NFD');
  expect(resolveHistoricalAccountUsername({ uid: 'u', username: null, email: 'Apellido.Rol2@Portal.Es' }) === 'apellido.rol2', 'fallback a email para username ausente');

  const cuentas = [
    { id: 'uid-syn-01', data: { uid: 'uid-syn-01', username: 'syntheticalpha1', tipoServicio: 'US', activo: true } },
    { id: 'uid-syn-02', data: { uid: 'uid-syn-02', username: 'syntheticrol2', tipoServicio: 'US', activo: true } },
    { id: 'uid-syn-03', data: { uid: 'uid-syn-03', username: 'syntheticgamma1', tipoServicio: 'GUARDIA', activo: true } },
  ];
  const personas = [];
  const authLinks = [];
  const fbUsers = [
    { localId: 'uid-syn-01', email: 'syntheticalpha1@grupo.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'X'.repeat(20) },
    { localId: 'uid-syn-02', email: 'Synthetic.Rol2@portal.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'Y'.repeat(20), disabled: false },
  ];
  const { text, sensible } = analyze({ cuentas, personas, authLinks, fbUsers });
  assertAnonymized(text, sensible);
  expect(text.includes('cuentasUsEvaluadas: 2'), 'selftest evalúa 2 U.S.');
  expect(text.includes('cuentasUsA9_noCanonico: 1'), 'selftest detecta 1 no canónica');
  expect(text.includes('cuentasUsA9_ningunCandidato: 0'), 'selftest detecta vía legacy');
  expect(text.includes('q2_dominioBucket: portal.local'), 'selftest bucket dominio');
  expect(text.includes('q4_fallbacksCoinciden: [false,false,false,true,false]'), 'selftest fallback punteado portal.local (índice 3)');
  expect(text.includes('q4_fallbackCoincidenteIndex: 3'), 'selftest índice 3');
  expect(text.includes('q3_coincideTrasQuitarPuntos: true'), 'selftest diferencia explicada por puntos');
  expect(text.includes('qX_ningunCandidatoCoincide: false'), 'selftest hay un candidato que coincide');
  expect(text.includes('q5_viaResolucion: directo'), 'selftest vía directa');

  // PRECHECK OPCIÓN B — caso LISTO (destino libre)
  const pre = precheckB({ cuentas, personas, authLinks, fbUsers });
  assertAnonymized(pre.text, pre.sensible);
  expect(pre.text.includes('candidatasA9: 1'), 'precheck detecta 1 candidata');
  expect(pre.text.includes('precheck_q4_canonicalLibreEnAuth: true'), 'precheck destino libre');
  expect(pre.text.includes('precheck_q8_proveedorPassword: true'), 'precheck proveedor password');
  expect(pre.text.includes('precheck_q16_destinoDominioGrupoLocal: true'), 'precheck dominio destino');
  expect(pre.text.includes('resumen: LISTO'), 'precheck resumen LISTO');

  // PRECHECK OPCIÓN B — caso BLOQUEADO (destino ocupado por otra identidad)
  const fbUsersOccupied = [
    ...fbUsers,
    { localId: 'uid-syn-99', email: 'syntheticrol2@grupo.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'Z'.repeat(20) },
  ];
  const preBlocked = precheckB({ cuentas, personas, authLinks, fbUsers: fbUsersOccupied });
  assertAnonymized(preBlocked.text, preBlocked.sensible);
  expect(preBlocked.text.includes('precheck_q5_canonicalNoOcupadoPorOtraIdentidad: false'), 'precheck detecta destino ocupado');
  expect(preBlocked.text.includes('bloqueo: DESTINO_OCUPADO_POR_OTRA_IDENTIDAD'), 'precheck bloqueo por destino ocupado');
  expect(preBlocked.text.includes('resumen: BLOQUEADO'), 'precheck resumen BLOQUEADO');

  // MODO OPERADOR — fixture sintética (verifica selección y marcadores; sin red)
  const op = operadorFlow({ cuentas, personas, authLinks, fbUsers });
  expect(op.exitCode === 0, 'operador exitCode 0 con 1 candidata');
  expect(op.text.includes('candidatasA9: 1'), 'operador detecta 1 candidata');
  expect(op.text.includes('correo_auth_actual: synthetic.rol2@portal.local'), 'operador imprime dato sintético esperado');
  expect(op.text.includes('MODO OPERADOR'), 'operador muestra banner de confidencialidad');
  const opZero = operadorFlow({ cuentas: cuentas.slice(0, 1), personas, authLinks, fbUsers: fbUsers.filter((u) => u.localId === 'uid-syn-01') });
  expect(opZero.exitCode === 4, 'operador aborta sin candidata A9');

  const todas = analyze({ cuentas, personas, authLinks, fbUsers }, 'todas');
  assertAnonymized(todas.text, todas.sensible);
  expect(todas.text.includes('unidad: todas'), 'selftest todas unidad');
  expect(todas.text.includes('cuentasTodasEvaluadas: 3'), 'selftest todas evalúa 3');
  expect(todas.text.includes('cuentasTodasA9_noCanonico: 1'), 'selftest todas detecta 1 no canónica');
  const ug = analyze({ cuentas, personas, authLinks, fbUsers }, 'ug');
  expect(ug.text.includes('cuentasUGEvaluadas: 1'), 'selftest ug evalúa 1');

  console.log(text);

  // AFECTADOS — resolución anónima, suspensión/disponibilidad
  const cuentasAfectadas = [
    { id: 'uid-parres', data: { uid: 'uid-parres', username: 'parresrol1', nombre: 'PARRES', tipoServicio: 'GUARDIA', activo: true } },
    { id: 'uid-gallego', data: { uid: 'uid-gallego', username: 'gallegorol2', nombre: 'GALLEGO', tipoServicio: 'US', activo: true, accesoSuspendido: true } },
    { id: 'uid-leon', data: { uid: 'uid-leon', username: 'leonsalasrol1', nombre: 'LEON SALAS', tipoServicio: 'GUARDIA', activo: true } },
    { id: 'uid-mira', data: { uid: 'uid-mira', username: 'mirarol1', nombre: 'MIRA', tipoServicio: 'GUARDIA', activo: true } },
    { id: 'uid-gimenez', data: { uid: 'uid-gimenez', username: 'gimenezrol2', nombre: 'GIMENEZ', tipoServicio: 'US', activo: true } },
    { id: 'uid-ramos', data: { uid: 'uid-ramos', username: 'ramosrol1', nombre: 'RAMOS', tipoServicio: 'US', activo: true } },
  ];
  const fbAfectados = [
    { localId: 'uid-parres', email: 'parres.rol1@portal.es', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'P'.repeat(20) },
    { localId: 'uid-gallego', email: 'gallegorol2@grupo.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'G'.repeat(20), disabled: true },
    { localId: 'uid-leon', email: 'leonsalasrol1@grupo.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'L'.repeat(20) },
    { localId: 'uid-mira', email: 'mirarol1@grupo.local', providerUserInfo: [{ providerId: 'google.com' }] },
    { localId: 'uid-gimenez', email: 'gimenez.rol2@portal.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'J'.repeat(20) },
    { localId: 'uid-ramos', email: 'ramosrol1@grupo.local', providerUserInfo: [{ providerId: 'password' }], passwordHash: 'R'.repeat(20) },
  ];
  const availabilityReadOnly = async (url) => {
    if (String(url).endsWith('/api/availability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ availability: { mode: 'ACTIVA' }, readOnly: false }),
      };
    }
    throw new Error('red bloqueada en selftest');
  };
  const af = await affectedAnalysis(
    { cuentas: cuentasAfectadas, personas: [], authLinks: [], fbUsers: fbAfectados },
    { readOnly: availabilityReadOnly, appUrl: 'https://ejemplo.invalid' }
  );
  assertAnonymized(af.text, af.sensible);
  expect(af.text.includes('afectados_total: 6'), 'afectados total 6');
  expect(af.text.includes('disponibilidad_modo: ACTIVA'), 'afectados disponibilidad ACTIVA');
  expect(af.text.includes('afectado_1: caso_1'), 'afectado 1 anónimo');
  expect(af.text.includes('afectado_4: caso_4'), 'afectado 4 anónimo');
  expect(af.text.includes('accesoSuspendido: true'), 'afectados detectan suspensión');
  expect(af.text.includes('q5_authDisabled: true'), 'afectados detectan Auth deshabilitado');
  expect(af.text.includes('q2_dominioBucket: portal.es'), 'afectados clasifican dominio');
  expect(af.text.includes('q4_fallbackCoincidenteIndex: 3'), 'afectados detectan fallback');
  expect(af.text.includes('q5_passwordConfigurada: false'), 'afectados detectan Google-only');

  console.log('SELFTEST OK (fixture sintética, sin red; incluye PRECHECK, MODO OPERADOR y AFECTADOS)');
}

// --------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------
async function main() {
  if (process.argv.includes('--selftest')) return await selftest();

  const precheckMode = process.argv.includes('--precheck-b');
  const operadorMode = process.argv.includes('--modo-operador');
  const afectadosMode = process.argv.includes('--afectados');
  const unit = normalizeUnitArg(process.argv);
  if (unit !== 'us' && (precheckMode || operadorMode || afectadosMode)) {
    throw new Error('--unidad solo aplica al sondeo A9; --precheck-b, --modo-operador y --afectados operan sobre el censo completo.');
  }
  const appUrlArg = process.argv.find((a) => String(a).startsWith('--app-url='));
  const appUrl = appUrlArg ? String(appUrlArg).split('=').slice(1).join('=') : DEFAULT_APP_URL;
  if (operadorMode && !process.argv.includes('--confirmo-operador')) {
    throw new Error('--modo-operador requiere también --confirmo-operador. Su salida es CONFIDENCIAL: solo en el terminal del administrador ejecutor; nunca en chats, tickets, informes ni Git.');
  }
  const cfgPath = path.resolve(process.cwd(), PROJECT_CONFIG_FILE);
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`No encuentro ${PROJECT_CONFIG_FILE} en el directorio actual. Ejecuta desde la raíz del repo en Cloud Shell.`);
  }
  const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const cfg = {
    projectId: String(rawCfg.projectId || '').trim(),
    firestoreDatabaseId: String(rawCfg.firestoreDatabaseId || '(default)').trim(),
  };
  if (!cfg.projectId) throw new Error('firebase-applet-config.json incompleto: falta projectId.');

  let accessToken = '';
  try {
    accessToken = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }).trim();
  } catch {
    throw new Error('No se pudo obtener el token OAuth2 vía `gcloud auth print-access-token`. Ejecuta `gcloud auth login` en Cloud Shell y reintenta.');
  }
  if (!accessToken) throw new Error('Token OAuth2 vacío. Ejecuta `gcloud auth login`.');

  const [cuentas, personas, authLinks, fbUsers] = await Promise.all([
    fetchCollection(cfg, 'cuentas', accessToken, readOnlyFetch),
    fetchCollection(cfg, 'personas', accessToken, readOnlyFetch),
    fetchCollection(cfg, 'auth_links', accessToken, readOnlyFetch),
    fetchAllAuthUsers(cfg, accessToken, readOnlyFetch),
  ]);

  if (operadorMode) {
    // MODO OPERADOR: imprime valores CONFIDENCIALES en el terminal del ejecutor.
    // Sin puerta de anonimización (es el punto del modo) pero con banner y doble flag.
    const result = operadorFlow({ cuentas, personas, authLinks, fbUsers });
    console.log(result.text);
    process.exitCode = result.exitCode;
    return;
  }

  if (afectadosMode) {
    const { text, sensible } = await affectedAnalysis(
      { cuentas, personas, authLinks, fbUsers },
      { readOnly: readOnlyFetch, appUrl }
    );
    assertAnonymized(text, [...sensible, accessToken, appUrl]);
    console.log(text);
    console.log('PUERTA DE ANONIMIZACIÓN: OK');
    return;
  }

  const { text, sensible } = precheckMode
    ? precheckB({ cuentas, personas, authLinks, fbUsers })
    : analyze({ cuentas, personas, authLinks, fbUsers }, unit);
  assertAnonymized(text, [...sensible, accessToken]);
  console.log(text);
  console.log('PUERTA DE ANONIMIZACIÓN: OK');
  if (precheckMode) {
    process.exitCode = text.includes('resumen: LISTO') ? 0 : 4;
  }
}

// Export de las funciones puras APENAS para verificación offline de equivalencia
// con src/utils/authIdentifierHelper.ts. main() solo corre cuando el fichero
// se ejecuta como script (import.meta.url === argv[1]), no al importarlo.
const isDirectRun = (() => {
  try {
    const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
    return import.meta.url === entry;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  main().catch((err) => {
    // Nunca imprimir datos; los errores de este script no interpolan valores reales.
    console.error(`OPERACIÓN DETENIDA (solo lectura): ${String(err?.message || err).slice(0, 300)}`);
    process.exit(1);
  });
}

export {
  normalizeAccountUsername,
  resolveHistoricalAccountUsername,
  buildCanonicalTechnicalEmailForAccount,
  buildLegacyTechnicalEmailCandidates,
};
