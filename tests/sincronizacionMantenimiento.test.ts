import assert from 'node:assert/strict';
import fs from 'node:fs';

for (const file of [
  'src/components/layout/AdminLayout.tsx',
  'src/components/admin/RevisionAliasAdminPanel.tsx',
  'src/services/personasService.ts',
  'src/services/cuadranteService.ts',
  'src/services/ausenciasUSService.ts',
  'src/services/authClientService.ts',
]) {
  assert.ok(!fs.readFileSync(file, 'utf8').includes('sincronizarIndicesZeroIamAdmin'), file);
}
console.log('[PASS] Cliente no solicita sincronización de proyecciones retirada.');
