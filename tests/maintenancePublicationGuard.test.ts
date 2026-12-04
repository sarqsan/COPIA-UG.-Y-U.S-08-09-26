import assert from 'node:assert/strict';
import fs from 'node:fs';

// Este proceso es aislado y se importa el servicio solo después de fijar el modo.
process.env.VITE_MAINTENANCE_MODE = 'true';
const maintenance = await import('../src/constants/maintenance');
const { confirmarCuadrante } = await import('../src/services/cuadranteService');

assert.equal(maintenance.getMaintenancePublicationBlock(false), null);
assert.equal(maintenance.getMaintenancePublicationBlock(true), maintenance.MAINTENANCE_PUBLICATION_BLOCK_MESSAGE);
assert.equal(maintenance.MAINTENANCE_MODE, true);

// Una simulación incompleta causaría un error si se intentara leer o guardar.
// La contención debe responder antes de tocarla, en ambas entradas de servicio.
const unreadableSimulation = new Proxy({}, { get: () => { throw new Error('Se accedió a la simulación bloqueada'); } });
for (const sim of [null, unreadableSimulation, { validacion: { valido: true }, cuadrante: { id: 'sintetico' }, servicios: [] }]) {
  const result = await confirmarCuadrante(sim as any, { uid: 'test-admin', nombre: 'Admin sintético' });
  assert.equal(result.success, false);
  assert.equal(result.message, maintenance.MAINTENANCE_PUBLICATION_BLOCK_MESSAGE);
}

// Comprobación estructural complementaria: ambos controladores de interfaz
// verifican la contención ANTES de cualquier reconciliación de personal/cuentas.
const page = fs.readFileSync('src/pages/CuadrantesPage.tsx', 'utf8');
for (const [start, end] of [
  ['const handleConfirmarSimulacionUG', 'const handleConfirmarSimulacionUS'],
  ['const handleConfirmarSimulacionUS', '// Ver cuadrante existente'],
]) {
  const body = page.slice(page.indexOf(start), page.indexOf(end));
  assert.ok(body.startsWith(start), `No se encontró ${start}`);
  const guard = body.indexOf('if (publicationBlock) throw new Error(publicationBlock)');
  assert.ok(guard >= 0, `Falta la contención en ${start}`);
  for (const operation of ['getPersonas(', 'setMemoryPersonasCache(', 'guardarPersonasMemoriaYLocal(', 'writeBatch(', 'asegurarCuentasParaPersonas(', 'confirmarCuadrante(']) {
    const position = body.indexOf(operation);
    assert.ok(position < 0 || guard < position, `${operation} se ejecuta antes de la contención en ${start}`);
  }
}
console.log('[PASS] Publicación en mantenimiento detenida antes de sincronizar o escribir; modo normal sin bloqueo.');
