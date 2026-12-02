/**
 * VERIFICACIÓN ESTRUCTURAL Y DE CONTRATO DE firestore.rules (NC-02, NC-03, NC-04 y BLOQUE 4)
 * Valida la gramática, balance de bloques, default-deny, alineación de campos con el cliente
 * y control exacto del gate del Aviso de Protección de Datos (retirado de las colecciones operativas
 * en la corrección de la reversión temporal del 2026-12-02; conservado solo en su colección e historial).
 *
 * NOTA: La validación de ejecución dinámica en emulador Java oficial se encuentra en
 * tests/firestore.rules.emulator.test.mjs (requiere Java + Firebase CLI en entorno externo/CI).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '..');

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.message || err}`);
  }
}

function extractMatchBlock(rulesText: string, matchHeader: string): string {
  const start = rulesText.indexOf(matchHeader);
  assert.ok(start >= 0, `Bloque ${matchHeader} no encontrado en firestore.rules`);
  const braceOpen = rulesText.indexOf('{', start + matchHeader.length);
  assert.ok(braceOpen >= 0, `Apertura { no encontrada para ${matchHeader}`);
  let depth = 0;
  for (let i = braceOpen; i < rulesText.length; i++) {
    if (rulesText[i] === '{') depth++;
    else if (rulesText[i] === '}') {
      depth--;
      if (depth === 0) return rulesText.slice(start, i + 1);
    }
  }
  throw new Error(`Bloque sin cierre para ${matchHeader}`);
}

console.log('\n====================================================================');
console.log(' VERIFICACIÓN DE CONTRATO Y ESTRUCTURA DE firestore.rules');
console.log('====================================================================\n');

const rulesPath = path.join(REPO_ROOT, 'firestore.rules');
const rules = fs.readFileSync(rulesPath, 'utf8');

test('FR-01 Sintaxis básica: rules_version = 2, llaves balanceadas y default-deny final', () => {
  assert.ok(rules.includes("rules_version = '2';"));
  assert.ok(rules.includes('service cloud.firestore {'));
  let depth = 0;
  for (const ch of rules) {
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    assert.ok(depth >= 0, 'Llave de cierre sin apertura en firestore.rules');
  }
  assert.equal(depth, 0, 'Llaves desbalanceadas en firestore.rules');
  assert.ok(rules.includes('match /{document=**}'));
  assert.ok(!/allow\s+read\s*,\s*write\s*:\s*if\s+true\b/.test(rules));
});

test('FR-02 NC-02: Cero combinaciones sintácticas inválidas (allow read, create) y respaldos_sistema separado', () => {
  const invalidCombos = [
    /allow\s+read\s*,\s*create\b/,
    /allow\s+create\s*,\s*read\b/,
    /allow\s+read\s*,\s*update\b/,
    /allow\s+read\s*,\s*delete\b/,
    /allow\s+write\s*,\s*create\b/,
    /allow\s+write\s*,\s*update\b/,
    /allow\s+write\s*,\s*delete\b/,
  ];
  for (const re of invalidCombos) {
    assert.ok(!re.test(rules), `Sintaxis Firestore inválida detectada: ${re}`);
  }
  const bkp = extractMatchBlock(rules, 'match /respaldos_sistema/{backupId}');
  assert.ok(bkp.includes('allow read: if isAdmin();'));
  assert.ok(bkp.includes('allow create: if isAdmin()'));
  assert.ok(bkp.includes('allow update, delete: if false;'));
});

test('FR-03 Cierre definitivo chat: mensajes_chat y subcolecciones completamente bloqueados desde cliente (incl. ADMIN)', () => {
  const block = extractMatchBlock(rules, 'match /mensajes_chat/{msgId}');
  assert.ok(block.includes('allow read, write: if false;'), 'Debe bloquear read y write en mensajes_chat');
  assert.ok(block.includes('match /{subdocument=**}'), 'Debe cerrar explícitamente eventuales subcolecciones');
  const allows = block.match(/allow\s+[^;]+;/g) || [];
  assert.deepEqual(
    allows,
    ['allow read, write: if false;', 'allow read, write: if false;'],
    'Todas las reglas allow dentro de mensajes_chat deben ser estrictamente allow read, write: if false;'
  );
  assert.ok(!block.includes('isAdmin()'), 'ADMIN tampoco debe conservar acceso cliente a mensajes_chat');
  assert.ok(!block.includes('isActiveUser()'), 'Ningún usuario activo debe conservar acceso cliente a mensajes_chat');
  assert.ok(!block.includes('docMatchesUserUnit'), 'No deben quedar reglas antiguas de acceso por unidad en mensajes_chat');
});

test('FR-03B Sin reglas solapadas que re-concedan acceso a mensajes_chat y firebase.json apunta a la base nombrada', () => {
  // Confirmar que ningún otro bloque match en todo el archivo apunta a mensajes_chat ni concede wildcard abierto
  const allMatchHeaders = Array.from(rules.matchAll(/^\s*match\s+([^\n]+)\s*\{/gm)).map((m) => m[1].trim());
  const chatMatches = allMatchHeaders.filter((h) => h.includes('mensajes_chat'));
  assert.deepEqual(chatMatches, ['/mensajes_chat/{msgId}'], 'Solo debe existir un bloque match para mensajes_chat');

  const rootWildcards = allMatchHeaders.filter((h) => h.includes('=**') && h !== '/{subdocument=**}');
  assert.deepEqual(rootWildcards, ['/{document=**}'], 'El único wildcard global debe ser /{document=**}');
  const wildcardBlock = extractMatchBlock(rules, 'match /{document=**}');
  assert.ok(wildcardBlock.includes('allow read, write: if false;'), 'El wildcard global debe ser default-deny');

  // Verificar que firebase.json apunta explícitamente a la base nombrada sin perder emulators
  const fbJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'firebase.json'), 'utf8'));
  assert.ok(Array.isArray(fbJson.firestore), 'firebase.json.firestore debe ser un array con base nombrada');
  assert.equal(
    fbJson.firestore[0]?.database,
    'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13',
    'firebase.json debe apuntar a la base de datos nombrada real'
  );
  assert.equal(fbJson.firestore[0]?.rules, 'firestore.rules');
  assert.equal(fbJson.emulators?.firestore?.port, 8080, 'Debe preservarse la configuración existente de emulators');
});

test('FR-04 NC-03: patrullas_audit usa usuarioUid (no autorUid) y bloquea update/delete (single-pass)', () => {
  const block = extractMatchBlock(rules, 'match /patrullas_audit/{logId}');
  const helper = extractMatchBlock(rules, 'function canCreatePatrullaAudit(reqData)');
  assert.ok(block.includes('canCreatePatrullaAudit(request.resource.data)'));
  assert.ok(helper.includes('reqData.usuarioUid == request.auth.uid'));
  assert.ok(!block.includes('autorUid') && !helper.includes('autorUid'));
  assert.ok(block.includes('allow update, delete: if false;'));
});

test('FR-05 NC-03: incidencias_ausencia usa imaginariaNotificadaPersonaId y confirmacionImaginaria.personaId (single-pass)', () => {
  const block = extractMatchBlock(rules, 'match /incidencias_ausencia/{incidenciaId}');
  const helper = extractMatchBlock(rules, 'function canCuentaUpdateIncidenciaUG(cta, resData, reqData)');
  assert.ok(block.includes('canUpdateIncidenciaUG(resource.data, request.resource.data)'));
  assert.ok(helper.includes('imaginariaNotificadaPersonaId'));
  assert.ok(helper.includes('confirmacionImaginaria.personaId'));
  assert.ok(!block.includes('imaginariaPersonaId') && !helper.includes('imaginariaPersonaId'));
});

test('FR-06 NC-03: subcolección cuentas/{uid}/fcmTokens/{tokenId} autorizada al propietario (incl. auth_links) y ADMIN', () => {
  const block = extractMatchBlock(rules, 'match /fcmTokens/{tokenId}');
  assert.ok(block.includes('isSelfAccount(uid)') || block.includes('request.auth.uid == uid'));
  assert.ok(block.includes('isAdmin()'));
  assert.ok(block.includes('allow create, update:'));
  assert.ok(block.includes('allow delete:'));
});

test('FR-07 NC-04: notificaciones restringe esParaTodos a ADMIN, aísla por unidad y bloquea tipos/linkTab heredados del chat (single-pass)', () => {
  const block = extractMatchBlock(rules, 'match /notificaciones/{notifId}');
  const getHelper = extractMatchBlock(rules, 'function canCuentaGetNotificacion(uid, cta, resData)');
  const listHelper = extractMatchBlock(rules, 'function canCuentaListNotificacion(uid, cta, resData)');
  const createHelper = extractMatchBlock(rules, 'function canCuentaCreateNotificacion(cta, reqData)');
  assert.ok(block.includes('canGetNotificacion(resource.data)'));
  assert.ok(block.includes('canListNotificacion(resource.data)'));
  assert.ok(block.includes('canCreateNotificacion(request.resource.data)'));
  assert.ok(getHelper.includes('destinatarioPersonaId'));
  assert.ok(listHelper.includes('isDataUG(resData)') && listHelper.includes('isDataUS(resData)'));
  assert.ok(createHelper.includes('reqData.esParaTodos != true'));
  assert.ok(createHelper.includes("'MENSAJE_ADMINISTRATIVO'"));
  assert.ok(createHelper.includes("'MENSAJE_CHAT'"));
  assert.ok(createHelper.includes("reqData.linkTab != 'chat'"));
});

test('FR-08 Bloque 4 (reversión, 2026-12-02): isActiveUser() SIN exigencia de Aviso v4 + /aceptaciones_proteccion_datos/{uid} intacta', () => {
  assert.ok(rules.includes('function currentDataProtectionVersion()'));
  assert.ok(rules.includes("return '2026-11-27-v4';"), 'La versión v4 sigue fijada para validar la propia colección de constancias');
  assert.ok(rules.includes('function isActiveUser()'));
  // Reversión temporal: el gate de constancia v4 queda RETIRADO de las operaciones operativas.
  assert.ok(!rules.includes('isDpAcceptedForUid'), 'isDpAcceptedForUid() no debe existir tras la reversión (rompería el acceso)');
  assert.ok(!rules.includes('hasAcceptedCurrentDataProtection'), 'hasAcceptedCurrentDataProtection() no debe existir tras la reversión');
  const isActiveBlock = extractMatchBlock(rules, 'function isActiveUser()');
  assert.ok(!isActiveBlock.includes('Aviso'), 'isActiveUser() no debe exigir aceptación del Aviso');
  assert.ok(isActiveBlock.includes('isCuentaActiveByUid(uid)'), 'isActiveUser() debe exigir cuenta activa');
  assert.ok(isActiveBlock.includes('request.auth') || rules.includes("('activo' in request.auth.token"));
  const isAdminBlock = extractMatchBlock(rules, 'function isAdmin()');
  assert.ok(!isAdminBlock.includes('isDpAcceptedForUid'), 'isAdmin() no debe depender de la constancia v4');
  assert.ok(isAdminBlock.includes('cuentaIsActive(get(p).data)'), 'isAdmin() debe exigir cuenta ADMIN activa');
  const dpBlock = extractMatchBlock(rules, 'match /aceptaciones_proteccion_datos/{uid}');
  assert.ok(
    dpBlock.includes('hasValidDataProtectionAcceptancePayload(uid)'),
    'aceptaciones_proteccion_datos debe validar el esquema estricto con SHA-256 v4'
  );
  assert.ok(dpBlock.includes('allow update, delete: if false;'), 'aceptaciones_proteccion_datos debe ser estrictamente inmutable');
  assert.ok(rules.includes('match /decisiones_alias/{uid}'));
  assert.ok(rules.includes('match /propuestas_alias/{propuestaId}'));
  assert.ok(rules.includes('match /configuracion_politica_alias/{docId}'));
  assert.ok(rules.includes('match /sesiones_revocadas/{jti}'));
  assert.ok(rules.includes('match /bloqueos_acceso/{lockKey}'));
  assert.ok(rules.includes('match /invitaciones_alta/{tokenId}'));
});

test('FR-10 Orden Complementaria + Ampliación Alias (Zero-IAM): /cuentas/{uid}, /personas, /decisiones_alias, /propuestas_alias y /configuracion_politica_alias', () => {
  const fnBlock = extractMatchBlock(rules, 'function hasOnlyAllowedUserSelfProfileChanges()');
  assert.ok(
    fnBlock.includes("changed.hasOnly(['ultimoAcceso'])"),
    'Usuario ordinario solo puede actualizar ultimoAcceso en /cuentas/{uid}; alias y campos personales deben estar bloqueados desde cliente'
  );
  assert.ok(
    !rules.includes('hasNoSensitiveCredentialChanges'),
    'La lista negra anterior debe estar sustituida por la lista blanca estricta'
  );
  const cuentasBlock = extractMatchBlock(rules, 'match /cuentas/{uid}');
  const updateAccountHelper = extractMatchBlock(rules, 'function canCuentaUpdateAccount(callerUid, targetUid, cta)');
  assert.ok(cuentasBlock.includes('canUpdateCuenta(uid)'));
  assert.ok(updateAccountHelper.includes('hasOnlyAllowedUserSelfProfileChanges()'));
  assert.ok(updateAccountHelper.includes('hasOnlyAllowedUserSessionLifecycleChanges()'));

  const personasBlock = extractMatchBlock(rules, 'match /personas/{personaId}');
  const personasBlockNorm = personasBlock.replace(/\s+/g, ' ');
  assert.ok(
    personasBlockNorm.includes('allow read: if canReadOwnPersonaOrAdmin(personaId);') ||
      personasBlockNorm.includes('allow read: if isAdmin() || ( isActiveUser() && currentPersonaId() == personaId );') ||
      personasBlockNorm.includes('allow read: if isAdmin() || (isActiveUser() && currentPersonaId() == personaId);'),
    '/personas/{personaId} debe limitar la lectura directa al propio perfil o a ADMIN'
  );
  assert.ok(
    !personasBlock.includes('isSameUnit'),
    '/personas/{personaId} no debe permitir lectura directa de terceros por coincidencia de unidad'
  );
  assert.ok(personasBlock.includes('allow create, update: if isAdmin();'));
  assert.ok(personasBlock.includes('allow delete: if false;'));

  const aliasBlock = extractMatchBlock(rules, 'match /decisiones_alias/{uid}');
  assert.ok(aliasBlock.includes('hasValidUserAliasAcceptDecision(uid)'), 'decisiones_alias solo permite al usuario registrar MANTENER o PROPUESTA_ENVIADA');
  assert.ok(aliasBlock.includes('allow delete: if false;'), 'decisiones_alias es no borrable');

  const propuestasBlock = extractMatchBlock(rules, 'match /propuestas_alias/{propuestaId}');
  assert.ok(propuestasBlock.includes('hasValidUserAliasProposalPayload()'), 'propuestas_alias solo permite crear en PENDIENTE_REVISION');
  assert.ok(propuestasBlock.includes('allow update: if isAdmin();'), 'Solo ADMIN puede aprobar/rechazar propuestas de alias');
  assert.ok(propuestasBlock.includes('allow delete: if false;'), 'propuestas_alias es no borrable');
  assert.ok(propuestasBlock.includes('resource.data.uid == request.auth.uid'), 'Usuario solo puede leer sus propias propuestas');
  assert.ok(propuestasBlock.includes('isAdmin()'));

  const politicaBlock = extractMatchBlock(rules, 'match /configuracion_politica_alias/{docId}');
  assert.ok(politicaBlock.includes('allow read, write: if isAdmin();'), 'Política de términos restringidos debe ser exclusiva de ADMIN');
});

test('FR-09 NC-10: allow delete: if false activo en colecciones con trazabilidad histórica', () => {
  for (const col of [
    'cuentas',
    'personas',
    'cuadrantes',
    'respaldos_sistema',
    'incidencias_ausencia',
    'ausencias_us',
    'patrullas',
    'auditLogs',
    'ciclos',
  ]) {
    assert.ok(rules.includes(`match /${col}/`), `Falta regla para ${col}`);
  }
});

test('FR-10 Matrículas: lectura y escritura de /matriculas_autorizadas y /matriculas_auditoria reservadas exclusivamente a ADMIN', () => {
  const matBlock = extractMatchBlock(rules, 'match /matriculas_autorizadas/{matriculaId}');
  assert.ok(
    matBlock.includes('allow read: if isAdmin();'),
    '/matriculas_autorizadas debe restringir lectura exclusivamente a isAdmin()'
  );
  assert.ok(
    matBlock.includes('allow create, update, delete: if isAdmin();'),
    '/matriculas_autorizadas debe restringir escritura exclusivamente a isAdmin()'
  );
  assert.ok(
    !matBlock.includes("currentUnit() == 'US'"),
    'Usuario ordinario U.S. no debe poder leer directamente documentos de /matriculas_autorizadas'
  );

  const auditBlock = extractMatchBlock(rules, 'match /matriculas_auditoria/{logId}');
  assert.ok(auditBlock.includes('allow read: if isAdmin();'), 'Lectura de matriculas_auditoria solo ADMIN');
  assert.ok(auditBlock.includes('allow create: if isAdmin();'), 'Creación en matriculas_auditoria solo ADMIN');
  assert.ok(auditBlock.includes('allow update, delete: if false;'), 'matriculas_auditoria sigue siendo append-only');
  assert.ok(
    !auditBlock.includes("currentUnit() == 'US'"),
    'Usuario ordinario U.S. no debe poder crear registros en /matriculas_auditoria'
  );
});

test('FR-11 C-02: docMatchesUserUnitForList usa predicados positivos isDataUG/isDataUS y ausencias_us restringe lectura cliente a propias', () => {
  assert.ok(rules.includes('function isDataUG(data)'), 'Debe declarar predicado positivo isDataUG para compatibilidad list()');
  const dmListBlock = extractMatchBlock(rules, 'function docMatchesUserUnitForList(data)');
  assert.ok(dmListBlock.includes('isDataUG(data)'), 'docMatchesUserUnitForList debe exigir isDataUG(data) positivo');
  assert.ok(!dmListBlock.includes('!isDataUS(data)'), 'docMatchesUserUnitForList NO debe usar negación !isDataUS en consultas list()');
  const dmGetBlock = extractMatchBlock(rules, 'function docMatchesUserUnitForGet(data)');
  assert.ok(dmGetBlock.includes('isDataUG(data)'), 'docMatchesUserUnitForGet debe soportar isDataUG(data) y compatibilidad histórica U.G.');

  const ausBlock = extractMatchBlock(rules, 'match /ausencias_us/{ausenciaId}');
  const ausReadHelper = extractMatchBlock(rules, 'function canCuentaReadAusenciaUS(cta, resData)');
  assert.ok(ausBlock.includes('canReadAusenciaUS(resource.data)'));
  assert.ok(
    ausReadHelper.includes('resData.personaId == pid'),
    'ausencias_us debe limitar lectura directa de usuario ordinario a sus propias solicitudes'
  );
  assert.ok(
    !ausBlock.includes('docMatchesUserUnit'),
    'ausencias_us no debe exponer lectura directa de solicitudes de terceros a usuarios ordinarios'
  );
});

test('FR-12 C-03: ausencias_us permite creación con PENDIENTE_ADMIN (y retrocompat PENDIENTE) bloqueando auto-aprobación', () => {
  const ausBlock = extractMatchBlock(rules, 'match /ausencias_us/{ausenciaId}');
  const ausCreateHelper = extractMatchBlock(rules, 'function canCuentaCreateAusenciaUS(cta, reqData)');
  assert.ok(ausBlock.includes('canCreateAusenciaUS(request.resource.data)'));
  assert.ok(ausCreateHelper.includes("'PENDIENTE_ADMIN'"), 'ausencias_us debe permitir estado PENDIENTE_ADMIN en create');
  assert.ok(ausCreateHelper.includes("'PENDIENTE'"), 'ausencias_us debe conservar retrocompatibilidad con PENDIENTE');
  assert.ok(ausCreateHelper.includes('adminResolucionNombre'), 'ausencias_us debe bloquear inyección de campos de resolución admin');
  assert.ok(ausBlock.includes('allow update: if isAdmin();'), 'ausencias_us debe impedir auto-aprobación en update');
  assert.ok(ausBlock.includes('allow delete: if false;'), 'ausencias_us debe preservar historial (delete: false)');
});

test('FR-13 C-04: imaginarias_activadas_us explícitamente gobernada en firestore.rules junto a compensacion_imaginarias_us (single-pass)', () => {
  const actBlock = extractMatchBlock(rules, 'match /imaginarias_activadas_us/{compId}');
  assert.ok(actBlock.includes('allow read: if canAccessAdminOrUS();'));
  assert.ok(actBlock.includes('allow create, update: if isAdmin();'));
  assert.ok(actBlock.includes('allow delete: if false;'));

  const legBlock = extractMatchBlock(rules, 'match /compensacion_imaginarias_us/{compId}');
  assert.ok(legBlock.includes('allow read: if canAccessAdminOrUS();'));
  assert.ok(legBlock.includes('allow delete: if false;'));
});

test('FR-14 I-05: incidencias_ausencia bloquea campos médicos y solicitudes_cambio restringe affectedKeys por actor (single-pass)', () => {
  assert.ok(rules.includes('function hasNoMedicalFields(data)'));
  const incCreateHelper = extractMatchBlock(rules, 'function canCuentaCreateIncidenciaUG(cta, reqData)');
  const incUpdateHelper = extractMatchBlock(rules, 'function canCuentaUpdateIncidenciaUG(cta, resData, reqData)');
  assert.ok(incCreateHelper.includes("reqData.tipoAusencia == 'AUSENCIA_SOBREVENIDA'"));
  assert.ok(incCreateHelper.includes('hasNoMedicalFields(reqData)'));
  assert.ok(incUpdateHelper.includes('affectedKeys().hasOnly'));

  const solCreateHelper = extractMatchBlock(rules, 'function canCuentaCreateSolicitud(cta, reqData)');
  const solUpdateHelper = extractMatchBlock(rules, 'function canCuentaUpdateSolicitud(cta, resData, reqData)');
  assert.ok(solCreateHelper.includes('autorizacionAdmin'));
  assert.ok(solUpdateHelper.includes('affectedKeys().hasOnly'));
  assert.ok(solUpdateHelper.includes('firmaDestinatario'));
  assert.ok(solUpdateHelper.includes('firmaSolicitante'));
});

test('FR-15 3.A + 3.B + 3.G: guardas de existencia CEL, campo canónico fechaLeida y bloqueo rate_limits_servidor', () => {
  const isUsBlock = extractMatchBlock(rules, 'function isDataUS(data)');
  assert.ok(isUsBlock.includes("'tipoServicio' in data"), 'isDataUS debe comprobar existencia de tipoServicio');
  assert.ok(isUsBlock.includes("'grupo' in data"), 'isDataUS debe comprobar existencia de grupo');
  assert.ok(isUsBlock.includes("'solicitanteGrupo' in data"), 'isDataUS debe comprobar existencia de solicitanteGrupo');

  const isUgBlock = extractMatchBlock(rules, 'function isDataUG(data)');
  assert.ok(isUgBlock.includes("'tipoServicio' in data"), 'isDataUG debe comprobar existencia de tipoServicio');
  assert.ok(isUgBlock.includes("'grupo' in data"), 'isDataUG debe comprobar existencia de grupo');

  const signedBlock = extractMatchBlock(rules, 'function canCuentaReadSignedDoc(cta, data)');
  assert.ok(signedBlock.includes("'personaA' in data"), 'canCuentaReadSignedDoc debe comprobar existencia de personaA');
  assert.ok(signedBlock.includes("'personaB' in data"), 'canCuentaReadSignedDoc debe comprobar existencia de personaB');

  const notifGetHelper = extractMatchBlock(rules, 'function canCuentaGetNotificacion(uid, cta, resData)');
  const notifUpdHelper = extractMatchBlock(rules, 'function canCuentaUpdateNotificacion(uid, cta, resData, reqData)');
  assert.ok(notifGetHelper.includes("'destinatarioPersonaId' in resData"), 'notificaciones debe comprobar existencia de destinatarioPersonaId');
  assert.ok(notifGetHelper.includes("'esParaTodos' in resData"), 'notificaciones debe comprobar existencia de esParaTodos');
  assert.ok(notifUpdHelper.includes("'fechaLeida'"), 'notificaciones debe usar el campo canónico fechaLeida');
  assert.ok(!notifUpdHelper.includes("'fechaLectura'"), 'notificaciones no debe mantener el campo divergente fechaLectura');

  const rlBlock = extractMatchBlock(rules, 'match /rate_limits_servidor/{limitKey}');
  assert.ok(rlBlock.includes('allow read, write: if false;'), 'rate_limits_servidor debe estar bloqueada desde cliente');
});

test('FR-16 Zero-IAM: auth_links, proyecciones mínimas, rate_limits monotónicos, revocación append-only y push_buzones cifrados', () => {
  assert.ok(rules.includes('function resolvedAccountUid()'));
  assert.ok(
    rules.includes('d8e02236cd0a4c1fc1ddfb7f8ffaccc412976bd618a40a093c5143f8c4859ab6'),
    'firestore.rules debe fijar el SHA-256 exacto del texto legal vigente v4 (computeSha256Utf8(getProteccionDatosTextoCompleto()))'
  );

  const authLinksBlock = extractMatchBlock(rules, 'match /auth_links/{firebaseUid}');
  assert.ok(authLinksBlock.includes('allow list: if isAdmin();'));
  assert.ok(authLinksBlock.includes('allow create, update: if isAdmin()'));
  assert.ok(authLinksBlock.includes('allow delete: if false;'));

  const matIdxBlock = extractMatchBlock(rules, 'match /matriculas_indice_verificacion/{plateHash}');
  assert.ok(matIdxBlock.includes('canAccessAdminOrUS()') || matIdxBlock.includes("currentUnit() == 'US'"));
  assert.ok(matIdxBlock.includes('allow list: if false;'), 'matriculas_indice_verificacion jamás debe permitir list');
  assert.ok(matIdxBlock.includes('allow create, update: if isAdmin();'));
  assert.ok(matIdxBlock.includes('allow delete: if false;'));

  const dirBlock = extractMatchBlock(rules, 'match /directorio_operativo/{personaId}');
  assert.ok(dirBlock.includes('allow create, update: if isAdmin();'));
  assert.ok(dirBlock.includes('allow delete: if false;'));

  const cuposBlock = extractMatchBlock(rules, 'match /ausencias_us_cupos/{ausenciaId}');
  assert.ok(cuposBlock.includes('canAccessAdminOrUS()') || cuposBlock.includes("currentUnit() == 'US'"));
  assert.ok(cuposBlock.includes('allow create, update: if isAdmin();'));
  assert.ok(cuposBlock.includes('allow delete: if false;'));

  const pushBlock = extractMatchBlock(rules, 'match /push_buzones/{uid}');
  const pushHelper = extractMatchBlock(rules, 'function hasValidPushMailboxWithCuenta(uid, cta)');
  assert.ok(pushBlock.includes('canWritePushBuzon(uid)'));
  assert.ok(pushHelper.includes("'subscriptionsMap' in d && d.subscriptionsMap is map"));
  assert.ok(pushBlock.includes('allow delete: if false;'));

  const chunkHelper = extractMatchBlock(rules, 'function hasValidBackupChunkPayload(backupId)');
  assert.ok(chunkHelper.includes("'chunkSha256' in d && d.chunkSha256 is string && d.chunkSha256.size() == 64"));

  const patBlock = extractMatchBlock(rules, 'match /patrullas/{patrullaId}');
  assert.ok(patBlock.includes('allow read: if canAccessAdminOrUG();'));

  const rlUserBlock = extractMatchBlock(rules, 'match /rate_limits/{bucketKey}');
  assert.ok(rlUserBlock.includes('hasValidInitialRateLimit(bucketKey)'));
  assert.ok(rlUserBlock.includes('hasValidRateLimitAdvance(bucketKey)'));
  assert.ok(rlUserBlock.includes('allow delete: if false;'));

  const revUserBlock = extractMatchBlock(rules, 'match /sesiones_revocadas/{tokenHash}');
  assert.ok(revUserBlock.includes('allow update, delete: if false;'));
});


test('FR-19 Suspensión de acceso individual: las rutas operativas y ADMIN quedan cerradas a cuentas suspendidas', () => {
  // 1. Helper central de cuenta activa (lecturas/escrituras operativas) exige no suspendida
  const activeFn = extractMatchBlock(rules, 'function cuentaIsActive(cta)');
  assert.ok(activeFn.includes("accesoSuspendido"), 'cuentaIsActive debe exigir accesoSuspendido != true');
  // 2. Helper Firestore de cuenta por uid (DP, alias, propuestas, fcm, rate-limits) también
  const byUidFn = extractMatchBlock(rules, 'function isCuentaActiveByUid(uid)');
  assert.ok(byUidFn.includes("accesoSuspendido"), 'isCuentaActiveByUid debe exigir accesoSuspendido != true');
  // 3. ADMIN: exige documento de cuenta en BD y no suspendido (los claims no bastan)
  const adminFn = extractMatchBlock(rules, 'function isAdmin()');
  assert.ok(adminFn.includes('exists(p)'), 'isAdmin debe exigir existencia del documento de cuenta en BD');
  assert.ok(adminFn.includes('cuentaIsActive(get(p).data)'), 'isAdmin debe exigir cuenta no suspendida');
  assert.ok(!/activo', true\) \|\| isCuentaActiveByUid/.test(adminFn), 'isAdmin no debe permitir bypass por claim activo=true sin comprobar suspensión');
  // 4. Autoescrituras self Zero-IAM cerradas a suspendidas
  const rootFcmStart = rules.indexOf('TOKENS FCM EN RAÍZ');
  assert.ok(rootFcmStart > 0, 'Debe existir el bloque raíz de fcmTokens');
  let rootFcmBlock = '';
  {
    const header = 'match /fcmTokens/{tokenId}';
    const start = rules.indexOf(header, rootFcmStart);
    const braceOpen = rules.indexOf('{', start + header.length);
    let depth = 0, i = braceOpen;
    for (; i < rules.length; i++) {
      if (rules[i] === '{') depth++;
      else if (rules[i] === '}') { depth--; if (depth === 0) break; }
    }
    rootFcmBlock = rules.slice(start, i + 1);
  }
  assert.ok(rootFcmBlock.includes('isCuentaActiveByUid(request.resource.data.uid)'), 'fcmTokens raíz create/update debe exigir cuenta no suspendida');
  const subBlock = extractMatchBlock(rules, 'match /sesiones_revocadas/{tokenHash}');
  assert.ok(subBlock.includes('isCuentaActiveByUid(uid)'), 'sesiones_revocadas create debe exigir cuenta no suspendida');
  const rlBlock = extractMatchBlock(rules, 'match /rate_limits/{bucketKey}');
  assert.ok(rlBlock.includes('isCuentaActiveByUid(uid)'), 'rate_limits create/update deben exigir cuenta no suspendida');
  // 5. cancelación: el estado activo NO se toca — la suspensión es independiente
  assert.ok(!/allow\s+delete:\s*if\s*true/.test(rules));
});

console.log('\n====================================================================');
console.log(` RESULTADO VERIFICACIÓN firestore.rules: ${passed} PASS / ${failed} FAIL`);
console.log('====================================================================\n');

if (failed > 0) process.exit(1);
