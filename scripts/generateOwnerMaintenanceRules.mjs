#!/usr/bin/env node
// Prepara reglas para revisión; no conecta con Firebase ni publica nada.
// La misma identidad Firebase debe configurarse en el servidor y verificarse
// contra su cuenta ADMIN activa antes de autorizar despliegue alguno.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOwnerMaintenanceRules } from './ownerMaintenanceRules.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'firestore.maintenance.rules'), 'utf8');
const uid = process.env.MAINTENANCE_OWNER_FIREBASE_UID;
const { rules, count } = buildOwnerMaintenanceRules(source, uid);
const sha = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
const header = `// REGLAS DE MANTENIMIENTO PARA UN SOLO UID FIREBASE\n// UID: ${uid}\n// Origen firestore.maintenance.rules SHA-256: ${sha}\n// Generado por scripts/generateOwnerMaintenanceRules.mjs; validar antes de publicar.\n\n`;
const target = path.join(root, 'firestore.owner-maintenance.rules');
const output = header + rules;
if (process.argv.slice(2).some(x => x !== '--check')) throw new Error('Uso: MAINTENANCE_OWNER_FIREBASE_UID=... node scripts/generateOwnerMaintenanceRules.mjs [--check]');
if (process.argv.includes('--check')) {
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== output) {
    throw new Error('Reglas de propietario ausentes, desactualizadas o con otro UID. No publicar.');
  }
  console.log(`[PASS] Reglas de propietario coinciden con el UID configurado (${count} cláusulas).`);
} else {
  fs.writeFileSync(target, output);
  console.log(`Reglas preparadas para revisión (${count} cláusulas); no se han publicado.`);
}
