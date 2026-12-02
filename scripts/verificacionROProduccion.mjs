#!/usr/bin/env node
/**
 * VERIFICACIÓN DE SOLO LECTURA DE PRODUCCIÓN — incidencia «app vacía» (2026-12-02)
 *
 * Qué hace (y SOLO esto):
 *   1. Comprueba que existe la base de datos nombrada de producción (metadatos).
 *   2. Ejecuta agregaciones COUNT (documents:runAggregationQuery) por colección/collection group.
 *   3. Ejecuta agregaciones COUNT con filtros (activo==true, rol==..., versión v4, personaId no nulo).
 *   4. Imprime un resumen JSON agregado. NUNCA imprime documentos, campos personales ni UID.
 *
 * Garantías de seguridad del informe:
 *   - Toda respuesta HTTP != 2xx, incompleta o con aggregateFields ausente/ inválido
 *     se registra como ERROR y PENALIZA la puerta de éxito de TODAS las consultas (primarias y secundarias).
 *   - exit 0 solo cuando las 21 colecciones + 2 collection groups + 11 agregados devuelven entero >= 0
 *     y los metadatos confirman la base nombrada. cuentas/personas/cuadrantes == 0 => PARADA (exit 4);
 *     cualquier error o respuesta incompleta en CUALQUIER consulta (o metadatos no confirmados) => exit 3.
 *   - La base nombrada debe confirmarse por metadatos; si falla, la verificación NO es satisfactoria.
 *
 * Qué NO hace:
 *   - Ninguna escritura (solo POST :runAggregationQuery y GET de metadatos).
 *   - No toca Auth, no lee reglas desplegadas, no autentica como usuario de la app.
 *
 * Uso (máquina del propietario, Google Cloud autenticado con permisos de lectura Firestore):
 *   export GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)"
 *   node scripts/verificacionROProduccion.mjs
 *
 * Nota: gcloud (IAM) opera por DEBAJO de las reglas de Firestore; detecta datos aunque la app
 * los vea vacíos por el gate de reglas. No valida aislamiento ni permisos de usuario.
 */

const PROJECT_ID = process.env.VERIFY_PROJECT_ID || 'startup-sanctuary-sln7n';
const DATABASE_ID =
  process.env.VERIFY_DATABASE_ID ||
  'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13';

const token = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
if (!token) {
  console.error('ERROR: falta GOOGLE_OAUTH_ACCESS_TOKEN. Ejecuta:');
  console.error('  export GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)"');
  process.exit(2);
}

const FIRESTORE_V1 = 'https://firestore.googleapis.com/v1';

const request = async (url, { method = 'GET', body } = {}) => {
  const resp = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { parseError: text.slice(0, 200) };
  }
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status} en ${method} ${url.split('?')[0]}`);
    err.status = resp.status;
    err.body = json;
    throw err;
  }
  return json;
};

const countQuery = (from, where) => ({
  structuredAggregationQuery: {
    aggregations: [{ alias: 'n', count: {} }],
    structuredQuery: {
      from,
      ...(where ? { where } : {}),
    },
  },
});

const field = (path, value, op = 'EQUAL') => ({
  fieldFilter: {
    field: { fieldPath: path },
    op,
    value: typeof value === 'boolean' ? { booleanValue: value } : { stringValue: String(value) },
  },
});

const isNotNull = (path) => ({
  unaryFilter: { op: 'IS_NOT_NULL', field: { fieldPath: path } },
});

const incompleteResponse = (detail) => {
  const err = new Error(`RESPUESTA_INCOMPLETA: ${detail}`);
  err.code = 'RESPUESTA_INCOMPLETA';
  return err;
};

const readCount = (json) => {
  const first = Array.isArray(json) ? json[0] : json;
  const raw = first?.result?.aggregateFields?.n?.integerValue;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw incompleteResponse('aggregateFields.n.integerValue ausente o mal tipada en la respuesta.');
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw incompleteResponse(`aggregateFields.n.integerValue no es un entero >= 0 (valor: ${JSON.stringify(raw)}).`);
  }
  return n;
};

const runCount = async (label, from, where) => {
  const url = `${FIRESTORE_V1}/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents:runAggregationQuery`;
  try {
    const json = await request(url, { method: 'POST', body: countQuery(from, where) });
    return { [label]: readCount(json) };
  } catch (err) {
    return { [label]: { error: err?.code || err?.status || 'request_failed', detail: err?.message } };
  }
};

const main = async () => {
  const summary = { project: PROJECT_ID, database: DATABASE_ID, checks: {} };

  // 0. Metadatos de la base nombrada (detecta base incorrecta/inexistente)
  try {
    const dbMeta = await request(
      `${FIRESTORE_V1}/projects/${PROJECT_ID}/databases/${DATABASE_ID}`
    );
    summary.databaseExists = Boolean(dbMeta?.name);
    summary.databaseType = dbMeta?.type || 'desconocido';
    summary.databaseState = dbMeta?.state || 'desconocido';
  } catch (err) {
    summary.databaseExists = false;
    summary.databaseType = 'desconocido';
    summary.databaseState = 'desconocido';
    summary.databaseError = { status: err?.status || 'request_failed', detail: err?.message };
  }

  const from = (id, allDescendants = false) => [{ collectionId: id, ...(allDescendants ? { allDescendants: true } : {}) }];

  // 1. Colecciones principales
  const collections = [
    'cuentas',
    'personas',
    'cuadrantes',
    'patrullas',
    'solicitudes_cambio',
    'notificaciones',
    'aceptaciones_proteccion_datos',
    'incidencias_ausencia',
    'ausencias_us',
    'imaginarias_activadas_us',
    'decisiones_alias',
    'propuestas_alias',
    'directorio_operativo',
    'respaldos_sistema',
    'auditLogs',
    'patrullas_audit',
    'auth_links',
    'configuracion_sistema',
    'ciclos',
    'documentos_cambios_firmados',
    'documentos_cambio_firmados',
  ];
  const parts = await Promise.all(collections.map((c) => runCount(c, from(c))));
  Object.assign(summary.checks, ...parts);

  // 2. Subcolección servicios (collection group)
  Object.assign(summary.checks, await runCount('servicios (collection group)', from('servicios', true)));
  Object.assign(summary.checks, await runCount('respaldos_sistema/fragmentos (collection group)', from('fragmentos', true)));

  // 3. Agregados operativos sin datos personales
  Object.assign(summary.checks, await runCount('cuentas activo==true', from('cuentas'), field('activo', true)));
  Object.assign(summary.checks, await runCount('cuentas accesoSuspendido==true', from('cuentas'), field('accesoSuspendido', true)));
  Object.assign(summary.checks, await runCount('cuentas rol==ADMIN', from('cuentas'), field('rol', 'ADMIN')));
  Object.assign(summary.checks, await runCount('cuentas rol==USUARIO', from('cuentas'), field('rol', 'USUARIO')));
  Object.assign(summary.checks, await runCount('cuentas tipoServicio==GUARDIA', from('cuentas'), field('tipoServicio', 'GUARDIA')));
  Object.assign(summary.checks, await runCount('cuentas tipoServicio==US', from('cuentas'), field('tipoServicio', 'US')));
  Object.assign(summary.checks, await runCount('cuentas personaId isNotNull', from('cuentas'), isNotNull('personaId')));
  Object.assign(summary.checks, await runCount('personas activo==true', from('personas'), field('activo', true)));
  Object.assign(summary.checks, await runCount('cuadrantes tipoServicio==GUARDIA', from('cuadrantes'), field('tipoServicio', 'GUARDIA')));
  Object.assign(summary.checks, await runCount('cuadrantes tipoServicio==US', from('cuadrantes'), field('tipoServicio', 'US')));
  Object.assign(summary.checks, await runCount('aceptaciones_proteccion_datos version v4', from('aceptaciones_proteccion_datos'), field('version', '2026-11-27-v4')));

  console.log(JSON.stringify(summary, null, 2));

  // Puerta de éxito estricta: TODA consulta prevista (primaria o secundaria) debe devolver
  // un entero >= 0. Cualquier objeto {error: ...}, valor ausente, null o no entero invalida
  // la verificación global. Los ceros solo penalizan a las 3 colecciones principales (exit 4).
  const isValidCount = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  const principal = ['cuentas', 'personas', 'cuadrantes'];
  const errores = Object.entries(summary.checks)
    .filter(([, v]) => !isValidCount(v)) // cubre {error: ...} y respuestas incompletas/nulas
    .map(([k]) => k);
  const vacios = principal.filter((k) => isValidCount(summary.checks[k]) && summary.checks[k] === 0);

  // La base nombrada debe existir y estar accesible; si no, la verificación NO es satisfactoria.
  if (summary.databaseExists !== true) {
    errores.push('(metadatos de la base nombrada)');
  }

  if (errores.length) {
    console.error('\n[ATENCIÓN] Fallos de permiso o lectura (o respuestas incompletas) en: ' + errores.join(', '));
    console.error('[RESULTADO] NO VERIFICADO. No continuar con publicación/fusión/despliegue.');
    process.exit(3);
  }
  if (vacios.length) {
    console.error('\n[CONDICIÓN DE PARADA] Colecciones principales VACÍAS: ' + vacios.join(', '));
    process.exit(4);
  }
  console.error('\n[OK] Colecciones principales con documentos. Adjuntar esta salida al informe.');
};

main().catch((err) => {
  console.error('[FAIL] verificacionROProduccion:', err?.message || err);
  process.exit(1);
});
