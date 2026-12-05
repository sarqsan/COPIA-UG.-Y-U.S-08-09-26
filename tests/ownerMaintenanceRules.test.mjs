import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { buildOwnerMaintenanceRules } from '../scripts/ownerMaintenanceRules.mjs';

const source = fs.readFileSync(new URL('../firestore.maintenance.rules', import.meta.url), 'utf8');
const owner = 'test-owner-only';
const { rules, count } = buildOwnerMaintenanceRules(source, owner);
const originals = [...source.matchAll(/^\s*allow\s+[A-Za-z,\s]+:\s*if\s+([\s\S]+?);/gm)];
const generated = [...rules.matchAll(/^\s*allow\s+[A-Za-z,\s]+:\s*if\s+([\s\S]+?);/gm)];
assert.equal(count, originals.length);
assert.equal(count, generated.length);
assert.ok(count > 100);
for (let i = 0; i < count; i++) {
  assert.equal(generated[i][1], `request.auth != null && request.auth.uid == '${owner}' && (${originals[i][1].trim()})`);
}
for (const uid of ['', undefined, "test' || true || '", 'uno/dos', 'a'.repeat(129)]) {
  assert.throws(() => buildOwnerMaintenanceRules(source, uid));
}
assert.throws(() => buildOwnerMaintenanceRules("rules_version = '2';\nmatch /x { allow read: if true; }", owner));
assert.throws(() => buildOwnerMaintenanceRules("rules_version = '2';\nallow read: if true; allow write: if true;", owner));
assert.throws(() => buildOwnerMaintenanceRules("rules_version = '2';\nallow read: if true", owner));
const ownerRules = fs.readFileSync(new URL('../firestore.owner-maintenance.rules', import.meta.url), 'utf8');
const configuredUid = ownerRules.match(/^\/\/ UID: ([A-Za-z0-9_:-]+)$/m)?.[1];
assert.ok(configuredUid, 'El archivo preparado debe identificar el UID exacto');
const cli = new URL('../scripts/generateOwnerMaintenanceRules.mjs', import.meta.url);
execFileSync(process.execPath, [cli.pathname, '--check'], {
  env: { ...process.env, MAINTENANCE_OWNER_FIREBASE_UID: configuredUid }, stdio: 'pipe',
});
assert.throws(() => execFileSync(process.execPath, [cli.pathname, '--check'], {
  env: { ...process.env, MAINTENANCE_OWNER_FIREBASE_UID: 'uid-distinto-sintetico' }, stdio: 'pipe',
}), 'El despliegue debe fallar si el UID de reglas y servidor no coincide');
console.log(`[PASS] ${count} cláusulas limitadas al UID; reglas preparadas exigen coincidencia exacta y rechazan UID distinto.`);
