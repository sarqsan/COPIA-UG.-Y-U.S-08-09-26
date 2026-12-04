import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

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

async function httpRequestJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  options?: { body?: any; headers?: Record<string, string> }
): Promise<{ status: number; contentType: string; headers: http.IncomingHttpHeaders; text: string; json: any }> {
  const url = new URL(reqPath, baseUrl);
  const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = {
    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
    ...(options?.headers || {}),
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode || 0,
            contentType: String(res.headers['content-type'] || ''),
            headers: res.headers,
            text,
            json,
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
}

async function run() {
  console.log('\n====================================================================');
  console.log(' SUITE DE VERIFICACIÓN VERCEL SERVERLESS + ARRANQUE ESM (V-01..V-03)');
  console.log('====================================================================\n');

  const repoRoot = process.cwd();

  // -------------------------------------------------------------------------
  // V-01: Enrutamiento Vercel multi-segmento (/api/(.*) -> /api) y api/index.ts
  // -------------------------------------------------------------------------
  await test('V-01: vercel.json enruta todas las rutas /api/* hacia api/index.ts y excluye /api del rewrite SPA', () => {
    assert.ok(fs.existsSync(path.join(repoRoot, 'api/index.ts')), 'Debe existir api/index.ts');
    assert.ok(
      !fs.existsSync(path.join(repoRoot, 'api/[...route].ts')),
      'No debe existir api/[...route].ts (fuera de Next.js Vercel solo captura un segmento)'
    );

    const vercelJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'vercel.json'), 'utf8'));
    assert.equal(vercelJson.functions?.['api/**/*.ts']?.maxDuration, 30);
    assert.equal(vercelJson.functions?.['api/**/*.ts']?.includeFiles, 'firebase-applet-config.json');

    const rewrites: Array<{ source: string; destination: string }> = vercelJson.rewrites || [];
    const apiIdx = rewrites.findIndex((r) => r.source === '/api/(.*)' && r.destination === '/api');
    const spaIdx = rewrites.findIndex((r) => r.destination === '/index.html');
    assert.ok(apiIdx >= 0, 'Debe existir rewrite { source: "/api/(.*)", destination: "/api" }');
    assert.ok(spaIdx > apiIdx, 'El rewrite /api/(.*) debe preceder al rewrite SPA');

    // Comprobar que el regex SPA nunca captura /api ni /api/auth/login ni /api/admin/indices/sincronizar
    const spaRegex = new RegExp(`^${rewrites[spaIdx].source}$`);
    assert.equal(spaRegex.test('/api'), false, 'SPA rewrite no debe capturar /api');
    assert.equal(spaRegex.test('/api/health'), false, 'SPA rewrite no debe capturar /api/health');
    assert.equal(spaRegex.test('/api/auth/login'), false, 'SPA rewrite no debe capturar /api/auth/login');
    assert.equal(spaRegex.test('/api/admin/indices/sincronizar'), false, 'SPA rewrite no debe capturar rutas anidadas /api/*');
    assert.equal(spaRegex.test('/login'), true, 'SPA rewrite debe seguir sirviendo rutas frontend');
  });

  // -------------------------------------------------------------------------
  // V-02: Todos los imports relativos de valor y dinámicos en el grafo servidor usan .js
  // -------------------------------------------------------------------------
  await test('V-02: Grafo serverless completo usa extensiones .js explícitas en imports relativos (anti-ERR_MODULE_NOT_FOUND)', () => {
    const serverFiles = [
      'api/index.ts',
      'server.ts',
      ...fs
        .readdirSync(path.join(repoRoot, 'server'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => path.join('server', f)),
      'src/utils/passwordPolicy.ts',
      'src/utils/initialCredentialPolicy.ts',
      'src/utils/aliasHelper.ts',
      'src/utils/nameMask.ts',
      'src/utils/authIdentifierHelper.ts',
      'src/utils/ausenciaSobrevenidaValidator.ts',
      'src/constants/proteccionDatosAviso.ts',
      'src/constants/featureFlags.ts',
      'src/constants/maintenance.ts',
      'src/constants/dataIntegrity.ts',
      'src/utils/projectedIdentity.ts',
    ];

    const violations: string[] = [];
    const staticImportRe = /\bfrom\s+['"](\.\.?\/[^'"]+)['"]/g;
    const dynamicImportRe = /import\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;

    for (const relPath of serverFiles) {
      const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
      let match: RegExpExecArray | null;
      while ((match = staticImportRe.exec(src)) !== null) {
        const spec = match[1];
        if (!spec.endsWith('.js') && !spec.endsWith('.json')) {
          violations.push(`${relPath}: import estático sin .js -> '${spec}'`);
        }
      }
      while ((match = dynamicImportRe.exec(src)) !== null) {
        const spec = match[1];
        if (!spec.endsWith('.js') && !spec.endsWith('.json')) {
          violations.push(`${relPath}: import() dinámico sin .js -> '${spec}'`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Se detectaron imports relativos sin extensión .js en el grafo ESM del servidor:\n${violations.join('\n')}`
    );
  });

  // -------------------------------------------------------------------------
  // V-03: Compilación ESM sin bundling + arranque real Node ESM de api/index.js
  //       + pruebas HTTP reales en rutas multi-segmento y errores controlados JSON
  // -------------------------------------------------------------------------
  await test('V-03: Compilación ESM sin bundling (como @vercel/node) carga api/index.js en Node ESM y responde JSON en /api/auth/login y rutas multi-segmento', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-us-vercel-esm-'));
    let srv: http.Server | null = null;

    try {
      fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tmpDir, 'node_modules'));
      fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(tmpDir, 'package.json'));
      fs.copyFileSync(
        path.join(repoRoot, 'firebase-applet-config.json'),
        path.join(tmpDir, 'firebase-applet-config.json')
      );

      const entryFiles = [
        'api/index.ts',
        'server.ts',
        ...fs
          .readdirSync(path.join(repoRoot, 'server'))
          .filter((f) => f.endsWith('.ts'))
          .map((f) => path.join('server', f)),
        'src/utils/passwordPolicy.ts',
      'src/utils/initialCredentialPolicy.ts',
        'src/utils/aliasHelper.ts',
        'src/utils/nameMask.ts',
        'src/utils/authIdentifierHelper.ts',
        'src/utils/ausenciaSobrevenidaValidator.ts',
        'src/constants/proteccionDatosAviso.ts',
        'src/constants/featureFlags.ts',
        'src/constants/maintenance.ts',
        'src/constants/dataIntegrity.ts',
        'src/utils/projectedIdentity.ts',
      ];

      const esbuildBin = path.join(
        repoRoot,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'
      );
      execFileSync(
        esbuildBin,
        [
          ...entryFiles,
          '--format=esm',
          '--platform=node',
          '--target=node22',
          `--outdir=${tmpDir}`,
          '--outbase=.',
        ],
        { cwd: repoRoot, stdio: 'pipe' }
      );

      const compiledApiPath = path.join(tmpDir, 'api', 'index.js');
      assert.ok(fs.existsSync(compiledApiPath), 'Debe emitirse api/index.js en ESM');

      // Cargar directamente el módulo ESM compilado con Node.js nativo
      const mod = await import(`${pathToFileURL(compiledApiPath).href}?t=${Date.now()}`);
      const handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<any> = mod.default;
      assert.equal(typeof handler, 'function', 'api/index.js debe exportar el handler por defecto');

      srv = await new Promise<http.Server>((resolve) => {
        const s = http.createServer((req, res) => {
          void handler(req, res);
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
      });
      const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;

      // 3.1 Preview sin secretos -> 503 JSON controlado (nunca crash HTML ni fuga de nombres)
      await withEnv(
        {
          VERCEL_ENV: 'preview',
          VERCEL_URL: 'preview-copia-ug-us.vercel.app',
          NODE_ENV: 'production',
          AUTH_SESSION_SECRET: undefined,
          CSV_HMAC_SECRET: undefined,
          CORS_ALLOWED_ORIGINS: undefined,
          FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          ALLOW_PREVIEW_ISOLATED_MODE: undefined,
        },
        async () => {
          const r503 = await httpRequestJson(baseUrl, 'POST', '/api/auth/login', {
            body: { identifier: 'admin1', password: 'demo' },
          });
          assert.equal(r503.status, 503);
          assert.ok(r503.contentType.includes('application/json'), '503 debe responder JSON');
          assert.equal(r503.json?.code, 'SERVER_CONFIG_INCOMPLETE');
          assert.ok(!r503.text.includes('AUTH_SESSION_SECRET'));
          assert.ok(!r503.text.includes('CSV_HMAC_SECRET'));
        }
      );

      // 3.2 Preview con secretos Zero-IAM y VERCEL_URL (sin CORS_ALLOWED_ORIGINS):
      //     recupera del fallo anterior (no cacheado), carga dinámicamente zeroIamServerStore.js
      //     en Node ESM y sirve todas las rutas /api/* multi-segmento en JSON.
      await withEnv(
        {
          VERCEL_ENV: 'preview',
          VERCEL_URL: 'preview-copia-ug-us.vercel.app',
          VERCEL_PROJECT_PRODUCTION_URL: 'copia-ug-y-us.vercel.app',
          NODE_ENV: 'production',
          AUTH_SESSION_SECRET: 'preview-esm-test-auth-secret-valid-length-64-chars-xxxxxxxxxxxx',
          CSV_HMAC_SECRET: 'preview-esm-test-csv-secret-valid-length-64-chars-xxxxxxxxxxxxx',
          FIRESTORE_DATABASE_ID: 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13',
          CORS_ALLOWED_ORIGINS: undefined,
          FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          ALLOW_PREVIEW_ISOLATED_MODE: undefined,
        },
        async () => {
          const previewOrigin = 'https://preview-copia-ug-us.vercel.app';

          // GET /api/health (1 segmento)
          const rHealth = await httpRequestJson(baseUrl, 'GET', '/api/health', {
            headers: { Origin: previewOrigin },
          });
          assert.equal(rHealth.status, 200);
          assert.ok(rHealth.contentType.includes('application/json'));
          assert.equal(rHealth.json?.status, 'ok');
          assert.equal(rHealth.headers['access-control-allow-origin'], previewOrigin);

          // POST /api/auth/login (2 segmentos, body vacío -> 400 JSON controlado)
          const rLogin400 = await httpRequestJson(baseUrl, 'POST', '/api/auth/login', {
            headers: { Origin: previewOrigin },
            body: { identifier: '', password: '' },
          });
          assert.equal(rLogin400.status, 400);
          assert.ok(rLogin400.contentType.includes('application/json'));
          assert.equal(rLogin400.json?.success, false);
          assert.ok(typeof rLogin400.json?.error === 'string' && rLogin400.json.error.length > 0);
          assert.equal(rLogin400.headers['access-control-allow-origin'], previewOrigin);

          // Normalización defensiva si una capa intermedia entrega /api con x-vercel-original-url
          const rNormalized = await httpRequestJson(baseUrl, 'POST', '/api', {
            headers: {
              Origin: previewOrigin,
              'x-vercel-original-url': '/api/auth/login',
            },
            body: { identifier: '', password: '' },
          });
          assert.equal(rNormalized.status, 400);
          assert.equal(rNormalized.json?.success, false);

          // GET /api/auth/me (2 segmentos, sin Bearer -> 401 JSON)
          const rMe = await httpRequestJson(baseUrl, 'GET', '/api/auth/me', {
            headers: { Origin: previewOrigin },
          });
          assert.equal(rMe.status, 401);
          assert.ok(rMe.contentType.includes('application/json'));
          assert.equal(rMe.json?.success, false);

          // GET /api/proteccion-datos/aviso (2 segmentos -> 200 JSON con v4 intacto)
          const rAviso = await httpRequestJson(baseUrl, 'GET', '/api/proteccion-datos/aviso', {
            headers: { Origin: previewOrigin },
          });
          assert.equal(rAviso.status, 200);
          assert.ok(rAviso.contentType.includes('application/json'));
          assert.equal(rAviso.json?.textoId, 'aviso-proteccion-datos-ug-us-2026-11-27-v4');

          // POST /api/admin/indices/sincronizar (3 segmentos, sin Bearer -> 401 JSON)
          const rSync = await httpRequestJson(baseUrl, 'POST', '/api/admin/indices/sincronizar', {
            headers: { Origin: previewOrigin },
            body: {},
          });
          assert.equal(rSync.status, 401);
          assert.ok(rSync.contentType.includes('application/json'));
          assert.equal(rSync.json?.success, false);

          // GET /api/ausencias-us/resumen-operativo (2 segmentos, sin Bearer -> 401 JSON)
          const rUs = await httpRequestJson(baseUrl, 'GET', '/api/ausencias-us/resumen-operativo', {
            headers: { Origin: previewOrigin },
          });
          assert.equal(rUs.status, 401);
          assert.ok(rUs.contentType.includes('application/json'));

          // POST /api/no/existe/varios/segmentos -> 404 JSON (nunca HTML)
          const r404 = await httpRequestJson(baseUrl, 'POST', '/api/no/existe/varios/segmentos', {
            headers: { Origin: previewOrigin },
            body: {},
          });
          assert.equal(r404.status, 404);
          assert.ok(r404.contentType.includes('application/json'));
          assert.equal(r404.json?.success, false);

          // Origen no autorizado -> 403 JSON controlado (nunca HTML)
          const rCors = await httpRequestJson(baseUrl, 'POST', '/api/auth/login', {
            headers: { Origin: 'https://origen-no-autorizado.invalid' },
            body: { identifier: '', password: '' },
          });
          assert.equal(rCors.status, 403);
          assert.ok(rCors.contentType.includes('application/json'));
          assert.equal(rCors.json?.success, false);
        }
      );
    } finally {
      if (srv) {
        await new Promise<void>((resolve) => srv!.close(() => resolve()));
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log('\n====================================================================');
  console.log(` RESULTADO SUITE VERCEL SERVERLESS ESM: ${passed} PASS / ${failed} FAIL`);
  console.log('====================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Error fatal en suite Vercel Serverless ESM:', err);
  process.exit(1);
});
