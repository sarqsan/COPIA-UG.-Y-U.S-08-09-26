#!/usr/bin/env node
/**
 * Genera firestore.maintenance.rules a partir de firestore.rules.
 *
 * Invariantes:
 * - Se conservan exactamente las mismas lecturas y condiciones.
 * - Las escrituras operativas quedan en `if false`; sólo se conservan las
 *   excepciones técnicas enumeradas en TECHNICAL_WRITE_EXCEPTIONS.
 * - No se alteran helpers, estructura ni reglas de lectura.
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

const READ_OPS = new Set(['read', 'get', 'list']);
const WRITE_OPS = new Set(['write', 'create', 'update', 'delete']);
const WRITE_EXPANSION = ['create', 'update', 'delete'];

/**
 * Excepciones técnicas imprescindibles para que la administración pueda
 * autenticarse, renovar sesión y cerrar sesión durante el mantenimiento.
 * NUNCA se exceptúan colecciones operativas (cuadrantes, patrullas, personas,
 * cuentas de terceros, configuración, notificaciones, alias, ausencias...).
 *
 * Clave: ruta completa del match. Valor: operaciones que conservan su regla.
 * Para /cuentas/{uid} sólo se permite el ciclo de vida de la PROPIA sesión.
 */
const TECHNICAL_WRITE_EXCEPTIONS = new Map([
  ['/cuentas/{uid}', new Set(['update'])],
  ['/cuentas/{uid}/fcmTokens/{tokenId}', new Set(['create', 'update', 'delete'])],
  ['/cuentas/{uid}/sesiones_revocadas/{tokenHash}', new Set(['create'])],
  ['/cuentas/{uid}/rate_limits/{bucketKey}', new Set(['create', 'update'])],
  ['/fcmTokens/{tokenId}', new Set(['create', 'update', 'delete'])],
  ['/push_buzones/{uid}', new Set(['create', 'update'])],
  ['/auditLogs/{logId}', new Set(['create'])],
]);

const HEADER = `// ============================================================================
// FIRESTORE RULES — MODO MANTENIMIENTO (MODALIDAD 2)
// ARCHIVO GENERADO POR scripts/generateMaintenanceRules.mjs
//
// Origen: firestore.rules (SHA-256: {{SHA256}})
// Lecturas: idénticas a las reglas normales.
// Escrituras operativas: denegadas, incluidas las de ADMIN.
// Escrituras técnicas: se conservan las excepciones indicadas en el generador.
//
// Activación: publicar este ruleset mientras dure el mantenimiento.
// Desactivación: volver a publicar firestore.rules.
// No ejecuta migraciones ni modifica datos.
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

function expandedWriteOps(ops) {
  const expanded = [];
  for (const op of ops) {
    if (op === 'write') expanded.push(...WRITE_EXPANSION);
    else expanded.push(op);
  }
  return [...new Set(expanded)];
}

function isTechnicalException(matchPath, op) {
  const allowed = TECHNICAL_WRITE_EXCEPTIONS.get(matchPath);
  return Boolean(allowed && allowed.has(op));
}

function technicalExceptionCondition(matchPath, op, originalCondition) {
  if (matchPath === '/cuentas/{uid}' && op === 'update') {
    // Sólo auto-servicio de sesión del propio usuario. Se elimina la rama
    // administrativa que permitiría modificar cualquier campo de /cuentas.
    return 'isSignedIn() && isSelfAccount(uid) && isCuentaActiveByUid(uid) && (hasOnlyAllowedUserSelfProfileChanges() || hasOnlyAllowedUserSessionLifecycleChanges())';
  }
  return originalCondition;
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

    const readOps = parsed.ops.filter((op) => READ_OPS.has(op));
    const writeOps = expandedWriteOps(parsed.ops.filter((op) => WRITE_OPS.has(op)));
    const unknownOps = parsed.ops.filter((op) => !READ_OPS.has(op) && !WRITE_OPS.has(op));
    const normalizedCondition = parsed.condition.replace(/\s+/g, ' ').trim();

    if (unknownOps.length > 0 || writeOps.length === 0 || normalizedCondition === 'false') {
      output.push(statement);
      i = j + 1;
      continue;
    }

    if (readOps.length > 0) {
      output.push(renderAllow(parsed.indent, readOps, parsed.condition));
    }

    const preservedOps = writeOps.filter((op) => isTechnicalException(matchPath, op));
    const blockedOps = writeOps.filter((op) => !isTechnicalException(matchPath, op));

    if (preservedOps.length > 0) {
      const conditionsByOp = new Map();
      for (const op of preservedOps) {
        const condition = technicalExceptionCondition(matchPath, op, parsed.condition);
        const key = condition;
        if (!conditionsByOp.has(key)) conditionsByOp.set(key, []);
        conditionsByOp.get(key).push(op);
      }
      for (const [condition, ops] of conditionsByOp.entries()) {
        output.push(renderAllow(parsed.indent, ops, condition));
      }
    }
    if (blockedOps.length > 0) {
      output.push(renderAllow(parsed.indent, blockedOps, 'false', parsed.trailing));
    }
    i = j + 1;
  }

  return output.join('\n');
}

function collectAllowContracts(source) {
  const contracts = [];
  const lines = source.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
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
        ops: [...parsed.ops].sort(),
        condition: parsed.condition.replace(/\s+/g, ' ').trim(),
      });
    }
    i = j + 1;
  }
  return contracts;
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
  const normal = collectAllowContracts(normalSource);
  const maintenance = collectAllowContractsWithPath(maintenanceSource);

  for (const contract of maintenance) {
    const writeOps = contract.ops.filter((op) => WRITE_OPS.has(op) || op === 'write');
    if (writeOps.length === 0 || contract.condition === 'false') continue;

    for (const op of writeOps) {
      const expanded = op === 'write' ? WRITE_EXPANSION : [op];
      for (const expandedOp of expanded) {
        if (!isTechnicalException(contract.path, expandedOp)) {
          throw new Error(
            `Escritura operativa no bloqueada en ${contract.path}: allow ${contract.ops.join(', ')}: if ${contract.condition};`
          );
        }
      }
    }
  }

  const readContracts = (contracts) =>
    contracts
      .filter((contract) => contract.ops.some((op) => READ_OPS.has(op)))
      .map(
        (contract) =>
          `${contract.ops.filter((op) => READ_OPS.has(op)).sort().join(',')}|${contract.condition}`
      )
      .sort();

  const normalReads = readContracts(normal);
  const maintenanceReads = readContracts(maintenance);
  if (JSON.stringify(normalReads) !== JSON.stringify(maintenanceReads)) {
    throw new Error(
      'El ruleset de mantenimiento no conserva exactamente las lecturas del ruleset normal.'
    );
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
    `[maintenance-rules] OK: ${stats.maintenanceContracts} reglas; lecturas idénticas y escrituras operativas denegadas.`
  );
} else {
  fs.writeFileSync(TARGET, maintenance);
  console.log(`[maintenance-rules] Generado ${path.relative(ROOT, TARGET)}.`);
  console.log(
    `[maintenance-rules] OK: ${stats.maintenanceContracts} reglas; lecturas idénticas y escrituras operativas denegadas.`
  );
}
