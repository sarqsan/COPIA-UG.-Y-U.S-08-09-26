import assert from 'node:assert/strict';
import { responderSolicitudCompanero, cancelarSolicitudCambio, aceptarContraofertaSolicitante, clearMemorySolicitudesTest } from '../src/services/cambiosService';

const store = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) || null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} };
const sol: any = { id: 's', estado: 'PENDIENTE_COMPAÑERO', solicitantePersonaId: 'a', destinatarioPersonaId: 'b', solicitanteNombre: 'A', destinatarioNombre: 'B', solicitanteGrupo: 'U.G.', destinatarioGrupo: 'U.G.', fechaServicio: '2099-01-01', fechaExpiracion: '2099-01-01T00:00:00.000Z', cuadranteId: 'c', servicioId: 'srv' };
const respuesta = { solicitudId: 's', aceptada: true, firmaDestinatario: 'firma', personaInfo: { id: 'b', nombre: 'B' } };
async function main() {
  clearMemorySolicitudesTest(); store.clear();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const operation = responderSolicitudCompanero(respuesta, async (_id, planificar) => {
    const plan = planificar(structuredClone(sol));
    assert.equal(plan.avisos.length, 3); await pending;
    return { solicitud: { ...sol, ...plan.cambios }, message: plan.message };
  });
  await Promise.resolve(); assert.ok(!JSON.stringify([...store.values()]).includes('PENDIENTE_ADMIN'));
  finish(); assert.equal((await operation).success, true); assert.ok(JSON.stringify([...store.values()]).includes('PENDIENTE_ADMIN'));
  store.clear(); clearMemorySolicitudesTest();
  const failed = await responderSolicitudCompanero(respuesta, async (_id, planificar) => { planificar(structuredClone(sol)); throw new Error('rechazado'); });
  assert.equal(failed.success, false); assert.match(failed.message, /Comprueba el estado/); assert.ok(!JSON.stringify([...store.values()]).includes('PENDIENTE_ADMIN'));
  const motor: NonNullable<Parameters<typeof responderSolicitudCompanero>[1]> = async (_id, planificar) => { const p = planificar(structuredClone(sol)); return { solicitud: { ...sol, ...p.cambios }, message: p.message }; };
  assert.equal((await responderSolicitudCompanero({ ...respuesta, personaInfo: { id: 'a', nombre: 'A' } }, motor)).success, false);
  assert.equal((await responderSolicitudCompanero({ ...respuesta, firmaDestinatario: '' }, motor)).success, false);
  assert.equal((await aceptarContraofertaSolicitante({ solicitudId: 's', firmaSolicitante: 'firma', personaInfo: { id: 'a', nombre: 'A' } }, motor)).success, false);
  assert.equal((await cancelarSolicitudCambio({ solicitudId: 's', personaInfo: { id: 'b', nombre: 'B' } }, motor)).success, false);
  console.log('[PASS] Transiciones: caché tras confirmación, error explícito y comprobación de actor, estado y firma.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
