#!/usr/bin/env node
/**
 * Publicación verificable de firestore.rules en la base Firestore nombrada.
 *
 * Motivo: Vercel despliega la aplicación, pero NUNCA publica las reglas.
 * La incidencia de los 39 usuarios se produjo porque el código retiró el
 * bloqueo del Aviso de Privacidad y las reglas desplegadas siguieron
 * exigiéndolo. Este script usa la API oficial de Firebase Rules con una
 * cuenta de servicio y verifica el contenido publicado antes de salir.
 *
 * Seguridad:
 * - No lee ni escribe documentos de Firestore.
 * - No imprime claves, tokens ni contenido de reglas.
 * - Compila antes de crear el ruleset; si hay errores, no publica.
 * - Tras publicar, descarga el ruleset y exige igualdad exacta con el archivo.
 *
 * Variables:
 *   FIREBASE_SERVICE_ACCOUNT_JSON  JSON de cuenta de servicio (o)
 *   GOOGLE_APPLICATION_CREDENTIALS ruta a ese JSON
 *   FIREBASE_RULES_PROJECT_ID      por defecto startup-sanctuary-sln7n
 *   FIRESTORE_DATABASE_ID          base nombrada del proyecto
 *
 * Uso:
 *   node scripts/deployFirestoreRules.mjs [--dry-run] [--file firestore.rules]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PROJECT_ID = 'startup-sanctuary-sln7n';
const DEFAULT_DATABASE_ID = 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13';
const RULES_API = 'https://firebaserules.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const TIMEOUT_MS = 30_000;

function parseArgs(argv) {
  const args = { dryRun: false, file: 'firestore.rules' };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--file' && argv[i + 1]) {
      args.file = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Uso: node scripts/deployFirestoreRules.mjs [--dry-run] [--file firestore.rules]');
      process.exit(0);
    } else {
      throw new Error(`Argumento no reconocido: ${argv[i]}`);
    }
  }
  return args;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function readServiceAccount() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (inline) return JSON.parse(inline);
  const file = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  throw new Error(
    'Falta credencial de despliegue: define FIREBASE_SERVICE_ACCOUNT_JSON o GOOGLE_APPLICATION_CREDENTIALS.'
  );
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = String(body?.error?.message || `HTTP ${response.status}`).slice(0, 300);
    throw new Error(`Firebase Rules API ${response.status}: ${detail}`);
  }
  return body;
}

async function getAccessToken(serviceAccount) {
  const clientEmail = String(serviceAccount.client_email || '').trim();
  const privateKey = String(serviceAccount.private_key || '').trim();
  if (!clientEmail || !privateKey) {
    throw new Error('La cuenta de servicio no contiene client_email/private_key válidos.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iss: clientEmail,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now - 5,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${payload}`;
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(unsigned, 'utf8'), privateKey)
    .toString('base64url');
  const assertion = `${unsigned}.${signature}`;
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const token = await fetchJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!token?.access_token) throw new Error('Google no devolvió access_token.');
  return String(token.access_token);
}

function rulesFiles(fileName, content) {
  return { files: [{ name: path.basename(fileName), content }] };
}

function releaseIdFor(databaseId) {
  // Misma nomenclatura que firebase-tools: cloud.firestore[/<databaseId>].
  return databaseId && databaseId !== '(default)'
    ? `cloud.firestore/${databaseId}`
    : 'cloud.firestore';
}

async function findRelease(projectId, releaseId, token) {
  const targetSuffix = `/releases/${releaseId}`;
  let pageToken = '';
  do {
    const url = new URL(`${RULES_API}/projects/${encodeURIComponent(projectId)}/releases`);
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const page = await fetchJson(url, { headers: { Authorization: `Bearer ${token}` } });
    const releases = Array.isArray(page?.releases) ? page.releases : [];
    const found = releases.find((r) => String(r?.name || '').endsWith(targetSuffix));
    if (found) return found;
    pageToken = String(page?.nextPageToken || '');
  } while (pageToken);
  return null;
}

async function main() {
  const args = parseArgs(process.argv);
  const projectId = (process.env.FIREBASE_RULES_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
  const databaseId = (process.env.FIRESTORE_DATABASE_ID || DEFAULT_DATABASE_ID).trim();
  const filePath = path.resolve(process.cwd(), args.file);
  const content = fs.readFileSync(filePath, 'utf8');
  const localSha256 = sha256(content);
  const releaseId = releaseIdFor(databaseId);

  if (args.dryRun) {
    console.log(
      JSON.stringify({
        mode: 'dry-run',
        projectId,
        databaseId,
        releaseId,
        file: path.basename(filePath),
        localSha256,
      })
    );
    return;
  }

  const serviceAccount = readServiceAccount();
  const token = await getAccessToken(serviceAccount);
  const source = rulesFiles(filePath, content);

  // 1) Compilación/validación previa: nunca publica un ruleset inválido.
  const test = await fetchJson(
    `${RULES_API}/projects/${encodeURIComponent(projectId)}:test`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ source }),
    }
  );
  const issues = Array.isArray(test?.issues) ? test.issues : [];
  const errors = issues.filter((i) => String(i?.severity || '').toUpperCase() === 'ERROR');
  if (errors.length > 0) {
    const summary = errors
      .slice(0, 10)
      .map((i) => `${i?.sourcePosition?.line ?? '?'}:${i?.sourcePosition?.column ?? '?'} ${i?.description || 'ERROR'}`)
      .join(' | ');
    throw new Error(`firestore.rules no compila (${errors.length} errores): ${summary}`);
  }

  // 2) Crear ruleset.
  const created = await fetchJson(
    `${RULES_API}/projects/${encodeURIComponent(projectId)}/rulesets`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ source }),
    }
  );
  const rulesetName = String(created?.name || '');
  if (!rulesetName) throw new Error('La API no devolvió el nombre del ruleset creado.');

  // 3) Publicar/actualizar el release de la base nombrada.
  const existingRelease = await findRelease(projectId, releaseId, token);
  const fullReleaseName = `projects/${projectId}/releases/${releaseId}`;
  if (existingRelease) {
    await fetchJson(
      `${RULES_API}/projects/${encodeURIComponent(projectId)}/releases/${releaseId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ release: { name: fullReleaseName, rulesetName } }),
      }
    );
  } else {
    await fetchJson(`${RULES_API}/projects/${encodeURIComponent(projectId)}/releases`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: fullReleaseName, rulesetName }),
    });
  }

  // 4) Verificación posterior: release apunta al ruleset y el contenido es idéntico.
  const publishedRelease = await findRelease(projectId, releaseId, token);
  if (!publishedRelease || publishedRelease.rulesetName !== rulesetName) {
    throw new Error('La verificación posterior no encontró el release apuntando al ruleset publicado.');
  }
  const publishedRuleset = await fetchJson(`${RULES_API}/${rulesetName}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const publishedFiles = Array.isArray(publishedRuleset?.source?.files)
    ? publishedRuleset.source.files
    : [];
  const published = publishedFiles.find((f) => f?.name === path.basename(filePath));
  const publishedContent = String(published?.content || '');
  const publishedSha256 = sha256(publishedContent);
  if (publishedSha256 !== localSha256) {
    throw new Error(
      `Contenido publicado distinto del archivo local (local=${localSha256}, publicado=${publishedSha256}).`
    );
  }

  console.log(
    JSON.stringify({
      success: true,
      projectId,
      databaseId,
      releaseId,
      rulesetName,
      rulesSha256: localSha256,
      verified: true,
      warnings: issues.filter((i) => String(i?.severity || '').toUpperCase() === 'WARNING').length,
    })
  );
}

main().catch((error) => {
  console.error(`[deploy-firestore-rules] ${String(error?.message || error)}`);
  process.exit(1);
});