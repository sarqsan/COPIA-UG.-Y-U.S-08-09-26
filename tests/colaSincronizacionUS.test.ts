import assert from 'node:assert/strict';
import { prepararPendienteSincronizacionUS, mismaRevisionPendienteUS, procesarPendienteSincronizacionUS } from '../src/utils/colaSincronizacionUS';

async function main() {
  const base: any = { personaId: 'p', fechaInicio: '2099-01-01', fechaFin: '2099-01-02', fechasAfectadas: ['2099-01-01', '2099-01-02'] };
  const primero = prepararPendienteSincronizacionUS(base, ['2099-01-03'], 'r1');
  assert.deepEqual(primero.fechas, ['2099-01-01', '2099-01-02', '2099-01-03']);
  const enCola = { ...base, fechasAfectadas: ['2099-01-03'], sincronizacionCuadrantePendiente: true, sincronizacionCuadranteUS: primero };
  const segundo = prepararPendienteSincronizacionUS(enCola, ['2099-01-04'], 'r2');
  assert.deepEqual(segundo.fechas, ['2099-01-01', '2099-01-02', '2099-01-03', '2099-01-04']);
  assert.throws(() => prepararPendienteSincronizacionUS({ ...enCola, personaId: 'otra' }, [], 'r2'), /revisión/);
  assert.throws(() => prepararPendienteSincronizacionUS(base, ['no-fecha'], 'r2'), /no válidos/);
  assert.throws(() => prepararPendienteSincronizacionUS(base, ['2099-02-30'], 'r2'), /no válidos/);
  assert.deepEqual(prepararPendienteSincronizacionUS({ personaId: 'p', fechaInicio: '2099-01-01', fechaFin: '2099-01-02' }, ['2099-01-04'], 'r3').fechas, ['2099-01-01', '2099-01-02', '2099-01-04']);
  assert.deepEqual(prepararPendienteSincronizacionUS({ personaId: 'p', fechaInicio: '2099-01-01', fechaFin: '2099-01-03', fechasAfectadas: ['2099-01-01'] }, [], 'r4').fechas, ['2099-01-01', '2099-01-02', '2099-01-03']);
  let servidor: any = structuredClone(enCola);
  await assert.rejects(procesarPendienteSincronizacionUS(async () => structuredClone(servidor), async () => { throw new Error('fallo de red'); }, async () => { throw new Error('no debe confirmar'); }));
  assert.equal(servidor.sincronizacionCuadrantePendiente, true, 'Un fallo deja trabajo recuperable');
  const cambiada = await procesarPendienteSincronizacionUS(async () => structuredClone(servidor), async () => { servidor.sincronizacionCuadranteUS = segundo; }, async actual => {
    if (!mismaRevisionPendienteUS(servidor, actual.sincronizacionCuadranteUS.revision)) return false;
    servidor.sincronizacionCuadrantePendiente = false; return true;
  });
  assert.equal(cambiada, 'cambiada');
  assert.equal(servidor.sincronizacionCuadranteUS.revision, 'r2');
  assert.equal(servidor.sincronizacionCuadrantePendiente, true, 'Un reintento antiguo no puede borrar el nuevo');
  const completada = await procesarPendienteSincronizacionUS(async () => structuredClone(servidor), async () => {}, async actual => {
    if (!mismaRevisionPendienteUS(servidor, actual.sincronizacionCuadranteUS.revision)) return false;
    servidor.sincronizacionCuadrantePendiente = false; return true;
  });
  assert.equal(completada, 'completada');
  assert.equal(servidor.sincronizacionCuadrantePendiente, false);
  assert.equal(await procesarPendienteSincronizacionUS(async () => null, async () => { throw new Error('no debe ejecutar'); }, async () => false), 'sin-pendiente');
  console.log('[PASS] Cola U.S.: conserva rangos, fallos y revisiones concurrentes.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
