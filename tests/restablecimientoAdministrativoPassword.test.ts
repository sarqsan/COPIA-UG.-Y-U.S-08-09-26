import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server.js';
import { createZeroIamServerStore } from './helpers/legacyZeroIamStore.js';
import {
  AdminPasswordResetError,
  createAdminPasswordResetServiceFromEnv,
  deriveInitialCredentialsFromPersona,
  type PrivilegedPasswordResetService,
} from '../server/adminPasswordResetService.js';
import { resolveLoginIdentityForPasswordReset } from '../server/authIdentityResolution.js';
import { signInWithEmailPasswordRest } from '../server/firebaseAuthRestClient.js';
import {
  changePasswordViaServer,
  loginViaServer,
} from '../src/services/authClientService.js';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso.js';
import {
  decodeFirestoreFields,
  decodeFirestoreValue,
  encodeFirestoreFields,
} from '../server/firestoreRestClient.js';

type MockReadEntry =
  | { kind: 'getDocument'; path: string; resultDocs: number }
  | { kind: 'listCollection'; path: string; resultDocs: number }
  | {
      kind: 'runQuery';
      path: string;
      resultDocs: number;
      filters: Array<{ field: string; op: string; value: unknown }>;
    };

function readFieldPath(data: Record<string, any>, fieldPath: string): any {
  return fieldPath.split('.').reduce<any>((acc, part) => {
    if (acc && typeof acc === 'object') return acc[part];
    return undefined;
  }, data);
}

function matchesFieldFilter(data: Record<string, any>, filter: any): boolean {
  const fieldPath = String(filter?.field?.fieldPath || '');
  const op = String(filter?.op || 'EQUAL');
  const expected = decodeFirestoreValue(filter?.value);
  const actual = readFieldPath(data, fieldPath);
  switch (op) {
    case 'EQUAL':
      return actual === expected;
    case 'NOT_EQUAL':
      return actual !== expected;
    case 'LESS_THAN':
      return actual < expected;
    case 'LESS_THAN_OR_EQUAL':
      return actual <= expected;
    case 'GREATER_THAN':
      return actual > expected;
    case 'GREATER_THAN_OR_EQUAL':
      return actual >= expected;
    case 'IN':
      return Array.isArray(expected) && expected.some((v) => v === actual);
    case 'ARRAY_CONTAINS':
      return Array.isArray(actual) && actual.some((v) => v === expected);
    default:
      return true;
  }
}

function matchesStructuredWhere(data: Record<string, any>, where: any): boolean {
  if (!where) return true;
  if (where.fieldFilter) return matchesFieldFilter(data, where.fieldFilter);
  if (where.compositeFilter) {
    const filters = Array.isArray(where.compositeFilter.filters)
      ? where.compositeFilter.filters
      : [];
    if (String(where.compositeFilter.op || 'AND').toUpperCase() === 'OR') {
      return filters.some((f: any) => matchesStructuredWhere(data, f));
    }
    return filters.every((f: any) => matchesStructuredWhere(data, f));
  }
  return true;
}

function extractQueryFilters(where: any): Array<{ field: string; op: string; value: unknown }> {
  if (!where) return [];
  if (where.fieldFilter) {
    return [
      {
        field: String(where.fieldFilter.field?.fieldPath || ''),
        op: String(where.fieldFilter.op || 'EQUAL'),
        value: decodeFirestoreValue(where.fieldFilter.value),
      },
    ];
  }
  if (where.compositeFilter) {
    return (where.compositeFilter.filters || []).flatMap((f: any) => extractQueryFilters(f));
  }
  return [];
}

/**
 * SUITE SINTÉTICA — RESTABLECIMIENTO ADMINISTRATIVO DE CONTRASEÑAS (A)
 * Y ACTIVACIÓN INICIAL DE PRIMER ACCESO (B)
 * =====================================================================
 *
 * Pruebas 100% sintéticas y aisladas: mock RS256 + mock Identity Toolkit REST
 * + mock Firestore REST. NINGUNA cuenta real es accedida ni modificada.
 * El servicio privilegiado se simula con una implementación en memoria que
 * imita Admin SDK (en producción se exige FIREBASE_SERVICE_ACCOUNT_JSON o
 * GOOGLE_APPLICATION_CREDENTIALS; sin ellas la operación A es fail-closed).
 */

const PROJECT_ID = 'admin-reset-test-proj';
const DATABASE_ID = '(default)';
const KID = 'test-rs256-kid-adminreset';

const { publicKey: TEST_PUB_KEY, privateKey: TEST_PRIV_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const TEST_PASSWORD_ADMIN = 'Admin1#ClaveReal2026!';
const TEST_PASSWORD_GARCIA = 'Garcia#Habitual2026!';
const TEST_PASSWORD_LOPEZ = 'Lopez#Habitual2026!';
const TEST_PASSWORD_DEFINITIVA = 'ClavePersonal#Definitiva2026!';

function signTestFirebaseIdToken(params: {
  uid: string;
  email: string;
  signInProvider?: string;
}): string {
  const now = Math.floor(Date.now() / 1000); // iat=ahora: un login posterior a un reset debe superar tokenValidAfter
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      sub: params.uid,
      user_id: params.uid,
      email: params.email,
      email_verified: false,
      iat: now,
      auth_time: now,
      exp: now + 3600,
      firebase: { sign_in_provider: params.signInProvider ?? 'password' },
    })
  ).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), TEST_PRIV_KEY)
    .toString('base64url');
  return `${header}.${payload}.${sig}`;
}

class MockFirestoreRestServer {
  readonly docs = new Map<string, Record<string, any>>();
  readonly readLog: MockReadEntry[] = [];
  documentReads = 0;
  private server: http.Server | null = null;
  baseUrl = '';

  resetReadMetrics(): void {
    this.readLog.length = 0;
    this.documentReads = 0;
  }

  fullCollectionReads(): string[] {
    return this.readLog
      .filter((entry) => entry.kind === 'listCollection')
      .map((entry) => entry.path);
  }

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const prefix = `/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const body = rawBody ? JSON.parse(rawBody) : null;

        if (req.method === 'POST' && url.pathname === `${prefix}:commit`) {
          const writes = Array.isArray(body?.writes) ? body.writes : [];
          for (const w of writes) {
            if (w.delete) {
              const rel = String(w.delete).slice(`${prefix.slice(4)}/`.length);
              this.docs.delete(rel);
            } else if (w.update?.name) {
              const fullName = String(w.update.name);
              const marker = '/documents/';
              const rel = fullName.slice(fullName.indexOf(marker) + marker.length);
              const decoded = decodeFirestoreFields(w.update.fields || {});
              if (w.updateMask?.fieldPaths) {
                const existing = this.docs.get(rel) || {};
                this.docs.set(rel, { ...existing, ...decoded });
              } else {
                this.docs.set(rel, decoded);
              }
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ writeResults: writes.map(() => ({})) }));
          return;
        }

        if (req.method === 'POST' && url.pathname === `${prefix}:runQuery`) {
          const structuredQuery = body?.structuredQuery || {};
          const col = structuredQuery?.from?.[0]?.collectionId;
          const where = structuredQuery?.where;
          const limit = Number(structuredQuery?.limit || 0);
          const matches: any[] = [];
          for (const [k, v] of this.docs.entries()) {
            if (!k.startsWith(`${col}/`) || k.slice(col.length + 1).includes('/')) continue;
            if (!matchesStructuredWhere(v, where)) continue;
            matches.push({
              document: {
                name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`,
                fields: encodeFirestoreFields(v),
              },
            });
            if (limit > 0 && matches.length >= limit) break;
          }
          this.readLog.push({
            kind: 'runQuery',
            path: String(col || ''),
            resultDocs: matches.length,
            filters: extractQueryFilters(where),
          });
          this.documentReads += matches.length;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(matches));
          return;
        }

        if (req.method === 'GET' && url.pathname.startsWith(`${prefix}/`)) {
          const rel = decodeURIComponent(url.pathname.slice(prefix.length + 1));
          if (!rel.includes('/')) {
            const documents: any[] = [];
            for (const [k, v] of this.docs.entries()) {
              if (k.startsWith(`${rel}/`) && !k.slice(rel.length + 1).includes('/')) {
                documents.push({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`,
                  fields: encodeFirestoreFields(v),
                });
              }
            }
            this.readLog.push({ kind: 'listCollection', path: rel, resultDocs: documents.length });
            this.documentReads += documents.length;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ documents }));
            return;
          }
          const docData = this.docs.get(rel);
          if (!docData) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }));
            return;
          }
          this.readLog.push({ kind: 'getDocument', path: rel, resultDocs: 1 });
          this.documentReads += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${rel}`,
              fields: encodeFirestoreFields(docData),
            })
          );
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Unhandled' } }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Error' } }));
      }
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

class MockIdentityToolkitAuth {
  readonly usersByEmail = new Map<
    string,
    {
      localId: string;
      email: string;
      password: string;
      disabled?: boolean;
      providerIds?: string[];
    }
  >();
  private seq = 1;

  newFirebaseUid(mockFs: MockFirestoreRestServer): string {
    let candidate = '';
    do {
      candidate = `fb-uid-${this.seq++}`;
    } while (
      [...this.usersByEmail.values()].some((u) => u.localId === candidate) ||
      mockFs.docs.has(`cuentas/${candidate}`) ||
      mockFs.docs.has(`auth_links/${candidate}`)
    );
    return candidate;
  }

  seed(
    email: string,
    password: string,
    localId?: string,
    options?: { disabled?: boolean; providerIds?: string[] }
  ) {
    const clean = email.trim().toLowerCase();
    const uid = localId || `fb-uid-${this.seq++}`;
    this.usersByEmail.set(clean, {
      localId: uid,
      email: clean,
      password,
      disabled: options?.disabled === true,
      providerIds: options?.providerIds || ['password'],
    });
    return uid;
  }

  buildRestFetchImpl(mockFs: MockFirestoreRestServer): typeof fetch {
    return (async (input: any, init?: any) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.includes('accounts:signUp')) {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (this.usersByEmail.has(email)) {
          return new Response(JSON.stringify({ error: { message: 'EMAIL_EXISTS' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Firebase asigna un UID nuevo e impredecible: nunca reutiliza el UID
        // histórico de una cuenta ni un UID ya presente en /auth_links.
        const localId = this.seed(email, password, this.newFirebaseUid(mockFs));
        const idToken = signTestFirebaseIdToken({ uid: localId, email, signInProvider: 'password' });
        return new Response(
          JSON.stringify({ localId, email, idToken, refreshToken: `ref-${localId}`, expiresIn: '3600' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('accounts:signInWithPassword')) {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const found = this.usersByEmail.get(email);
        if (!found || found.password !== password) {
          return new Response(JSON.stringify({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const idToken = signTestFirebaseIdToken({
          uid: found.localId,
          email: found.email,
          signInProvider: 'password',
        });
        return new Response(
          JSON.stringify({
            localId: found.localId,
            email: found.email,
            idToken,
            refreshToken: `ref-${found.localId}`,
            expiresIn: '3600',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('accounts:update')) {
        // Solo para pruebas de verificación del Admin SDK simulado; el flujo REST
        // nunca usa accounts:update para contraseñas ajenas.
        const email = String(body.email || '').trim().toLowerCase();
        const newPassword = String(body.password || '');
        const found = this.usersByEmail.get(email);
        if (!found) {
          return new Response(JSON.stringify({ error: { message: 'EMAIL_NOT_FOUND' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        found.password = newPassword;
        return new Response(JSON.stringify({ localId: found.localId, email: found.email }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ error: { message: 'UNSUPPORTED' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  }
}

/**
 * Servicio privilegiado SIMULADO (imita Admin SDK contra el mock en memoria).
 * En producción el real requiere FIREBASE_SERVICE_ACCOUNT_JSON o
 * GOOGLE_APPLICATION_CREDENTIALS; si faltan, fail-closed.
 */
function buildPrivilegedStub(mockAuth: MockIdentityToolkitAuth): PrivilegedPasswordResetService {
  return {
    mode: 'admin-sdk',
    async lookupAuthIdentities(request) {
      // El arnés modela una consulta real de Admin SDK: sólo se marca VERIFIED
      // porque el doble de Auth conoce providerIds y password de cada identidad.
      const emails = Array.from(
        new Set((request.emails || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))
      );
      const uids = Array.from(
        new Set((request.uids || []).map((u) => String(u || '').trim()).filter(Boolean))
      );
      const found = new Map<string, any>();
      for (const email of emails) {
        const user = mockAuth.usersByEmail.get(email);
        if (!user) continue;
        const providerIds = user.providerIds || ['password'];
        found.set(user.localId, {
          uid: user.localId,
          email: user.email,
          disabled: user.disabled === true,
          providerIds,
          hasPassword: providerIds.includes('password'),
        });
      }
      for (const uid of uids) {
        for (const user of mockAuth.usersByEmail.values()) {
          if (user.localId !== uid) continue;
          const providerIds = user.providerIds || ['password'];
          found.set(user.localId, {
            uid: user.localId,
            email: user.email,
            disabled: user.disabled === true,
            providerIds,
            hasPassword: providerIds.includes('password'),
          });
        }
      }
      return {
        ok: true,
        verified: true,
        source: 'admin-sdk',
        identities: Array.from(found.values()),
        hasProviderData: true,
      };
    },
    async setPasswordForExistingIdentity({ cuentaUid, candidateEmails, newPassword, authLinkFirebaseUid }) {
      const candidates = Array.from(
        new Set(candidateEmails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))
      );
      // Mismo orden e idéntica semántica que el login real y que el servicio
      // de producción: primera identidad EXISTENTE con contraseña; si no
      // corresponde a la cuenta (o contradice el vínculo) → fail-closed.
      const existingIdentities = candidates
        .map((email) => {
          const user = mockAuth.usersByEmail.get(email);
          if (!user) return null;
          return {
            uid: user.localId,
            email: user.email,
            disabled: user.disabled === true,
            providerIds: user.providerIds || ['password'],
            hasPassword: (user.providerIds || ['password']).includes('password'),
          };
        })
        .filter((u): u is NonNullable<typeof u> => Boolean(u));
      const resolution = resolveLoginIdentityForPasswordReset({
        loginCandidateEmails: candidates,
        existingIdentities,
        cuentaUid,
        verifiedPasswordLinkUid: authLinkFirebaseUid,
      });
      if (resolution.kind === 'AUTH_IDENTITY_NOT_FOUND') {
        throw new AdminPasswordResetError(
          'AUTH_IDENTITY_NOT_FOUND',
          'No existe una identidad en Firebase Authentication para este usuario histórico. Utiliza «Activación inicial» para el primer acceso.'
        );
      }
      if (resolution.kind === 'AUTH_IDENTITY_DISABLED') {
        throw new AdminPasswordResetError(
          'AUTH_IDENTITY_DISABLED',
          'La identidad de Firebase Authentication que utilizaría este usuario está deshabilitada.'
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
          'La primera identidad con contraseña del usuario no coincide con el vínculo PASSWORD_LOCAL verificado de su cuenta. No se ha modificado ninguna credencial.'
        );
      }
      const user = mockAuth.usersByEmail.get(resolution.matchedCandidate)!;
      user.password = newPassword; // Toda la credencial nueva vive solo en memoria del mock.
      return {
        uid: user.localId,
        email: resolution.matchedCandidate,
        preservedCorrespondence: true,
      };
    },
  };
}

const privilegedStubFailingNotConfigured: PrivilegedPasswordResetService = {
  mode: 'unconfigured',
  async setPasswordForExistingIdentity() {
    throw new AdminPasswordResetError(
      'ADMIN_SDK_NOT_CONFIGURED',
      'El restablecimiento administrativo sobre una identidad ya existente requiere credenciales privilegiadas del servidor.'
    );
  },
};

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  ✘ ${name}`);
    console.error(`    ${err?.stack || err?.message || err}`);
  }
}

async function run() {
  console.log('\n=== SUITE SINTÉTICA: RESTABLECIMIENTO ADMINISTRATIVO Y ACTIVACIÓN INICIAL ===\n');

  const mockFs = new MockFirestoreRestServer();
  await mockFs.start();
  const mockAuth = new MockIdentityToolkitAuth();
  const nowIso = new Date().toISOString();

  // ---------- Semilla sintética ----------
  // ADMIN1 (actor). Identidad DIRECTA (localId === cuenta.uid), como tras B1.
  mockFs.docs.set('cuentas/admin-1-uid', {
    id: 'admin-1-uid',
    uid: 'admin-1-uid',
    personaId: null,
    username: 'admin1',
    email: 'admin1@grupo.local',
    nombre: 'Administrador 1',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('aceptaciones_proteccion_datos/admin-1-uid', {
    uid: 'admin-1-uid',
    estado: 'ACEPTADO',
    version: PROTECCION_DATOS_AVISO_VERSION,
    textoId: PROTECCION_DATOS_TEXTO_ID,
    fechaAceptacion: nowIso,
  });
  mockAuth.seed('admin1@grupo.local', TEST_PASSWORD_ADMIN, 'admin-1-uid');

  // ADMIN2 (candidato a restablecimiento directo). Identidad directa.
  mockFs.docs.set('cuentas/admin-2-uid', {
    id: 'admin-2-uid',
    uid: 'admin-2-uid',
    personaId: null,
    username: 'admin2',
    email: 'admin2@grupo.local',
    nombre: 'Administrador 2',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockAuth.seed('admin2@grupo.local', 'Admin2#ClaveReal2026!', 'admin-2-uid');

  // GARCÍA (Rol 1 U.G.) — identidad legada @portal.es con vínculo verificado.
  mockFs.docs.set('personas/pers-garcia-1', {
    id: 'pers-garcia-1',
    nombre: 'GARCÍA',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-garcia-1', {
    id: 'user-pers-garcia-1',
    uid: 'user-pers-garcia-1',
    personaId: 'pers-garcia-1',
    username: 'garciarol1',
    email: 'garcia.rol1@portal.es',
    nombre: 'GARCÍA',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  const garciaFbUid = mockAuth.seed('garcia.rol1@portal.es', TEST_PASSWORD_GARCIA);
  mockFs.docs.set(`auth_links/${garciaFbUid}`, {
    firebaseUid: garciaFbUid,
    cuentaUid: 'user-pers-garcia-1',
    personaId: 'pers-garcia-1',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'garcia.rol1@portal.es',
    fechaVinculacion: nowIso,
  });

  // LÓPEZ (Rol 2 U.S.) — ya activado (PASSWORD_LOCAL) → B debe rechazarlo.
  mockFs.docs.set('personas/pers-lopez-2', {
    id: 'pers-lopez-2',
    nombre: 'LÓPEZ',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-lopez-2', {
    id: 'user-pers-lopez-2',
    uid: 'user-pers-lopez-2',
    personaId: 'pers-lopez-2',
    username: 'lopezrol2',
    email: 'lopezrol2@portal.local',
    nombre: 'LÓPEZ',
    rol: 'USUARIO',
    tipoServicio: 'US',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  const lopezFbUid = mockAuth.seed('lopezrol2@portal.local', TEST_PASSWORD_LOPEZ);
  mockFs.docs.set(`auth_links/${lopezFbUid}`, {
    firebaseUid: lopezFbUid,
    cuentaUid: 'user-pers-lopez-2',
    personaId: 'pers-lopez-2',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'lopezrol2@portal.local',
    fechaVinculacion: nowIso,
  });

  // ORTIZ (Rol 1 U.G.) — NUNCA activado, sin username ni email en la cuenta → B deriva credenciales.
  mockFs.docs.set('personas/pers-ortiz-3', {
    id: 'pers-ortiz-3',
    nombre: 'ORTIZ',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-ortiz-3', {
    id: 'user-pers-ortiz-3',
    uid: 'user-pers-ortiz-3',
    personaId: 'pers-ortiz-3',
    nombre: 'ORTIZ',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // RAMÍREZ (Rol 2 U.S.) — NUNCA activado, identificador histórico válido a preservar.
  mockFs.docs.set('personas/pers-ramirez-4', {
    id: 'pers-ramirez-4',
    nombre: 'RAMÍREZ',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-ramirez-4', {
    id: 'user-pers-ramirez-4',
    uid: 'user-pers-ramirez-4',
    personaId: 'pers-ramirez-4',
    username: 'ramirezrol2',
    email: 'ramirez.rol2@portal.es',
    nombre: 'RAMÍREZ',
    rol: 'USUARIO',
    tipoServicio: 'US',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // ALUMNO — persona sin ROL 1/ROL 2 → B rechazado.
  mockFs.docs.set('personas/pers-alumno-5', {
    id: 'pers-alumno-5',
    nombre: 'PÉREZ',
    empleo: 'ALUMNO',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-alumno-5', {
    id: 'user-pers-alumno-5',
    uid: 'user-pers-alumno-5',
    personaId: 'pers-alumno-5',
    username: 'perezalumno',
    email: 'perezalumno@grupo.local',
    nombre: 'PÉREZ',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // Cuenta USUARIO sin personaId → B rechazado.
  mockFs.docs.set('cuentas/user-nopersona-6', {
    id: 'user-nopersona-6',
    uid: 'user-nopersona-6',
    personaId: null,
    username: 'huerfano1',
    email: 'huerfano1@grupo.local',
    nombre: 'CUENTA SIN PERSONA',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // SOTO (Rol 1 U.G.) — persona con DOS cuentas históricas → B rechazado por duplicidad.
  mockFs.docs.set('personas/pers-soto-7', {
    id: 'pers-soto-7',
    nombre: 'SOTO',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-soto-7', {
    id: 'user-pers-soto-7',
    uid: 'user-pers-soto-7',
    personaId: 'pers-soto-7',
    username: 'sotorol1',
    email: 'sotorol1@grupo.local',
    nombre: 'SOTO',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('cuentas/user-pers-soto-dup-7', {
    id: 'user-pers-soto-dup-7',
    uid: 'user-pers-soto-dup-7',
    personaId: 'pers-soto-7',
    username: 'sotodupol1',
    email: 'sotodupol1@grupo.local',
    nombre: 'SOTO',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // VEGA (Rol 2 U.S.) — identidad Google de recuperación vinculada a la persona → B rechazado.
  mockFs.docs.set('personas/pers-vega-8', {
    id: 'pers-vega-8',
    nombre: 'VEGA',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-vega-8', {
    id: 'user-pers-vega-8',
    uid: 'user-pers-vega-8',
    personaId: 'pers-vega-8',
    username: 'vegarol2',
    email: 'vegarol2@grupo.local',
    nombre: 'VEGA',
    rol: 'USUARIO',
    tipoServicio: 'US',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  const vegaGoogleFbUid = 'fb-google-vega-8';
  mockFs.docs.set(`auth_links/${vegaGoogleFbUid}`, {
    firebaseUid: vegaGoogleFbUid,
    cuentaUid: 'user-pers-vega-8',
    personaId: 'pers-vega-8',
    authMethod: 'GOOGLE_RECOVERY',
    technicalEmail: 'vega.google@gmail.invalid',
    fechaVinculacion: nowIso,
  });

  // BLANCO (Rol 2 U.G.) — registro previo en Auth para identificador derivado → EMAIL_EXISTS, sin sobrescritura.
  mockFs.docs.set('personas/pers-blanco-9', {
    id: 'pers-blanco-9',
    nombre: 'BLANCO',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-blanco-9', {
    id: 'user-pers-blanco-9',
    uid: 'user-pers-blanco-9',
    personaId: 'pers-blanco-9',
    username: 'blancorol2',
    email: 'blancorol2@grupo.local',
    nombre: 'BLANCO',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockAuth.seed('blancorol2@grupo.local', 'AlguienAjeno#Clave2026!', 'fb-blanco-preexistente');

  // LECTURAS (Rol 2 U.G.) — cuenta sin identidad para medir lecturas dirigidas en T-19.
  mockFs.docs.set('personas/pers-lecturas-11', {
    id: 'pers-lecturas-11',
    nombre: 'LECTURAS',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-lecturas-11', {
    id: 'user-pers-lecturas-11',
    uid: 'user-pers-lecturas-11',
    personaId: 'pers-lecturas-11',
    username: 'lecturasrol2',
    email: '',
    nombre: 'LECTURAS',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // MANUAL (Rol 1 U.G.) y LOTE (Rol 1/Rol 2 U.G.) — cobertura T-20.
  mockFs.docs.set('personas/pers-manual-12', {
    id: 'pers-manual-12',
    nombre: 'MANUAL',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-manual-12', {
    id: 'user-pers-manual-12',
    uid: 'user-pers-manual-12',
    personaId: 'pers-manual-12',
    username: 'manualrol1',
    email: '',
    nombre: 'MANUAL',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  for (const [suffix, nombre, empleo] of [
    ['13', 'LOTEA', 'ROL 1'],
    ['14', 'LOTEB', 'ROL 2'],
  ] as const) {
    mockFs.docs.set(`personas/pers-lote-${suffix}`, {
      id: `pers-lote-${suffix}`,
      nombre,
      empleo,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set(`cuentas/user-pers-lote-${suffix}`, {
      id: `user-pers-lote-${suffix}`,
      uid: `user-pers-lote-${suffix}`,
      personaId: `pers-lote-${suffix}`,
      username: `lote${suffix}rol${empleo === 'ROL 1' ? '1' : '2'}`,
      email: `lote${suffix}rol${empleo === 'ROL 1' ? '1' : '2'}@grupo.local`,
      nombre,
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: nowIso,
      ultimoAcceso: nowIso,
    });
  }

  // ASIGNAR (Rol 1 U.G.) — pendiente con recuperación Google; cobertura T-23.
  mockFs.docs.set('personas/pers-asignar-15', {
    id: 'pers-asignar-15',
    nombre: 'ASIGNAR',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-asignar-15', {
    id: 'user-pers-asignar-15',
    uid: 'user-pers-asignar-15',
    personaId: 'pers-asignar-15',
    username: 'asignarrol1',
    email: 'asignarrol1@grupo.local',
    nombre: 'ASIGNAR',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('auth_links/fb-google-asignar-15', {
    firebaseUid: 'fb-google-asignar-15',
    cuentaUid: 'user-pers-asignar-15',
    personaId: 'pers-asignar-15',
    authMethod: 'GOOGLE_RECOVERY',
    technicalEmail: 'asignar.google@gmail.invalid',
    fechaVinculacion: nowIso,
  });

  // DÉBIL (Rol 1 U.G.) — pendiente para validar política de contraseña manual en T-23.
  mockFs.docs.set('personas/pers-debil-16', {
    id: 'pers-debil-16',
    nombre: 'DEBIL',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-debil-16', {
    id: 'user-pers-debil-16',
    uid: 'user-pers-debil-16',
    personaId: 'pers-debil-16',
    username: 'debilrol1',
    email: 'debilrol1@grupo.local',
    nombre: 'DEBIL',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // Cuenta desactivada → A/B rechazados.
  mockFs.docs.set('personas/pers-baja-10', {
    id: 'pers-baja-10',
    nombre: 'BAJA',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-baja-10', {
    id: 'user-pers-baja-10',
    uid: 'user-pers-baja-10',
    personaId: 'pers-baja-10',
    username: 'bajarol1',
    email: 'bajarol1@grupo.local',
    nombre: 'BAJA',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: false,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // Documentos de cuadrantes/servicios/solicitudes (testigo de preservación).
  mockFs.docs.set('cuadrantes/cuad-1', {
    id: 'cuad-1',
    titulo: 'Cuadrante noviembre (sintético)',
    asignaciones: ['user-pers-garcia-1:G-2026-11-05', 'user-pers-ortiz-3:G-2026-11-12'],
  });
  mockFs.docs.set('servicios/srv-1', {
    id: 'srv-1',
    cuentaUid: 'user-pers-garcia-1',
    tipoServicio: 'GUARDIA',
    fecha: '2026-11-05',
  });
  mockFs.docs.set('solicitudes/sol-1', {
    id: 'sol-1',
    cuentaUid: 'user-pers-garcia-1',
    tipo: 'PERMUTA',
    estado: 'APROBADA',
  });
  const datosAntes = new Map(
    ['cuadrantes/cuad-1', 'servicios/srv-1', 'solicitudes/sol-1'].map((k) => [
      k,
      JSON.stringify(mockFs.docs.get(k)),
    ])
  );

  const store = createZeroIamServerStore({
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    emulatorHost: mockFs.baseUrl,
    idTokenVerifyOptions: {
      projectId: PROJECT_ID,
      publicKeysOverride: { [KID]: TEST_PUB_KEY },
    },
  });

  const { app } = await createServerApp({
    store,
    disableRateLimit: true,
    enableFrontendMiddleware: false,
    allowedOrigins: ['https://COPIA-UG-Y-US.vercel.app/'],
    zeroIamVerifyOptions: {
      projectId: PROJECT_ID,
      publicKeysOverride: { [KID]: TEST_PUB_KEY },
    },
    authRestFetchImpl: mockAuth.buildRestFetchImpl(mockFs),
    privilegedPasswordService: buildPrivilegedStub(mockAuth),
  });

  const { app: appFailing } = await createServerApp({
    store,
    disableRateLimit: true,
    enableFrontendMiddleware: false,
    allowedOrigins: ['https://COPIA-UG-Y-US.vercel.app/'],
    zeroIamVerifyOptions: {
      projectId: PROJECT_ID,
      publicKeysOverride: { [KID]: TEST_PUB_KEY },
    },
    authRestFetchImpl: mockAuth.buildRestFetchImpl(mockFs),
    privilegedPasswordService: privilegedStubFailingNotConfigured,
  });

  // App con lectura de vínculos rota: debe fallar cerrado antes de escribir.
  const storeAuthLinksUnavailable = {
    ...store,
    listAuthLinksByCuentaUid: async () => {
      throw new Error('fallo sintético de lectura de auth_links');
    },
  };
  const { app: appAuthLinksUnavailable } = await createServerApp({
    store: storeAuthLinksUnavailable,
    disableRateLimit: true,
    enableFrontendMiddleware: false,
    allowedOrigins: ['https://COPIA-UG-Y-US.vercel.app/'],
    zeroIamVerifyOptions: {
      projectId: PROJECT_ID,
      publicKeysOverride: { [KID]: TEST_PUB_KEY },
    },
    authRestFetchImpl: mockAuth.buildRestFetchImpl(mockFs),
    privilegedPasswordService: buildPrivilegedStub(mockAuth),
  });

  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  // DOBLE IDENTIDAD (regresión del defecto real de acceso):
  // cuenta con identidad canónica PROPIA (la que usa el login) y, además, un
  // vínculo PASSWORD_LOCAL histórico a otra identidad heredada. El reset debe
  // actuar sobre la canónica y NO sobre la heredada vinculada.
  mockFs.docs.set('cuentas/user-doble-identidad-24', {
    id: 'user-doble-identidad-24',
    uid: 'user-doble-identidad-24',
    personaId: null,
    username: 'dobleidentidadrol1',
    email: 'dobleidentidad.rol1@portal.es',
    nombre: 'DOBLE IDENTIDAD',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockAuth.seed(
    'dobleidentidadrol1@grupo.local',
    'ClaveCanonica#Vigente2026!',
    'user-doble-identidad-24'
  );
  const dobleLegacyUid = mockAuth.seed(
    'dobleidentidad.rol1@portal.es',
    'ClaveHeredada#Vigente2026!'
  );
  mockFs.docs.set(`auth_links/${dobleLegacyUid}`, {
    firebaseUid: dobleLegacyUid,
    cuentaUid: 'user-doble-identidad-24',
    personaId: null,
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'dobleidentidad.rol1@portal.es',
    fechaVinculacion: nowIso,
  });

  // Identidad canónica deshabilitada en Firebase Auth.
  mockFs.docs.set('cuentas/user-auth-deshabilitado-25', {
    id: 'user-auth-deshabilitado-25',
    uid: 'user-auth-deshabilitado-25',
    personaId: null,
    username: 'authdeshabilitadorol1',
    email: 'authdeshabilitadorol1@grupo.local',
    nombre: 'AUTH DESHABILITADO',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockAuth.seed(
    'authdeshabilitadorol1@grupo.local',
    'ClaveDeshabilitada#2026!',
    'user-auth-deshabilitado-25',
    { disabled: true }
  );

  // Conflicto: el login usaría una identidad canónica AJENA, pero el vínculo
  // PASSWORD_LOCAL verificado apunta a otra identidad. No se escribe nada.
  mockFs.docs.set('cuentas/user-conflicto-vinculo-26', {
    id: 'user-conflicto-vinculo-26',
    uid: 'user-conflicto-vinculo-26',
    personaId: null,
    username: 'conflictovinculorol2',
    email: 'conflictovinculorol2@grupo.local',
    nombre: 'CONFLICTO VINCULO',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockAuth.seed('conflictovinculorol2@grupo.local', 'ClaveAjena#2026!', 'uid-canonico-ajeno');
  const conflictoLegacyUid = mockAuth.seed(
    'conflicto.vinculo.rol2@portal.es',
    'ClaveVinculada#2026!'
  );
  mockFs.docs.set(`auth_links/${conflictoLegacyUid}`, {
    firebaseUid: conflictoLegacyUid,
    cuentaUid: 'user-conflicto-vinculo-26',
    personaId: null,
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'conflicto.vinculo.rol2@portal.es',
    fechaVinculacion: nowIso,
  });

  // Cuenta sin identidad Auth (pendiente real): debe indicar activación inicial.
  mockFs.docs.set('cuentas/user-sin-identidad-27', {
    id: 'user-sin-identidad-27',
    uid: 'user-sin-identidad-27',
    personaId: null,
    username: 'sinidentidadrol1',
    email: 'sinidentidadrol1@grupo.local',
    nombre: 'SIN IDENTIDAD',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  // Identidad canónica sólo Google (sin proveedor password): no es usable por
  // el formulario de usuario/contraseña.
  mockFs.docs.set('cuentas/user-solo-google-28', {
    id: 'user-solo-google-28',
    uid: 'user-solo-google-28',
    personaId: null,
    username: 'sologooglerol1',
    email: 'sologooglerol1@grupo.local',
    nombre: 'SOLO GOOGLE',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockAuth.seed('sologooglerol1@grupo.local', 'NoUsable#2026!', 'user-solo-google-28', {
    providerIds: ['google.com'],
  });

  const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
  const failServer = http.createServer(appFailing);
  await new Promise<void>((resolve) => failServer.listen(0, '127.0.0.1', () => resolve()));
  const failBase = `http://127.0.0.1:${(failServer.address() as AddressInfo).port}`;
  const unavailableServer = http.createServer(appAuthLinksUnavailable);
  await new Promise<void>((resolve) => unavailableServer.listen(0, '127.0.0.1', () => resolve()));
  const unavailableBase = `http://127.0.0.1:${(unavailableServer.address() as AddressInfo).port}`;

  const adminDirectToken = signTestFirebaseIdToken({
    uid: 'admin-1-uid',
    email: 'admin1@grupo.local',
    signInProvider: 'password',
  });
  const usuarioToken = signTestFirebaseIdToken({
    uid: garciaFbUid,
    email: 'garcia.rol1@portal.es',
    signInProvider: 'password',
  });

  const postJson = async (base: string, pathName: string, token: string | null, body: any) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${base}${pathName}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };

  const getAuthState = async (cuentaUid: string) => {
    const res = await fetch(`${apiBase}/api/admin/cuentas/estado-auth`, {
      headers: { Authorization: `Bearer ${adminDirectToken}` },
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    const item = (json.cuentas || []).find((c: any) => c.cuentaUid === cuentaUid);
    assert.ok(item, `estado-auth no devolvió ${cuentaUid}`);
    return item;
  };

  try {
    // =======================================================================
    // A) RESTABLECIMIENTO ADMINISTRATIVO DE CONTRASEÑA (identidad existente)
    // =======================================================================

    // T-01 — Admin autorizado restablece (GENERATE) y también con MANUAL
    await test('T-01: ADMIN autorizado restablece contraseña de usuario existente (GENERATE, 16 chars, cambio obligatorio)', async () => {
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.equal(typeof r.json.temporaryPassword, 'string');
      assert.ok(r.json.temporaryPassword.length >= 16);
      assert.equal(r.json.requiereCambioCredenciales, true);
      assert.equal(r.json.identityEmail, 'garcia.rol1@portal.es', 'debe localizar la identidad LEGADO vinculada, no recrear nada');

      const manual = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'admin-2-uid',
        mode: 'MANUAL',
        temporaryPassword: 'ClaveManual#Fuerte2026!',
        confirm: true,
      });
      assert.equal(manual.status, 200, JSON.stringify(manual.json));
      assert.equal(manual.json.success, true);
      assert.equal(manual.json.temporaryPassword, undefined, 'en modo MANUAL nunca se devuelve la contraseña');
      // La identidad directa de ADMIN2 debe conservar su UID exacto
      assert.equal(manual.json.authUid, 'admin-2-uid');
      // Restablecer la clave de ADMIN2 para próximas pruebas de A dirigidas a GARCÍA
      mockAuth.usersByEmail.get('admin2@grupo.local')!.password = 'Admin2#ClaveReal2026!';
    });

    // T-01B — Doble identidad: el login usa la CANÓNICA; la temporal debe
    // cambiar la canónica y dejar intacta la heredada vinculada.
    await test('T-01B: reset con identidad canónica propia + heredada vinculada cambia la canónica (login real)', async () => {
      const legacyPasswordBefore = mockAuth.usersByEmail.get(
        'dobleidentidad.rol1@portal.es'
      )!.password;
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-doble-identidad-24',
        mode: 'MANUAL',
        temporaryPassword: 'Temporal#Doble2026!',
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.identityEmail, 'dobleidentidadrol1@grupo.local');
      assert.equal(r.json.authUid, 'user-doble-identidad-24');
      assert.equal(r.json.identityCorrespondence, 'AUTH_UID_IGUAL_CUENTA_UID');
      assert.equal(
        mockAuth.usersByEmail.get('dobleidentidad.rol1@portal.es')!.password,
        legacyPasswordBefore,
        'la identidad heredada vinculada NO debe modificarse'
      );
      assert.equal(
        mockAuth.usersByEmail.get('dobleidentidadrol1@grupo.local')!.password,
        'Temporal#Doble2026!'
      );

      // El formulario entra con el identificador canónico y la temporal nueva.
      const login = await loginViaServer({
        identifier: 'dobleidentidadrol1',
        password: 'Temporal#Doble2026!',
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(login.success, true, `login con temporal: ${login.error}`);
      assert.equal(login.cuenta?.uid, 'user-doble-identidad-24');
      assert.equal(login.passwordChangeRequired, true);
    });

    // T-01C — Identidad Auth deshabilitada: no se cambia contraseña.
    await test('T-01C: identidad canónica deshabilitada en Auth → 409 y credencial intacta', async () => {
      const before = mockAuth.usersByEmail.get('authdeshabilitadorol1@grupo.local')!.password;
      const accountBefore = JSON.stringify(mockFs.docs.get('cuentas/user-auth-deshabilitado-25'));
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-auth-deshabilitado-25',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_IDENTITY_DISABLED');
      assert.equal(
        mockAuth.usersByEmail.get('authdeshabilitadorol1@grupo.local')!.password,
        before
      );
      assert.equal(
        JSON.stringify(mockFs.docs.get('cuentas/user-auth-deshabilitado-25')),
        accountBefore,
        'la cuenta no debe marcarse para cambio si no se escribió la identidad'
      );
    });

    // T-01D — Conflicto identidad de login vs vínculo verificado.
    await test('T-01D: conflicto identidad canónica/vínculo → 409 IDENTITY_LINK_CONFLICT, cero escrituras', async () => {
      const canonicaBefore = mockAuth.usersByEmail.get('conflictovinculorol2@grupo.local')!.password;
      const legacyBefore = mockAuth.usersByEmail.get('conflicto.vinculo.rol2@portal.es')!.password;
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-conflicto-vinculo-26',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'IDENTITY_LINK_CONFLICT');
      assert.equal(
        mockAuth.usersByEmail.get('conflictovinculorol2@grupo.local')!.password,
        canonicaBefore
      );
      assert.equal(
        mockAuth.usersByEmail.get('conflicto.vinculo.rol2@portal.es')!.password,
        legacyBefore
      );
    });

    // T-01E — /cuentas sin Auth → activación inicial, sin crear nada.
    await test('T-01E: cuenta sin identidad Auth → 409 AUTH_IDENTITY_NOT_FOUND y sin altas', async () => {
      const sizeBefore = mockAuth.usersByEmail.size;
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-sin-identidad-27',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_IDENTITY_NOT_FOUND');
      assert.equal(mockAuth.usersByEmail.size, sizeBefore);
    });

    // T-01F — Sólo identidad Google: no usable por usuario/contraseña.
    await test('T-01F: identidad canónica sólo Google → 409 AUTH_IDENTITY_NOT_FOUND', async () => {
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-solo-google-28',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_IDENTITY_NOT_FOUND');
    });

    // T-02 — No autorizado
    await test('T-02: USUARIO ordinario NO puede restablecer contraseñas (403)', async () => {
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', usuarioToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.ok([401, 403].includes(r.status), `esperado 401/403, recibido ${r.status}`);
      assert.equal(r.json?.success, false);
    });

    // T-03 — Conserva UID de Auth y /cuentas
    await test('T-03: UID de la identidad Auth y de /cuentas se preserva (sin borrar ni recrear)', async () => {
      const before = JSON.stringify(mockFs.docs.get('cuentas/user-pers-garcia-1'));
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.authUid, garciaFbUid, 'la identidad debe ser LA MISMA, no una nueva');
      assert.equal(r.json.identityCorrespondence, 'VINCULO_AUTH_LINKS_VERIFICADO');
      assert.equal(r.json.preservedUid, false, 'uid de Auth (legado) y uid histórico de /cuentas son distintos por diseño y ambos se preservan');
      const after = JSON.stringify(mockFs.docs.get('cuentas/user-pers-garcia-1'));
      const beforeObj = JSON.parse(before);
      const afterObj = JSON.parse(after);
      assert.equal(afterObj.uid, beforeObj.uid);
      assert.equal(afterObj.username, beforeObj.username);
      assert.equal(afterObj.personaId, beforeObj.personaId);
    });

    // T-04 — Conserva auth_links
    await test('T-04: /auth_links intactos tras restablecimiento y activación inicial', async () => {
      const linkBefore = JSON.stringify(mockFs.docs.get(`auth_links/${garciaFbUid}`));
      const linkBefore2 = JSON.stringify(mockFs.docs.get(`auth_links/${lopezFbUid}`));
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 200);
      assert.equal(JSON.stringify(mockFs.docs.get(`auth_links/${garciaFbUid}`)), linkBefore);
      assert.equal(JSON.stringify(mockFs.docs.get(`auth_links/${lopezFbUid}`)), linkBefore2);
    });

    // T-05 — Conserva unidad/rol/personaId
    await test('T-05: unidad, rol, personaId y tipoServicio se preservan sin efectos colaterales', async () => {
      const before = mockFs.docs.get('cuentas/user-pers-garcia-1')!;
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 200);
      const after = mockFs.docs.get('cuentas/user-pers-garcia-1')!;
      assert.equal(after.rol, before.rol);
      assert.equal(after.tipoServicio, before.tipoServicio);
      assert.equal(after.personaId, before.personaId);
      assert.equal(after.nombre, before.nombre);
      assert.equal(after.activo, before.activo);
      assert.equal(after.requiereCambioCredenciales, true, 'debe quedar obligado a cambio');
    });

    await test('Perfil: contraseña manual permanente conserva la identidad y no exige cambio', async () => {
      const password = 'Perfil#Segura2026!';
      const linkBefore = JSON.stringify(mockFs.docs.get(`auth_links/${garciaFbUid}`));
      const result = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1', mode: 'MANUAL', temporaryPassword: password,
        passwordPermanente: true, confirm: true,
      });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(result.json.authUid, garciaFbUid);
      assert.equal(result.json.requiereCambioCredenciales, false);
      assert.equal(mockFs.docs.get('cuentas/user-pers-garcia-1')!.requiereCambioCredenciales, false);
      assert.equal(JSON.stringify(mockFs.docs.get(`auth_links/${garciaFbUid}`)), linkBefore);
      assert.equal(mockAuth.usersByEmail.get(result.json.identityEmail)!.password, password);
      const login = await loginViaServer({
        identifier: 'GarcíaRol1', password, enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) { const err: any = new Error('auth/invalid-credential'); err.code = 'auth/invalid-credential'; throw err; }
            return { getIdToken: async () => signTestFirebaseIdToken({ uid: found.localId, email: found.email }) };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(login.success, true, login.error);
      assert.equal(login.cuenta?.uid, 'user-pers-garcia-1');
      assert.equal(login.cuenta?.requiereCambioCredenciales, false);
      const noAdmin = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', usuarioToken, {
        cuentaUid: 'user-pers-garcia-1', mode: 'MANUAL', temporaryPassword: 'NoAdmin#Clave2026!',
        passwordPermanente: true, confirm: true,
      });
      assert.ok([401, 403].includes(noAdmin.status));
      assert.equal(mockAuth.usersByEmail.get(result.json.identityEmail)!.password, password);
    });

    // T-06 — El temporal permite login
    await test('T-06: la contraseña temporal restablecida permite iniciar sesión (fallback legado incluido)', async () => {
      const manual = 'Temporal#Unitaria2026!';
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'MANUAL',
        temporaryPassword: manual,
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));

      const resLogin = await loginViaServer({
        identifier: 'GarcíaRol1',
        password: manual,
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resLogin.success, true, `login con temporal falló: ${resLogin.error}`);
      assert.equal(resLogin.cuenta?.uid, 'user-pers-garcia-1');
    });

    // T-07 — La app obliga a cambiar antes de continuar (flag que gobierna el modal de cambio)
    await test('T-07: tras restablecer, el login devuelve requiereCambioCredenciales=true (cambio forzado)', async () => {
      const manual = 'Temporal#Forzado2026!';
      await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'MANUAL',
        temporaryPassword: manual,
        confirm: true,
      });
      const resLogin = await loginViaServer({
        identifier: 'garciarol1',
        password: manual,
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resLogin.success, true);
      assert.equal(resLogin.cuenta?.requiereCambioCredenciales, true);
    });

    // T-08 — La definitiva permite acceso normal
    await test('T-08: tras cambio obligatorio, la contraseña definitiva da acceso y el flag queda en false', async () => {
      const manual = 'Temporal#Ciclo2026!';
      await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'MANUAL',
        temporaryPassword: manual,
        confirm: true,
      });

      const garciaUser = mockAuth.usersByEmail.get('garcia.rol1@portal.es')!;
      const chg = await changePasswordViaServer({
        currentPassword: manual,
        newPassword: TEST_PASSWORD_DEFINITIVA,
        expectedUsername: 'garciarol1',
        clientPasswordAdapter: {
          getCurrentUserIdentifier: () => 'garcia.rol1@portal.es',
          getCurrentSignInProvider: () => 'password',
          reauthenticate: async (pwd: string) => {
            if (garciaUser.password !== pwd) {
              const err: any = new Error('auth/wrong-password');
              err.code = 'auth/wrong-password';
              throw err;
            }
          },
          updatePasswordAndRefreshToken: async (newPwd: string) => {
            garciaUser.password = newPwd;
            return signTestFirebaseIdToken({
              uid: garciaUser.localId,
              email: garciaUser.email,
              signInProvider: 'password',
            });
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(chg.success, true, `cambio de contraseña falló: ${chg.error}`);

      // Re-login con la definitiva
      const resLogin = await loginViaServer({
        identifier: 'garciarol1',
        password: TEST_PASSWORD_DEFINITIVA,
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resLogin.success, true, `login con definitiva falló: ${resLogin.error}`);
      assert.equal(resLogin.cuenta?.requiereCambioCredenciales, false);
    });

    // =======================================================================
    // B) ACTIVACIÓN INICIAL (primer acceso) — apellido + rol1/rol2
    // =======================================================================

    // T-16 (previo): derivación determinista y pura
    await test('T-06b: derivación de credenciales iniciales (apellido normalizado + rol1/rol2)', async () => {
      assert.equal(deriveInitialCredentialsFromPersona({ nombre: 'ORTIZ', empleo: 'ROL 1' }).derivedUsername, 'ortizrol1');
      assert.equal(deriveInitialCredentialsFromPersona({ nombre: 'RAMÍREZ', empleo: 'ROL 2' }).derivedUsername, 'ramirezrol2');
      assert.equal(deriveInitialCredentialsFromPersona({ nombre: 'GARCÍA', empleo: 'ROL 1' }).derivedUsername, 'garciarol1');
      assert.equal(deriveInitialCredentialsFromPersona({ nombre: 'PEÑA', empleo: 'ROL 2' }).derivedUsername, 'penarol2');
      assert.equal(deriveInitialCredentialsFromPersona({ nombre: 'SOTO', empleo: 'ALUMNO' }).suffix, null);
    });

    // T-09 — Ya activada no puede entrar en activación inicial
    await test('T-09: cuenta activada (PASSWORD_LOCAL) NO puede usar la activación inicial; su contraseña vigente sigue funcionando', async () => {
      const claveLopez = mockAuth.usersByEmail.get('lopezrol2@portal.local')!.password;
      const r = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-lopez-2',
        confirm: true,
      });
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'ALREADY_ACTIVATED_PASSWORD');
      assert.equal(
        mockAuth.usersByEmail.get('lopezrol2@portal.local')!.password,
        claveLopez,
        'la identidad vigente no debe verse alterada'
      );
    });

    // T-10 — Sin correspondencia inequívoca no se activa
    await test('T-10: correspondencia inequívoca exigida (sin persona, empleo no ROL1/2, duplicados, vínculo Google, EMAIL_EXISTS)', async () => {
      // a) Cuenta sin personaId
      const r1 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-nopersona-6',
        confirm: true,
      });
      assert.equal(r1.status, 409);
      assert.equal(r1.json.code, 'NO_PERSONA_LINK');

      // b) Empleo no ROL 1/ROL 2
      const r2 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-alumno-5',
        confirm: true,
      });
      assert.equal(r2.status, 409);
      assert.equal(r2.json.code, 'PERSONA_NOT_ROL1_ROL2');

      // c) Persona con dos cuentas históricas
      const r3 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-soto-7',
        confirm: true,
      });
      assert.equal(r3.status, 409);
      assert.equal(r3.json.code, 'DUPLICATE_PERSONA_ACCOUNTS');

      // d) La recuperación Google vinculada NO impide activar el acceso
      // ordinario independiente: se conserva el vínculo y se crea una
      // identidad de contraseña distinta, sin duplicar la identidad Google.
      const vegaGoogleLinkBefore = JSON.stringify(mockFs.docs.get(`auth_links/${vegaGoogleFbUid}`));
      const r4 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-vega-8',
        confirm: true,
      });
      assert.equal(r4.status, 200, JSON.stringify(r4.json));
      assert.equal(r4.json.success, true);
      assert.equal(r4.json.accountState?.passwordAuthStatus, 'ACTIVE');
      assert.equal(r4.json.accountState?.hasGoogleRecoveryLink, true);
      assert.ok(
        mockAuth.usersByEmail.has('vegarol2@grupo.local'),
        'debe crearse la identidad ordinaria derivada, no reutilizar la Google'
      );
      assert.equal(
        JSON.stringify(mockFs.docs.get(`auth_links/${vegaGoogleFbUid}`)),
        vegaGoogleLinkBefore,
        'el vínculo Google de recuperación debe conservarse intacto'
      );

      // e) EMAIL_EXISTS en Auth para el identificador derivado: detener sin sobrescribir
      const claveAjena = mockAuth.usersByEmail.get('blancorol2@grupo.local')!.password;
      const r5 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-blanco-9',
        confirm: true,
      });
      assert.equal(r5.status, 409);
      assert.equal(r5.json.code, 'EMAIL_EXISTS');
      assert.equal(
        mockAuth.usersByEmail.get('blancorol2@grupo.local')!.password,
        claveAjena,
        'la identidad preexistente JAMÁS se sobrescribe'
      );

      // f) Cuenta desactivada
      const r6 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-baja-10',
        confirm: true,
      });
      assert.equal(r6.status, 409);
      assert.equal(r6.json.code, 'ACCOUNT_DISABLED');
    });

    // T-11 — Éxito B (derives + preserved historical) y sin duplicados
    await test('T-11: activación inicial deriva credenciales, preserva histórico y no crea duplicados (call 2 es rechazada)', async () => {
      // (a) ORTIZ: cuenta sin username/email → deriva y FIJA identificador inicial
      const r = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-ortiz-3',
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.initialCredentials?.username, 'ortizrol1');
      assert.equal(r.json.initialCredentials?.password, 'ortizrol1');
      const ortizDoc = mockFs.docs.get('cuentas/user-pers-ortiz-3')!;
      assert.equal(ortizDoc.username, 'ortizrol1', 'el identificador inicial se fija SOLO porque faltaba');
      assert.equal(ortizDoc.email, 'ortizrol1@grupo.local');
      assert.equal(ortizDoc.requiereCambioCredenciales, true);
      assert.equal(ortizDoc.personaId, 'pers-ortiz-3');
      assert.equal(ortizDoc.rol, 'USUARIO');
      assert.equal(ortizDoc.tipoServicio, 'GUARDIA');
      const ortizIdentidad = mockAuth.usersByEmail.get('ortizrol1@grupo.local');
      assert.ok(ortizIdentidad, 'la identidad inicial se creó con la contraseña inicial');
      assert.equal(ortizIdentidad!.password, 'ortizrol1');

      // Segunda llamada: ya activada → rechazada, sin crear segunda identidad
      const r2 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-ortiz-3',
        confirm: true,
      });
      assert.equal(r2.status, 409);
      assert.equal(r2.json.code, 'ALREADY_ACTIVATED_PASSWORD');
      const identidades = [...mockAuth.usersByEmail.entries()].filter(([k]) =>
        k.startsWith('ortizrol1@')
      );
      assert.equal(identidades.length, 1);

      // (b) RAMÍREZ: identificador histórico válido preservado
      const r3 = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-ramirez-4',
        confirm: true,
      });
      assert.equal(r3.status, 200, JSON.stringify(r3.json));
      assert.equal(r3.json.username, 'ramirezrol2');
      assert.equal(r3.json.initialCredentials?.password, 'ramirezrol2');
      const ramirezDoc = mockFs.docs.get('cuentas/user-pers-ramirez-4')!;
      assert.equal(ramirezDoc.username, 'ramirezrol2', 'identificador histórico preservado');
    });

    // T-12 — Cuadrantes/servicios/solicitudes/históricos intactos
    await test('T-12: cuadrantes, servicios, solicitudes y documentos históricos permanecen inalterados', async () => {
      for (const [k, v] of datosAntes.entries()) {
        assert.equal(JSON.stringify(mockFs.docs.get(k)), v, `${k} modificado inesperadamente`);
      }
      // Históricos de identidad intactos
      assert.ok(mockFs.docs.get('auth_links/' + garciaFbUid));
      assert.ok(mockFs.docs.get('auth_links/' + lopezFbUid));
      assert.equal(mockFs.docs.get('cuentas/admin-1-uid')!.rol, 'ADMIN');
      assert.equal(mockFs.docs.get('cuentas/admin-2-uid')!.rol, 'ADMIN');
    });

    // T-13 — Ninguna contraseña aparece en trazas ni auditorías
    await test('T-13: contraseñas ausentes de registros, trazas y documento de auditoría', async () => {
      const tempManual = 'Temporal#Trazas2026!';
      const captured: string[] = [];
      const originalInfo = console.info;
      const originalError = console.error;
      const originalLog = console.log;
      const capture = (...args: any[]) => {
        captured.push(args.map((a) => String(a)).join(' '));
      };
      console.info = capture as any;
      console.error = capture as any;
      console.log = capture as any;
      try {
        const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
          cuentaUid: 'user-pers-garcia-1',
          mode: 'MANUAL',
          temporaryPassword: tempManual,
          confirm: true,
        });
        assert.equal(r.status, 200);

        const rInit = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
          cuentaUid: 'user-pers-ramirez-4', // ya activada en T-11 → genera salida de error (sin secretos)
          confirm: true,
        });
        assert.ok([409, 200].includes(rInit.status));
      } finally {
        console.info = originalInfo;
        console.error = originalError;
        console.log = originalLog;
      }
      for (const line of captured) {
        assert.ok(!line.includes(tempManual), `traza contiene contraseña temporal: ${line}`);
        assert.ok(!line.includes(TEST_PASSWORD_GARCIA), 'traza contiene la contraseña histórica');
        assert.ok(!line.includes('ramirezrol2'), 'traza contiene las credenciales iniciales');
      }
      // Auditoría persistida (mock Firestore): ningún documento contiene contraseñas
      for (const [k, v] of mockFs.docs.entries()) {
        const dump = JSON.stringify(v);
        assert.ok(
          !dump.includes(tempManual),
          `documento persistido ${k} contiene la contraseña temporal`
        );
      }
    });

    // T-14 — Errores servidor sin estado incoherente
    await test('T-14: errores del servicio privilegiado se muestran sin estado incoherente (faltan credenciales → 503, cuenta intacta)', async () => {
      const cuentaAntes = JSON.stringify(mockFs.docs.get('cuentas/user-pers-garcia-1'));
      const claveGarcia = mockAuth.usersByEmail.get('garcia.rol1@portal.es')!.password;

      // a) Fail-closed sin credenciales privilegiadas (app con stub no configurado)
      const r = await postJson(failBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 503);
      assert.equal(r.json.code, 'ADMIN_SDK_NOT_CONFIGURED');
      assert.equal(r.json.success, false);
      assert.ok(typeof r.json.error === 'string' && r.json.error.length > 10);

      // La cuenta y la identidad quedan EXACTAMENTE como estaban
      assert.equal(JSON.stringify(mockFs.docs.get('cuentas/user-pers-garcia-1')), cuentaAntes);
      assert.equal(mockAuth.usersByEmail.get('garcia.rol1@portal.es')!.password, claveGarcia);

      // b) Cuenta sin existencia → 404
      const r2 = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'no-existe-uid',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r2.status, 404);

      // c) Confirmación ausente → 400 CONFIRMATION_REQUIRED
      const r3 = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
      });
      assert.equal(r3.status, 400);
      assert.equal(r3.json.code, 'CONFIRMATION_REQUIRED');

      // d) Modo inválido → 400
      const r4 = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'INVENTADO',
        confirm: true,
      });
      assert.equal(r4.status, 400);

      // e) Contraseña débil → 400 WEAK_PASSWORD y cuenta intacta
      const r5 = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'MANUAL',
        temporaryPassword: 'debil',
        confirm: true,
      });
      assert.equal(r5.status, 400);
      assert.equal(r5.json.code, 'WEAK_PASSWORD');

      // f) La fábrica real sin credenciales en entorno → modo unconfigured (fail-closed)
      const savedSvc = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      try {
        const svc = createAdminPasswordResetServiceFromEnv();
        assert.equal(svc.mode, 'unconfigured');
        await assert.rejects(
          () =>
            svc.setPasswordForExistingIdentity({
              cuentaUid: 'x',
              candidateEmails: ['x@grupo.local'],
              newPassword: 'Clave#Valida2026!',
            }),
          (err: any) => err instanceof AdminPasswordResetError && err.code === 'ADMIN_SDK_NOT_CONFIGURED'
        );
      } finally {
        if (savedSvc !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = savedSvc;
        if (savedAdc !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
      }
    });

    // T-16 — Ciclo completo de ACTIVACIÓN INICIAL (B): entrar con credenciales iniciales,
    //        obligación de cambio, definitiva válida, inicial rechazada después
    await test('T-16: cuenta nunca activada entra con identificador/contraseña inicial (apellido+rol) y es obligada a cambiar', async () => {
      // ORTIZ fue activada en T-11 con credenciales iniciales ortizrol1
      const resLogin = await loginViaServer({
        identifier: 'ortizrol1',
        password: 'ortizrol1',
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resLogin.success, true, `login inicial falló: ${resLogin.error}`);
      assert.equal(resLogin.cuenta?.requiereCambioCredenciales, true);

      // Cambio obligatorio → definitiva personal
      const ortizUser = mockAuth.usersByEmail.get('ortizrol1@grupo.local')!;
      const chg = await changePasswordViaServer({
        currentPassword: 'ortizrol1',
        newPassword: 'ClavePersonal#DefinitivaOrtiz2026!',
        expectedUsername: 'ortizrol1',
        clientPasswordAdapter: {
          getCurrentUserIdentifier: () => 'ortizrol1@grupo.local',
          getCurrentSignInProvider: () => 'password',
          reauthenticate: async (pwd: string) => {
            if (ortizUser.password !== pwd) {
              const err: any = new Error('auth/wrong-password');
              err.code = 'auth/wrong-password';
              throw err;
            }
          },
          updatePasswordAndRefreshToken: async (newPwd: string) => {
            ortizUser.password = newPwd;
            return signTestFirebaseIdToken({
              uid: ortizUser.localId,
              email: ortizUser.email,
              signInProvider: 'password',
            });
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(chg.success, true, `cambio obligatorio falló: ${chg.error}`);

      // La definitiva da acceso sin cambio pendiente
      const resDef = await loginViaServer({
        identifier: 'ortizrol1',
        password: 'ClavePersonal#DefinitivaOrtiz2026!',
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resDef.success, true, `login definitiva falló: ${resDef.error}`);
      assert.equal(resDef.cuenta?.requiereCambioCredenciales, false);

      // La contraseña INICIAL ya no es válida
      const resOld = await loginViaServer({
        identifier: 'ortizrol1',
        password: 'ortizrol1',
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resOld.success, false, 'la contraseña inicial NO debe seguir siendo válida tras el cambio');
    });

    // T-17 — Rechazo de la contraseña anterior tras restablecimiento (A)
    await test('T-17: la contraseña previa deja de ser válida tras restablecer (A)', async () => {
      const anterior = 'Previa#Rechazo2026!';
      const posterior = 'Posterior#Valida2026!';

      // Restablecer una vez: identidad accesible con la clave previa
      const r1 = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'MANUAL',
        temporaryPassword: anterior,
        confirm: true,
      });
      assert.equal(r1.status, 200, JSON.stringify(r1.json));
      const okAntes = await signInWithEmailPasswordRest('garcia.rol1@portal.es', anterior, {
        fetchImpl: mockAuth.buildRestFetchImpl(mockFs),
      });
      assert.ok(okAntes.localId, 'la previa restablecida debe permitir el acceso');

      // Segundo restablecimiento: la previa debe quedar rechazada, la nueva válida
      const r2 = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'MANUAL',
        temporaryPassword: posterior,
        confirm: true,
      });
      assert.equal(r2.status, 200, JSON.stringify(r2.json));
      await assert.rejects(
        () =>
          signInWithEmailPasswordRest('garcia.rol1@portal.es', anterior, {
            fetchImpl: mockAuth.buildRestFetchImpl(mockFs),
          }),
        (err: any) => /INVALID_CREDENTIALS/.test(String(err?.code || err?.message || ''))
      );
      const okDespues = await signInWithEmailPasswordRest('garcia.rol1@portal.es', posterior, {
        fetchImpl: mockAuth.buildRestFetchImpl(mockFs),
      });
      assert.ok(okDespues.localId, 'la nueva temporal debe funcionar');
    });

    // T-18 — Separación U.G. / U.S. conservada en las activaciones
    await test('T-18: separación U.G./U.S. y ROL 1/ROL 2 preservada tras activación inicial', async () => {
      const ortiz = mockFs.docs.get('cuentas/user-pers-ortiz-3')!;
      const ramirez = mockFs.docs.get('cuentas/user-pers-ramirez-4')!;
      const pOrtiz = mockFs.docs.get('personas/pers-ortiz-3')!;
      const pRamirez = mockFs.docs.get('personas/pers-ramirez-4')!;
      assert.equal(ortiz.tipoServicio, 'GUARDIA');
      assert.equal(pOrtiz.tipoServicio, 'GUARDIA');
      assert.equal(pOrtiz.grupo, 'U.G.');
      assert.equal(pOrtiz.empleo, 'ROL 1');
      assert.equal(ramirez.tipoServicio, 'US');
      assert.equal(pRamirez.tipoServicio, 'US');
      assert.equal(pRamirez.grupo, 'US_SEGURIDAD');
      assert.equal(pRamirez.empleo, 'ROL 2');
      // Ninguno de los documentos de personal/unidad fue tocado por B
      assert.equal(pOrtiz.nombre, 'ORTIZ');
      assert.equal(pRamirez.nombre, 'RAMÍREZ');
    });

    // T-19 — Las mutaciones de credenciales no releen colecciones completas
    await test('T-19: reset y activación inicial usan lecturas dirigidas y devuelven cuenta/estado sin recargar Firestore', async () => {
      mockFs.resetReadMetrics();
      const reset = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-garcia-1',
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(reset.status, 200, JSON.stringify(reset.json));
      const resetReads = [...mockFs.readLog];
      assert.deepEqual(
        mockFs.fullCollectionReads(),
        [],
        'el restablecimiento no debe descargar /cuentas, /personas ni /auth_links completos'
      );
      const resetLinkQueries = resetReads.filter(
        (entry) => entry.kind === 'runQuery' && entry.path === 'auth_links'
      );
      assert.ok(resetLinkQueries.length >= 1, 'debe consultar auth_links');
      assert.ok(
        resetLinkQueries.every(
          (entry) =>
            entry.kind === 'runQuery' &&
            entry.filters.some(
              (f) => f.field === 'cuentaUid' && f.op === 'EQUAL' && f.value === 'user-pers-garcia-1'
            )
        ),
        'la consulta de vínculos debe ir filtrada por cuentaUid'
      );
      assert.equal(reset.json.accountState?.cuentaUid, 'user-pers-garcia-1');
      assert.equal(reset.json.accountState?.passwordAuthStatus, 'ACTIVE');
      assert.equal(reset.json.cuenta?.uid, 'user-pers-garcia-1');
      assert.equal(reset.json.cuenta?.requiereCambioCredenciales, true);
      assert.ok(
        resetReads.filter((entry) => entry.kind === 'getDocument').length <= 6,
        `lecturas puntuales excesivas en reset: ${JSON.stringify(resetReads)}`
      );

      mockFs.resetReadMetrics();
      const activation = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-lecturas-11',
        confirm: true,
      });
      assert.equal(activation.status, 200, JSON.stringify(activation.json));
      const activationReads = [...mockFs.readLog];
      assert.deepEqual(
        mockFs.fullCollectionReads(),
        [],
        'la activación inicial no debe descargar colecciones completas'
      );
      const accountQueries = activationReads.filter(
        (entry) => entry.kind === 'runQuery' && entry.path === 'cuentas'
      );
      assert.ok(
        accountQueries.some(
          (entry) =>
            entry.kind === 'runQuery' &&
            entry.filters.some(
              (f) => f.field === 'personaId' && f.op === 'EQUAL' && f.value === 'pers-lecturas-11'
            )
        ),
        'la comprobación de duplicados debe filtrar por personaId'
      );
      const activationLinkQueries = activationReads.filter(
        (entry) => entry.kind === 'runQuery' && entry.path === 'auth_links'
      );
      assert.ok(
        activationLinkQueries.some(
          (entry) =>
            entry.kind === 'runQuery' &&
            entry.filters.some(
              (f) => f.field === 'cuentaUid' && f.op === 'EQUAL' && f.value === 'user-pers-lecturas-11'
            )
        ),
        'debe consultar vínculos por cuentaUid'
      );
      assert.ok(
        activationLinkQueries.some(
          (entry) =>
            entry.kind === 'runQuery' &&
            entry.filters.some(
              (f) => f.field === 'personaId' && f.op === 'EQUAL' && f.value === 'pers-lecturas-11'
            )
        ),
        'debe consultar vínculos por personaId'
      );
      assert.equal(activation.json.accountState?.cuentaUid, 'user-pers-lecturas-11');
      assert.equal(activation.json.accountState?.passwordAuthStatus, 'ACTIVE');
      assert.equal(activation.json.cuenta?.uid, 'user-pers-lecturas-11');
      assert.equal(activation.json.cuenta?.email, 'lecturasrol2@grupo.local');
      assert.ok(
        activationReads.filter((entry) => entry.kind === 'getDocument').length <= 10,
        `lecturas puntuales excesivas en activación: ${JSON.stringify(activationReads)}`
      );
    });

    // T-20 — Asignación manual y activación por lote también evitan lecturas globales
    await test('T-20: MANUAL inicial y lote devuelven cuenta/estado y no descargan colecciones completas', async () => {
      const manualPassword = 'ClaveManual#Lote2026!';
      mockFs.resetReadMetrics();
      const manual = await postJson(apiBase, '/api/admin/cuentas/activacion-inicial', adminDirectToken, {
        cuentaUid: 'user-pers-manual-12',
        mode: 'MANUAL',
        temporaryPassword: manualPassword,
        passwordPermanente: true,
        confirm: true,
      });
      assert.equal(manual.status, 200, JSON.stringify(manual.json));
      assert.equal(manual.json.initialCredentials?.username, 'manualrol1');
      assert.equal(manual.json.initialCredentials?.password, manualPassword);
      assert.equal(manual.json.accountState?.passwordAuthStatus, 'ACTIVE');
      assert.equal(manual.json.cuenta?.requiereCambioCredenciales, false);
      assert.equal(manual.json.requiereCambioCredenciales, false);
      assert.deepEqual(mockFs.fullCollectionReads(), []);
      assert.equal(
        mockFs.docs.get('cuentas/user-pers-manual-12')!.email,
        'manualrol1@grupo.local'
      );

      mockFs.resetReadMetrics();
      const lote = await postJson(apiBase, '/api/admin/cuentas/activar-acceso-lote', adminDirectToken, {
        cuentaUids: ['user-pers-lote-13', 'user-pers-lote-14'],
      });
      assert.equal(lote.status, 200, JSON.stringify(lote.json));
      assert.equal(lote.json.summary?.activated, 2);
      assert.deepEqual(
        mockFs.fullCollectionReads(),
        [],
        'el lote no debe descargar /auth_links completo'
      );
      const loteReads = [...mockFs.readLog];
      for (const uid of ['user-pers-lote-13', 'user-pers-lote-14']) {
        const item = lote.json.results.find((r: any) => r.cuentaUid === uid);
        assert.equal(item?.ok, true, JSON.stringify(item));
        assert.equal(item?.accountState?.cuentaUid, uid);
        assert.equal(item?.accountState?.passwordAuthStatus, 'ACTIVE');
        assert.equal(item?.cuenta?.uid, uid);
        assert.equal(typeof item?.temporaryPassword, 'string');
        assert.ok(item.temporaryPassword.length >= 16);
      }
      const linkQueries = loteReads.filter(
        (entry) => entry.kind === 'runQuery' && entry.path === 'auth_links'
      );
      for (const uid of ['user-pers-lote-13', 'user-pers-lote-14']) {
        assert.ok(
          linkQueries.some(
            (entry) =>
              entry.kind === 'runQuery' &&
              entry.filters.some(
                (f) => f.field === 'cuentaUid' && f.op === 'EQUAL' && f.value === uid
              )
          ),
          `el lote debe consultar auth_links por cuentaUid=${uid}`
        );
      }
    });

    // T-21 — El estado puntual devuelto coincide con el cálculo completo de /estado-auth
    await test('T-21: accountState de reset/suspensión/reactivación es idéntico al estado global', async () => {
      const targetUid = 'user-pers-manual-12';

      const reset = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: targetUid,
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(reset.status, 200, JSON.stringify(reset.json));
      const stateAfterReset = await getAuthState(targetUid);
      assert.deepEqual(reset.json.accountState, stateAfterReset);
      assert.equal(reset.json.accountState.passwordAuthStatus, 'ACTIVE');
      assert.equal(reset.json.cuenta.uid, targetUid);
      assert.equal(reset.json.cuenta.email, stateAfterReset.emailAlmacenado);

      const suspend = await postJson(apiBase, '/api/admin/cuentas/suspender-acceso', adminDirectToken, {
        cuentaUid: targetUid,
        motivo: 'Prueba sintética de paridad de estado de acceso.',
        confirm: true,
      });
      assert.equal(suspend.status, 200, JSON.stringify(suspend.json));
      const stateAfterSuspend = await getAuthState(targetUid);
      assert.deepEqual(suspend.json.accountState, stateAfterSuspend);
      assert.equal(suspend.json.accountState.accesoSuspendido, true);
      assert.equal(suspend.json.cuenta.accesoSuspendido, true);
      assert.equal(suspend.json.cuenta.activo, true, 'suspender no desactiva la cuenta');

      const reactivate = await postJson(apiBase, '/api/admin/cuentas/reactivar-acceso', adminDirectToken, {
        cuentaUid: targetUid,
        motivo: 'Fin de la prueba sintética de paridad de estado.',
        confirm: true,
      });
      assert.equal(reactivate.status, 200, JSON.stringify(reactivate.json));
      const stateAfterReactivate = await getAuthState(targetUid);
      assert.deepEqual(reactivate.json.accountState, stateAfterReactivate);
      assert.equal(reactivate.json.accountState.accesoSuspendido, false);
      assert.equal(reactivate.json.cuenta.accesoSuspendido, false);
    });

    // T-22 — Fallo de lectura de vínculos: ninguna activación puede asumir «sin vínculos»
    await test('T-22: si no se pueden leer auth_links, activación individual/lote y reset fallan cerrados sin escrituras', async () => {
      const targetUid = 'user-pers-lote-13';
      const accountBefore = JSON.stringify(mockFs.docs.get(`cuentas/${targetUid}`));
      const usersBefore = JSON.stringify([...mockAuth.usersByEmail.entries()]);
      const businessDocsSnapshot = () =>
        JSON.stringify(
          [...mockFs.docs.entries()].filter(
            ([key]) => !key.startsWith('auditLogs/') && !key.startsWith('seguridad_auditoria')
          )
        );
      const docsBefore = businessDocsSnapshot();

      const individual = await postJson(
        unavailableBase,
        '/api/admin/cuentas/activar-acceso',
        adminDirectToken,
        { cuentaUid: targetUid, mode: 'GENERATE_TEMP' }
      );
      assert.equal(individual.status, 503, JSON.stringify(individual.json));
      assert.equal(individual.json.code, 'AUTH_STATE_UNAVAILABLE');
      assert.equal(JSON.stringify(mockFs.docs.get(`cuentas/${targetUid}`)), accountBefore);
      assert.equal(JSON.stringify([...mockAuth.usersByEmail.entries()]), usersBefore);
      assert.equal(businessDocsSnapshot(), docsBefore);

      const batch = await postJson(
        unavailableBase,
        '/api/admin/cuentas/activar-acceso-lote',
        adminDirectToken,
        { cuentaUids: [targetUid] }
      );
      assert.equal(batch.status, 200, JSON.stringify(batch.json));
      assert.equal(batch.json.summary?.errors, 1);
      assert.equal(batch.json.results?.[0]?.code, 'AUTH_STATE_UNAVAILABLE');
      assert.equal(businessDocsSnapshot(), docsBefore);

      const reset = await postJson(
        unavailableBase,
        '/api/admin/cuentas/restablecer-password',
        adminDirectToken,
        { cuentaUid: 'user-pers-garcia-1', mode: 'GENERATE', confirm: true }
      );
      assert.equal(reset.status, 503, JSON.stringify(reset.json));
      assert.equal(reset.json.code, 'AUTH_STATE_UNAVAILABLE');
      assert.equal(businessDocsSnapshot(), docsBefore);
    });

    // T-23 — «Asignar contraseña» para pendientes: MANUAL_TEMP, Google preservado y O(1)
    await test('T-23: asignar contraseña manual a una cuenta pendiente exige cambio, preserva Google y devuelve cuenta/estado', async () => {
      const manualPassword = 'ClaveAsignada#Manual2026!';
      const googleLinkBefore = JSON.stringify(mockFs.docs.get('auth_links/fb-google-asignar-15'));
      mockFs.resetReadMetrics();
      const assigned = await postJson(apiBase, '/api/admin/cuentas/activar-acceso', adminDirectToken, {
        cuentaUid: 'user-pers-asignar-15',
        mode: 'MANUAL_TEMP',
        temporaryPassword: manualPassword,
      });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.json));
      assert.equal(assigned.json.success, true);
      assert.equal(
        assigned.json.temporaryPassword,
        manualPassword,
        'la credencial viaja solo en la respuesta no-store para la entrega efímera en memoria'
      );
      assert.equal(assigned.json.status, 'ACTIVATED');
      assert.equal(assigned.json.preservedGoogleRecovery, true);
      assert.equal(assigned.json.accountState?.passwordAuthStatus, 'ACTIVE');
      assert.equal(assigned.json.accountState?.hasGoogleRecoveryLink, true);
      assert.equal(assigned.json.accountState?.requiereCambioCredenciales, true);
      assert.equal(assigned.json.cuenta?.uid, 'user-pers-asignar-15');
      assert.equal(assigned.json.cuenta?.requiereCambioCredenciales, true);
      assert.deepEqual(
        mockFs.fullCollectionReads(),
        [],
        'asignar contraseña no debe descargar colecciones completas'
      );
      assert.equal(
        JSON.stringify(mockFs.docs.get('auth_links/fb-google-asignar-15')),
        googleLinkBefore,
        'el vínculo Google debe quedar intacto'
      );
      assert.equal(
        mockFs.docs.get('cuentas/user-pers-asignar-15')!.requiereCambioCredenciales,
        true
      );
      for (const [key, value] of mockFs.docs.entries()) {
        assert.ok(
          !JSON.stringify(value).includes(manualPassword),
          `la contraseña manual no debe persistirse en ${key}`
        );
      }
      const stateFromGlobal = await getAuthState('user-pers-asignar-15');
      assert.deepEqual(assigned.json.accountState, stateFromGlobal);
      assert.ok(
        mockFs.readLog
          .filter((entry) => entry.kind === 'runQuery' && entry.path === 'auth_links')
          .every(
            (entry) =>
              entry.kind === 'runQuery' &&
              entry.filters.some(
                (f) => f.field === 'cuentaUid' && f.op === 'EQUAL' && f.value === 'user-pers-asignar-15'
              )
          ),
        'la asignación debe resolver los vínculos por cuentaUid'
      );

      const weak = await postJson(apiBase, '/api/admin/cuentas/activar-acceso', adminDirectToken, {
        cuentaUid: 'user-pers-asignar-15',
        mode: 'MANUAL_TEMP',
        temporaryPassword: 'debil',
      });
      assert.equal(weak.status, 409, 'una vez activa no debe permitir otra activación manual');
      assert.equal(weak.json.code, 'ALREADY_ACTIVATED_PASSWORD');

      const invalid = await postJson(apiBase, '/api/admin/cuentas/activar-acceso', adminDirectToken, {
        cuentaUid: 'user-pers-debil-16',
        mode: 'MANUAL_TEMP',
        temporaryPassword: 'debil',
      });
      assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
      assert.equal(invalid.json.code, 'WEAK_PASSWORD');
    });

    await test('T-26: mantenimiento permite reset ADMIN y falla cerrado sin privilegios ni credenciales', async () => {
      const previous = process.env.MAINTENANCE_MODE;
      const previousOwner = process.env.MAINTENANCE_OWNER_FIREBASE_UID;
      process.env.MAINTENANCE_MODE = 'true';
      process.env.MAINTENANCE_OWNER_FIREBASE_UID = 'admin-1-uid';
      const uid = 'user-maint-reset-29';
      const email = 'mantenimientoreset@grupo.local';
      const initial = 'Inicial#Mantenimiento29!';
      const account = { ...mockFs.docs.get('cuentas/admin-2-uid')!, id: uid, uid, personaId: null,
        username: 'mantenimientoreset', email, nombre: 'TEST MANTENIMIENTO', rol: 'USUARIO',
        activo: true, accesoSuspendido: false, requiereCambioCredenciales: false, tokenValidAfter: null };
      mockFs.docs.set(`cuentas/${uid}`, account);
      mockAuth.seed(email, initial, uid);
      const userToken = signTestFirebaseIdToken({ uid, email, signInProvider: 'password' });
      const payload = { cuentaUid: uid, mode: 'MANUAL', temporaryPassword: 'Temporal#Mantenimiento29!', confirm: true };
      const beforeLinks = JSON.stringify([...mockFs.docs.entries()].filter(([k]) => k.startsWith('auth_links/')));
      try {
        const forbidden = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', userToken, payload);
        assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));
        assert.equal(mockAuth.usersByEmail.get(email)!.password, initial);
        const unavailable = await postJson(failBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, payload);
        assert.equal(unavailable.status, 503, JSON.stringify(unavailable.json));
        assert.equal(mockAuth.usersByEmail.get(email)!.password, initial);
        assert.equal(mockFs.docs.get(`cuentas/${uid}`)!.requiereCambioCredenciales, false);
        const reset = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, payload);
        assert.equal(reset.status, 200, JSON.stringify(reset.json));
        assert.equal(reset.json.authUid, uid);
        assert.equal(mockAuth.usersByEmail.get(email)!.password, payload.temporaryPassword);
        assert.equal(mockFs.docs.get(`cuentas/${uid}`)!.requiereCambioCredenciales, true);
        assert.equal(JSON.stringify([...mockFs.docs.entries()].filter(([k]) => k.startsWith('auth_links/'))), beforeLinks);
        assert.equal(mockFs.docs.get(`cuentas/${uid}`)!.uid, uid);
      } finally {
        if (previous === undefined) delete process.env.MAINTENANCE_MODE;
        else process.env.MAINTENANCE_MODE = previous;
        if (previousOwner === undefined) delete process.env.MAINTENANCE_OWNER_FIREBASE_UID;
        else process.env.MAINTENANCE_OWNER_FIREBASE_UID = previousOwner;
      }
    });

    // T-15 (extra) — Identidad sin correspondencia → MISMATCH sin tocar nada
    await test('T-15: identidad Auth existente que corresponde a OTRO uid → MISMATCH, nada se modifica', async () => {
      // Blanco: la identidad preexistente 'fb-blanco-preexistente' pertenece a otra persona.
      // Sustituir la vinculación para que el stub detecte la colisión de uid.
      const claveAntes = mockAuth.usersByEmail.get('blancorol2@grupo.local')!.password;
      const r = await postJson(apiBase, '/api/admin/cuentas/restablecer-password', adminDirectToken, {
        cuentaUid: 'user-pers-blanco-9', // cuenta cuya identidad Auth canónica es ajena
        mode: 'GENERATE',
        confirm: true,
      });
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'IDENTITY_ACCOUNT_MISMATCH');
      assert.equal(mockAuth.usersByEmail.get('blancorol2@grupo.local')!.password, claveAntes);

      // Tampoco se crea una identidad nueva para Blanco en otro dominio
      assert.equal(
        mockAuth.usersByEmail.has('user-pers-blanco-9@grupo.local'),
        false,
        'nunca se crea una identidad alternativa para esquivar el conflicto'
      );
    });
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await new Promise<void>((resolve) => failServer.close(() => resolve()));
    await new Promise<void>((resolve) => unavailableServer.close(() => resolve()));
    await mockFs.stop();
  }

  console.log(`\n=== RESULTADO: ${passed} superadas, ${failed} fallidas ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Error fatal en la suite:', err);
  process.exit(1);
});
