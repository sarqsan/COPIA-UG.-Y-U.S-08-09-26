/**
 * Orquestador E2E: prepara claves/artefactos desechables, siembra el emulador,
 * levanta el servidor de pruebas, ejecuta Playwright y lo limpia todo al final.
 *
 * Uso (siempre a través de npm run test:e2e, que lo envuelve en firebase emulators:exec):
 *   node tests/e2e/run-e2e.mjs
 *
 * Nada de lo que ocurre aquí es persistente ni productivo: emulador local, claves efímeras,
 * manifiesto en un directorio temporal creado con mkdtemp (0700) y eliminado al terminar
 * salvo fallo (se conserva para depurar y se indica la ruta).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { buildManifest, E2E_PROJECT_ID } from './accounts.mjs';
import { generateTestKeyPair, buildTokenSet } from './tokenFactory.mjs';
import { seedSyntheticData } from './seed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 3101;
const BASE_URL = `http://127.0.0.1:${PORT}`;

const fail = (msg, code = 1) => {
  console.error(`[e2e] ${msg}`);
  process.exit(code);
};

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  fail('FIRESTORE_EMULATOR_HOST no está definido. Ejecuta vía firebase emulators:exec (npm run test:e2e).', 2);
}

const run = (cmd, args, env = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: 'inherit',
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });

const waitForServer = async (url, timeoutMs = 180000) => {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: 'GET' });
      if (res.ok || res.status === 304 || res.status === 404) return true;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error(`[e2e] El servidor no respondió en ${url} dentro de ${timeoutMs} ms (${lastErr}).`);
  return false;
};

const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ug-us-'));
fs.chmodSync(artifactDir, 0o700);
const manifestPath = path.join(artifactDir, 'manifest.json');
const publicKeyPath = path.join(artifactDir, 'public.pem');

console.log(`[e2e] Artefactos desechables en ${artifactDir}`);

const { publicKeyPem, privateKeyPem } = generateTestKeyPair();
const manifest = buildManifest();
manifest.tokens = buildTokenSet(privateKeyPem);
fs.writeFileSync(publicKeyPath, publicKeyPem, { mode: 0o600 });
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

console.log('[e2e] Sembrando datos sintéticos en el emulador…');
const seedResult = await seedSyntheticData();
console.log(`[e2e] Semilla OK: ${seedResult.personas} personas, ${seedResult.cuentas} cuentas`);

const serverEnv = {
  PORT: String(PORT),
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: E2E_PROJECT_ID,
  GCLOUD_PROJECT: E2E_PROJECT_ID,
  E2E_PUBLIC_KEY_PATH: publicKeyPath,
  E2E_ARTIFACT_DIR: artifactDir,
  // Solo el servidor desechable de pruebas abre la CSP a los orígenes del emulador local:
  E2E_FIREBASE_EMULATORS_CSP: 'http://127.0.0.1:8080,http://127.0.0.1:9099',
  // Sin credenciales de Google en ningún momento:
  GOOGLE_APPLICATION_CREDENTIALS: '',
  FIREBASE_SERVICE_ACCOUNT_JSON: '',
};

console.log('[e2e] Levantando servidor de pruebas en 127.0.0.1:' + PORT + '…');
const server = spawn('npx', ['tsx', 'tests/e2e/e2eServer.ts'], {
  cwd: ROOT,
  env: { ...process.env, ...serverEnv },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: process.platform !== 'win32',
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d.toString()));
server.stderr.on('data', (d) => (serverLog += d.toString()));

const stopServer = () => {
  if (!server.pid) return;
  try {
    if (process.platform === 'win32') server.kill('SIGTERM');
    else process.kill(-server.pid, 'SIGTERM');
  } catch { /* El proceso ya terminó. */ }
};

const shutdown = (code) => {
  try {
    stopServer();
  } catch {
    // ya estaba muerto
  }
  process.exit(code);
};
process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));

const up = await waitForServer(BASE_URL, 180000);
if (!up) {
  console.error('[e2e] Log del servidor:\n' + serverLog.split('\n').slice(-40).join('\n'));
  shutdown(3);
}
// Diagnóstico previo de reglas y autenticación con claves sintéticas.
try {
  const base = `http://127.0.0.1:8080/v1/projects/${E2E_PROJECT_ID}/databases/(default)/documents`;
  const adminToken = manifest.tokens['e2eadmin'].idToken;
  for (const path of ['cuentas/e2e-uid-admin', 'auth_links/e2e-uid-admin']) {
    const r = await fetch(`${base}/${path}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const t = await r.text();
    console.error(`[probe] GET ${path} -> ${r.status} :: ${t.slice(0, 300)}`);
  }
  const rq = await fetch(`${base}:runQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'cuentas' }], limit: 3 } }),
  });
  const rqBody = await rq.text();
  console.error(`[probe] runQuery cuentas (limit 3) -> ${rq.status} :: bytes=${rqBody.length} :: ${rqBody.slice(0, 200)}`);
  const loginProbe = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ firebaseIdToken: adminToken }),
  });
  const loginBody = await loginProbe.text();
  let summarized = loginBody.slice(0, 500);
  try {
    const j = JSON.parse(loginBody);
    summarized = JSON.stringify({ success: j.success, code: j.code, error: j.error, cuentaUid: j?.cuenta?.uid, rol: j?.cuenta?.rol });
  } catch { /* conservar recorte */ }
  console.error(`[probe] POST /api/auth/login (admin) -> ${loginProbe.status} :: ${summarized}`);
} catch (probeErr) {
  console.error('[probe] error:', probeErr?.message || probeErr);
}

console.log('[e2e] Servidor listo. Ejecutando Playwright…');

const playwrightArgs = ['playwright', 'test', '--config', 'playwright.config.ts'];
if (process.env.E2E_GREP) playwrightArgs.push('--grep', process.env.E2E_GREP);
const exitCode = await run('npx', playwrightArgs, {
  E2E_BASE_URL: BASE_URL,
  E2E_ARTIFACT_DIR: artifactDir,
  E2E_PROJECT_ID,
});

try {
  stopServer();
  await new Promise((r) => setTimeout(r, 1500));
} catch {
  // ignorado
}

if (exitCode === 0) {
  try {
    fs.rmSync(artifactDir, { recursive: true, force: true });
    console.log('[e2e] Artefactos desechables eliminados.');
  } catch {
    console.log('[e2e] Artefactos conservados en:', artifactDir);
  }
} else {
  console.error('[e2e] SERVER-LOG:', serverLog.split('\n').slice(-45).join(' ~ ').slice(-9000));
  console.log('[e2e] FALLÓ Playwright. Artefactos conservados para depurar en:', artifactDir);
}
process.exit(exitCode);
