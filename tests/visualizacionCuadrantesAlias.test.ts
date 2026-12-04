/**
 * SUITE DE VERIFICACIÓN: VISUALIZACIÓN DE CUADRANTES (DIARIO Y MENSUAL) Y ALIAS APROBADOS
 *
 * Verifica de extremo a extremo TANTO los datos recuperados del backend Zero-IAM (Firestore REST
 * bajo reglas v4) COMO la representación final renderizada en pantalla (HTML real vía React
 * `renderToStaticMarkup` de los componentes reales de producción) para:
 *   - Usuario U.G. Rol 1
 *   - Usuario U.G. Rol 2
 *   - Usuario U.S.
 *   - Administrador
 *
 * Pruebas (10):
 *  VC-01: Datos + Pantalla — Usuario U.G. Rol 1 ve todos sus compañeros U.G. con alias aprobados en cuadrante mensual (por defecto GENERAL), sin duplicación de rol ni enmascaramiento en pantalla.
 *  VC-02: Datos + Pantalla — Usuario U.G. Rol 2 ve todos sus compañeros U.G. con alias aprobados, marca TÚ y compañeros del día en servicios, sin nombres históricos ni mezcla con U.S.
 *  VC-03: Datos + Pantalla — Usuario U.S. ve todos sus compañeros U.S. en cuadrante mensual U.S., marca TÚ y turnos Diurno/Nocturno del día, sin mezcla con U.G. ni nombres históricos.
 *  VC-04: Datos + Pantalla — Usuario heredado sin alias aprobado y propuesta PENDIENTE_REVISION: no autoactiva alias pendiente, bloquea MANTENER (HTTP 400), modales coherentes sin ofrecer MANTENER sobre nombre histórico, cuadrante muestra etiqueta neutra.
 *  VC-05: Datos + Pantalla — Aprobación ADMIN activa el alias y sincroniza /directorio_operativo: compañeros Rol 1/Rol 2 ven el alias recién aprobado en datos y en pantalla, y MANTENER pasa a ser válido.
 *  VC-06: Exclusividad ADMIN e idempotencia de POST /api/admin/indices/sincronizar: usuarios ordinarios -> HTTP 403; 1ª ejecución sincroniza con fallback read-only de cuentas.alias; 2ª y 3ª ejecuciones escriben 0 documentos (sin duplicados ni mutación).
 *  VC-07: Resiliencia pre-sincronización (/directorio_operativo incompleto): jamás colapsa el cuadrante mensual a 1 fila para Rol 1, Rol 2 ni U.S.; muestra todos los intervinientes del mes con etiqueta neutra segura.
 *  VC-08: Aislamiento estricto U.G. <-> U.S. en API, helpers diarios/mensuales, tablas HTML renderizadas y exportación Excel (cero mezcla de unidades).
 *  VC-09: Vista diaria (Cabecera Portal + Tarjetas "Mis Servicios" y Compañeros del Día) para Rol 1, Rol 2 y U.S.: sin «USUARIO U.G. — ROL 1», muestra compañeros con servicio asignado y sus roles/turnos.
 *  VC-10: Integridad absoluta de datos operativos (0 cambios en cuadrantes, servicios, patrullas, permutas, imaginarias, cuentas y personas); Excel de descargas: alias íntegros visibles pero jamás nombres históricos reales (2026-12); 5fb83a0 y archivos congelados v4 (SHA-256).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServerApp } from '../server';
import { createZeroIamServerStore } from '../server/zeroIamServerStore';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
  decodeFirestoreValue,
} from '../server/firestoreRestClient';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';
import { AuthContext, AuthContextType } from '../src/firebase/context';
import { CuadranteMensualView } from '../src/components/cuadrante/CuadranteMensualView';
import { CuadranteUSMensualView } from '../src/components/cuadrante/CuadranteUSMensualView';
import { AvisoProteccionDatosModal } from '../src/components/auth/AvisoProteccionDatosModal';
import { MiPerfilAliasModal } from '../src/components/auth/MiPerfilAliasModal';
import {
  buildUnitRosterForMonthlyCuadranteUG,
  buildUnitRosterForMonthlyCuadranteUS,
  extractDailyAssignedPersonnelUG,
  extractDailyAssignedPersonnelUS,
  getCuadranteDisplayAlias,
} from '../src/utils/cuadranteDisplayHelper';
import { generarWorkbookCuadranteExcel } from '../src/services/excelCuadranteExport';
import { generarWorkbookCuadranteUS } from '../src/services/excelUSCuadranteExport';
import { buildCuadranteExportPrivacyOptions } from '../src/utils/cuadrantePrivacyMask';
import { CuadranteMaestro, Persona, ServicioDia, Cuenta } from '../src/types';
import { ServicioDiaUS } from '../src/types/usTypes';
import { maskDisplayName } from '../src/utils/nameMask';

const FROZEN_FIRESTORE_RULES_SHA256 =
  '55482fe4bce52416f041490dd2a1dcdd29dc65fc85685f59b67bdc9a5b29ba24';
const FROZEN_PROTECCION_DATOS_SHA256 =
  '09868a8a1dd5f5d7274f422b2a5862e578119d8c504a7d769ba90ffd432dd666';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`           ${err?.stack || err?.message || err}`);
  }
}

function sha256OfJson(obj: unknown): string {
  const canonical = JSON.stringify(obj, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return Object.keys(val)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = val[k];
          return acc;
        }, {});
    }
    return val;
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const TEST_PROJECT_ID = 'visualizacion-cuadrantes-test';
const TEST_DB_ID = '(default)';
const TEST_KID = 'test-kid-vc-2026';

const { publicKey: rsaPublicKey, privateKey: rsaPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const rsaPublicPem = rsaPublicKey.export({ type: 'spki', format: 'pem' }).toString();

function signTestFirebaseIdToken(sub: string, email?: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: TEST_KID, typ: 'JWT' };
  const payload = {
    iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    aud: TEST_PROJECT_ID,
    auth_time: nowSec - 15,
    user_id: sub,
    sub,
    iat: nowSec - 10,
    exp: nowSec + 3600,
    email: email || `${sub}@example.invalid`,
    email_verified: true,
    firebase: { identities: { email: [email || `${sub}@example.invalid`] }, sign_in_provider: 'password' },
  };
  const h64 = base64UrlEncode(JSON.stringify(header));
  const p64 = base64UrlEncode(JSON.stringify(payload));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${h64}.${p64}`);
  const sig = base64UrlEncode(signer.sign(rsaPrivateKey));
  return `${h64}.${p64}.${sig}`;
}

/**
 * Simulador HTTP compatible con Firestore REST API v1 que hace cumplir la separación
 * de permisos Zero-IAM de firestore.rules v4 (lectura de /personas restringida al propietario
 * o ADMIN, escritura de /directorio_operativo exclusiva de ADMIN) y contabiliza escrituras reales.
 */
interface MockFirestoreState {
  docs: Map<string, Record<string, any>>;
  writesCountByCollection: Map<string, number>;
}

function createMockFirestoreRestServer(initialDocs: Record<string, Record<string, any>>) {
  const state: MockFirestoreState = {
    docs: new Map<string, Record<string, any>>(),
    writesCountByCollection: new Map<string, number>(),
  };

  for (const [docPath, data] of Object.entries(initialDocs)) {
    state.docs.set(docPath, JSON.parse(JSON.stringify(data)));
  }

  const basePrefix = `/v1/projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents`;

  const extractSubFromAuth = (authHeader?: string): string | null => {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    try {
      const token = authHeader.slice(7).trim();
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      return payload.sub || payload.user_id || null;
    } catch {
      return null;
    }
  };

  const resolveRequesterAccount = (sub: string | null): Record<string, any> | null => {
    if (!sub) return null;
    return state.docs.get(`cuentas/${sub}`) || null;
  };

  const toRestDoc = (docPath: string, data: Record<string, any>) => ({
    name: `projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents/${docPath}`,
    fields: encodeFirestoreFields(data),
    createTime: '2026-09-08T00:00:00.000Z',
    updateTime: new Date().toISOString(),
  });

  const recordWrite = (docPath: string) => {
    const col = docPath.split('/')[0];
    state.writesCountByCollection.set(col, (state.writesCountByCollection.get(col) || 0) + 1);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(reqUrl.pathname);

      // Endpoint de certificados públicos X.509 de Firebase Auth para verificación RS256 real
      if (pathname === '/x509-certs') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' });
        res.end(JSON.stringify({ [TEST_KID]: rsaPublicPem }));
        return;
      }

      const requesterSub = extractSubFromAuth(req.headers.authorization);
      const requesterAccount = resolveRequesterAccount(requesterSub);
      const isAdmin = requesterAccount?.rol === 'ADMIN';

      if (pathname.endsWith(':runQuery') && req.method === 'POST') {
        const parentRel = pathname
          .slice(basePrefix.length, pathname.length - ':runQuery'.length)
          .replace(/^\/+/, '');
        const body = rawBody ? JSON.parse(rawBody) : {};
        const sq = body.structuredQuery || {};
        const colId = sq.from?.[0]?.collectionId;
        const prefix = parentRel ? `${parentRel}/${colId}/` : `${colId}/`;

        // Regla firestore.rules v4: /personas no se puede listar por usuario no ADMIN
        if (colId === 'personas' && !isAdmin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Missing or insufficient permissions.' } }));
          return;
        }

        const evalFilter = (data: Record<string, any>, filter: any): boolean => {
          if (!filter) return true;
          if (filter.compositeFilter) {
            const filters = filter.compositeFilter.filters || [];
            return filters.every((f: any) => evalFilter(data, f));
          }
          if (filter.fieldFilter) {
            const fieldPath = filter.fieldFilter.field?.fieldPath;
            const op = filter.fieldFilter.op;
            const target = decodeFirestoreValue(filter.fieldFilter.value);
            const actual = data?.[fieldPath];
            if (op === 'EQUAL') return actual === target;
            if (op === 'NOT_EQUAL') return actual !== target;
            if (op === 'IN' && Array.isArray(target)) return target.includes(actual);
          }
          return true;
        };

        const matches: Array<{ document: any }> = [];
        for (const [docPath, data] of state.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const restSeg = docPath.slice(prefix.length);
          if (restSeg.includes('/')) continue;

          // Regla firestore.rules v4: /directorio_operativo solo devuelve la propia unidad para USUARIO
          if (colId === 'directorio_operativo' && !isAdmin) {
            const ownUnit = requesterAccount?.tipoServicio === 'US' ? 'US' : 'GUARDIA';
            const docUnit = data.tipoServicio === 'US' ? 'US' : 'GUARDIA';
            if (docUnit !== ownUnit) continue;
          }

          if (evalFilter(data, sq.where)) {
            matches.push({ document: toRestDoc(docPath, data) });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(matches.length > 0 ? matches : [{ readTime: new Date().toISOString() }]));
        return;
      }

      if (pathname.endsWith(':commit') && req.method === 'POST') {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const writes = Array.isArray(body.writes) ? body.writes : [];
        for (const w of writes) {
          if (w.update?.name) {
            const docPath = w.update.name.split('/documents/')[1];
            const col = docPath.split('/')[0];
            if (col === 'directorio_operativo' && !isAdmin) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'ADMIN only' } }));
              return;
            }
            const decoded = decodeFirestoreFields(w.update.fields || {});
            const prev = state.docs.get(docPath) || {};
            if (w.updateMask?.fieldPaths) {
              const merged = { ...prev };
              for (const fp of w.updateMask.fieldPaths) merged[fp] = decoded[fp];
              state.docs.set(docPath, merged);
            } else {
              state.docs.set(docPath, decoded);
            }
            recordWrite(docPath);
          } else if (w.delete) {
            const docPath = w.delete.split('/documents/')[1];
            state.docs.delete(docPath);
            recordWrite(docPath);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ commitTime: new Date().toISOString(), writeResults: writes.map(() => ({})) }));
        return;
      }

      if (!pathname.startsWith(basePrefix)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'Not found' } }));
        return;
      }

      const relPath = pathname.slice(basePrefix.length).replace(/^\/+/, '');
      const segments = relPath.split('/').filter(Boolean);

      // List collection (odd number of segments)
      if (req.method === 'GET' && segments.length % 2 === 1) {
        const col = segments[segments.length - 1];
        if (col === 'personas' && !isAdmin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Missing or insufficient permissions.' } }));
          return;
        }
        const prefix = `${relPath}/`;
        const documents: any[] = [];
        for (const [docPath, data] of state.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const tail = docPath.slice(prefix.length);
          if (tail.includes('/')) continue;
          if (col === 'directorio_operativo' && !isAdmin) {
            const ownUnit = requesterAccount?.tipoServicio === 'US' ? 'US' : 'GUARDIA';
            const docUnit = data.tipoServicio === 'US' ? 'US' : 'GUARDIA';
            if (docUnit !== ownUnit) continue;
          }
          documents.push(toRestDoc(docPath, data));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ documents }));
        return;
      }

      // Single document GET
      if (req.method === 'GET' && segments.length % 2 === 0) {
        const col = segments[0];
        const docId = segments[1];
        if (col === 'personas' && !isAdmin && requesterAccount?.personaId !== docId) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Own persona only' } }));
          return;
        }
        const existing = state.docs.get(relPath);
        if (!existing) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(toRestDoc(relPath, existing)));
        return;
      }

      // Create document (POST /collection?documentId=...)
      if (req.method === 'POST' && segments.length % 2 === 1) {
        const col = segments[0];
        if (col === 'directorio_operativo' && !isAdmin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'ADMIN only' } }));
          return;
        }
        const docId = reqUrl.searchParams.get('documentId') || crypto.randomUUID();
        const docPath = `${relPath}/${docId}`;
        const body = rawBody ? JSON.parse(rawBody) : {};
        const decoded = decodeFirestoreFields(body.fields || {});
        state.docs.set(docPath, decoded);
        recordWrite(docPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(toRestDoc(docPath, decoded)));
        return;
      }

      // PATCH document
      if (req.method === 'PATCH' && segments.length % 2 === 0) {
        const col = segments[0];
        if (col === 'directorio_operativo' && !isAdmin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'ADMIN only' } }));
          return;
        }
        const body = rawBody ? JSON.parse(rawBody) : {};
        const decoded = decodeFirestoreFields(body.fields || {});
        const maskFields = reqUrl.searchParams.getAll('updateMask.fieldPaths');
        const prev = state.docs.get(relPath) || {};
        // Regla firestore.rules v4: usuario no ADMIN no puede modificar alias ni nombre en /cuentas ni escribir en /personas
        if ((col === 'cuentas' || col === 'personas') && !isAdmin) {
          if (col === 'personas' || maskFields.includes('alias') || maskFields.includes('nombre')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Protected fields' } }));
            return;
          }
        }
        if (maskFields.length > 0) {
          const merged = { ...prev };
          for (const fp of maskFields) {
            if (Object.prototype.hasOwnProperty.call(decoded, fp)) merged[fp] = decoded[fp];
            else delete merged[fp];
          }
          state.docs.set(relPath, merged);
        } else {
          state.docs.set(relPath, decoded);
        }
        recordWrite(relPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(toRestDoc(relPath, state.docs.get(relPath)!)));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'Unhandled route' } }));
    });
  });

  return { server, state };
}

function buildMockAuthContext(params: {
  cuenta: Cuenta;
  persona: Persona;
  personas: Persona[];
  currentAlias?: string | null;
}): AuthContextType {
  const esAdmin = params.cuenta.rol === 'ADMIN';
  return {
    firebaseUser: null,
    currentCuenta: params.cuenta,
    currentPersona: params.persona,
    currentAlias: params.currentAlias ?? params.persona.alias ?? params.cuenta.alias ?? null,
    personas: params.personas,
    personasLoad: { status: 'success', message: null, at: Date.now() },
    refreshPersonas: async () => {},
    rol: params.cuenta.rol,
    isAdmin: esAdmin,
    isUsuario: !esAdmin,
    authSessionInfo: null,
    isGoogleRecoverySession: false,
    loading: false,
    authError: null,
    isImpersonating: false,
    impersonationState: {
      active: false,
      impersonatorUid: null,
      impersonatorNombre: null,
      targetUid: null,
      targetPersonaId: null,
      targetNombre: null,
      startedAt: null,
    },
    dataProtectionStatus: {
      aceptadoVigente: true,
      versionVigente: PROTECCION_DATOS_AVISO_VERSION,
      textoIdVigente: PROTECCION_DATOS_TEXTO_ID,
      aceptacionActual: null,
    },
    notificaciones: [],
    refreshNotificaciones: async () => {},
    dataProtectionAccepted: true,
    acceptDataProtectionNotice: async () => ({ success: true }),
    saveAliasDecision: async () => ({ success: true, estado: 'MANTENIDO' }),
    updateMyAlias: async () => ({ success: true, estado: 'PENDIENTE_REVISION' }),
    loginWithEmail: async () => {},
    loginWithGoogle: async () => {},
    completeAuthenticatedSession: async () => {},
    startReadOnlyImpersonation: () => {},
    exitReadOnlyImpersonation: async () => {},
    loginAsSimulatedUser: async () => {},
    logout: async () => {},
    refreshProfile: async () => {},
  };
}

function buildFixtures() {
  const nowIso = '2026-11-27T09:00:00.000Z';

  // Cuentas y personas U.G. (Rol 1 + Rol 2 + usuario heredado sin alias aprobado + usuario con alias solo en cuentas)
  const cuentas: Record<string, any> = {
    'admin-vc-1': {
      uid: 'admin-vc-1',
      email: 'admin@example.invalid',
      nombre: 'ADMIN PRINCIPAL',
      alias: 'JefeAdmin',
      rol: 'ADMIN',
      tipoServicio: 'GUARDIA',
      personaId: 'pers-admin-1',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-ug-rol1-a': {
      uid: 'uid-ug-rol1-a',
      email: 'rol1a@example.invalid',
      nombre: 'GARCIA LOPEZ REAL',
      alias: 'Santiago',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      personaId: 'pers-ug-rol1-a',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-ug-rol1-b': {
      uid: 'uid-ug-rol1-b',
      email: 'rol1b@example.invalid',
      nombre: 'PEREZ RUIZ REAL',
      alias: 'Fenix',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      personaId: 'pers-ug-rol1-b',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-ug-rol2-a': {
      uid: 'uid-ug-rol2-a',
      email: 'rol2a@example.invalid',
      nombre: 'SANCHEZ TORRES REAL',
      alias: 'Arquero',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      personaId: 'pers-ug-rol2-a',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-ug-rol2-b': {
      uid: 'uid-ug-rol2-b',
      email: 'rol2b@example.invalid',
      nombre: 'MARTIN DIAZ REAL',
      alias: 'Lince',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      personaId: 'pers-ug-rol2-b',
      activo: true,
      fechaCreacion: nowIso,
    },
    // Cuenta heredada SIN alias aprobado en personas ni en cuentas (solo nombre histórico)
    'uid-ug-legacy-sinalias': {
      uid: 'uid-ug-legacy-sinalias',
      email: 'legacy@example.invalid',
      nombre: 'NOMBRE REAL OCULTO',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      personaId: 'pers-ug-legacy-sinalias',
      activo: true,
      fechaCreacion: nowIso,
    },
    // Cuentas U.S.
    'uid-us-1': {
      uid: 'uid-us-1',
      email: 'us1@example.invalid',
      nombre: 'MARTINEZ SOTO REAL US',
      alias: 'HalconUS',
      rol: 'USUARIO',
      tipoServicio: 'US',
      personaId: 'pers-us-1',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-us-2': {
      uid: 'uid-us-2',
      email: 'us2@example.invalid',
      nombre: 'ROMERO GIL REAL US',
      alias: 'BrisaUS',
      rol: 'USUARIO',
      tipoServicio: 'US',
      personaId: 'pers-us-2',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-us-3': {
      uid: 'uid-us-3',
      email: 'us3@example.invalid',
      nombre: 'NAVARRO PEÑA REAL US',
      alias: 'CimaUS',
      rol: 'USUARIO',
      tipoServicio: 'US',
      personaId: 'pers-us-3',
      activo: true,
      fechaCreacion: nowIso,
    },
    'uid-us-4': {
      uid: 'uid-us-4',
      email: 'us4@example.invalid',
      nombre: 'CASTRO VERA REAL US',
      alias: 'VientoUS',
      rol: 'USUARIO',
      tipoServicio: 'US',
      personaId: 'pers-us-4',
      activo: true,
      fechaCreacion: nowIso,
    },
  };

  // Personas (nótese que pers-ug-rol1-b tiene alias solo en cuentas para probar fallback read-only en sincronización)
  const personas: Record<string, any> = {
    'pers-ug-rol1-a': {
      id: 'pers-ug-rol1-a',
      nombre: 'GARCIA LOPEZ REAL',
      alias: 'Santiago',
      empleo: 'ROL 1',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600000001',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-ug-rol1-b': {
      id: 'pers-ug-rol1-b',
      nombre: 'PEREZ RUIZ REAL',
      // alias ausente en /personas pero aprobado en /cuentas/uid-ug-rol1-b -> sync lo proyecta sin mutar /personas
      empleo: 'ROL 1',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600000002',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-ug-rol2-a': {
      id: 'pers-ug-rol2-a',
      nombre: 'SANCHEZ TORRES REAL',
      alias: 'Arquero',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600000003',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-ug-rol2-b': {
      id: 'pers-ug-rol2-b',
      nombre: 'MARTIN DIAZ REAL',
      alias: 'Lince',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600000004',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-ug-legacy-sinalias': {
      id: 'pers-ug-legacy-sinalias',
      nombre: 'NOMBRE REAL OCULTO',
      empleo: 'ROL 1',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600000005',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-us-1': {
      id: 'pers-us-1',
      nombre: 'MARTINEZ SOTO REAL US',
      alias: 'HalconUS',
      empleo: 'U.S.',
      grupo: 'U.S.',
      tipoServicio: 'US',
      telefono: '600000101',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-us-2': {
      id: 'pers-us-2',
      nombre: 'ROMERO GIL REAL US',
      alias: 'BrisaUS',
      empleo: 'U.S.',
      grupo: 'U.S.',
      tipoServicio: 'US',
      telefono: '600000102',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-us-3': {
      id: 'pers-us-3',
      nombre: 'NAVARRO PEÑA REAL US',
      alias: 'CimaUS',
      empleo: 'U.S.',
      grupo: 'U.S.',
      tipoServicio: 'US',
      telefono: '600000103',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
    'pers-us-4': {
      id: 'pers-us-4',
      nombre: 'CASTRO VERA REAL US',
      alias: 'VientoUS',
      empleo: 'U.S.',
      grupo: 'U.S.',
      tipoServicio: 'US',
      telefono: '600000104',
      activo: true,
      fechaCreacion: nowIso,
      fechaActualizacion: nowIso,
    },
  };

  // Aceptaciones vigentes del Aviso v4 para todos los usuarios de prueba
  const aceptaciones: Record<string, any> = {};
  for (const uid of Object.keys(cuentas)) {
    aceptaciones[uid] = {
      uid,
      version: PROTECCION_DATOS_AVISO_VERSION,
      textoId: PROTECCION_DATOS_TEXTO_ID,
      estado: 'ACEPTADO',
      fechaHoraAceptacion: nowIso,
    };
  }

  // Cuadrantes y servicios reales inmutables (U.G. y U.S.)
  const emptyMetricas = {
    totalServicios: 0,
    totalImaginarias: 0,
    desviacionEstandarServicios: 0,
    desviacionEstandarFinesSemana: 0,
    desviacionEstandarImaginarias: 0,
    indiceEquidadGlobal: 100,
    desglosePorPersona: [],
    validacion: { valido: true, totalErrores: 0, totalAdvertencias: 0, items: [] },
  } as any;

  const cuadranteUG: CuadranteMaestro = {
    id: 'cuad-ug-2026-11',
    cicloId: 'ciclo-ug-2026',
    nombre: 'Cuadrante U.G. 2026',
    fechaInicio: '2026-11-01',
    fechaFin: '2026-11-30',
    totalDias: 30,
    totalPersonas: 5,
    totalRol1: 3,
    totalRol2: 2,
    estado: 'CONFIRMADO',
    tipoServicio: 'GUARDIA',
    metricasEquilibrio: emptyMetricas,
    fechaCreacion: nowIso,
    creadoPorUid: 'admin-vc-1',
  };

  const cuadranteUS: CuadranteMaestro = {
    id: 'cuad-us-2026-11',
    cicloId: 'ciclo-us-2026-11',
    nombre: 'Cuadrante U.S. Noviembre 2026',
    fechaInicio: '2026-11-01',
    fechaFin: '2026-11-30',
    totalDias: 30,
    totalPersonas: 4,
    totalRol1: 0,
    totalRol2: 4,
    estado: 'CONFIRMADO',
    tipoServicio: 'US',
    metricasEquilibrio: emptyMetricas,
    fechaCreacion: nowIso,
    creadoPorUid: 'admin-vc-1',
  };

  const serviciosUG: ServicioDia[] = [
    {
      id: 'srv-ug-2026-11-10',
      cuadranteId: cuadranteUG.id,
      fecha: '2026-11-10',
      diaSemana: 2,
      esFinDeSemana: false,
      horaInicio: '08:00',
      horaFin: '08:00',
      titulares: {
        rol1: [
          {
            personaIdOriginal: 'pers-ug-rol1-a',
            personaIdReal: 'pers-ug-rol1-a',
            empleoRequerido: 'ROL 1',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
          {
            personaIdOriginal: 'pers-ug-rol1-b',
            personaIdReal: 'pers-ug-rol1-b',
            empleoRequerido: 'ROL 1',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
        ],
        rol2: [
          {
            personaIdOriginal: 'pers-ug-rol2-a',
            personaIdReal: 'pers-ug-rol2-a',
            empleoRequerido: 'ROL 2',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
          {
            personaIdOriginal: 'pers-ug-rol2-b',
            personaIdReal: 'pers-ug-rol2-b',
            empleoRequerido: 'ROL 2',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
        ],
      },
      imaginarias: {
        rol1: {
          personaIdOriginal: 'pers-ug-legacy-sinalias',
          personaIdReal: 'pers-ug-legacy-sinalias',
          empleoRequerido: 'ROL 1',
          estadoAsignacion: 'PROGRAMADO',
          tipoOrigen: 'GENERADO_AUTOMATICO',
        },
        rol2: {
          personaIdOriginal: 'pers-ug-rol2-b',
          personaIdReal: 'pers-ug-rol2-b',
          empleoRequerido: 'ROL 2',
          estadoAsignacion: 'PROGRAMADO',
          tipoOrigen: 'GENERADO_AUTOMATICO',
        },
      },
      tieneModificacionesManuales: false,
      ultimaActualizacion: nowIso,
    },
    {
      id: 'srv-ug-2026-11-15',
      cuadranteId: cuadranteUG.id,
      fecha: '2026-11-15',
      diaSemana: 0,
      esFinDeSemana: true,
      horaInicio: '08:00',
      horaFin: '08:00',
      titulares: {
        rol1: [
          {
            personaIdOriginal: 'pers-ug-legacy-sinalias',
            personaIdReal: 'pers-ug-legacy-sinalias',
            empleoRequerido: 'ROL 1',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
          {
            personaIdOriginal: 'pers-ug-rol1-a',
            personaIdReal: 'pers-ug-rol1-a',
            empleoRequerido: 'ROL 1',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
        ],
        rol2: [
          {
            personaIdOriginal: 'pers-ug-rol2-b',
            personaIdReal: 'pers-ug-rol2-b',
            empleoRequerido: 'ROL 2',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
          {
            personaIdOriginal: 'pers-ug-rol2-a',
            personaIdReal: 'pers-ug-rol2-a',
            empleoRequerido: 'ROL 2',
            estadoAsignacion: 'PROGRAMADO',
            tipoOrigen: 'GENERADO_AUTOMATICO',
          },
        ],
      },
      imaginarias: {
        rol1: {
          personaIdOriginal: 'pers-ug-rol1-b',
          personaIdReal: 'pers-ug-rol1-b',
          empleoRequerido: 'ROL 1',
          estadoAsignacion: 'PROGRAMADO',
          tipoOrigen: 'GENERADO_AUTOMATICO',
        },
        rol2: {
          personaIdOriginal: 'pers-ug-rol2-a',
          personaIdReal: 'pers-ug-rol2-a',
          empleoRequerido: 'ROL 2',
          estadoAsignacion: 'PROGRAMADO',
          tipoOrigen: 'GENERADO_AUTOMATICO',
        },
      },
      tieneModificacionesManuales: false,
      ultimaActualizacion: nowIso,
    },
  ];

  const serviciosUS: ServicioDiaUS[] = [
    {
      id: 'srv-us-2026-11-10',
      cuadranteId: cuadranteUS.id,
      fecha: '2026-11-10',
      diaSemana: 2,
      esFinDeSemana: false,
      esLaborable: true,
      esFestivo: false,
      esNocturnoProlongado: true,
      diurno: {
        horaInicio: '07:00',
        horaFin: '19:00',
        horas: 12,
        titulares: [
          { personaIdOriginal: 'pers-us-1', personaIdReal: 'pers-us-1', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO_AUTOMATICO' },
          { personaIdOriginal: 'pers-us-2', personaIdReal: 'pers-us-2', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO_AUTOMATICO' },
        ],
      },
      nocturno: {
        horaInicio: '19:00',
        horaFin: '07:45',
        horas: 12.75,
        titulares: [
          { personaIdOriginal: 'pers-us-3', personaIdReal: 'pers-us-3', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO_AUTOMATICO' },
          { personaIdOriginal: 'pers-us-4', personaIdReal: 'pers-us-4', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO_AUTOMATICO' },
        ],
      },
      imaginaria: { personaIdOriginal: 'pers-us-3', personaIdReal: 'pers-us-3', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO_AUTOMATICO' },
      presentes: [],
      ausencias: [],
      tieneModificacionesManuales: false,
      ultimaActualizacion: nowIso,
    },
  ];

  // Colecciones operativas adicionales para verificar integridad absoluta (0 mutaciones)
  const patrullas = {
    'pat-001': { id: 'pat-001', fecha: '2026-11-12', personaId: 'pers-ug-rol2-a', estado: 'CONFIRMADA' },
  };
  const permutas = {
    'perm-001': { id: 'perm-001', fechaServicio: '2026-11-10', solicitanteId: 'pers-ug-rol1-a', estado: 'APROBADA' },
  };
  const imaginarias = {
    'imag-001': { id: 'imag-001', fechaServicio: '2026-11-10', imaginariaId: 'pers-ug-legacy-sinalias', estado: 'PROGRAMADA' },
  };

  const initialDocs: Record<string, Record<string, any>> = {};
  for (const [k, v] of Object.entries(cuentas)) initialDocs[`cuentas/${k}`] = v;
  for (const [k, v] of Object.entries(personas)) initialDocs[`personas/${k}`] = v;
  for (const [k, v] of Object.entries(aceptaciones)) initialDocs[`aceptaciones_proteccion_datos/${k}`] = v;
  initialDocs[`cuadrantes/${cuadranteUG.id}`] = cuadranteUG;
  initialDocs[`cuadrantes/${cuadranteUS.id}`] = cuadranteUS;
  for (const s of serviciosUG) initialDocs[`servicios/${s.id}`] = s;
  for (const s of serviciosUS) initialDocs[`servicios_us/${s.id}`] = s;
  for (const [k, v] of Object.entries(patrullas)) initialDocs[`patrullas/${k}`] = v;
  for (const [k, v] of Object.entries(permutas)) initialDocs[`permutas/${k}`] = v;
  for (const [k, v] of Object.entries(imaginarias)) initialDocs[`imaginarias_activadas/${k}`] = v;

  return {
    initialDocs,
    cuentas,
    personas,
    cuadranteUG,
    cuadranteUS,
    serviciosUG,
    serviciosUS,
  };
}

function getCollectionSnapshot(state: MockFirestoreState, collection: string): Record<string, any> {
  const out: Record<string, any> = {};
  const prefix = `${collection}/`;
  for (const [k, v] of state.docs.entries()) {
    if (k.startsWith(prefix)) {
      out[k.slice(prefix.length)] = JSON.parse(JSON.stringify(v));
    }
  }
  return out;
}

async function runSuite() {
  console.log('\n================================================================================');
  console.log(' SUITE DE VERIFICACIÓN: VISUALIZACIÓN DE CUADRANTES Y ALIAS APROBADOS (10 TESTS)');
  console.log('================================================================================\n');

  const fixtures = buildFixtures();
  const { server: fsServer, state: fsState } = createMockFirestoreRestServer(fixtures.initialDocs);

  await new Promise<void>((resolve) => fsServer.listen(0, '127.0.0.1', () => resolve()));
  const fsPort = (fsServer.address() as any).port;
  const fsBaseUrl = `http://127.0.0.1:${fsPort}`;

  const prevEnv = {
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    FIRESTORE_DATABASE_ID: process.env.FIRESTORE_DATABASE_ID,
  };

  process.env.FIREBASE_PROJECT_ID = TEST_PROJECT_ID;
  process.env.FIRESTORE_DATABASE_ID = TEST_DB_ID;

  // Snapshots criptográficos previos a cualquier operación para probar integridad absoluta en VC-10
  const preSnapshots = {
    cuadrantes: sha256OfJson(getCollectionSnapshot(fsState, 'cuadrantes')),
    servicios: sha256OfJson(getCollectionSnapshot(fsState, 'servicios')),
    servicios_us: sha256OfJson(getCollectionSnapshot(fsState, 'servicios_us')),
    patrullas: sha256OfJson(getCollectionSnapshot(fsState, 'patrullas')),
    permutas: sha256OfJson(getCollectionSnapshot(fsState, 'permutas')),
    imaginarias_activadas: sha256OfJson(getCollectionSnapshot(fsState, 'imaginarias_activadas')),
  };

  const zeroIamStore = createZeroIamServerStore({
    projectId: TEST_PROJECT_ID,
    databaseId: TEST_DB_ID,
    emulatorHost: `127.0.0.1:${fsPort}`,
  });
  const { app } = await createServerApp({
    store: zeroIamStore,
    enableFrontendMiddleware: false,
    zeroIamVerifyOptions: {
      projectId: TEST_PROJECT_ID,
      publicKeysOverride: { [TEST_KID]: rsaPublicPem },
    },
  });
  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiPort = (apiServer.address() as any).port;
  const apiUrl = `http://127.0.0.1:${apiPort}`;

  const tokens = {
    admin: signTestFirebaseIdToken('admin-vc-1', 'admin@example.invalid'),
    rol1: signTestFirebaseIdToken('uid-ug-rol1-a', 'rol1a@example.invalid'),
    rol2: signTestFirebaseIdToken('uid-ug-rol2-a', 'rol2a@example.invalid'),
    legacy: signTestFirebaseIdToken('uid-ug-legacy-sinalias', 'legacy@example.invalid'),
    us1: signTestFirebaseIdToken('uid-us-1', 'us1@example.invalid'),
  };

  const apiCall = async (method: string, route: string, token: string, body?: any) => {
    const resp = await fetch(`${apiUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await resp.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: resp.status, json };
  };

  let propuestaLegacyId = '';

  try {
    // -------------------------------------------------------------------------
    // VC-06 (parte 1 previa a sync) + VC-01: Sincronización ADMIN + Vista Rol 1
    // -------------------------------------------------------------------------
    await test('VC-01: Usuario U.G. Rol 1 — datos API + HTML real de CuadranteMensualView muestran compañeros con alias aprobados (por defecto GENERAL), sin duplicación de rol ni enmascaramiento en pantalla', async () => {
      // 1. ADMIN ejecuta sincronización controlada de /directorio_operativo
      const syncResp = await apiCall('POST', '/api/admin/indices/sincronizar', tokens.admin);
      assert.equal(syncResp.status, 200, 'ADMIN debe poder sincronizar /directorio_operativo');
      assert.equal(syncResp.json.directorioCount, 9, 'Debe proyectar exactamente las 9 fichas existentes (5 U.G. + 4 U.S.)');

      // 2. Usuario U.G. Rol 1 recupera el directorio operativo desde el backend real
      const dirResp = await apiCall('GET', '/api/personas/directorio-operativo', tokens.rol1);
      assert.equal(dirResp.status, 200);
      assert.equal(dirResp.json.proyeccionMinima, true);
      const personasRol1: Persona[] = dirResp.json.personas;

      assert.equal(personasRol1.length, 5, 'Rol 1 debe recibir los 5 integrantes de U.G. (incluyendo a sus compañeros)');
      const aliasesRecibidos = personasRol1.map((p) => p.alias).filter(Boolean);
      assert.ok(aliasesRecibidos.includes('Santiago'), 'Debe incluir propio alias Santiago');
      assert.ok(aliasesRecibidos.includes('Fenix'), 'Debe incluir alias aprobado Fenix proyectado desde cuentas.alias');
      assert.ok(aliasesRecibidos.includes('Arquero'), 'Debe incluir alias aprobado Arquero (Rol 2)');
      assert.ok(aliasesRecibidos.includes('Lince'), 'Debe incluir alias aprobado Lince (Rol 2)');
      // Nunca PII ni usuarios U.S.
      for (const p of personasRol1) {
        assert.equal((p as any).tipoServicio, 'GUARDIA', 'Ningún registro U.S. debe llegar a Rol 1');
        assert.equal((p as any).telefono || '', '', 'No debe exponer teléfono en directorio operativo');
        assert.ok(!String(p.nombre || '').includes('GARCIA'), 'No debe filtrar apellido real en proyección');
      }

      // 3. Renderizado real en pantalla del componente <CuadranteMensualView /> para Rol 1
      const ctxRol1 = buildMockAuthContext({
        cuenta: fixtures.cuentas['uid-ug-rol1-a'],
        persona: personasRol1.find((p) => p.id === 'pers-ug-rol1-a')!,
        personas: personasRol1,
        currentAlias: 'Santiago',
      });
      const htmlRol1 = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxRol1 },
          React.createElement(CuadranteMensualView, {
            cuadrante: fixtures.cuadranteUG,
            servicios: fixtures.serviciosUG,
            personas: personasRol1,
            currentPersonaId: 'pers-ug-rol1-a',
            isAdmin: false,
          })
        )
      );

      // Verificaciones sobre el HTML final en pantalla
      assert.ok(htmlRol1.includes('Santiago'), 'HTML de Rol 1 debe mostrar su alias aprobado Santiago');
      assert.ok(htmlRol1.includes('Fenix'), 'HTML de Rol 1 debe mostrar compañero Rol 1 Fenix');
      assert.ok(htmlRol1.includes('Arquero'), 'HTML de Rol 1 debe mostrar compañero Rol 2 Arquero');
      assert.ok(htmlRol1.includes('Lince'), 'HTML de Rol 1 debe mostrar compañero Rol 2 Lince');
      assert.ok(htmlRol1.includes('TÚ'), 'HTML de Rol 1 debe resaltar su propia fila con TÚ');
      assert.ok(!htmlRol1.includes('USUARIO U.G. — ROL 1'), 'Jamás debe mostrar «USUARIO U.G. — ROL 1»');
      assert.ok(!htmlRol1.includes('USUARIO — ROL 1'), 'Jamás debe mostrar «USUARIO — ROL 1»');
      assert.ok(!htmlRol1.includes('GARCIA LOPEZ REAL'), 'Jamás debe mostrar nombre real histórico en pantalla');
      assert.ok(!htmlRol1.includes('PEREZ RUIZ REAL'), 'Jamás debe mostrar nombre real de compañero en pantalla');
      assert.ok(!htmlRol1.includes('HalconUS'), 'Jamás debe mezclar personal U.S. en vista U.G.');
      assert.ok(!htmlRol1.includes('Fe*****'), 'En pantalla normal NO se debe enmascarar alias de terceros');
      assert.ok(!htmlRol1.includes('Ar*****'), 'En pantalla normal NO se debe enmascarar alias de terceros');
    });

    // -------------------------------------------------------------------------
    // VC-02: Usuario U.G. Rol 2 — datos API + HTML real CuadranteMensualView
    // -------------------------------------------------------------------------
    await test('VC-02: Usuario U.G. Rol 2 — datos API + HTML real de CuadranteMensualView muestran compañeros Rol 1 y Rol 2 con alias aprobados, sin nombres históricos ni U.S.', async () => {
      const dirResp = await apiCall('GET', '/api/personas/directorio-operativo', tokens.rol2);
      assert.equal(dirResp.status, 200);
      const personasRol2: Persona[] = dirResp.json.personas;
      assert.equal(personasRol2.length, 5, 'Rol 2 debe recibir los 5 integrantes de U.G.');
      const companeroSinAlias = personasRol2.find((p) => p.id === 'pers-ug-legacy-sinalias');
      assert.ok(companeroSinAlias, 'Rol 2 debe recibir al compañero sin alias aprobado');
      assert.equal(
        companeroSinAlias?.nombre,
        maskDisplayName('NOMBRE REAL OCULTO'),
        'El compañero sin alias debe conservar la proyección enmascarada, no degradarse a etiqueta neutra'
      );
      assert.notEqual(
        companeroSinAlias?.nombre,
        'Usuario U.G.',
        'Un compañero con datos identificativos utilizables no puede aparecer como Usuario U.G.'
      );
      assert.equal(
        (companeroSinAlias as any)?.alias,
        undefined,
        'La proyección enmascarada nunca debe promoverse a alias aprobado'
      );

      const ctxRol2 = buildMockAuthContext({
        cuenta: fixtures.cuentas['uid-ug-rol2-a'],
        persona: personasRol2.find((p) => p.id === 'pers-ug-rol2-a')!,
        personas: personasRol2,
        currentAlias: 'Arquero',
      });

      const htmlRol2 = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxRol2 },
          React.createElement(CuadranteMensualView, {
            cuadrante: fixtures.cuadranteUG,
            servicios: fixtures.serviciosUG,
            personas: personasRol2,
            currentPersonaId: 'pers-ug-rol2-a',
            isAdmin: false,
          })
        )
      );

      assert.ok(htmlRol2.includes('Arquero'), 'HTML de Rol 2 debe mostrar su propio alias Arquero');
      assert.ok(htmlRol2.includes('Santiago'), 'HTML de Rol 2 debe mostrar compañero Rol 1 Santiago');
      assert.ok(htmlRol2.includes('Fenix'), 'HTML de Rol 2 debe mostrar compañero Rol 1 Fenix');
      assert.ok(htmlRol2.includes('Lince'), 'HTML de Rol 2 debe mostrar compañero Rol 2 Lince');
      assert.ok(htmlRol2.includes(maskDisplayName('NOMBRE REAL OCULTO')), 'El compañero sin alias aprobado debe mostrarse con su nombre enmascarado, no con etiqueta neutra');
      assert.ok(!htmlRol2.includes('Usuario U.G.'), 'Un compañero con proyección identificativa utilizable no debe aparecer como Usuario U.G.');
      assert.ok(!htmlRol2.includes('SANCHEZ TORRES REAL'), 'Jamás debe filtrar nombre histórico de Rol 2');
      assert.ok(!htmlRol2.includes('NOMBRE REAL OCULTO'), 'Jamás debe filtrar nombre histórico del usuario sin alias');
      assert.ok(!htmlRol2.includes('BrisaUS'), 'Jamás debe mezclar personal U.S.');
      assert.ok(!htmlRol2.includes('Sa*****'), 'En pantalla normal NO aplica enmascaramiento de descarga');
    });

    // -------------------------------------------------------------------------
    // VC-03: Usuario U.S. — datos API + HTML real CuadranteUSMensualView
    // -------------------------------------------------------------------------
    await test('VC-03: Usuario U.S. — datos API + HTML real de CuadranteUSMensualView muestran compañeros U.S. con alias aprobados y marca TÚ, sin mezcla con U.G.', async () => {
      const dirResp = await apiCall('GET', '/api/personas/directorio-operativo', tokens.us1);
      assert.equal(dirResp.status, 200);
      const personasUS: Persona[] = dirResp.json.personas;

      assert.equal(personasUS.length, 4, 'Usuario U.S. debe recibir únicamente los 4 integrantes U.S.');
      for (const p of personasUS) {
        assert.equal(p.tipoServicio, 'US', 'Todos los registros para U.S. deben ser de unidad US');
      }

      const ctxUS = buildMockAuthContext({
        cuenta: fixtures.cuentas['uid-us-1'],
        persona: personasUS.find((p) => p.id === 'pers-us-1')!,
        personas: personasUS,
        currentAlias: 'HalconUS',
      });

      const htmlUS = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxUS },
          React.createElement(CuadranteUSMensualView, {
            cuadrante: fixtures.cuadranteUS,
            serviciosUS: fixtures.serviciosUS,
            personasUS,
            currentPersonaId: 'pers-us-1',
            isAdmin: false,
          })
        )
      );

      assert.ok(htmlUS.includes('HalconUS'), 'HTML U.S. debe mostrar propio alias HalconUS');
      assert.ok(htmlUS.includes('BrisaUS'), 'HTML U.S. debe mostrar compañera U.S. BrisaUS');
      assert.ok(htmlUS.includes('CimaUS'), 'HTML U.S. debe mostrar compañero U.S. CimaUS');
      assert.ok(htmlUS.includes('VientoUS'), 'HTML U.S. debe mostrar compañero U.S. VientoUS');
      assert.ok(htmlUS.includes('TÚ'), 'HTML U.S. debe marcar la fila propia con TÚ');
      assert.ok(!htmlUS.includes('Santiago'), 'HTML U.S. jamás debe mostrar personal U.G.');
      assert.ok(!htmlUS.includes('Arquero'), 'HTML U.S. jamás debe mostrar personal U.G.');
      assert.ok(!htmlUS.includes('MARTINEZ SOTO REAL US'), 'HTML U.S. jamás debe mostrar nombres reales históricos');
      assert.ok(!htmlUS.includes('Br*****'), 'En pantalla normal U.S. NO se enmascaran alias de terceros');
    });

    // -------------------------------------------------------------------------
    // VC-04: Contradicción MANTENER corregida + propuesta PENDIENTE_REVISION NO se autoactiva
    // -------------------------------------------------------------------------
    await test('VC-04: Usuario heredado sin alias aprobado — MANTENER rechazado (HTTP 400), propuesta PENDIENTE_REVISION no se autoactiva ni aparece en cuadrante, modales coherentes sin nombre histórico', async () => {
      // 1. GET /api/perfil debe informar aliasActual: null y tieneAlias: false (jamás nombre histórico)
      const perfilAntes = await apiCall('GET', '/api/perfil', tokens.legacy);
      assert.equal(perfilAntes.status, 200);
      assert.equal(perfilAntes.json.perfil?.aliasActual, null, 'GET /api/perfil no debe devolver nombre histórico como aliasActual');
      assert.equal(perfilAntes.json.perfil?.tieneAlias, false, 'tieneAlias debe ser false si no existe alias aprobado');

      // 2. Intentar MANTENER sin alias aprobado debe ser rechazado con HTTP 400
      const mantenerResp = await apiCall('POST', '/api/perfil/alias/decision', tokens.legacy, {
        decision: 'MANTENER',
        origen: 'CONSENTIMIENTO_ACCESO',
      });
      assert.equal(mantenerResp.status, 400, 'MANTENER sin alias aprobado debe devolver HTTP 400');

      // 3. Usuario propone alias "Orion" -> debe quedar PENDIENTE_REVISION sin activarse
      const propResp = await apiCall('POST', '/api/perfil/alias/propuesta', tokens.legacy, {
        alias: 'Orion',
      });
      assert.equal(propResp.status, 202, 'Propuesta de alias debe devolverse en estado 202 PENDIENTE_REVISION');
      assert.equal(propResp.json.estado, 'PENDIENTE_REVISION');
      propuestaLegacyId = propResp.json.propuestaPendiente?.id;
      assert.ok(propuestaLegacyId, 'Debe devolver ID de la propuesta pendiente');

      // Verificar en Firestore que NO se ha autoactivado el alias
      assert.equal(fsState.docs.get('cuentas/uid-ug-legacy-sinalias')?.alias, undefined, 'cuentas.alias NO debe autoactivarse');
      assert.equal(fsState.docs.get('personas/pers-ug-legacy-sinalias')?.alias, undefined, 'personas.alias NO debe autoactivarse');

      // 4. Renderizar modales <AvisoProteccionDatosModal /> y <MiPerfilAliasModal /> en pantalla
      const dirResp = await apiCall('GET', '/api/personas/directorio-operativo', tokens.legacy);
      const personasLegacy: Persona[] = dirResp.json.personas;
      const ctxLegacy = buildMockAuthContext({
        cuenta: fixtures.cuentas['uid-ug-legacy-sinalias'],
        persona: personasLegacy.find((p) => p.id === 'pers-ug-legacy-sinalias')!,
        personas: personasLegacy,
        currentAlias: null,
      });

      const htmlAviso = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxLegacy },
          React.createElement(AvisoProteccionDatosModal)
        )
      );
      const htmlPerfilModal = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxLegacy },
          React.createElement(MiPerfilAliasModal, {
            isOpen: true,
            onClose: () => {},
            initialPendingProposal: propResp.json.propuestaPendiente,
          })
        )
      );
      const htmlCuadranteLegacy = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxLegacy },
          React.createElement(CuadranteMensualView, {
            cuadrante: fixtures.cuadranteUG,
            servicios: fixtures.serviciosUG,
            personas: personasLegacy,
            currentPersonaId: 'pers-ug-legacy-sinalias',
            isAdmin: false,
          })
        )
      );

      // Jamás ofrecer MANTENER ni mostrar nombre histórico en ninguno de los 3 renders
      assert.ok(!htmlAviso.includes('Mantener mi alias actual'), 'Aviso modal no debe ofrecer MANTENER sin alias aprobado');
      assert.ok(!htmlAviso.includes('NOMBRE REAL OCULTO'), 'Aviso modal jamás debe mostrar nombre histórico');
      assert.ok(!htmlPerfilModal.includes('Mantener mi alias actual'), 'Modal perfil no debe ofrecer MANTENER sin alias aprobado');
      assert.ok(!htmlPerfilModal.includes('NOMBRE REAL OCULTO'), 'Modal perfil jamás debe mostrar nombre histórico');
      assert.ok(htmlPerfilModal.includes('Orion'), 'Modal perfil sí informa de la propuesta pendiente en revisión');
      assert.ok(htmlPerfilModal.includes('pendiente de revisión'), 'Modal perfil aclara que la propuesta está pendiente');

      // En el cuadrante, Orion NO debe aparecer activo (sigue pendiente) ni el nombre real
      assert.ok(!htmlCuadranteLegacy.includes('Orion'), 'El alias PENDIENTE_REVISION jamás debe aparecer activo en el cuadrante');
      assert.ok(!htmlCuadranteLegacy.includes('NOMBRE REAL OCULTO'), 'El nombre histórico jamás debe aparecer en el cuadrante');
      assert.ok(htmlCuadranteLegacy.includes(maskDisplayName('NOMBRE REAL OCULTO')), 'El usuario sin alias aprobado aparece con su nombre histórico ENMASCARADO (3 primeras letras visibles)');
      assert.ok(!htmlCuadranteLegacy.includes('USUARIO U.G. — ROL 1'), 'Jamás debe duplicar el rol en la etiqueta neutra');
    });

    // -------------------------------------------------------------------------
    // VC-05: Aprobación ADMIN activa el alias y lo propaga en /directorio_operativo
    // -------------------------------------------------------------------------
    await test('VC-05: Aprobación ADMIN activa "Orion" y sincroniza /directorio_operativo — Rol 2 ve "Orion" en datos y pantalla, y MANTENER pasa a ser coherente', async () => {
      // 1. Usuario ordinario no puede autoaprobarse (HTTP 403)
      const autoApprove = await apiCall(
        'POST',
        `/api/admin/alias/propuestas/${propuestaLegacyId}/aprobar`,
        tokens.legacy
      );
      assert.equal(autoApprove.status, 403, 'Usuario ordinario no puede aprobar su propia propuesta');

      // 2. ADMIN aprueba la propuesta
      const approveResp = await apiCall(
        'POST',
        `/api/admin/alias/propuestas/${propuestaLegacyId}/aprobar`,
        tokens.admin
      );
      assert.equal(approveResp.status, 200, 'ADMIN debe poder aprobar la propuesta pendiente');

      // 3. Verificar que la aprobación ADMIN ya actualizó /directorio_operativo inmediatamente
      //    y que una sincronización posterior es 100% idempotente (0 escrituras redundantes)
      assert.equal(
        fsState.docs.get('directorio_operativo/pers-ug-legacy-sinalias')?.alias,
        'Orion',
        'La aprobación ADMIN debe propagar el alias aprobado a /directorio_operativo'
      );
      const syncPostApprove = await apiCall('POST', '/api/admin/indices/sincronizar', tokens.admin);
      assert.equal(syncPostApprove.status, 200);
      assert.equal(
        syncPostApprove.json.directorioActualizadosCount,
        0,
        'Si /directorio_operativo ya refleja el alias aprobado, la sincronización idempotente no escribe duplicados'
      );

      // 4. Compañero Rol 2 recupera el directorio y renderiza <CuadranteMensualView />
      const dirRol2 = await apiCall('GET', '/api/personas/directorio-operativo', tokens.rol2);
      assert.equal(dirRol2.status, 200);
      const personasRol2: Persona[] = dirRol2.json.personas;
      assert.ok(
        personasRol2.some((p) => p.id === 'pers-ug-legacy-sinalias' && p.alias === 'Orion'),
        'Rol 2 debe recibir el alias recién aprobado Orion en /directorio_operativo'
      );

      const ctxRol2 = buildMockAuthContext({
        cuenta: fixtures.cuentas['uid-ug-rol2-a'],
        persona: personasRol2.find((p) => p.id === 'pers-ug-rol2-a')!,
        personas: personasRol2,
        currentAlias: 'Arquero',
      });
      const htmlRol2 = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          { value: ctxRol2 },
          React.createElement(CuadranteMensualView, {
            cuadrante: fixtures.cuadranteUG,
            servicios: fixtures.serviciosUG,
            personas: personasRol2,
            currentPersonaId: 'pers-ug-rol2-a',
            isAdmin: false,
          })
        )
      );
      assert.ok(htmlRol2.includes('Orion'), 'HTML renderizado para Rol 2 debe mostrar el alias aprobado Orion');
      assert.ok(!htmlRol2.includes('NOMBRE REAL OCULTO'), 'Jamás debe mostrar el nombre histórico tras aprobar');

      // 5. Ahora que Orion SÍ está aprobado, MANTENER es coherente y responde HTTP 201
      const mantenerAhora = await apiCall('POST', '/api/perfil/alias/decision', tokens.legacy, {
        decision: 'MANTENER',
        origen: 'PERFIL_USUARIO',
      });
      assert.equal(mantenerAhora.status, 201, 'MANTENER debe funcionar una vez existe alias aprobado');
      assert.equal(mantenerAhora.json.aliasActual, 'Orion');
    });

    // -------------------------------------------------------------------------
    // VC-06: Exclusividad ADMIN e idempotencia estricta de /directorio_operativo
    // -------------------------------------------------------------------------
    await test('VC-06: Sincronización /directorio_operativo exclusiva ADMIN (403 a Rol 1/Rol 2/U.S.) e idempotente (0 escrituras en re-ejecuciones, 0 duplicados)', async () => {
      // Usuarios ordinarios bloqueados con 403
      for (const [label, tok] of [
        ['Rol 1', tokens.rol1],
        ['Rol 2', tokens.rol2],
        ['U.S.', tokens.us1],
      ] as const) {
        const res = await apiCall('POST', '/api/admin/indices/sincronizar', tok);
        assert.equal(res.status, 403, `${label} debe recibir HTTP 403 al intentar sincronizar /directorio_operativo`);
      }

      const writesBefore = fsState.writesCountByCollection.get('directorio_operativo') || 0;

      // 2ª ejecución consecutiva sin cambios -> 0 escrituras reales en Firestore
      const sync2 = await apiCall('POST', '/api/admin/indices/sincronizar', tokens.admin);
      assert.equal(sync2.status, 200);
      assert.equal(sync2.json.directorioCount, 9);
      assert.equal(sync2.json.directorioActualizadosCount, 0, '2ª sincronización sin cambios debe actualizar 0 documentos');

      // 3ª ejecución consecutiva sin cambios -> 0 escrituras reales en Firestore
      const sync3 = await apiCall('POST', '/api/admin/indices/sincronizar', tokens.admin);
      assert.equal(sync3.status, 200);
      assert.equal(sync3.json.directorioActualizadosCount, 0, '3ª sincronización sin cambios debe actualizar 0 documentos');

      const writesAfter = fsState.writesCountByCollection.get('directorio_operativo') || 0;
      assert.equal(writesAfter, writesBefore, 'Las re-ejecuciones idempotentes no deben emitir escrituras en Firestore');

      // Verificar exactamente 9 documentos en /directorio_operativo (0 duplicados)
      const dirDocs = getCollectionSnapshot(fsState, 'directorio_operativo');
      assert.equal(Object.keys(dirDocs).length, 9, 'Debe haber exactamente 9 documentos en /directorio_operativo sin duplicados');
      // Verificar que /personas/pers-ug-rol1-b NO fue mutado por el fallback read-only de cuentas.alias
      assert.equal(
        fsState.docs.get('personas/pers-ug-rol1-b')?.alias,
        undefined,
        'La sincronización no debe mutar /personas cuando proyecta cuentas.alias en /directorio_operativo'
      );
      assert.equal(
        dirDocs['pers-ug-rol1-b']?.alias,
        'Fenix',
        '/directorio_operativo sí proyecta el alias aprobado Fenix desde cuentas.alias'
      );
    });

    // -------------------------------------------------------------------------
    // VC-07: Resiliencia pre-sincronización (nunca 1 sola fila en cuadrante mensual)
    // -------------------------------------------------------------------------
    await test('VC-07: Resiliencia cuando el cliente solo recibe su propia ficha — jamás colapsa a 1 fila en U.G. (Rol 1 y Rol 2) ni en U.S.', async () => {
      // Simular estado pre-sync: solo 1 ficha en `personas` para Rol 1, Rol 2 y U.S.
      const onlyRol1: Persona[] = [
        {
          id: 'pers-ug-rol1-a',
          nombre: '',
          alias: 'Santiago',
          empleo: 'ROL 1',
          grupo: 'U.G.',
          tipoServicio: 'GUARDIA',
          telefono: '',
          activo: true,
          fechaCreacion: '',
          fechaActualizacion: '',
        },
      ];
      const rosterUGPreSync = buildUnitRosterForMonthlyCuadranteUG(onlyRol1, fixtures.serviciosUG);
      assert.equal(
        rosterUGPreSync.length,
        5,
        'Aunque /directorio_operativo solo devuelva 1 ficha, el cuadrante mensual U.G. debe listar los 5 intervinientes del mes'
      );

      const htmlRol1PreSync = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          {
            value: buildMockAuthContext({
              cuenta: fixtures.cuentas['uid-ug-rol1-a'],
              persona: onlyRol1[0],
              personas: onlyRol1,
              currentAlias: 'Santiago',
            }),
          },
          React.createElement(CuadranteMensualView, {
            cuadrante: fixtures.cuadranteUG,
            servicios: fixtures.serviciosUG,
            personas: onlyRol1,
            currentPersonaId: 'pers-ug-rol1-a',
            isAdmin: false,
          })
        )
      );
      assert.ok(htmlRol1PreSync.includes('Santiago'), 'El usuario actual muestra su alias aprobado');
      assert.ok(htmlRol1PreSync.includes('Usuario U.G.'), 'Los compañeros aún no sincronizados aparecen con etiqueta neutra segura');
      assert.ok(!htmlRol1PreSync.includes('pers-ug-rol2-a'), 'Jamás debe mostrar IDs internos en pantalla');
      assert.ok(!htmlRol1PreSync.includes('USUARIO U.G. — ROL 1'), 'Jamás debe duplicar el rol');

      // Mismo escenario pre-sync en U.S.
      const onlyUS1: Persona[] = [
        {
          id: 'pers-us-1',
          nombre: '',
          alias: 'HalconUS',
          empleo: 'ROL 2',
          grupo: 'US_SEGURIDAD',
          tipoServicio: 'US',
          telefono: '',
          activo: true,
          fechaCreacion: '',
          fechaActualizacion: '',
        },
      ];
      const rosterUSPreSync = buildUnitRosterForMonthlyCuadranteUS(onlyUS1, fixtures.serviciosUS);
      assert.equal(rosterUSPreSync.length, 4, 'En U.S. pre-sync también debe listar los 4 intervinientes del mes (nunca 1 fila)');

      const htmlUSPreSync = renderToStaticMarkup(
        React.createElement(
          AuthContext.Provider,
          {
            value: buildMockAuthContext({
              cuenta: fixtures.cuentas['uid-us-1'],
              persona: onlyUS1[0],
              personas: onlyUS1,
              currentAlias: 'HalconUS',
            }),
          },
          React.createElement(CuadranteUSMensualView, {
            cuadrante: fixtures.cuadranteUS,
            serviciosUS: fixtures.serviciosUS,
            personasUS: onlyUS1,
            currentPersonaId: 'pers-us-1',
            isAdmin: false,
          })
        )
      );
      assert.ok(htmlUSPreSync.includes('HalconUS'), 'U.S. pre-sync muestra alias propio');
      assert.ok(htmlUSPreSync.includes('Usuario U.S.'), 'Compañeros U.S. pre-sync aparecen como Usuario U.S.');
      assert.ok(!htmlUSPreSync.includes('pers-us-2'), 'U.S. jamás muestra IDs internos');
    });

    // -------------------------------------------------------------------------
    // VC-07B: Directorio U.G. completo + servicios parciales no expulsa compañeros
    // -------------------------------------------------------------------------
    await test('VC-07B: U.G. conserva compañeros del directorio aunque los servicios cargados sean parciales', async () => {
      const directorioCompleto = [
        fixtures.personas['pers-ug-rol1-a'],
        fixtures.personas['pers-ug-rol1-b'],
        fixtures.personas['pers-ug-rol2-a'],
        fixtures.personas['pers-ug-rol2-b'],
        fixtures.personas['pers-ug-legacy-sinalias'],
      ].map((p: any) => ({ ...p, alias: p.id === 'pers-ug-rol1-b' ? 'Fenix' : p.alias }));
      // Sólo servicios donde interviene pers-ug-rol1-a: la carga parcial no
      // puede borrar a pers-ug-rol1-b del roster ni del selector de permuta.
      const serviciosParciales = fixtures.serviciosUG.filter((s: any) =>
        s.titulares?.rol1?.some((t: any) => t.personaIdReal === 'pers-ug-rol1-a')
      );
      const roster = buildUnitRosterForMonthlyCuadranteUG(directorioCompleto, serviciosParciales);
      const ids = new Set(roster.map((p) => p.id));
      assert.ok(ids.has('pers-ug-rol1-b'), 'El compañero ausente de los servicios parciales sigue en el roster');
      assert.equal(
        getCuadranteDisplayAlias(roster.find((p) => p.id === 'pers-ug-rol1-b'), 'GUARDIA'),
        'Fenix',
        'Conserva su alias aprobado; no se degrada a Usuario U.G.'
      );
      assert.ok(ids.has('pers-ug-rol2-b'), 'El resto de la plantilla U.G. activa tampoco desaparece');
    });

    // -------------------------------------------------------------------------
    // VC-08: Aislamiento estricto U.G. <-> U.S. ante arrays mezclados
    // -------------------------------------------------------------------------
    await test('VC-08: Aislamiento estricto U.G. vs U.S. — nunca mezcla unidades en API, rosters mensuales ni vistas diarias', async () => {
      const mixedPersonas: Persona[] = Object.values(fixtures.personas).map((p: any) => ({
        ...p,
        alias: p.id === 'pers-ug-rol1-b' ? 'Fenix' : p.id === 'pers-ug-legacy-sinalias' ? 'Orion' : p.alias,
      }));

      const rosterUG = buildUnitRosterForMonthlyCuadranteUG(mixedPersonas, fixtures.serviciosUG);
      assert.equal(rosterUG.length, 5, 'Roster U.G. debe contener solo las 5 personas de U.G.');
      assert.ok(rosterUG.every((p) => p.tipoServicio !== 'US'), 'Ningún registro U.S. puede entrar en el roster U.G.');

      const rosterUS = buildUnitRosterForMonthlyCuadranteUS(mixedPersonas, fixtures.serviciosUS);
      assert.equal(rosterUS.length, 4, 'Roster U.S. debe contener solo las 4 personas de U.S.');
      assert.ok(rosterUS.every((p) => p.tipoServicio === 'US'), 'Ningún registro U.G. puede entrar en el roster U.S.');

      // Endpoints exclusivos U.S. siguen rechazando a Rol 1 y Rol 2 con HTTP 403
      const crossRespRol1 = await apiCall('GET', '/api/ausencias-us/resumen-operativo', tokens.rol1);
      assert.equal(crossRespRol1.status, 403, 'Rol 1 U.G. debe ser rechazado en rutas U.S.');
      const crossRespRol2 = await apiCall('GET', '/api/ausencias-us/resumen-operativo', tokens.rol2);
      assert.equal(crossRespRol2.status, 403, 'Rol 2 U.G. debe ser rechazado en rutas U.S.');
    });

    // -------------------------------------------------------------------------
    // VC-09: Vista diaria (Cabecera + Tarjetas "Mis Servicios" y Compañeros del Día)
    // -------------------------------------------------------------------------
    await test('VC-09: Vista diaria (Portal del Usuario) — cabecera sin duplicación de rol y compañeros asignados ese día con sus alias aprobados para Rol 1, Rol 2 y U.S.', async () => {
      const dirRol1 = (await apiCall('GET', '/api/personas/directorio-operativo', tokens.rol1)).json.personas as Persona[];
      const dirRol2 = (await apiCall('GET', '/api/personas/directorio-operativo', tokens.rol2)).json.personas as Persona[];
      const dirUS = (await apiCall('GET', '/api/personas/directorio-operativo', tokens.us1)).json.personas as Persona[];

      // Cabecera sin duplicación de rol
      assert.equal(getCuadranteDisplayAlias(dirRol1.find((p) => p.id === 'pers-ug-rol1-a'), 'GUARDIA'), 'Santiago');
      assert.equal(getCuadranteDisplayAlias(dirRol2.find((p) => p.id === 'pers-ug-rol2-a'), 'GUARDIA'), 'Arquero');
      assert.equal(getCuadranteDisplayAlias(dirUS.find((p) => p.id === 'pers-us-1'), 'US'), 'HalconUS');
      assert.equal(getCuadranteDisplayAlias({ nombre: 'SOLO NOMBRE REAL' }, 'GUARDIA'), maskDisplayName('SOLO NOMBRE REAL'));
      assert.equal(getCuadranteDisplayAlias({ nombre: 'SOLO NOMBRE REAL US' }, 'US'), maskDisplayName('SOLO NOMBRE REAL US'));

      // Vista diaria para Rol 1 en 2026-11-10
      const slotsRol1 = extractDailyAssignedPersonnelUG(fixtures.serviciosUG[0], dirRol1, 'pers-ug-rol1-a');
      assert.equal(slotsRol1.length, 4, 'Jornada U.G. tiene 4 puestos titulares (2 Rol 1 + 2 Rol 2)');
      assert.deepEqual(
        slotsRol1.map((s) => ({ slot: s.slotLabel, alias: s.aliasVisible, tu: s.esUsuarioActual })),
        [
          { slot: 'ROL 1 (1)', alias: 'Santiago', tu: true },
          { slot: 'ROL 1 (2)', alias: 'Fenix', tu: false },
          { slot: 'ROL 2 (1)', alias: 'Arquero', tu: false },
          { slot: 'ROL 2 (2)', alias: 'Lince', tu: false },
        ]
      );

      // Vista diaria para Rol 2 en 2026-11-10
      const slotsRol2 = extractDailyAssignedPersonnelUG(fixtures.serviciosUG[0], dirRol2, 'pers-ug-rol2-a');
      assert.equal(slotsRol2.find((s) => s.esUsuarioActual)?.aliasVisible, 'Arquero');
      assert.ok(slotsRol2.some((s) => s.aliasVisible === 'Santiago' && !s.esUsuarioActual));
      assert.ok(slotsRol2.some((s) => s.aliasVisible === 'Fenix' && !s.esUsuarioActual));
      assert.ok(slotsRol2.some((s) => s.aliasVisible === 'Lince' && !s.esUsuarioActual));

      // Vista diaria para U.S. en 2026-11-10 (Diurno + Nocturno)
      const slotsUS = extractDailyAssignedPersonnelUS(fixtures.serviciosUS[0], dirUS, 'pers-us-1');
      assert.deepEqual(
        slotsUS.map((s) => ({ slot: s.slotLabel, alias: s.aliasVisible, tu: s.esUsuarioActual })),
        [
          { slot: 'DIURNO (1)', alias: 'HalconUS', tu: true },
          { slot: 'DIURNO (2)', alias: 'BrisaUS', tu: false },
          { slot: 'NOCTURNO (1)', alias: 'CimaUS', tu: false },
          { slot: 'NOCTURNO (2)', alias: 'VientoUS', tu: false },
        ]
      );

      // Renderizado HTML real de tarjeta diaria en Portal (tal como UserPortalPage.tsx)
      const renderDailyCardHtml = (slots: typeof slotsRol1) =>
        renderToStaticMarkup(
          React.createElement(
            'div',
            null,
            slots.map((sl) =>
              React.createElement(
                'span',
                { key: sl.slotKey },
                `${sl.slotLabel}: ${sl.aliasVisible}${sl.esUsuarioActual ? ' (Tú)' : ''}`
              )
            )
          )
        );

      const htmlCardRol1 = renderDailyCardHtml(slotsRol1);
      assert.ok(htmlCardRol1.includes('ROL 1 (1): Santiago (Tú)'));
      assert.ok(htmlCardRol1.includes('ROL 1 (2): Fenix'));
      assert.ok(htmlCardRol1.includes('ROL 2 (1): Arquero'));
      assert.ok(htmlCardRol1.includes('ROL 2 (2): Lince'));
      assert.ok(!htmlCardRol1.includes('GARCIA LOPEZ'));
    });

    // -------------------------------------------------------------------------
    // VC-10: Integridad absoluta operativa + preservación ac15359, 5fb83a0 y archivos congelados
    // -------------------------------------------------------------------------
    await test('VC-10: Cero alteraciones en cuadrantes/servicios/patrullas/permutas/imaginarias; Excel de descargas muestra alias íntegros pero jamás nombres históricos reales; 5fb83a0 y archivos congelados v4 intactos', async () => {
      // 1. Verificar SHA-256 byte-a-byte de todas las colecciones operativas antes vs después
      const postSnapshots = {
        cuadrantes: sha256OfJson(getCollectionSnapshot(fsState, 'cuadrantes')),
        servicios: sha256OfJson(getCollectionSnapshot(fsState, 'servicios')),
        servicios_us: sha256OfJson(getCollectionSnapshot(fsState, 'servicios_us')),
        patrullas: sha256OfJson(getCollectionSnapshot(fsState, 'patrullas')),
        permutas: sha256OfJson(getCollectionSnapshot(fsState, 'permutas')),
        imaginarias_activadas: sha256OfJson(getCollectionSnapshot(fsState, 'imaginarias_activadas')),
      };
      assert.deepEqual(
        postSnapshots,
        preSnapshots,
        'Ningún cuadrante, servicio, patrulla, permuta ni imaginaria puede alterarse'
      );

      // 2. Excel de Rol 1 (2026-12): alias aprobado SIEMPRE íntegro; jamás nombre histórico real
      const dirRol1 = (await apiCall('GET', '/api/personas/directorio-operativo', tokens.rol1)).json.personas as Persona[];
      const wbRol1 = await generarWorkbookCuadranteExcel(
        fixtures.cuadranteUG,
        fixtures.serviciosUG,
        dirRol1,
        [],
        buildCuadranteExportPrivacyOptions({ isAdmin: false, viewerPersonaId: 'pers-ug-rol1-a' })
      );
      const sheetUG = wbRol1.getWorksheet('Noviembre') || wbRol1.getWorksheet(1)!;
      const ugTexts: string[] = [];
      sheetUG.eachRow((row) => row.eachCell((cell) => ugTexts.push(String(cell.value ?? ''))));
      const ugBlob = ugTexts.join(' | ');
      assert.ok(ugBlob.includes('Santiago'), 'En Excel de Rol 1, su propio alias sale completo');
      assert.ok(ugBlob.includes('Arquero'), 'En Excel de Rol 1, el alias aprobado de terceros (Arquero) sale completo (regla 2026-12)');
      assert.ok(!ugBlob.includes('GARCIA LOPEZ REAL'), 'En Excel de Rol 1 jamás aparece el nombre histórico real');

      const dirUS = (await apiCall('GET', '/api/personas/directorio-operativo', tokens.us1)).json.personas as Persona[];
      const wbUS = generarWorkbookCuadranteUS(
        fixtures.cuadranteUS,
        fixtures.serviciosUS,
        dirUS,
        '2026-11',
        buildCuadranteExportPrivacyOptions({ isAdmin: false, viewerPersonaId: 'pers-us-1' })
      );
      const sheetUS = wbUS.getWorksheet(1)!;
      const usTexts: string[] = [];
      sheetUS.eachRow((row) => row.eachCell((cell) => usTexts.push(String(cell.value ?? ''))));
      const usBlob = usTexts.join(' | ');
      assert.ok(usBlob.includes('HalconUS'), 'En Excel de U.S., su propio alias sale completo');
      assert.ok(usBlob.includes('BrisaUS'), 'En Excel de U.S., el alias aprobado de terceros (BrisaUS) sale completo (regla 2026-12)');
      assert.ok(!usBlob.includes('GARCIA LOPEZ REAL'), 'En Excel de U.S. jamás aparece el nombre histórico real');

      // 3. Verificar integridad SHA-256 exacta de los archivos congelados v4
      const rootDir = process.cwd();
      const rulesHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(rootDir, 'firestore.rules')))
        .digest('hex');
      const avisoHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(rootDir, 'src/constants/proteccionDatosAviso.ts')))
        .digest('hex');
      assert.equal(rulesHash, FROZEN_FIRESTORE_RULES_SHA256, 'firestore.rules v4 debe permanecer byte-a-byte intacto');
      assert.equal(avisoHash, FROZEN_PROTECCION_DATOS_SHA256, 'proteccionDatosAviso.ts v4 debe permanecer byte-a-byte intacto');

      // 4. Verificar preservación del Bloque 2 (5fb83a0 — BrowserNotificationDispatcher en AuthProvider)
      const contextSrc = fs.readFileSync(path.join(rootDir, 'src/firebase/context.tsx'), 'utf8');
      assert.ok(
        contextSrc.includes('new BrowserNotificationDispatcher('),
        'Bloque 2 (5fb83a0 — notificaciones por destinatario) debe permanecer intacto en src/firebase/context.tsx'
      );
    });
  } finally {
    (apiServer as any).closeAllConnections?.();
    (fsServer as any).closeAllConnections?.();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await new Promise<void>((resolve) => fsServer.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  console.log('\n================================================================================');
  console.log(` RESULTADO VISUALIZACIÓN CUADRANTES Y ALIAS: ${passed} PASS / ${failed} FAIL`);
  console.log('================================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
