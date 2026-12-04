import assert from 'node:assert/strict';

// Test aislado: la bandera se fija antes de cargar el módulo del cliente.
process.env.VITE_MAINTENANCE_MODE = 'true';
const { sincronizarIndicesZeroIamAdmin } = await import('../src/services/authClientService');
let requests = 0;
const previousFetch = globalThis.fetch;
globalThis.fetch = async () => {
  requests++;
  throw new Error('No se esperaba ninguna petición de índices');
};
try {
  for (const options of [undefined, { force: true }]) {
    const result = await sincronizarIndicesZeroIamAdmin(options);
    assert.equal(result.success, false, 'una omisión no es una sincronización confirmada');
    assert.equal(result.code, 'MAINTENANCE_SYNC_DISABLED');
  }
  assert.equal(requests, 0);
  console.log('[PASS] Mantenimiento omite sincronización automática y forzada de índices sin informar éxito.');
} finally {
  globalThis.fetch = previousFetch;
}
