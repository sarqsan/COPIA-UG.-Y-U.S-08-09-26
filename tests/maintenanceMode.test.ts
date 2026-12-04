import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { hashPasswordScrypt } from '../server/securityConfig';
import type { Cuenta, Persona } from '../src/types';
import {
  MAINTENANCE_ADMIN_HINT,
  MAINTENANCE_MESSAGE,
  MAINTENANCE_TITLE,
  isMaintenanceAdminWritePath,
  isMaintenanceAuthenticatedAllowedPath,
  isMaintenanceAuthenticatedWritePath,
  isMaintenancePublicApiPath,
  normalizeApiPath,
  parseMaintenanceFlag,
} from '../src/constants/maintenance';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err?.message || err}`);
  }
}

async function listen(app: any): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function request(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  token?: string
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function buildAccount(params: {
  uid: string;
  username: string;
  rol: 'ADMIN' | 'USUARIO';
  passwordHash: string;
  passwordSalt: string;
  personaId?: string | null;
  tipoServicio?: 'GUARDIA' | 'US';
}): Cuenta {
  return {
    id: params.uid,
    uid: params.uid,
    personaId: params.personaId ?? null,
    username: params.username,
    email: `${params.username}@example.invalid`,
    nombre: params.rol === 'ADMIN' ? 'ADMIN MANTENIMIENTO' : 'USUARIO MANTENIMIENTO',
    rol: params.rol,
    tipoServicio: params.tipoServicio || 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    passwordHash: params.passwordHash,
    passwordSalt: params.passwordSalt,
    hashAlgorithm: 'scrypt-v1',
    mfaEnabled: false,
    fechaCreacion: '2026-09-08T00:00:00.000Z',
    ultimoAcceso: '2026-09-08T00:00:00.000Z',
  } as Cuenta;
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function main() {
  console.log('\n=== MODO MANTENIMIENTO (MODALIDAD 2) ===\n');

  process.env.AUTH_SESSION_SECRET =
    process.env.AUTH_SESSION_SECRET || 'test-maintenance-session-secret-0123456789abcdef';
  process.env.CSV_HMAC_SECRET =
    process.env.CSV_HMAC_SECRET || 'test-maintenance-hmac-secret-0123456789abcdef';

  const adminPassword = 'Adm1nMantenimiento!2026';
  const userPassword = 'UsuarioMantenimiento!2026';
  const adminScrypt = hashPasswordScrypt(adminPassword);
  const userScrypt = hashPasswordScrypt(userPassword);
  const persona: Persona = {
    id: 'pers-maint-1',
    nombre: 'USUARIO PRUEBA',
    alias: 'Prueba',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    telefono: '600000000',
  } as Persona;
  const admin = buildAccount({
    uid: 'admin-maint-1',
    username: 'adminmaint',
    rol: 'ADMIN',
    passwordHash: adminScrypt.hash,
    passwordSalt: adminScrypt.salt,
  });
  const ordinary = buildAccount({
    uid: 'user-maint-1',
    username: 'usermaint',
    rol: 'USUARIO',
    personaId: persona.id,
    passwordHash: userScrypt.hash,
    passwordSalt: userScrypt.salt,
  });
  const store = createInMemoryServerStore({ accounts: [admin, ordinary], personas: [persona] });

  await test('M-01 parseMaintenanceFlag sólo activa valores explícitos', () => {
    assert.equal(parseMaintenanceFlag('true'), true);
    assert.equal(parseMaintenanceFlag('1'), true);
    assert.equal(parseMaintenanceFlag('TRUE'), true);
    assert.equal(parseMaintenanceFlag('false'), false);
    assert.equal(parseMaintenanceFlag(''), false);
    assert.equal(parseMaintenanceFlag(undefined), false);
  });

  await test('M-02 normalización y clasificación de rutas', () => {
    assert.equal(normalizeApiPath('/api/health/?x=1'), '/api/health');
    assert.equal(isMaintenancePublicApiPath('/api/health'), true);
    assert.equal(isMaintenancePublicApiPath('/api/auth/login'), true);
    assert.equal(isMaintenancePublicApiPath('/api/perfil'), false);
    assert.equal(isMaintenanceAuthenticatedAllowedPath('/api/auth/me'), true);
    assert.equal(isMaintenanceAuthenticatedWritePath('/api/auth/change-password'), true);
    assert.equal(isMaintenanceAdminWritePath('/api/auth/firebase-token'), true);
  });

  await test('M-03 textos de mantenimiento definidos', () => {
    assert.ok(MAINTENANCE_TITLE.length > 0);
    assert.ok(MAINTENANCE_MESSAGE.includes('datos permanecen conservados'));
    assert.ok(MAINTENANCE_ADMIN_HINT.toLowerCase().includes('administración'));
  });

  await withEnv({ MAINTENANCE_MODE: 'true' }, async () => {
    const { app } = await createServerApp({
      store,
      allowedOrigins: ['https://portal-ug.example.com'],
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const { baseUrl, close } = await listen(app);
    try {
      await test('M-04 health y estado de mantenimiento permanecen públicos', async () => {
        const health = await request(baseUrl, 'GET', '/api/health');
        assert.equal(health.status, 200);
        const status = await request(baseUrl, 'GET', '/api/maintenance/status');
        assert.equal(status.status, 200);
        assert.equal(status.json?.enabled, true);
        assert.equal(status.json?.adminAccess, true);
        assert.equal(status.json?.readOnly, false);
      });

      await test('M-05 ruta operativa anónima se bloquea antes de llegar al controlador', async () => {
        const res = await request(baseUrl, 'GET', '/api/perfil');
        assert.equal(res.status, 401);
      });

      const adminLogin = await request(baseUrl, 'POST', '/api/auth/login', {
        identifier: 'adminmaint',
        password: adminPassword,
      });
      const adminToken = adminLogin.json?.sessionToken as string;
      await test('M-06 ADMIN puede iniciar sesión y obtener token', () => {
        assert.equal(adminLogin.status, 200);
        assert.equal(adminLogin.json?.success, true);
        assert.ok(adminToken);
      });

      const userLogin = await request(baseUrl, 'POST', '/api/auth/login', {
        identifier: 'usermaint',
        password: userPassword,
      });
      const userToken = userLogin.json?.sessionToken as string;
      await test('M-07 usuario ordinario puede autenticarse pero no obtiene acceso operativo', () => {
        assert.equal(userLogin.status, 200);
        assert.equal(userLogin.json?.success, true);
        assert.ok(userToken);
      });

      await test('M-08 ADMIN puede consultar su perfil (verificación de datos)', async () => {
        const res = await request(baseUrl, 'GET', '/api/perfil', undefined, adminToken);
        assert.equal(res.status, 200);
        assert.equal(res.json?.success, true);
        assert.equal(res.json?.perfil?.rol, 'ADMIN');
      });

      await test('M-09 usuario autenticado queda fuera de rutas operativas', async () => {
        const res = await request(baseUrl, 'GET', '/api/perfil', undefined, userToken);
        assert.equal(res.status, 403);
        assert.equal(res.json?.success, false);
      });

      await test('M-10 ADMIN puede consultar /api/auth/me', async () => {
        const res = await request(baseUrl, 'GET', '/api/auth/me', undefined, adminToken);
        assert.equal(res.status, 200);
        assert.equal(res.json?.success, true);
      });

      await test('M-10B usuario restaura el cartel sin leer alias; un fallo ADMIN no derriba el servidor', async () => {
        const original = store.getLatestAliasDecision;
        store.getLatestAliasDecision = async () => { throw new Error('fallo sintético'); };
        try {
          const userSession = await request(baseUrl, 'GET', '/api/auth/me', undefined, userToken);
          assert.equal(userSession.status, 200);
          assert.equal(userSession.json?.cuenta?.rol, 'USUARIO');
          assert.equal(userSession.json?.persona, null);
          const adminSession = await request(baseUrl, 'GET', '/api/auth/me', undefined, adminToken);
          assert.equal(adminSession.status, 500);
          const health = await request(baseUrl, 'GET', '/api/health');
          assert.equal(health.status, 200);
        } finally {
          store.getLatestAliasDecision = original;
        }
      });

      await test('M-11 ADMIN puede realizar escrituras operativas en API, usuario no', async () => {
        const post = await request(
          baseUrl,
          'POST',
          '/api/admin/indices/sincronizar',
          {},
          adminToken
        );
        assert.equal(post.status, 200);
        assert.equal(post.json?.success, true);

        const postUser = await request(
          baseUrl,
          'POST',
          '/api/admin/indices/sincronizar',
          {},
          userToken
        );
        assert.equal(postUser.status, 403);
      });

      await test('M-12B cambio de contraseña y token Firebase no quedan bloqueados por el guard', async () => {
        const changePassword = await request(
          baseUrl,
          'POST',
          '/api/auth/change-password',
          {},
          userToken
        );
        assert.equal(changePassword.status, 403);
        const adminChangePassword = await request(
          baseUrl, 'POST', '/api/auth/change-password', {}, adminToken
        );
        assert.notEqual(adminChangePassword.status, 503);
        assert.notEqual(adminChangePassword.status, 403);

        const adminTokenRes = await request(
          baseUrl,
          'POST',
          '/api/auth/firebase-token',
          {},
          adminToken
        );
        assert.equal(adminTokenRes.status, 200);

        const userTokenRes = await request(
          baseUrl,
          'POST',
          '/api/auth/firebase-token',
          {},
          userToken
        );
        assert.equal(userTokenRes.status, 403);
      });

      await test('M-12 mutación de perfil de usuario bloqueada durante mantenimiento', async () => {
        const patch = await request(
          baseUrl,
          'PATCH',
          '/api/perfil',
          { alias: 'NuevoAlias' },
          userToken
        );
        assert.equal(patch.status, 403);
      });
    } finally {
      await close();
    }
  });

  await withEnv({ MAINTENANCE_MODE: undefined }, async () => {
    const { app } = await createServerApp({
      store,
      allowedOrigins: ['https://portal-ug.example.com'],
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const { baseUrl, close } = await listen(app);
    try {
      await test('M-13 con MAINTENANCE_MODE desactivado el comportamiento previo se conserva', async () => {
        const status = await request(baseUrl, 'GET', '/api/maintenance/status');
        assert.equal(status.status, 200);
        assert.equal(status.json?.enabled, false);

        const login = await request(baseUrl, 'POST', '/api/auth/login', {
          identifier: 'usermaint',
          password: userPassword,
        });
        assert.equal(login.status, 200);
        const token = login.json?.sessionToken as string;
        const perfil = await request(baseUrl, 'GET', '/api/perfil', undefined, token);
        assert.equal(perfil.status, 200);
        assert.equal(perfil.json?.success, true);
      });
    } finally {
      await close();
    }
  });

  console.log(`\nRESULTADO MANTENIMIENTO: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Error fatal en suite de mantenimiento:', err);
  process.exit(1);
});
