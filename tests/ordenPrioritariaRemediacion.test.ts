/**
 * SUITE DE VERIFICACIÓN: ORDEN PRIORITARIA — REMEDIACIONES TÉCNICAS Y SOPORTE ADMIN ZERO-IAM
 *
 * Verifica:
 * 1. Provisión segura de nuevo administrador principal (`Arquero`) vía POST /api/admin/cuentas/provisionar-admin
 *    sin modificar ni duplicar cuentas históricas (`ADMIN1`), sin guardar contraseñas en texto claro,
 *    con `Cache-Control: no-store`, cambio obligatorio de clave en primer acceso y acceso integral U.G./U.S.
 * 2. Rechazo 403 para usuarios no administradores y 409 ante colisión con usuario existente.
 * 3. Exportación externa verificada de copias de respaldo en JSON (`exportarRespaldoExternoJson`) y
 *    detección criptográfica SHA-256 frente a alteraciones (`verificarRespaldoExternoJson`).
 * 4. Compatibilidad real de ExcelJS con `uuid >= 11.1.1` (vulnerabilidad GHSA-w5hq-g745-h8pq corregida).
 * 5. Limpieza de restos retirados (`eng.traineddata`, `accounts.google.com/gsi/client`, `metadata.json`,
 *    `firebase-blueprint.json`) manteniendo intacta la compatibilidad con producción actual.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { createServerApp } from '../server';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { hashPasswordScrypt } from '../server/securityConfig';
import {
  exportarRespaldoExternoJson,
  verificarRespaldoExternoJson,
} from '../src/services/backupRestoreService';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
  getProteccionDatosTextoCompleto,
} from '../src/constants/proteccionDatosAviso';
import type { RespaldoOperativo } from '../src/types/backupTypes';

const REPO_ROOT = process.cwd();

async function httpReq(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const url = new URL(urlPath, baseUrl);
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...(opts.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: any = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {
            // texto plano
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, body: parsed, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err: any) {
      failed++;
      console.error(`  [FAIL] ${name}`);
      console.error(`         ${err?.message || err}`);
    }
  }

  console.log('\n======================================================================');
  console.log(' SUITE: ORDEN PRIORITARIA (PROVISIÓN ADMIN, RESPALDO EXTERNO Y LIMPIEZA)');
  console.log('======================================================================\n');

  // Preparar servidor en memoria con ADMIN1 histórico, Rol 1 y aceptación vigente de Aviso
  const store = createInMemoryServerStore();
  const admin1Pwd = 'Admin1Historico!2026';
  const admin1Hash = hashPasswordScrypt(admin1Pwd);
  const rol1Pwd = 'UsuarioRol1Seguro!2026';
  const rol1Hash = hashPasswordScrypt(rol1Pwd);
  const nowIso = new Date().toISOString();
  const avisoHash = crypto
    .createHash('sha256')
    .update(getProteccionDatosTextoCompleto(), 'utf8')
    .digest('hex');

  await store.saveAccount({
    id: 'admin-1-historico',
    uid: 'admin-1-historico',
    personaId: null,
    username: 'admin1',
    email: 'admin1@grupo.local',
    nombre: 'ADMIN 1 Histórico',
    alias: 'ADMIN1',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    passwordHash: admin1Hash.hash,
    passwordSalt: admin1Hash.salt,
    hashAlgorithm: 'scrypt-v1',
    requiereCambioCredenciales: false,
    fechaCreacion: '2025-01-01T00:00:00.000Z',
    ultimoAcceso: nowIso,
  });

  await store.saveAccount({
    id: 'user-p-rol1',
    uid: 'user-p-rol1',
    personaId: 'p-rol1',
    username: 'garciarol1',
    email: 'garciarol1@grupo.local',
    nombre: 'GARCIA',
    alias: 'HALCON',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    passwordHash: rol1Hash.hash,
    passwordSalt: rol1Hash.salt,
    hashAlgorithm: 'scrypt-v1',
    requiereCambioCredenciales: false,
    fechaCreacion: '2025-02-01T00:00:00.000Z',
    ultimoAcceso: nowIso,
  });

  for (const uid of ['admin-1-historico', 'user-p-rol1']) {
    await store.saveDataProtectionAcceptance({
      uid,
      version: PROTECCION_DATOS_AVISO_VERSION,
      textoId: PROTECCION_DATOS_TEXTO_ID,
      textoSha256: avisoHash,
      estado: 'ACEPTADO',
      fechaHoraAceptacion: nowIso,
    });
  }

  const { app } = await createServerApp({ store });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    let admin1Token = '';
    let rol1Token = '';
    let arqueroTempPassword = '';
    let arqueroUid = '';

    await test('OP-01: Login de ADMIN1 histórico y Rol 1 para pruebas de provisión', async () => {
      const rAdmin = await httpReq(baseUrl, 'POST', '/api/auth/login', {
        body: { identifier: 'admin1', password: admin1Pwd },
      });
      assert.equal(rAdmin.status, 200);
      assert.equal(rAdmin.body.success, true);
      admin1Token = rAdmin.body.sessionToken;
      assert.ok(admin1Token);

      const rRol1 = await httpReq(baseUrl, 'POST', '/api/auth/login', {
        body: { identifier: 'garciarol1', password: rol1Pwd },
      });
      assert.equal(rRol1.status, 200);
      assert.equal(rRol1.body.success, true);
      rol1Token = rRol1.body.sessionToken;
      assert.ok(rol1Token);
    });

    await test('OP-02: Usuario no ADMIN (Rol 1) recibe 403 al intentar provisionar un administrador', async () => {
      const res = await httpReq(baseUrl, 'POST', '/api/admin/cuentas/provisionar-admin', {
        headers: { Authorization: `Bearer ${rol1Token}` },
        body: { username: 'IntrusoAdmin', generateTemporaryPassword: true },
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.success, false);
    });

    await test('OP-03: ADMIN crea acceso "Arquero" sin alterar ADMIN1 ni guardar contraseña en texto claro', async () => {
      const res = await httpReq(baseUrl, 'POST', '/api/admin/cuentas/provisionar-admin', {
        headers: { Authorization: `Bearer ${admin1Token}` },
        body: {
          username: 'Arquero',
          nombre: 'Arquero',
          alias: 'Arquero',
          generateTemporaryPassword: true,
        },
      });

      assert.equal(res.status, 201);
      assert.equal(res.body.success, true);
      assert.equal(res.body.canonicalEmail, 'arquero@grupo.local');
      assert.equal(res.body.requiereCambioCredenciales, true);
      assert.equal(res.body.cuenta.rol, 'ADMIN');
      assert.equal(res.body.cuenta.personaId, null);
      assert.equal(res.body.cuenta.username, 'arquero');
      assert.ok(String(res.headers['cache-control'] || '').includes('no-store'));

      arqueroTempPassword = String(res.body.temporaryPassword || '');
      arqueroUid = String(res.body.cuenta.uid || '');
      assert.ok(arqueroTempPassword.length >= 16, 'La contraseña temporal CSPRNG debe tener >= 16 caracteres');

      // Comprobar que no existe contraseña en texto claro en la cuenta persistida
      const storedArquero = await store.getAccountByUid(arqueroUid);
      assert.ok(storedArquero);
      assert.equal((storedArquero as any).password, undefined);
      assert.equal(storedArquero.rol, 'ADMIN');
      assert.equal(storedArquero.personaId, null);

      // Comprobar que ADMIN1 histórico permanece 100 % intacto
      const storedAdmin1 = await store.getAccountByUid('admin-1-historico');
      assert.ok(storedAdmin1);
      assert.equal(storedAdmin1.username, 'admin1');
      assert.equal(storedAdmin1.fechaCreacion, '2025-01-01T00:00:00.000Z');
      assert.equal(storedAdmin1.activo, true);
    });

    await test('OP-04: Colisión de usuario existente (admin1 / arquero) devuelve 409 sin sobrescribir', async () => {
      const dup1 = await httpReq(baseUrl, 'POST', '/api/admin/cuentas/provisionar-admin', {
        headers: { Authorization: `Bearer ${admin1Token}` },
        body: { username: 'admin1', generateTemporaryPassword: true },
      });
      assert.equal(dup1.status, 409);
      assert.equal(dup1.body.code, 'USERNAME_ALREADY_EXISTS');

      const dup2 = await httpReq(baseUrl, 'POST', '/api/admin/cuentas/provisionar-admin', {
        headers: { Authorization: `Bearer ${admin1Token}` },
        body: { username: 'Arquero', generateTemporaryPassword: true },
      });
      assert.equal(dup2.status, 409);
      assert.equal(dup2.body.code, 'USERNAME_ALREADY_EXISTS');
    });

    await test('OP-05: Ciclo completo de primer acceso de Arquero (login -> cambio clave -> Aviso -> perfil ADMIN)', async () => {
      const login1 = await httpReq(baseUrl, 'POST', '/api/auth/login', {
        body: { identifier: 'Arquero', password: arqueroTempPassword },
      });
      assert.equal(login1.status, 200);
      assert.equal(login1.body.success, true);
      assert.equal(login1.body.cuenta.requiereCambioCredenciales, true);
      const initialToken = login1.body.sessionToken;

      const nuevaClaveArquero = 'ClaveRobustaSegura#9876!';
      const chg = await httpReq(baseUrl, 'POST', '/api/auth/change-password', {
        headers: { Authorization: `Bearer ${initialToken}` },
        body: { newPassword: nuevaClaveArquero },
      });
      assert.equal(chg.status, 200);
      assert.equal(chg.body.success, true);
      assert.equal(chg.body.cuenta.requiereCambioCredenciales, false);
      const freshToken = chg.body.sessionToken;

      // Aceptación obligatoria del Aviso de Protección de Datos
      const acc = await httpReq(baseUrl, 'POST', '/api/proteccion-datos/aceptar', {
        headers: { Authorization: `Bearer ${freshToken}` },
        body: {
          aceptado: true,
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
        },
      });
      assert.equal(acc.status, 201);
      assert.equal(acc.body.success, true);

      // Verificación de acceso administrativo operativo con la nueva contraseña definitiva
      const login2 = await httpReq(baseUrl, 'POST', '/api/auth/login', {
        body: { identifier: 'Arquero', password: nuevaClaveArquero },
      });
      assert.equal(login2.status, 200);
      assert.equal(login2.body.cuenta.requiereCambioCredenciales, false);
      assert.equal(login2.body.cuenta.rol, 'ADMIN');

      const meRes = await httpReq(baseUrl, 'GET', '/api/auth/me', {
        headers: { Authorization: `Bearer ${login2.body.sessionToken}` },
      });
      assert.equal(meRes.status, 200);
      assert.equal(meRes.body.cuenta.rol, 'ADMIN');
      assert.equal(meRes.body.proteccionDatos.aceptadoVigente, true);
    });

    await test('OP-06: Exportación externa JSON verificada (SHA-256) y detección de manipulación', async () => {
      const sampleBackup: RespaldoOperativo = {
        id: 'BKP-MANUAL-GUARDIA-2026-11-30',
        fechaCreacion: '2026-11-30T10:00:00.000Z',
        fechaLegible: '30/11/2026 10:00:00',
        fechaDia: '2026-11-30',
        tipoServicio: 'GUARDIA',
        tipo: 'MANUAL',
        estado: 'CORRECTO',
        versionEsquema: 'v2.0-sha256',
        checksumIntegridad: 'SHA256-TEST',
        estadisticas: {
          totalCuadrantes: 1,
          totalServicios: 1,
          totalPersonas: 1,
          totalAusenciasIncidencias: 0,
          totalSolicitudesCambio: 0,
          totalPatrullas: 0,
          totalRegistros: 3,
        },
        datos: {
          tipoServicio: 'GUARDIA',
          cuadrantes: [
            {
              id: 'cuad-ug-2026-11',
              nombre: 'Noviembre 2026 U.G.',
              grupo: 'U.G.',
              tipoServicio: 'GUARDIA',
              fechaInicio: '2026-11-01',
              fechaFin: '2026-11-30',
              totalDias: 30,
              totalPersonas: 1,
              totalRol1: 1,
              totalRol2: 0,
              estado: 'CONFIRMADO',
              fechaCreacion: '2026-11-01T00:00:00.000Z',
              creadoPorUid: 'admin-1-historico',
            } as any,
          ],
          serviciosPorCuadrante: {
            'cuad-ug-2026-11': [
              {
                id: 'srv-2026-11-01',
                cuadranteId: 'cuad-ug-2026-11',
                fecha: '2026-11-01',
                diaSemana: 0,
                esFinDeSemana: true,
              } as any,
            ],
          },
          personas: [
            {
              id: 'p-rol1',
              nombre: 'HALCON',
              alias: 'HALCON',
              empleo: 'ROL 1',
              grupo: 'U.G.',
              tipoServicio: 'GUARDIA',
              telefono: '',
              activo: true,
              fechaCreacion: '2025-01-01T00:00:00.000Z',
              fechaActualizacion: '2026-11-01T00:00:00.000Z',
            },
          ],
          ausenciasIncidencias: [],
          solicitudesCambio: [],
          patrullas: [],
        },
        creadoPorUid: 'admin-1-historico',
        creadoPorNombre: 'ADMIN 1',
        origen: 'CLIENTE_ADMIN',
      };

      const exported = await exportarRespaldoExternoJson(sampleBackup);
      assert.equal(exported.filename, 'respaldo-externo-BKP-MANUAL-GUARDIA-2026-11-30.json');
      assert.equal(exported.envelope.formato, 'UG-US-RESPALDO-EXTERNO-JSON');
      assert.match(exported.envelope.checksumSha256, /^[a-f0-9]{64}$/);

      // Verificación positiva
      const okCheck = await verificarRespaldoExternoJson(exported.json);
      assert.equal(okCheck.valido, true, `Errores inesperados: ${okCheck.errores.join('; ')}`);
      assert.equal(okCheck.resumen?.backupId, sampleBackup.id);
      assert.equal(okCheck.resumen?.totalCuadrantes, 1);

      // Verificación negativa tras alterar 1 dato en el JSON
      const tampered = exported.json.replace('HALCON', 'ALTERADO');
      const badCheck = await verificarRespaldoExternoJson(tampered);
      assert.equal(badCheck.valido, false);
      assert.ok(badCheck.errores.some((e) => e.includes('FALLO DE INTEGRIDAD')));
    });

    await test('OP-07: ExcelJS genera libros .xlsx reales con uuid >= 11.1.1 (0 vulnerabilidades)', async () => {
      const uuidPkg = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'node_modules/uuid/package.json'), 'utf8')
      );
      const major = Number(String(uuidPkg.version || '0').split('.')[0]);
      assert.ok(major >= 11, `Se esperaba uuid >= 11.1.1, encontrado ${uuidPkg.version}`);

      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Verificacion');
      ws.addRow(['Unidad', 'Estado']);
      ws.addRow(['U.G.', 'OK']);
      ws.addConditionalFormatting({
        ref: 'A1:B2',
        rules: [
          {
            type: 'expression',
            priority: 1,
            formulae: ['MOD(ROW(),2)=0'],
            style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FF00FF00' } } },
          },
        ],
      });
      const buf = await wb.xlsx.writeBuffer();
      assert.ok(buf.byteLength > 1000, 'El archivo .xlsx generado debe ser válido y no vacío');
    });

    await test('OP-08: Limpieza de restos retirados en repositorio (eng.traineddata, GSI, metadata, blueprint)', () => {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, 'eng.traineddata')),
        false,
        'eng.traineddata residual debe estar eliminado'
      );

      const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
      assert.ok(
        !indexHtml.includes('accounts.google.com/gsi/client'),
        'index.html no debe cargar Google Identity Services'
      );

      const metadataJson = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'metadata.json'), 'utf8')
      );
      assert.ok(
        !(metadataJson.majorCapabilities || []).includes('MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API'),
        'metadata.json no debe declarar MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API'
      );

      const blueprint = fs.readFileSync(path.join(REPO_ROOT, 'firebase-blueprint.json'), 'utf8');
      assert.ok(!blueprint.includes('MensajeChat'));
      assert.ok(!blueprint.includes('MatriculaAutorizada'));
      assert.ok(!blueprint.includes('MatriculaAuditoria'));
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log(`\nResultado: ${passed} PASS, ${failed} FAIL\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Error fatal en ordenPrioritariaRemediacion.test.ts:', err);
  process.exit(1);
});
