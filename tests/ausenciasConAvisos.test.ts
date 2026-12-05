import assert from 'node:assert/strict';
import { comunicarAusencia } from '../src/services/ausenciasService';
import { solicitarAusenciaUS, resolverSolicitudAusenciaUS } from '../src/services/ausenciasUSService';

const storage = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} };
(globalThis as any).CustomEvent = class { constructor(public type: string) {} };
const titular: any = { id: 'pers-ug', nombre: 'Persona Sintética', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true };
const imag: any = { id: 'imag-ug', nombre: 'Imaginaria Sintética', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true };
const servicio: any = { id: 'srv', cuadranteId: 'cuad', fecha: '2099-01-10', titulares: { rol1: [{ personaIdReal: titular.id }], rol2: [] }, imaginarias: { rol1: { personaIdReal: imag.id } } };
const ug = { cuadranteId: 'cuad', servicioId: 'srv', fechaServicio: '2099-01-10', titular, slotTipo: 'rol1_1' as const, servicioDia: servicio, personas: [titular, imag], todosLosServicios: [servicio] };
const personaUS: any = { id: 'pers-us', nombre: 'Persona Sintética US', empleo: 'ROL 1', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true };
const us = { persona: personaUS, tipoAusencia: 'PERMISO' as const, fechaInicio: '2099-02-01', fechaFin: '2099-02-01', forzarPorAdmin: true, adminInfo: { uid: 'admin', nombre: 'Admin sintético' } };
const leer = async () => [];

async function main() {
  const noUG = await comunicarAusencia(ug, async (_collection, _ausencia, avisos) => {
    assert.ok(avisos.some(x => x.esParaAdmin));
    assert.ok(avisos.some(x => x.destinatarioPersonaId === imag.id));
    throw new Error('fallo sintético');
  });
  assert.equal(noUG.success, false);
  assert.match(noUG.message, /Comprueba su estado/);
  assert.ok(!JSON.stringify([...storage.values()]).includes('pers-ug'));
  let releaseUG!: () => void;
  const waitUG = new Promise<void>(resolve => { releaseUG = resolve; });
  const pendingUG = comunicarAusencia(ug, async (_c, _a, avisos) => { assert.ok(avisos.some(x => x.esParaAdmin)); await waitUG; });
  await Promise.resolve();
  assert.ok(!JSON.stringify([...storage.values()]).includes('pers-ug'));
  releaseUG();
  assert.equal((await pendingUG).success, true);
  assert.ok(JSON.stringify([...storage.values()]).includes('pers-ug'));

  const noUS = await solicitarAusenciaUS(us, async (_collection, _ausencia, avisos) => {
    assert.ok(avisos.some(x => x.esParaAdmin && x.tipoServicio === 'US'));
    throw new Error('fallo sintético');
  }, leer);
  assert.equal(noUS.success, false);
  assert.match(noUS.message, /Comprueba su estado/);
  assert.ok(!JSON.stringify([...storage.values()]).includes('pers-us'));
  let releaseUS!: () => void;
  const waitUS = new Promise<void>(resolve => { releaseUS = resolve; });
  const pendingUS = solicitarAusenciaUS(us, async (_c, _a, avisos) => { assert.ok(avisos.some(x => x.esParaAdmin)); await waitUS; }, leer);
  await Promise.resolve();
  assert.ok(!JSON.stringify([...storage.values()]).includes('pers-us'));
  releaseUS();
  assert.equal((await pendingUS).success, true);
  assert.ok(JSON.stringify([...storage.values()]).includes('pers-us'));
  // Fallar al refrescar la interfaz después del commit no debe notificar un
  // falso fallo al usuario ni inducir un segundo alta.
  (globalThis as any).window.dispatchEvent = () => { throw new Error('fallo de vista sintético'); };
  const confirmadoSinVista = await solicitarAusenciaUS({ ...us, fechaInicio: '2099-02-03', fechaFin: '2099-02-03' }, async () => {}, leer);
  assert.equal(confirmadoSinVista.success, true);
  (globalThis as any).window.dispatchEvent = () => true;
  const pendiente: any = { id: 'pendiente-sintetica', personaId: 'otro-us', personaNombre: 'Otra Persona', tipoAusencia: 'PERMISO',
    fechaInicio: '2099-02-02', fechaFin: '2099-02-02', fechasAfectadas: ['2099-02-02'], estado: 'PENDIENTE_ADMIN', fechaSolicitud: '2099-01-01T00:00:00Z' };
  const falloResolucion = await resolverSolicitudAusenciaUS({ solicitudId: pendiente.id, aprobada: true, adminInfo: { uid: 'admin', nombre: 'Admin' } },
    async (_original, cambios, avisos) => { assert.equal(cambios.estado, 'APROBADA'); assert.ok(Array.isArray(avisos) && avisos.some(x => x.esParaAdmin)); throw new Error('fallo sintético'); },
    async () => [pendiente]);
  assert.equal(falloResolucion.success, false);
  assert.equal(pendiente.estado, 'PENDIENTE_ADMIN');
  assert.ok(!JSON.stringify([...storage.values()]).includes('pendiente-sintetica'));
  console.log('[PASS] Altas y resolución U.G./U.S. sin éxito ni caché antes de confirmar.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
