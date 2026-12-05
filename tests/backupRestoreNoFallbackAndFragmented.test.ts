/**
 * SUITE DE PRUEBAS OBLIGATORIAS — ORDEN ARENA 69427
 * CORRECCIÓN FINAL DEL FLUJO DE RESTAURACIÓN DE RESPALDOS
 *
 * Verifica de extremo a extremo (cliente + API Express real + almacenamiento Admin SDK in-memory):
 *  1. Un respaldo histórico v1.0 (CHK-...) rechazado por el servidor (HTTP 422) NO provoca ninguna
 *     escritura desde el navegador ni crea respaldo de emergencia desde cliente.
 *  2. Un HTTP 422 provoca aborto inmediato con mensaje comprensible y sin fuga de datos internos.
 *  3. Un HTTP 503 (y también 401, 403, 404, 500) provoca aborto inmediato y NO activa fallback.
 *  4. Un error de red o timeout tampoco activa fallback.
 *  5. Un respaldo fragmentado con `datos: null` llega al endpoint POST /api/admin/respaldos/restaurar.
 *  6. Un respaldo fragmentado válido completa la restauración a través del servidor.
 *  7. Un respaldo fragmentado con checksum global incorrecto se rechaza (HTTP 422, 0 modificaciones).
 *  8. Un fragmento ausente, duplicado o alterado se rechaza (HTTP 422, 0 modificaciones).
 *  9. Ningún rechazo del servidor modifica datos operativos ni cachés locales.
 * 10. Los respaldos históricos v1.0 aparecen identificados inequívocamente como solo consulta y no
 *     se presentan como verificados criptográficamente; F3 intermedio permanece rechazado (422).
 * 11. Verificación estática de que no existe ninguna ruta alternativa de escritura/fallback en el
 *     navegador dentro de `restaurarRespaldo()`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

// Entorno de navegador sintético para ejecutar el código cliente real en Node
const mockStorage: Record<string, string> = {};
const mockDispatchedEvents: string[] = [];

(globalThis as any).localStorage = {
  getItem: (key: string) => (key in mockStorage ? mockStorage[key] : null),
  setItem: (key: string, val: string) => {
    mockStorage[key] = String(val);
  },
  removeItem: (key: string) => {
    delete mockStorage[key];
  },
  clear: () => {
    Object.keys(mockStorage).forEach((k) => delete mockStorage[k]);
  },
};

(globalThis as any).sessionStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
};

(globalThis as any).window = {
  localStorage: (globalThis as any).localStorage,
  sessionStorage: (globalThis as any).sessionStorage,
  dispatchEvent: (event: any) => {
    if (event?.type) mockDispatchedEvents.push(event.type);
    return true;
  },
};

(globalThis as any).CustomEvent = class CustomEvent {
  type: string;
  detail: any;
  constructor(type: string, params?: any) {
    this.type = type;
    this.detail = params?.detail;
  }
};

import { createServerApp } from '../server';
import {
  canonicalJsonStringify,
  computeBackupPayloadSha256,
  createInMemoryServerStore,
  sha256Utf8,
  splitUtf8StringByMaxBytes,
} from '../server/firebaseAdminStore';
import { hashPasswordScrypt } from '../server/securityConfig';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';
import {
  esRespaldoHistoricoV1NoRestaurable,
  MENSAJE_RESPALDO_HISTORICO_V1,
  tieneVerificacionSha256Contenido,
  validarIntegridadRespaldo,
} from '../src/services/backupDataFilter';
import {
  BackupRestoreServerError,
  restaurarRespaldo,
} from '../src/services/backupRestoreService';
import {
  restoreBackupViaAdminServer,
  setAuthSessionToken,
} from '../src/services/authClientService';
import type { RespaldoOperativo } from '../src/types/backupTypes';

const BACKUPS_STORAGE_KEY = 'app_cached_respaldos_v1';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ❌ [FAIL] ${name}`);
    console.error(`     ${err?.stack || err?.message || err}`);
  }
}

function snapshotStoreState(store: ReturnType<typeof createInMemoryServerStore>): string {
  const s = store.__inspectMemoryState!();
  return JSON.stringify({
    cuadrantes: Array.from(s.cuadrantes.entries()),
    servicios: Array.from(s.serviciosPorCuadrante.entries()).map(([k, v]) => [k, Array.from(v.entries())]),
    personas: Array.from(s.personas.entries()),
    ausenciasUS: Array.from(s.ausenciasUS.entries()),
    compensacionesImaginarias: Array.from(s.compensacionesImaginarias.entries()),
    compensacionesImaginariasLegacy: Array.from(s.compensacionesImaginariasLegacy.entries()),
    incidenciasAusencia: Array.from(s.incidenciasAusencia.entries()),
    solicitudesCambio: Array.from(s.solicitudesCambio.entries()),
    patrullas: Array.from(s.patrullas.entries()),
    backupsIds: Array.from(s.backups.keys()).sort(),
  });
}

function seedLocalBackupsCache(respaldos: RespaldoOperativo[]) {
  mockStorage[BACKUPS_STORAGE_KEY] = JSON.stringify(respaldos);
}

function snapshotLocalStorage(): string {
  return JSON.stringify(
    Object.keys(mockStorage)
      .sort()
      .reduce<Record<string, string>>((acc, k) => {
        acc[k] = mockStorage[k];
        return acc;
      }, {})
  );
}

async function runSuite() {
  console.log('\n=========================================================================');
  console.log('🧪 SUITE ORDEN 69427: CERO FALLBACK NAVEGADOR, FRAGMENTADOS E HISTÓRICOS v1.0');
  console.log('=========================================================================\n');

  const { hash: passHash, salt: passSalt } = hashPasswordScrypt('AdminStrong!2026');

  // Estado operativo inicial en el servidor (testigo de integridad)
  const initialCuadranteUS = {
    id: 'cuad-us-actual-01',
    nombre: 'Cuadrante U.S. Operativo Actual',
    tipoServicio: 'US',
    grupo: 'US_SEGURIDAD',
    estado: 'CONFIRMADO',
  };
  const initialCuadranteUG = {
    id: 'cuad-ug-intacto-01',
    nombre: 'Cuadrante U.G. Inviolable',
    tipoServicio: 'GUARDIA',
    grupo: 'U.G.',
    estado: 'CONFIRMADO',
  };
  const initialPersonaUS = {
    id: 'per-us-actual-01',
    nombre: 'TITULAR ACTUAL US',
    empleo: 'ROL 1' as const,
    grupo: 'US_SEGURIDAD' as const,
    tipoServicio: 'US' as const,
    telefono: '600000001',
    activo: true,
    fechaCreacion: '2026-01-01T00:00:00.000Z',
    fechaActualizacion: '2026-01-01T00:00:00.000Z',
  };

  // Datos objetivo que deberá restaurar únicamente el respaldo fragmentado VÁLIDO
  const validFragmentedDatos = {
    tipoServicio: 'US' as const,
    cuadrantes: [
      {
        id: 'cuad-us-restaurado-frag',
        nombre: 'Cuadrante U.S. Restaurado Desde Fragmentado',
        tipoServicio: 'US',
        grupo: 'US_SEGURIDAD',
        estado: 'CONFIRMADO',
      },
    ],
    serviciosPorCuadrante: {
      'cuad-us-restaurado-frag': [
        {
          id: 'SRV-US-FRAG-01',
          cuadranteId: 'cuad-us-restaurado-frag',
          fecha: '2026-10-15',
          nota: 'A'.repeat(2000),
        },
        {
          id: 'SRV-US-FRAG-02',
          cuadranteId: 'cuad-us-restaurado-frag',
          fecha: '2026-10-16',
          nota: 'B'.repeat(2000),
        },
      ],
    },
    personas: [
      {
        id: 'per-us-restaurada-frag',
        nombre: 'PERSONA RESTAURADA FRAG',
        empleo: 'ROL 1',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        activo: true,
      },
    ],
    ausenciasIncidencias: [],
    compensacionesImaginarias: [],
    compensacionesImaginariasLegacy: [],
    solicitudesCambio: [],
  };

  const validFragJson = canonicalJsonStringify(validFragmentedDatos);
  const validFragGlobalSha = sha256Utf8(validFragJson);
  const validFragChunks = splitUtf8StringByMaxBytes(validFragJson, 1200);
  assert.ok(validFragChunks.length >= 3, 'El payload de prueba debe dividirse en al menos 3 fragmentos');

  const legacyV1Datos = {
    tipoServicio: 'US' as const,
    cuadrantes: [
      {
        id: 'cuad-us-v1-legacy',
        nombre: 'Cuadrante Histórico v1.0',
        tipoServicio: 'US',
        grupo: 'US_SEGURIDAD',
      },
    ],
    serviciosPorCuadrante: {
      'cuad-us-v1-legacy': [{ id: 'srv-v1-1', cuadranteId: 'cuad-us-v1-legacy', fecha: '2026-08-01' }],
    },
    personas: [
      {
        id: 'per-us-v1',
        nombre: 'HISTORICO V1',
        empleo: 'ROL 1',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        activo: true,
      },
    ],
    ausenciasIncidencias: [],
    solicitudesCambio: [],
  };

  const store = createInMemoryServerStore({
    accounts: [
      {
        id: 'admin-1',
        uid: 'admin-1',
        personaId: 'pers-admin-1',
        username: 'admin69427',
        email: 'admin69427@example.invalid',
        nombre: 'Administrador 69427',
        rol: 'ADMIN',
        activo: true,
        tipoServicio: 'US',
        passwordHash: passHash,
        passwordSalt: passSalt,
        hashAlgorithm: 'scrypt-v1',
        proteccionDatosAceptada: true,
        proteccionDatosVersionAceptada: PROTECCION_DATOS_AVISO_VERSION,
        proteccionDatosFechaAceptacion: '2026-11-27T12:00:00.000Z',
        fechaCreacion: '2026-01-01T00:00:00.000Z',
        ultimoAcceso: '2026-01-01T00:00:00.000Z',
      } as any,
    ],
    cuadrantes: [initialCuadranteUS, initialCuadranteUG],
    serviciosPorCuadrante: {
      'cuad-us-actual-01': [{ id: 'srv-us-actual-1', cuadranteId: 'cuad-us-actual-01', fecha: '2026-11-27' }],
      'cuad-ug-intacto-01': [{ id: 'srv-ug-intacto-1', cuadranteId: 'cuad-ug-intacto-01', fecha: '2026-11-27' }],
    },
    personas: [initialPersonaUS],
    backups: [
      // Respaldo histórico v1.0 (formato antiguo CHK-..., sin checksumSha256)
      {
        id: 'BKP-DIARIO-US-2026-08-01',
        fechaCreacion: '2026-08-01T08:00:00.000Z',
        fechaLegible: '01/08/2026 08:00',
        fechaDia: '2026-08-01',
        tipoServicio: 'US',
        tipo: 'AUTOMATICO',
        estado: 'CORRECTO',
        versionEsquema: 'v1.0',
        checksumIntegridad: 'CHK-1A2B3C4D-1C1P',
        datos: legacyV1Datos,
      },
      // Respaldo formato intermedio F3 (SHA256-... sin campo checksumSha256: sigue rechazado 422)
      {
        id: 'BKP-F3-INTERMEDIO-US',
        fechaCreacion: '2026-11-20T08:00:00.000Z',
        fechaLegible: '20/11/2026 08:00',
        fechaDia: '2026-11-20',
        tipoServicio: 'US',
        tipo: 'MANUAL',
        estado: 'CORRECTO',
        versionEsquema: 'v2.0-sha256',
        checksumIntegridad: `SHA256-${computeBackupPayloadSha256(legacyV1Datos)}`,
        datos: legacyV1Datos,
      },
    ],
  });

  // Sembrar respaldos fragmentados (válido + 4 casos inválidos) en el store in-memory
  const memState = store.__inspectMemoryState!();
  const seedFragmentedInStore = (
    backupId: string,
    opts: {
      manifestSha: string | null;
      totalFragmentos?: number;
      fragments: Array<{ docId: string; indice: number; contenido: string; chunkSha256?: string | null; totalFragmentos?: number }>;
    }
  ) => {
    const manifest: Record<string, any> = {
      id: backupId,
      fechaCreacion: '2026-11-28T09:00:00.000Z',
      tipoServicio: 'US',
      tipo: 'EMERGENCIA_PRE_RESTAURACION',
      estado: 'COMPLETADO_PRE_RESTAURACION',
      almacenamiento: 'FRAGMENTADO',
      totalFragmentos: opts.totalFragmentos ?? opts.fragments.length,
      datos: null,
      conteoPorColeccion: { cuadrantes: 1, servicios: 2, personas: 1 },
    };
    if (opts.manifestSha !== null) {
      manifest.checksumSha256 = opts.manifestSha;
    }
    memState.backups.set(backupId, manifest);

    const fragMap = new Map<string, any>();
    for (const f of opts.fragments) {
      const fDoc: Record<string, any> = {
        backupId,
        indice: f.indice,
        totalFragmentos: f.totalFragmentos ?? (opts.totalFragmentos ?? opts.fragments.length),
        contenido: f.contenido,
        bytes: Buffer.byteLength(f.contenido, 'utf8'),
      };
      if (f.chunkSha256 !== null) {
        fDoc.chunkSha256 = f.chunkSha256 ?? sha256Utf8(f.contenido);
      }
      fragMap.set(f.docId, fDoc);
    }
    memState.backupFragments.set(backupId, fragMap);
  };

  // (a) Fragmentado VÁLIDO
  seedFragmentedInStore('backup-emerg-us-frag-valid', {
    manifestSha: validFragGlobalSha,
    fragments: validFragChunks.map((contenido, indice) => ({
      docId: `chunk-${String(indice).padStart(4, '0')}`,
      indice,
      contenido,
    })),
  });

  // (b) Fragmentado con checksum global INCORRECTO
  const wrongGlobalSha = (validFragGlobalSha.startsWith('a') ? 'b' : 'a') + validFragGlobalSha.slice(1);
  seedFragmentedInStore('backup-emerg-us-frag-bad-global', {
    manifestSha: wrongGlobalSha,
    fragments: validFragChunks.map((contenido, indice) => ({
      docId: `chunk-${String(indice).padStart(4, '0')}`,
      indice,
      contenido,
    })),
  });

  // (c) Fragmentado con fragmento AUSENTE (falta índice 1)
  seedFragmentedInStore('backup-emerg-us-frag-missing', {
    manifestSha: validFragGlobalSha,
    totalFragmentos: validFragChunks.length,
    fragments: validFragChunks
      .map((contenido, indice) => ({
        docId: `chunk-${String(indice).padStart(4, '0')}`,
        indice,
        contenido,
      }))
      .filter((f) => f.indice !== 1),
  });

  // (d) Fragmentado con fragmento DUPLICADO (índice 0 duplicado ocupando posición 1)
  seedFragmentedInStore('backup-emerg-us-frag-duplicate', {
    manifestSha: validFragGlobalSha,
    totalFragmentos: validFragChunks.length,
    fragments: validFragChunks.map((contenido, indice) => ({
      docId: indice === 1 ? 'chunk-0001-dup' : `chunk-${String(indice).padStart(4, '0')}`,
      indice: indice === 1 ? 0 : indice,
      contenido: indice === 1 ? validFragChunks[0] : contenido,
    })),
  });

  // (e) Fragmentado con fragmento ALTERADO (contenido modificado sin coincidir con chunkSha256)
  seedFragmentedInStore('backup-emerg-us-frag-tampered', {
    manifestSha: validFragGlobalSha,
    fragments: validFragChunks.map((contenido, indice) => ({
      docId: `chunk-${String(indice).padStart(4, '0')}`,
      indice,
      contenido: indice === 1 ? `${contenido}_ALTERADO` : contenido,
      chunkSha256: sha256Utf8(contenido),
    })),
  });

  // Levantar servidor Express real sobre puerto efímero local
  const { app } = await createServerApp({ store, enableFrontendMiddleware: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  const realFetch = globalThis.fetch.bind(globalThis);
  const interceptedRequests: Array<{ url: string; method: string; body: any }> = [];

  const installRealServerFetchBridge = () => {
    (globalThis as any).fetch = async (input: any, init?: any) => {
      const rawUrl = typeof input === 'string' ? input : String(input?.url || input);
      const targetUrl = rawUrl.startsWith('/') ? `${baseUrl}${rawUrl}` : rawUrl;
      interceptedRequests.push({
        url: rawUrl,
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return realFetch(targetUrl, init);
    };
  };

  try {
    // Autenticar como ADMIN real contra /api/auth/login
    const loginRes = await realFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'admin69427', password: 'AdminStrong!2026' }),
    });
    const loginData: any = await loginRes.json();
    assert.equal(loginRes.status, 200, 'Login ADMIN de prueba debe responder 200');
    assert.equal(loginData.success, true, 'Login ADMIN de prueba debe ser exitoso');
    setAuthSessionToken(loginData.sessionToken);

    // Aceptar el Aviso de Privacidad v4 en el servidor para habilitar endpoints protegidos
    const acceptRes = await realFetch(`${baseUrl}/api/proteccion-datos/aceptar`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginData.sessionToken}`,
      },
      body: JSON.stringify({
        aceptado: true,
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
      }),
    });
    assert.ok(
      acceptRes.status === 200 || acceptRes.status === 201,
      `Aceptación del Aviso v4 para el ADMIN de prueba debe responder 200 o 201 (recibido ${acceptRes.status})`
    );

    const adminInfo = { uid: 'admin-1', nombre: 'Administrador 69427', rol: 'ADMIN' };

    // Sembrar caché local de navegador con v1.0 + fragmentados (`datos: null`) + F3
    const localV1Backup: RespaldoOperativo = {
      id: 'BKP-DIARIO-US-2026-08-01',
      fechaCreacion: '2026-08-01T08:00:00.000Z',
      fechaLegible: '01/08/2026 08:00',
      fechaDia: '2026-08-01',
      tipoServicio: 'US',
      tipo: 'AUTOMATICO',
      estado: 'CORRECTO',
      versionEsquema: 'v1.0',
      checksumIntegridad: 'CHK-1A2B3C4D-1C1P',
      estadisticas: {
        totalCuadrantes: 1,
        totalServicios: 1,
        totalPersonas: 1,
        totalAusenciasIncidencias: 0,
        totalSolicitudesCambio: 0,
        totalRegistros: 3,
      },
      datos: legacyV1Datos as any,
      creadoPorUid: 'sistema',
      creadoPorNombre: 'Sistema',
      origen: 'SISTEMA_AUTOMATICO',
    };

    const makeLocalFragmentedEntry = (id: string, checksumSha256: string): RespaldoOperativo => ({
      id,
      fechaCreacion: '2026-11-28T09:00:00.000Z',
      fechaLegible: '28/11/2026 09:00',
      fechaDia: '2026-11-28',
      tipoServicio: 'US',
      tipo: 'EMERGENCIA_PRE_RESTAURACION',
      estado: 'COMPLETADO_PRE_RESTAURACION',
      versionEsquema: 'v2.0-sha256',
      checksumIntegridad: `SHA256-${checksumSha256}`,
      checksumSha256,
      almacenamiento: 'FRAGMENTADO',
      totalFragmentos: validFragChunks.length,
      estadisticas: {
        totalCuadrantes: 1,
        totalServicios: 2,
        totalPersonas: 1,
        totalAusenciasIncidencias: 0,
        totalSolicitudesCambio: 0,
        totalRegistros: 4,
      },
      datos: null,
      creadoPorUid: 'admin-1',
      creadoPorNombre: 'Administrador 69427',
      origen: 'SERVIDOR_BACKGROUND',
    });

    seedLocalBackupsCache([
      localV1Backup,
      makeLocalFragmentedEntry('backup-emerg-us-frag-valid', validFragGlobalSha),
      makeLocalFragmentedEntry('backup-emerg-us-frag-bad-global', wrongGlobalSha),
      makeLocalFragmentedEntry('backup-emerg-us-frag-missing', validFragGlobalSha),
      makeLocalFragmentedEntry('backup-emerg-us-frag-duplicate', validFragGlobalSha),
      makeLocalFragmentedEntry('backup-emerg-us-frag-tampered', validFragGlobalSha),
    ]);
    mockStorage['cuadrantes_maestros_cache_v9'] = JSON.stringify([initialCuadranteUS, initialCuadranteUG]);

    // ------------------------------------------------------------------
    // PRUEBA 1 y 2: Respaldo histórico v1.0 rechazado con HTTP 422 -> aborto inmediato, 0 escrituras cliente, 0 datos modificados
    // ------------------------------------------------------------------
    await test('1 & 2. Respaldo v1.0 rechazado por el servidor (HTTP 422) aborta inmediatamente con mensaje comprensible y 0 escrituras cliente', async () => {
      installRealServerFetchBridge();
      const beforeStore = snapshotStoreState(store);
      const beforeLocal = snapshotLocalStorage();
      mockDispatchedEvents.length = 0;

      let caught: any = null;
      try {
        await restaurarRespaldo('BKP-DIARIO-US-2026-08-01', adminInfo);
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof BackupRestoreServerError, 'Debe lanzar BackupRestoreServerError');
      assert.equal(caught.httpStatus, 422, 'Debe propagar HTTP 422');
      assert.equal(caught.code, 'BACKUP_INTEGRITY_ERROR', 'Debe propagar code BACKUP_INTEGRITY_ERROR');
      assert.equal(caught.datosModificados, false, 'Debe indicar datosModificados=false');
      assert.ok(
        caught.message.includes('verificación obligatoria de integridad') &&
          !caught.message.includes('INLINE_CHECKSUM_MISSING'),
        'Mensaje comprensible sin filtrar códigos internos'
      );
      assert.equal(snapshotStoreState(store), beforeStore, 'Cero cambios en el estado operativo ni nuevos backups en servidor');
      assert.equal(snapshotLocalStorage(), beforeLocal, 'Cero cambios en caché local ni backup de emergencia cliente');
      assert.equal(mockDispatchedEvents.length, 0, 'No debe disparar eventos de restauración completada');
    });

    // ------------------------------------------------------------------
    // PRUEBA 2b: Formato intermedio F3 (SHA256-... sin checksumSha256) permanece rechazado HTTP 422
    // ------------------------------------------------------------------
    await test('2b. Formato intermedio F3 (SHA256-... sin checksumSha256) permanece rechazado con HTTP 422 y 0 modificaciones', async () => {
      installRealServerFetchBridge();
      const beforeStore = snapshotStoreState(store);
      let caught: any = null;
      try {
        await restaurarRespaldo('BKP-F3-INTERMEDIO-US', adminInfo);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof BackupRestoreServerError);
      assert.equal(caught.httpStatus, 422);
      assert.equal(caught.code, 'BACKUP_INTEGRITY_ERROR');
      assert.equal(snapshotStoreState(store), beforeStore);
    });

    // ------------------------------------------------------------------
    // PRUEBA 3: HTTP 503, 401, 403, 404 y 500 abortan inmediatamente sin activar fallback y sin filtrar detalles internos
    // ------------------------------------------------------------------
    await test('3. HTTP 503, 401, 403, 404 y 500 abortan inmediatamente sin fallback ni fuga de detalles internos', async () => {
      const beforeStore = snapshotStoreState(store);
      const beforeLocal = snapshotLocalStorage();

      const errorCases = [
        {
          status: 503,
          body: {
            success: false,
            code: 'EMERGENCY_BACKUP_FAILED',
            datosModificados: false,
            error: 'Restauración detenida antes de modificar datos: no se pudo almacenar o verificar el respaldo previo de emergencia.',
          },
          expectedCode: 'EMERGENCY_BACKUP_FAILED',
        },
        {
          status: 503,
          body: {
            success: false,
            code: 'SERVER_CONFIG_INCOMPLETE',
            error: 'Falta FIREBASE_SERVICE_ACCOUNT_JSON en /home/user/secret',
          },
          expectedCode: 'SERVER_CONFIG_INCOMPLETE',
        },
        {
          status: 401,
          body: { success: false, error: 'Token inválido' },
          expectedCode: 'HTTP_401',
        },
        {
          status: 403,
          body: { success: false, error: 'Solo ADMIN' },
          expectedCode: 'HTTP_403',
        },
        {
          status: 404,
          body: { success: false, error: 'Respaldo no encontrado' },
          expectedCode: 'HTTP_404',
        },
        {
          status: 500,
          body: {
            success: false,
            error: 'TypeError: Cannot read /var/task/server.js at Object.<anonymous> (server.ts:99)',
          },
          expectedCode: 'HTTP_500',
        },
      ];

      for (const c of errorCases) {
        (globalThis as any).fetch = async () => ({
          ok: false,
          status: c.status,
          json: async () => c.body,
        });

        let caught: any = null;
        try {
          await restaurarRespaldo('BKP-DIARIO-US-2026-08-01', adminInfo);
        } catch (err) {
          caught = err;
        }

        assert.ok(caught instanceof BackupRestoreServerError, `HTTP ${c.status} debe lanzar BackupRestoreServerError`);
        assert.equal(caught.httpStatus, c.status, `Debe propagar httpStatus=${c.status}`);
        assert.equal(caught.code, c.expectedCode, `Debe propagar code=${c.expectedCode}`);
        assert.equal(caught.networkError, false);
        assert.ok(!/\/home\/|\/var\/|FIREBASE_SERVICE_ACCOUNT|TypeError:/i.test(caught.message), `HTTP ${c.status} no debe filtrar detalles internos`);
        assert.equal(snapshotStoreState(store), beforeStore, `HTTP ${c.status} no debe modificar datos operativos`);
        assert.equal(snapshotLocalStorage(), beforeLocal, `HTTP ${c.status} no debe crear backup cliente ni alterar caché`);
      }
    });

    // ------------------------------------------------------------------
    // PRUEBA 4: Error de red o timeout aborta inmediatamente sin activar fallback
    // ------------------------------------------------------------------
    await test('4. Error de red y timeout no activan fallback; el resultado remoto es incierto', async () => {
      const beforeStore = snapshotStoreState(store);
      const beforeLocal = snapshotLocalStorage();

      // 4a. Error de red
      (globalThis as any).fetch = async () => {
        throw new TypeError('Failed to fetch');
      };
      let netErr: any = null;
      try {
        await restaurarRespaldo('BKP-DIARIO-US-2026-08-01', adminInfo);
      } catch (err) {
        netErr = err;
      }
      assert.ok(netErr instanceof BackupRestoreServerError);
      assert.equal(netErr.httpStatus, 0);
      assert.equal(netErr.code, 'NETWORK_ERROR');
      assert.equal(netErr.networkError, true);
      assert.equal(netErr.datosModificados, undefined);
      assert.match(netErr.message, /incierto/i);
      assert.equal(snapshotStoreState(store), beforeStore);
      assert.equal(snapshotLocalStorage(), beforeLocal);

      // 4b. Timeout (AbortError)
      (globalThis as any).fetch = async () => {
        const err: any = new Error('The operation was aborted due to timeout');
        err.name = 'AbortError';
        throw err;
      };
      let timeoutErr: any = null;
      try {
        await restaurarRespaldo('BKP-DIARIO-US-2026-08-01', adminInfo);
      } catch (err) {
        timeoutErr = err;
      }
      assert.ok(timeoutErr instanceof BackupRestoreServerError);
      assert.equal(timeoutErr.httpStatus, 0);
      assert.equal(timeoutErr.code, 'NETWORK_TIMEOUT');
      assert.equal(timeoutErr.networkError, true);
      assert.equal(timeoutErr.datosModificados, undefined);
      assert.match(timeoutErr.message, /incierto/i);
      assert.equal(snapshotStoreState(store), beforeStore);
      assert.equal(snapshotLocalStorage(), beforeLocal);
    });

    await test('4c. Una restauración parcial conserva y muestra el identificador del respaldo recuperable', async () => {
      (globalThis as any).fetch = async () => ({ ok: false, status: 500, json: async () => ({
        success: false, code: 'RESTORE_PARTIAL_FAILURE', backupEmergenciaId: 'backup-emerg-sintetico',
        error: 'La restauración sufrió un fallo parcial entre lotes.',
      }) });
      let parcial: any;
      try { await restaurarRespaldo('BKP-DIARIO-US-2026-08-01', adminInfo); } catch (err) { parcial = err; }
      assert.equal(parcial.code, 'RESTORE_PARTIAL_FAILURE');
      assert.equal(parcial.datosModificados, undefined);
      assert.match(parcial.message, /backup-emerg-sintetico/);
      (globalThis as any).fetch = async () => ({ ok: false, status: 503, json: async () => ({
        success: false, code: 'EMERGENCY_BACKUP_FAILED', datosModificados: false,
        datosPreviamenteParciales: true, backupEmergenciaId: 'backup-emerg-sintetico',
      }) });
      let recuperacion: any;
      try { await restaurarRespaldo('BKP-DIARIO-US-2026-08-01', adminInfo); } catch (err) { recuperacion = err; }
      assert.equal(recuperacion.datosModificados, undefined);
      assert.match(recuperacion.message, /parcialmente restaurados/i);
      assert.match(recuperacion.message, /backup-emerg-sintetico/);
    });

    // ------------------------------------------------------------------
    // PRUEBA 5: Respaldo fragmentado con datos: null NO se bloquea en cliente y llega al servidor
    // ------------------------------------------------------------------
    await test('5. Respaldo fragmentado con datos: null supera la validación previa y llega a POST /api/admin/respaldos/restaurar', async () => {
      const fragEntry = makeLocalFragmentedEntry('backup-emerg-us-frag-valid', validFragGlobalSha);
      assert.equal(fragEntry.datos, null, 'El documento raíz fragmentado tiene datos: null');
      const val = validarIntegridadRespaldo(fragEntry);
      assert.equal(val.valido, true, 'validarIntegridadRespaldo NO debe rechazar respaldos fragmentados por datos: null');
      assert.equal(val.errores.length, 0);

      // Interceptar para comprobar que la petición llega realmente al endpoint del servidor con el backupId
      let reachedEndpoint = false;
      let sentBackupId = '';
      (globalThis as any).fetch = async (url: string, init: any) => {
        reachedEndpoint = url === '/api/admin/respaldos/restaurar' && init?.method === 'POST';
        sentBackupId = JSON.parse(String(init?.body || '{}')).backupId;
        return {
          ok: false,
          status: 503,
          json: async () => ({ success: false, code: 'PROBE_ONLY', datosModificados: false }),
        };
      };

      await assert.rejects(
        () => restaurarRespaldo('backup-emerg-us-frag-valid', adminInfo),
        (err: any) => err instanceof BackupRestoreServerError && err.code === 'PROBE_ONLY'
      );
      assert.equal(reachedEndpoint, true, 'La petición debe llegar a POST /api/admin/respaldos/restaurar');
      assert.equal(sentBackupId, 'backup-emerg-us-frag-valid');
    });

    // ------------------------------------------------------------------
    // PRUEBA 7: Respaldo fragmentado con checksum global incorrecto se rechaza (HTTP 422, 0 datos modificados)
    // ------------------------------------------------------------------
    await test('7. Respaldo fragmentado con checksum global incorrecto es rechazado por el servidor (HTTP 422, 0 modificaciones)', async () => {
      installRealServerFetchBridge();
      const beforeStore = snapshotStoreState(store);
      const beforeLocal = snapshotLocalStorage();

      let caught: any = null;
      try {
        await restaurarRespaldo('backup-emerg-us-frag-bad-global', adminInfo);
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof BackupRestoreServerError);
      assert.equal(caught.httpStatus, 422);
      assert.equal(caught.code, 'BACKUP_INTEGRITY_ERROR');
      assert.equal(caught.datosModificados, false);
      assert.equal(snapshotStoreState(store), beforeStore, '0 datos operativos modificados');
      assert.equal(snapshotLocalStorage(), beforeLocal, '0 cambios en caché local');
    });

    // ------------------------------------------------------------------
    // PRUEBA 8: Fragmento ausente, duplicado o alterado se rechaza (HTTP 422, 0 datos modificados)
    // ------------------------------------------------------------------
    await test('8. Fragmento ausente, duplicado o alterado es rechazado por el servidor (HTTP 422, 0 modificaciones)', async () => {
      installRealServerFetchBridge();
      const beforeStore = snapshotStoreState(store);
      const beforeLocal = snapshotLocalStorage();

      const invalidFragIds = [
        'backup-emerg-us-frag-missing',
        'backup-emerg-us-frag-duplicate',
        'backup-emerg-us-frag-tampered',
      ];

      for (const bkpId of invalidFragIds) {
        let caught: any = null;
        try {
          await restaurarRespaldo(bkpId, adminInfo);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof BackupRestoreServerError, `${bkpId} debe lanzar BackupRestoreServerError`);
        assert.equal(caught.httpStatus, 422, `${bkpId} debe responder HTTP 422`);
        assert.equal(caught.code, 'BACKUP_INTEGRITY_ERROR', `${bkpId} debe responder BACKUP_INTEGRITY_ERROR`);
        assert.equal(caught.datosModificados, false, `${bkpId} debe confirmar datosModificados=false`);
        assert.equal(snapshotStoreState(store), beforeStore, `${bkpId} no debe modificar datos operativos`);
        assert.equal(snapshotLocalStorage(), beforeLocal, `${bkpId} no debe activar fallback ni alterar caché`);
      }
    });

    // ------------------------------------------------------------------
    // PRUEBA 6 & 9: Respaldo fragmentado VÁLIDO completa la restauración a través del servidor (preservando U.G.)
    // ------------------------------------------------------------------
    await test('6 & 9. Respaldo fragmentado válido (datos: null) completa la restauración íntegra vía servidor y preserva U.G.', async () => {
      installRealServerFetchBridge();
      interceptedRequests.length = 0;
      mockDispatchedEvents.length = 0;

      const res = await restaurarRespaldo('backup-emerg-us-frag-valid', adminInfo);

      assert.equal(res.success, true, 'La restauración fragmentada válida debe completarse con éxito');
      assert.equal(res.tipoServicio, 'US');
      assert.equal(res.cuadrantesRestaurados, 1);
      assert.equal(res.serviciosRestaurados, 2);
      assert.equal(res.personasRestauradas, 1);
      assert.ok(res.backupEmergenciaId.startsWith('backup-emerg-us-'), 'El servidor debe generar el respaldo de emergencia previo');
      assert.ok(
        interceptedRequests.some((r) => r.url === '/api/admin/respaldos/restaurar' && r.body?.backupId === 'backup-emerg-us-frag-valid'),
        'La restauración debe haber pasado por POST /api/admin/respaldos/restaurar'
      );
      assert.ok(mockDispatchedEvents.includes('respaldos_updated'), 'Debe notificar refresco de respaldos');
      assert.ok(mockDispatchedEvents.includes('cuadrantes_updated'), 'Debe notificar refresco de cuadrantes');

      // Verificar en el estado del servidor: U.S. restaurado, U.G. intacto, históricos v1.0 intactos
      const afterState = store.__inspectMemoryState!();
      assert.equal(afterState.cuadrantes.has('cuad-us-restaurado-frag'), true, 'Cuadrante U.S. del respaldo fragmentado restaurado');
      assert.equal(afterState.serviciosPorCuadrante.get('cuad-us-restaurado-frag')?.size, 2, '2 servicios U.S. restaurados');
      assert.equal(afterState.personas.has('per-us-restaurada-frag'), true, 'Persona U.S. restaurada');
      assert.equal(afterState.cuadrantes.has('cuad-ug-intacto-01'), true, 'Cuadrante U.G. permanece 100% intacto');
      // Verificar que el respaldo histórico v1.0 NO fue modificado ni recibió un checksumSha256 retroactivo
      const v1After = afterState.backups.get('BKP-DIARIO-US-2026-08-01');
      assert.ok(v1After, 'Respaldo histórico v1.0 conservado intacto');
      assert.equal(v1After.checksumSha256, undefined, 'Al respaldo histórico v1.0 no se le asigna checksumSha256 retroactivo');
      assert.equal(v1After.checksumIntegridad, 'CHK-1A2B3C4D-1C1P', 'Checksum original v1.0 intacto');
    });

    // ------------------------------------------------------------------
    // PRUEBA 10: Identificación visual y semántica inequívoca de respaldos históricos v1.0 como solo consulta
    // ------------------------------------------------------------------
    await test('10. Respaldos históricos v1.0 identificados como solo consulta (sin mostrarse como verificados criptográficamente)', () => {
      assert.equal(
        MENSAJE_RESPALDO_HISTORICO_V1,
        'Histórico v1.0 — solo consulta. No dispone de verificación SHA-256 del contenido y no es restaurable automáticamente.'
      );

      // v1.0 con CHK-... sin checksumSha256
      assert.equal(esRespaldoHistoricoV1NoRestaurable(localV1Backup), true, 'v1.0 con CHK-... es histórico no restaurable');
      assert.equal(tieneVerificacionSha256Contenido(localV1Backup), false, 'v1.0 no dispone de verificación SHA-256 de contenido');

      // v2.0-sha256 actual con checksumSha256 válido
      const v2Valid = {
        versionEsquema: 'v2.0-sha256',
        checksumIntegridad: `SHA256-${validFragGlobalSha}`,
        checksumSha256: validFragGlobalSha,
      };
      assert.equal(esRespaldoHistoricoV1NoRestaurable(v2Valid), false, 'v2.0 con checksumSha256 no es histórico v1.0');
      assert.equal(tieneVerificacionSha256Contenido(v2Valid), true, 'v2.0 con checksumSha256 sí está verificado');

      // Fragmentado válido con checksumSha256 y datos: null
      const fragValid = makeLocalFragmentedEntry('backup-emerg-us-frag-valid', validFragGlobalSha);
      assert.equal(esRespaldoHistoricoV1NoRestaurable(fragValid), false);
      assert.equal(tieneVerificacionSha256Contenido(fragValid), true);

      // F3 intermedio (SHA256-... sin checksumSha256): NO presentado como verificado SHA-256
      const f3Backup: { versionEsquema: string; checksumIntegridad: string; checksumSha256?: string } = {
        versionEsquema: 'v2.0-sha256',
        checksumIntegridad: `SHA256-${validFragGlobalSha}`,
      };
      assert.equal(tieneVerificacionSha256Contenido(f3Backup), false, 'F3 sin checksumSha256 no se presenta como verificado');

      // Verificación en el componente UI RespaldosModuleView.tsx
      const viewSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/backups/RespaldosModuleView.tsx'),
        'utf8'
      );
      assert.ok(
        viewSource.includes('esRespaldoHistoricoV1NoRestaurable(respaldo)'),
        'RespaldosModuleView evalúa esRespaldoHistoricoV1NoRestaurable por cada fila antes de restaurar'
      );
      assert.ok(
        viewSource.includes('MENSAJE_RESPALDO_HISTORICO_V1'),
        'RespaldosModuleView renderiza el texto exacto MENSAJE_RESPALDO_HISTORICO_V1'
      );
      assert.ok(
        viewSource.includes('Solo consulta'),
        'RespaldosModuleView sustituye el botón Restaurar por Solo consulta para respaldos v1.0'
      );
      assert.ok(
        viewSource.includes('tieneVerificacionSha256Contenido'),
        'RespaldosModuleView solo presenta como verificado SHA-256 los respaldos con checksumSha256'
      );
    });

    // ------------------------------------------------------------------
    // PRUEBA 11: Verificación estática de ausencia total de rutas alternativas de escritura cliente en restaurarRespaldo
    // ------------------------------------------------------------------
    await test('11. Verificación estática: no existe ninguna ruta alternativa de escritura cliente ni fallback en restaurarRespaldo()', () => {
      const rawServiceSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/backupRestoreService.ts'),
        'utf8'
      );
      // Eliminar comentarios para inspeccionar exclusivamente el código ejecutable e imports
      const serviceCodeOnly = rawServiceSource
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');

      assert.ok(
        !serviceCodeOnly.includes('crearBackupEmergenciaPreRestauracion'),
        'No debe existir crearBackupEmergenciaPreRestauracion en cliente'
      );
      assert.ok(
        !/\bwriteBatch\b/.test(serviceCodeOnly),
        'No debe importarse ni usarse writeBatch en backupRestoreService.ts'
      );
      assert.ok(
        !/\bupdateDoc\b/.test(serviceCodeOnly),
        'No debe importarse ni usarse updateDoc en backupRestoreService.ts'
      );

      // Extraer el cuerpo ejecutable de restaurarRespaldo hasta eliminarRespaldo
      const startIdx = serviceCodeOnly.indexOf('export const restaurarRespaldo = async');
      const endIdx = serviceCodeOnly.indexOf('export const eliminarRespaldo = async');
      assert.ok(startIdx > 0 && endIdx > startIdx, 'Debe localizarse la función restaurarRespaldo');
      const restaurarBody = serviceCodeOnly.slice(startIdx, endIdx);

      assert.ok(
        restaurarBody.includes('restoreBackupViaAdminServer('),
        'restaurarRespaldo debe invocar restoreBackupViaAdminServer'
      );
      assert.ok(
        restaurarBody.includes('throw new BackupRestoreServerError'),
        'restaurarRespaldo debe lanzar BackupRestoreServerError si el servidor rechaza'
      );
      assert.ok(
        !/\b(setDoc|updateDoc|deleteDoc|addDoc|writeBatch)\b/.test(restaurarBody),
        'restaurarRespaldo no debe contener ninguna operación de escritura Firestore en navegador'
      );
      assert.ok(
        !restaurarBody.includes('sincronizarCachesPostRestauracion'),
        'restaurarRespaldo no debe sobrescribir cachés con datos locales no validados'
      );

      // Confirmar también que restoreBackupViaAdminServer en authClientService devuelve httpStatus y code
      const authClientSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/authClientService.ts'),
        'utf8'
      );
      assert.ok(
        authClientSource.includes('httpStatus: res.status') &&
          authClientSource.includes('NETWORK_TIMEOUT') &&
          authClientSource.includes('NETWORK_ERROR'),
        'restoreBackupViaAdminServer debe propagar estado HTTP y clasificar errores de red/timeout'
      );
    });

    // Prueba directa sobre restoreBackupViaAdminServer para respuesta JSON malformada / no JSON (ej. 502/503 proxy HTML)
    await test('12. restoreBackupViaAdminServer maneja respuestas no JSON (502/503 HTML) sin lanzar excepción no controlada y sin fallback', async () => {
      (globalThis as any).fetch = async () => ({
        ok: false,
        status: 503,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      });
      const result = await restoreBackupViaAdminServer('BKP-ANY');
      assert.equal(result.success, false);
      assert.equal(result.httpStatus, 503);
      assert.equal(result.code, 'HTTP_503');
      assert.equal(result.networkError, false);
      assert.ok(result.error && !result.error.includes('SyntaxError'), 'Debe devolver mensaje seguro sin filtrar SyntaxError');
    });
  } finally {
    (globalThis as any).fetch = realFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\n=========================================================================');
  console.log(`📊 RESULTADO ORDEN 69427: ${passed} SUPERADAS / ${failed} FALLIDAS`);
  console.log('=========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Error fatal ejecutando la suite de Orden 69427:', err);
  process.exit(1);
});
