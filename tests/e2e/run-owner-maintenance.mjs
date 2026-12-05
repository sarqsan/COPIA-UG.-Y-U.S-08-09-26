// Ejecuta E2E únicamente contra el emulador local con reglas de propietario
// generadas para un UID sintético. No lee credenciales ni reglas de producción.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildOwnerMaintenanceRules } from '../../scripts/ownerMaintenanceRules.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ugus-owner-e2e-'));
try {
  const owner = 'e2e-uid-admin';
  const source = fs.readFileSync('firestore.maintenance.rules', 'utf8');
  fs.writeFileSync(path.join(tmp, 'rules.rules'), buildOwnerMaintenanceRules(source, owner).rules);
  const config = { firestore: { rules: 'rules.rules' }, emulators: { firestore: { host: '127.0.0.1', port: 8080 }, singleProjectMode: true } };
  const configPath = path.join(tmp, 'firebase.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const result = spawnSync('firebase', ['emulators:exec', '--config', configPath, '--project', 'startup-sanctuary-sln7n', '--only', 'firestore', 'node tests/e2e/run-e2e.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, E2E_MAINTENANCE: 'true', MAINTENANCE_MODE: 'true', MAINTENANCE_OWNER_FIREBASE_UID: owner },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
