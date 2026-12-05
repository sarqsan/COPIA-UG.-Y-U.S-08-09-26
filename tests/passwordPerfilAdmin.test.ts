import assert from 'node:assert/strict';
import { guardarPasswordPerfil } from '../src/services/passwordPerfilAdmin';

async function main() {
  const calls: string[] = [];
  let resetResult: any = { success: true };
  let activationResult: any = { success: true };
  const services = {
    restablecer: async (p: any) => {
      calls.push('reset');
      assert.deepEqual(p, { cuentaUid: 'synthetic', mode: 'MANUAL', temporaryPassword: 'Prueba#2026!A', passwordPermanente: true, confirm: true });
      return resetResult;
    },
    activar: async (p: any) => { calls.push('activation'); assert.equal(p.cuentaUid, 'synthetic'); return activationResult; },
  };
  const run = () => guardarPasswordPerfil('synthetic', 'Prueba#2026!A', services);
  assert.equal((await run()).success, true);
  assert.deepEqual(calls.splice(0), ['reset']);
  resetResult = { success: false, code: 'AUTH_IDENTITY_NOT_FOUND' };
  assert.equal((await run()).success, true);
  assert.deepEqual(calls.splice(0), ['reset', 'activation']);
  resetResult = { success: false, code: 'INVALID_ACCOUNT_USERNAME' };
  activationResult = { success: false, error: 'Conflicto' };
  assert.deepEqual(await run(), { success: false, error: 'Conflicto' });
  assert.deepEqual(calls.splice(0), ['reset', 'activation']);
  resetResult = { success: false, code: 'IDENTITY_LINK_CONFLICT', error: 'Conflicto de identidad' };
  assert.deepEqual(await run(), { success: false, error: 'Conflicto de identidad' });
  assert.deepEqual(calls.splice(0), ['reset']);
  resetResult = { success: false, error: 'No se pudo confirmar' };
  assert.equal((await run()).success, false);
  assert.deepEqual(calls.splice(0), ['reset']);
  console.log('Contraseña desde perfil: 5 casos superados');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
