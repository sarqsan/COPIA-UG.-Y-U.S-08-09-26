import assert from 'node:assert/strict';
import { crearSolicitudCambio, clearMemorySolicitudesTest } from '../src/services/cambiosService';

const storage = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => storage.get(k) || null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) };
const persona = (id: string) => ({ id, nombre: `Nombre ${id}`, alias: id, empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true } as any);
const a = persona('uno');
const b = persona('dos');
const fecha = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
const servicio = { id: 'srv', cuadranteId: 'cuad', fecha, titulares: { rol1: [{ personaIdReal: a.id, personaIdOriginal: a.id }], rol2: [] }, imaginarias: {} } as any;
const params = { cuadranteId: 'cuad', servicioId: 'srv', fechaServicio: fecha, puesto: 'ROL 1' as const, slotTipo: 'rol1_1' as const, solicitante: a, destinatario: b, modalidad: 'CAMBIO_INDIVIDUAL' as const, servicios: [servicio] };
async function main() {
  clearMemorySolicitudesTest();
  let attempts = 0;
  const failed = await crearSolicitudCambio(params, async (_sol, avisos) => {
    attempts++;
    assert.equal(avisos.length, 2);
    throw new Error('rechazo de persistencia');
  });
  assert.equal(attempts, 1);
  assert.equal(failed.success, false);
  assert.match(failed.message, /No se ha podido confirmar/);
  assert.ok(!JSON.stringify([...storage.values()]).includes('PENDIENTE_COMPAÑERO'));
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  const pending = crearSolicitudCambio(params, async (_sol, avisos) => {
    assert.equal(avisos[0].destinatarioPersonaId, 'dos');
    await waiting;
  });
  await Promise.resolve();
  assert.ok(!JSON.stringify([...storage.values()]).includes('PENDIENTE_COMPAÑERO'));
  finish();
  const done = await pending;
  assert.equal(done.success, true);
  assert.equal(done.solicitud?.destinatarioPersonaId, 'dos');
  assert.ok(JSON.stringify([...storage.values()]).includes('PENDIENTE_COMPAÑERO'));
  console.log('[PASS] Solicitud no se publica ni confirma antes de persistencia; fallo explícito.');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
