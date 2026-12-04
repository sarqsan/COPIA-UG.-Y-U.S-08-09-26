#!/usr/bin/env node
/**
 * Genera firestore.maintenance.rules a partir de firestore.rules.
 *
 * Invariantes:
 * - ADMIN conserva los permisos y validaciones de las reglas normales.
 * - Usuarios quedan bloqueados salvo el mínimo necesario para la sesión.
 * - No se alteran helpers ni la estructura.
 *
 * Uso:
 *   node scripts/generateMaintenanceRules.mjs [--check]
 *
 * --check no escribe y falla si el archivo generado no coincide.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'firestore.rules');
const TARGET = path.join(ROOT, 'firestore.maintenance.rules');

// Rutas mínimas para identificar la sesión existente. No permiten consultar
// datos operativos ni modificar perfiles o privilegios de usuarios ordinarios.
const HEADER = `// ============================================================================
// FIRESTORE RULES — MODO MANTENIMIENTO, ADMIN OPERATIVO
// ARCHIVO GENERADO POR scripts/generateMaintenanceRules.mjs
// Origen: firestore.rules (SHA-256: {{SHA256}})
// Las reglas ordinarias siguen aplicándose a ADMIN; las consultas y escrituras
// operativas de usuarios no ADMIN quedan denegadas. Excepciones de sesión:
// cuenta, vínculo y constancia propios; ciclo de sesión, revocaciones y auditoría.
// ============================================================================

`;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseAllowStatement(statement) {
  const match = statement.match(/^(\s*)allow\s+([^:]+):([\s\S]*)$/);
  if (!match) return null;
  const [, indent, opsRaw, rest] = match;
  const ops = opsRaw
    .split(',')
    .map((op) => op.trim())
    .filter(Boolean);
  const semicolonIndex = rest.indexOf(';');
  if (semicolonIndex < 0) return null;
  const rawCondition = rest.slice(0, semicolonIndex).trim();
  const condition = rawCondition.replace(/^if\s+/i, '').trim();
  const trailing = rest.slice(semicolonIndex + 1);
  return { indent, ops, condition, trailing };
}

function renderAllow(indent, ops, condition, trailing = '') {
  return `${indent}allow ${ops.join(', ')}: if ${condition};${trailing}`;
}

function maintenanceCondition(matchPath, ops, originalCondition) {
  const condition = originalCondition.replace(/\s+/g, ' ').trim();
  if (condition === 'false') return 'false';
  // La raíz puede contener una constancia histórica aún no archivada.
  // Durante mantenimiento no se sustituye hasta diseñar una transición atómica.
  if (matchPath === '/aceptaciones_proteccion_datos/{uid}' && ops.length === 1 && ops[0] === 'update') return 'false';
  // El usuario necesita saber qué cuenta le corresponde y cerrar sesión. No
  // conserva acceso a fichas, cuadrantes, patrullas ni otras rutas operativas.
  if (matchPath === '/cuentas/{uid}' && ops.length === 1 && ops[0] === 'read') {
    return originalCondition;
  }
  if (matchPath === '/auth_links/{firebaseUid}' && ops.length === 1 && ops[0] === 'get') {
    return originalCondition;
  }
  // El inicio de sesión consulta la constancia propia (sin modificarla), y
  // requiere leer y registrar revocaciones para no reutilizar tokens cerrados.
  if (matchPath === '/aceptaciones_proteccion_datos/{uid}' && ops.length === 1 && ops[0] === 'read') {
    return originalCondition;
  }
  if (matchPath === '/cuentas/{uid}/sesiones_revocadas/{tokenHash}' && ops.length === 1 && ['read', 'create'].includes(ops[0])) {
    return originalCondition;
  }
  // La auditoría validada y append-only recoge también intentos de acceso.
  if (matchPath === '/auditLogs/{logId}' && ops.length === 1 && ops[0] === 'create') {
    return originalCondition;
  }
  if (matchPath === '/cuentas/{uid}' && ops.length === 1 && ops[0] === 'update') {
    return `((isAdmin() && (${originalCondition})) || (isSignedIn() && isSelfAccount(uid) && isCuentaActiveByUid(uid) && hasOnlyAllowedUserSessionLifecycleChanges()))`;
  }
  // No se conceden permisos nuevos a ADMIN: se conserva la condición de la
  // regla normal, añadiendo la restricción de rol para todas las operaciones.
  return `isAdmin() && (${originalCondition})`;
}

function transformAllowStatements(source) {
  const lines = source.split('\n');
  const output = [];
  const matchStack = [];
  let i = 0;

  const currentMatchPath = () =>
    matchStack
      .map((entry) => entry.path)
      .join('')
      .replace(/^\/databases\/\{database\}\/documents/, '');

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      output.push(line);
      i += 1;
      continue;
    }
    const indent = (line.match(/^(\s*)/) || [''])[0].length;

    while (matchStack.length > 0 && indent <= matchStack[matchStack.length - 1].indent) {
      matchStack.pop();
    }

    const matchLine = line.match(/^(\s*)match\s+(.+)\s+\{\s*$/);
    if (matchLine) {
      matchStack.push({ indent: matchLine[1].length, path: matchLine[2] });
      output.push(line);
      i += 1;
      continue;
    }

    const isAllowStart = /^(\s*)allow\s+[^:]+:/.test(line);
    if (!isAllowStart) {
      output.push(line);
      i += 1;
      continue;
    }

    const matchPath = currentMatchPath();

    // Reunir una sentencia allow potencialmente multilínea hasta el primer ';'.
    let statement = line;
    let j = i;
    while (!statement.includes(';') && j + 1 < lines.length) {
      j += 1;
      statement += `\n${lines[j]}`;
    }

    const parsed = parseAllowStatement(statement);
    if (!parsed) {
      output.push(statement);
      i = j + 1;
      continue;
    }

    const condition = maintenanceCondition(matchPath, parsed.ops, parsed.condition);
    output.push(renderAllow(parsed.indent, parsed.ops, condition, parsed.trailing));
    i = j + 1;
  }

  return output.join('\n');
}

function collectAllowContractsWithPath(source) {
  const contracts = [];
  const lines = source.split('\n');
  const matchStack = [];
  let i = 0;
  const currentMatchPath = () =>
    matchStack
      .map((entry) => entry.path)
      .join('')
      .replace(/^\/databases\/\{database\}\/documents/, '');

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const indent = (line.match(/^(\s*)/) || [''])[0].length;
    while (matchStack.length > 0 && indent <= matchStack[matchStack.length - 1].indent) {
      matchStack.pop();
    }
    const matchLine = line.match(/^(\s*)match\s+(.+)\s+\{\s*$/);
    if (matchLine) {
      matchStack.push({ indent: matchLine[1].length, path: matchLine[2] });
      i += 1;
      continue;
    }
    if (!/^(\s*)allow\s+[^:]+:/.test(line)) {
      i += 1;
      continue;
    }
    let statement = line;
    let j = i;
    while (!statement.includes(';') && j + 1 < lines.length) {
      j += 1;
      statement += `\n${lines[j]}`;
    }
    const parsed = parseAllowStatement(statement);
    if (parsed) {
      contracts.push({
        path: currentMatchPath(),
        ops: [...parsed.ops].sort(),
        condition: parsed.condition.replace(/\s+/g, ' ').trim(),
      });
    }
    i = j + 1;
  }
  return contracts;
}

function assertMaintenanceInvariants(normalSource, maintenanceSource) {
  const normal = collectAllowContractsWithPath(normalSource);
  const maintenance = collectAllowContractsWithPath(maintenanceSource);
  if (normal.length !== maintenance.length) throw new Error('Número de reglas alterado.');
  for (let i = 0; i < normal.length; i++) {
    const before = normal[i];
    const after = maintenance[i];
    const expected = maintenanceCondition(before.path, before.ops, before.condition).replace(/\s+/g, ' ').trim();
    if (before.path !== after.path || JSON.stringify(before.ops) !== JSON.stringify(after.ops) || after.condition !== expected) {
      throw new Error(`Contrato inesperado en ${before.path}: ${after.condition}`);
    }
  }
  return { normalContracts: normal.length, maintenanceContracts: maintenance.length };
}

const checkOnly = process.argv.includes('--check');
const normalSource = fs.readFileSync(SOURCE, 'utf8');
const maintenance =
  HEADER.replace('{{SHA256}}', sha256(normalSource)) + transformAllowStatements(normalSource);
const stats = assertMaintenanceInvariants(normalSource, maintenance);

if (checkOnly) {
  const current = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : null;
  if (current !== maintenance) {
    console.error('[maintenance-rules] firestore.maintenance.rules está desactualizado.');
    console.error('Ejecuta: node scripts/generateMaintenanceRules.mjs');
    process.exit(1);
  }
  console.log(
    `[maintenance-rules] OK: ${stats.maintenanceContracts} reglas; reglas originales acotadas a ADMIN y excepciones de sesión verificadas.`
  );
} else {
  fs.writeFileSync(TARGET, maintenance);
  console.log(`[maintenance-rules] Generado ${path.relative(ROOT, TARGET)}.`);
  console.log(
    `[maintenance-rules] OK: ${stats.maintenanceContracts} reglas; reglas originales acotadas a ADMIN y excepciones de sesión verificadas.`
  );
}
