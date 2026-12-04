/**
 * SUITE DE VERIFICACIÓN INTEGRAL:
 * 1. Retirada inmediata y completa de la opción visible de acceso con Google en la pantalla de login.
 * 2. Eliminación completa de OCR, cámara y funcionalidad de matrículas (UI, código, endpoints, dependencias).
 * 3. Preservación estricta de firestore.rules (SHA-256), Aviso de Privacidad v4 (SHA-256),
 *    autenticación ordinaria Zero-IAM y funcionalidades operativas U.G./U.S.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../server';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { hashPasswordScrypt } from '../server/securityConfig';
import {
  ALL_SYSTEM_COLLECTIONS,
  KNOWN_LOCAL_STORAGE_DATA_KEYS,
  rescatarDatosNoSincronizadosLocalStorage,
  purgeSensitiveBrowserStorage,
} from '../src/services/dataIntegrityInventoryService';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

const REPO_ROOT = process.cwd();

// 2026-12-01: baseline ROTADA de forma deliberada y documentada. La orden «integración
// restauración + control individual de acceso» exigió cerrar la vía cliente directa en
// firestore.rules (la suspensión de acceso es estado INDEPENDIENTE de activo; comprobación
// en servidor y, en defensa en profundidad, también en reglas). Los cambios acotan acceso
// de cuentas suspendidas/claims. Huella verificada por revisión y por FR-19 de
// tests/firestoreRulesVerification.test.ts.
//
// ACTUALIZACIÓN 2026-12-02 (incidencia «aplicación vacía» — Opción B): la reversión del
// Aviso v4 (commits de PR #9/#10, desplegada sin republicar reglas) dejó firestore.rules
// exigiendo una constancia v4 que ya no era registrable desde la UI ⇒ lecturas operativas
// denegadas para TODAS las cuentas (acceso permitido en Auth pero sin datos). La corrección
// retira ÚNICAMENTE la exigencia de constancia v4 manteniendo suspensión, aislamiento
// U.G./U.S., mínimo privilegio e inmutabilidad (ver docs/correccion-reglas-reversion-aviso-v4-2026-12-02.md).
// Actualización posterior: RG-05 ahora verifica denegación por defecto, sin borrar datos. Huella verificada por
// FR-08/FR-19 (tests/firestoreRulesVerification.test.ts) y por la suite de emulador.
const EXPECTED_FIRESTORE_RULES_SHA256 =
  'c8cb441b47b84ce5b5532ee6e3b369de68f7df7ffd00ea0fb78635ad4bdc346c';
const EXPECTED_AVISO_FILE_SHA256 =
  '4ed5ff484215b922061684ac33d7f9b5e3758f25ee666bf0c26ae5fb20118643';
const EXPECTED_AVISO_TEXT_SHA256 =
  'd8dbaefe344b2c6004f7492003c0ce45c2de1e2650bc1cd9f4157a7f13053545';

function sha256File(relPath: string): string {
  const buf = fs.readFileSync(path.join(REPO_ROOT, relPath));
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

async function httpReq(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; body: any; raw: string }> {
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
          resolve({ status: res.statusCode || 0, body: parsed, raw });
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
  console.log(' SUITE INTEGRAL: RETIRADA GOOGLE LOGIN VISIBLE + ELIMINACIÓN MATRÍCULAS/OCR');
  console.log('======================================================================\n');

  // -------------------------------------------------------------------------
  // RG-01: Pantalla pública de login sin ningún botón/texto/enlace de Google
  // -------------------------------------------------------------------------
  await test('RG-01: LoginPage.tsx retira completamente el botón y cualquier texto o alternativa visible de Google', () => {
    const loginSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/pages/LoginPage.tsx'), 'utf8');

    // Prohibidos en todo LoginPage.tsx
    for (const forbidden of [
      'btn-login-google',
      'Acceder con Google',
      'solo recuperación ADMIN',
      'acceso provisional',
      'recuperación administrativa',
      'no necesitan cuenta de Google',
      'loginWithGoogleViaServer',
      'pendingGoogleIdToken',
      'handleGoogleLogin',
      'handleCancelGoogleMfa',
    ]) {
      assert.equal(
        loginSrc.includes(forbidden),
        false,
        `LoginPage.tsx no debe contener "${forbidden}"`
      );
    }

    // Extraer exclusivamente el bloque JSX de la pantalla pública #login-page
    const publicLoginStart = loginSrc.indexOf('<div id="login-page"');
    assert.ok(publicLoginStart > 0, 'LoginPage.tsx debe renderizar #login-page');
    const publicLoginJsx = loginSrc.slice(publicLoginStart);

    assert.equal(
      /google|oauth|recuperaci[oó]n|provisional/i.test(publicLoginJsx),
      false,
      'La pantalla pública #login-page no puede incluir ninguna mención ni botón de Google o recuperación'
    );

    // Conservar formulario ordinario usuario + contraseña + Aviso v4
    assert.ok(publicLoginJsx.includes('id="login-identifier"'));
    assert.ok(publicLoginJsx.includes('id="login-password"'));
    assert.ok(publicLoginJsx.includes('id="btn-login-submit"'));
    assert.ok(publicLoginJsx.includes('id="btn-login-aviso-privacidad"'));

    // Mecanismo interno de protección para sesión ADMIN ya abierta sigue intacto en contexto/panel
    const authCtxSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/firebase/context.tsx'), 'utf8');
    assert.ok(authCtxSrc.includes('isGoogleRecoverySession'));
    const cuentasPageSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/pages/CuentasPage.tsx'), 'utf8');
    assert.ok(cuentasPageSrc.includes('ADMIN_SELF_PASSWORD'));
  });

  // -------------------------------------------------------------------------
  // RG-02: Eliminación total de archivos, dependencias y referencias de matrículas/OCR
  // -------------------------------------------------------------------------
  await test('RG-02: Archivos, componentes, servicios, tipos y dependencias de OCR/matrículas eliminados al 100%', async () => {
    for (const removedPath of [
      'src/components/matriculas',
      'src/services/matriculas',
      'src/types/matriculaTypes.ts',
    ]) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, removedPath)),
        false,
        `Ruta eliminada no debe existir: ${removedPath}`
      );
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies?.['tesseract.js'], undefined, 'tesseract.js debe eliminarse de package.json');
    assert.equal(pkg.dependencies?.['@google/genai'], undefined, '@google/genai debe eliminarse de package.json');
    assert.equal(pkg.devDependencies?.['tesseract.js'], undefined);
    assert.equal(pkg.devDependencies?.['@google/genai'], undefined);

    const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
    assert.equal(envExample.includes('GEMINI_API_KEY'), false, '.env.example no debe incluir GEMINI_API_KEY');

    // Escaneo completo de código productivo (excluyendo Aviso v4 inmutable y clave de purga localStorage)
    const prodFiles = [
      ...walkFiles(path.join(REPO_ROOT, 'src')),
      ...walkFiles(path.join(REPO_ROOT, 'server')),
      ...walkFiles(path.join(REPO_ROOT, 'api')),
      path.join(REPO_ROOT, 'server.ts'),
    ];
    const forbiddenRegex =
      /MatriculaScannerModal|MatriculasModuleView|matriculaDataService|matriculaNormalizerService|matriculaScannerService|matriculaSecurityGuard|matriculaTypes|\/api\/matriculas\/|isMatriculaRegistrada|PLATE_VERIFICATION_INDEX_PREFIX|tesseract\.js|@google\/genai|getUserMedia|GEMINI_API_KEY/i;

    const hits: string[] = [];
    for (const file of prodFiles) {
      const rel = path.relative(REPO_ROOT, file);
      if (rel === 'src/constants/proteccionDatosAviso.ts') continue;
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenRegex.test(content)) {
        hits.push(rel);
      }
    }
    assert.deepEqual(hits, [], `Referencias residuales de matrículas/OCR encontradas en: ${hits.join(', ')}`);

    // UI principal sin rastros de matrículas ni botón de cámara
    for (const uiRel of [
      'src/components/common/Sidebar.tsx',
      'src/components/common/MobileNav.tsx',
      'src/components/layout/AdminLayout.tsx',
      'src/pages/UserPortalPage.tsx',
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, uiRel), 'utf8');
      assert.equal(/matricul|btn-portal-quick-scanner/i.test(src), false, `${uiRel} no debe referenciar matrículas`);
    }

    // Colecciones activas ya no incluyen matrículas; clave localStorage histórica se purga al cerrar sesión
    assert.equal((ALL_SYSTEM_COLLECTIONS as readonly string[]).includes('matriculas_autorizadas'), false);
    assert.equal((ALL_SYSTEM_COLLECTIONS as readonly string[]).includes('matriculas_auditoria'), false);
    assert.ok(!KNOWN_LOCAL_STORAGE_DATA_KEYS.includes('app_cached_modulo_antiguo' as any));

    const mockMap = new Map<string, string>([
      ['app_cached_modulo_antiguo', '[{"id":"historico"}]'],
      ['app_cached_personas', '[{"id":"p1"}]'],
      ['theme', 'dark'],
    ]);
    (globalThis as any).localStorage = {
      get length() {
        return mockMap.size;
      },
      key: (i: number) => Array.from(mockMap.keys())[i] ?? null,
      getItem: (k: string) => mockMap.get(k) ?? null,
      setItem: (k: string, v: string) => mockMap.set(k, v),
      removeItem: (k: string) => mockMap.delete(k),
    };
    let enviado: Record<string, unknown> = {};
    const rescue = await rescatarDatosNoSincronizadosLocalStorage(async (payload) => {
      enviado = payload;
      return true;
    });
    assert.deepEqual(rescue.rescuedPayload.app_cached_modulo_antiguo, [{ id: 'historico' }]);
    assert.ok(!Object.hasOwn(enviado, 'app_cached_modulo_antiguo'));
    assert.deepEqual(enviado.app_cached_personas, [{ id: 'p1' }]);
    assert.equal(rescue.syncedToServer, false, 'no declarar sincronizadas las cachés desconocidas');
    const purged = purgeSensitiveBrowserStorage();
    assert.ok(purged.removedKeys.includes('app_cached_modulo_antiguo'));
    assert.equal(mockMap.has('app_cached_modulo_antiguo'), false);
    assert.equal(mockMap.get('theme'), 'dark');
  });

  // -------------------------------------------------------------------------
  // RG-03: Endpoints /api/matriculas/* retirados definitivamente (HTTP 404)
  // -------------------------------------------------------------------------
  const prevSecret = process.env.AUTH_SESSION_SECRET;
  process.env.AUTH_SESSION_SECRET = 'retirada-matriculas-test-secret-0123456789abcdef';
  const nowIso = new Date().toISOString();
  const hAdmin = hashPasswordScrypt('AdminPass!2026');
  const hUS = hashPasswordScrypt('UserUSPass!2026');
  const hUG = hashPasswordScrypt('UserUGPass!2026');

  const store = createInMemoryServerStore({
    accounts: [
      {
        id: 'admin-rg-1',
        uid: 'admin-rg-1',
        username: 'admin1',
        email: 'admin1@grupo.local',
        nombre: 'Admin 1',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        personaId: null,
        activo: true,
        passwordHash: hAdmin.hash,
        passwordSalt: hAdmin.salt,
        hashAlgorithm: 'scrypt-v1',
        requiereCambioCredenciales: false,
        fechaCreacion: nowIso,
        ultimoAcceso: nowIso,
      },
      {
        id: 'us-rg-1',
        uid: 'us-rg-1',
        username: 'operadorus',
        email: 'operadorus@grupo.local',
        nombre: 'Operador US',
        alias: 'AlfaUS',
        rol: 'USUARIO',
        tipoServicio: 'US',
        personaId: 'p-us-rg-1',
        activo: true,
        passwordHash: hUS.hash,
        passwordSalt: hUS.salt,
        hashAlgorithm: 'scrypt-v1',
        requiereCambioCredenciales: false,
        fechaCreacion: nowIso,
        ultimoAcceso: nowIso,
      },
      {
        id: 'ug-rg-1',
        uid: 'ug-rg-1',
        username: 'guardiaug',
        email: 'guardiaug@grupo.local',
        nombre: 'Guardia UG',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        personaId: 'p-ug-rg-1',
        activo: true,
        passwordHash: hUG.hash,
        passwordSalt: hUG.salt,
        hashAlgorithm: 'scrypt-v1',
        requiereCambioCredenciales: false,
        fechaCreacion: nowIso,
        ultimoAcceso: nowIso,
      },
    ],
  });

  const { app } = await createServerApp({ store, disableRateLimit: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await test('RG-03: /api/matriculas/comprobar y /api/matriculas/ocr-frame devuelven HTTP 404 para cualquier perfil', async () => {
      const login = async (identifier: string, password: string) => {
        const res = await httpReq(baseUrl, 'POST', '/api/auth/login', {
          body: { identifier, password },
        });
        assert.equal(res.status, 200);
        const token = res.body.token as string;
        await httpReq(baseUrl, 'POST', '/api/proteccion-datos/aceptar', {
          headers: { Authorization: `Bearer ${token}` },
          body: {
            aceptado: true,
            version: PROTECCION_DATOS_AVISO_VERSION,
            textoId: PROTECCION_DATOS_TEXTO_ID,
          },
        });
        return token;
      };

      const adminToken = await login('admin1', 'AdminPass!2026');
      const usToken = await login('operadorus', 'UserUSPass!2026');
      const ugToken = await login('guardiaug', 'UserUGPass!2026');

      for (const headers of [
        {},
        { Authorization: `Bearer ${adminToken}` },
        { Authorization: `Bearer ${usToken}` },
        { Authorization: `Bearer ${ugToken}` },
      ]) {
        const r1 = await httpReq(baseUrl, 'POST', '/api/matriculas/comprobar', {
          headers,
          body: { matriculaNormalizada: '1234BCD' },
        });
        assert.equal(r1.status, 404, '/api/matriculas/comprobar debe devolver 404');

        const r2 = await httpReq(baseUrl, 'POST', '/api/matriculas/ocr-frame', {
          headers,
          body: { imageBase64: 'AAAA', mimeType: 'image/jpeg' },
        });
        assert.equal(r2.status, 404, '/api/matriculas/ocr-frame debe devolver 404');
      }

      // Verificar también que el aviso v4 en servidor responde con el hash canónico intacto
      const rAviso = await httpReq(baseUrl, 'GET', '/api/proteccion-datos/aviso');
      assert.equal(rAviso.status, 200);
      assert.equal(rAviso.body.version, '2026-12-02-v5');
      assert.equal(rAviso.body.textoSha256, EXPECTED_AVISO_TEXT_SHA256);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSecret;
  }

  // -------------------------------------------------------------------------
  // RG-04: Inmutabilidad SHA-256 exacta de firestore.rules y Aviso v4
  // -------------------------------------------------------------------------
  await test('RG-04: firestore.rules y src/constants/proteccionDatosAviso.ts permanecen intactos byte a byte (SHA-256)', () => {
    assert.equal(
      sha256File('firestore.rules'),
      EXPECTED_FIRESTORE_RULES_SHA256,
      'firestore.rules no puede sufrir ninguna modificación'
    );
    assert.equal(
      sha256File('src/constants/proteccionDatosAviso.ts'),
      EXPECTED_AVISO_FILE_SHA256,
      'src/constants/proteccionDatosAviso.ts (Aviso v4) no puede sufrir ninguna modificación'
    );
  });

  // -------------------------------------------------------------------------
  // RG-05: Confirmación de bloqueos de firestore.rules y ausencia de capturas
  // -------------------------------------------------------------------------
  await test('RG-05: Colecciones retiradas denegadas por defecto y sin capturas en public/', () => {
    const rules = fs.readFileSync(path.join(REPO_ROOT, 'firestore.rules'), 'utf8');
    assert.ok(!rules.includes('match /matriculas_autorizadas/{matriculaId}'));
    assert.ok(!rules.includes('match /matriculas_indice_verificacion/{plateHash}'));
    assert.ok(!rules.includes('match /matriculas_auditoria/{logId}'));

    // Ninguna imagen de capturas en public/
    const publicDir = path.join(REPO_ROOT, 'public');
    const images: string[] = [];
    const scanImages = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) scanImages(full);
        else if (/\.(jpg|jpeg|png|webp)$/i.test(ent.name)) images.push(full);
      }
    };
    scanImages(publicDir);
    assert.deepEqual(images, [], 'No deben existir capturas ni imágenes residuales en public/');
  });

  // -------------------------------------------------------------------------
  // RG-06: Preservación de las demás funcionalidades operativas U.G. y U.S.
  // -------------------------------------------------------------------------
  await test('RG-06: Todas las funcionalidades operativas ajenas a matrículas permanecen intactas en navegación y portal', () => {
    const sidebarSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/common/Sidebar.tsx'), 'utf8');
    for (const tab of [
      'inicio',
      'cuadrantes',
      'patrullas',
      'documentos',
      'personal',
      'cuentas',
      'alias',
      'historial',
      'backups',
      'excel',
      'config',
    ]) {
      assert.ok(sidebarSrc.includes(`'${tab}'`), `Sidebar conserva la pestaña operativa '${tab}'`);
    }

    const portalSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/pages/UserPortalPage.tsx'), 'utf8');
    for (const tab of [
      'proximos',
      'imaginarias',
      'solicitudes',
      'documentos',
      'bajas',
      'calendario',
      'cuadranteGeneral',
      'ausenciasUS',
      'patrullas',
    ]) {
      assert.ok(portalSrc.includes(`'${tab}'`), `UserPortalPage conserva la pestaña operativa '${tab}'`);
    }
  });

  console.log('\n======================================================================');
  console.log(` RESUMEN RETIRADA GOOGLE LOGIN + MATRÍCULAS/OCR: ${passed} superados, ${failed} fallidos`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Error fatal en retiradaMatriculasYGoogleLogin.test.ts:', err);
  process.exit(1);
});
