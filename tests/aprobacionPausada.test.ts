// Prueba del cliente HTTP: no suplanta la prueba de transacción con Firestore.
import assert from 'node:assert/strict';
import { aprobarSolicitudAdmin, resolverSolicitudAdmin, setMemorySolicitudesTest } from '../src/services/cambiosService';
import { setAuthSessionToken } from '../src/services/authClientService';
const storage = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) };
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} };
async function main() {
  setAuthSessionToken('sesion-sintetica');
  for (const unidad of ['GUARDIA', 'US'] as const) {
    const sol: any = { id: `cambio-${unidad}`, estado: 'PENDIENTE_ADMIN', tipoServicio: unidad, cuadranteId: `c-${unidad}`, servicioId: 's', fechaServicio: '2099-01-01', slotTipo: unidad === 'US' ? 'diurno_1' : 'rol1_1', solicitantePersonaId: 'a', destinatarioPersonaId: 'b' };
    setMemorySolicitudesTest([sol]);
    const before = JSON.stringify([...storage.entries()]);
    let requests = 0;
    (globalThis as any).fetch = async (url: string, options: any) => {
      requests++; assert.equal(url, `/api/admin/cambios/${sol.id}/aprobar`); assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer sesion-sintetica');
      return new Response(JSON.stringify({ success: false, error: 'El puesto ha cambiado.' }), { status: 409 });
    };
    const fail = await aprobarSolicitudAdmin({ solicitud: sol, cuadranteId: sol.cuadranteId, adminInfo: { uid: 'admin', nombre: 'Admin' } });
    assert.equal(fail.success, false); assert.match(fail.message, /puesto ha cambiado/);
    assert.equal(JSON.stringify([...storage.entries()]), before); assert.equal(sol.estado, 'PENDIENTE_ADMIN');
    (globalThis as any).fetch = async () => { throw new Error('red no disponible'); };
    const uncertain = await resolverSolicitudAdmin({ solicitudId: sol.id, aprobada: true, adminInfo: { uid: 'admin', nombre: 'Admin' }, personas: [] });
    assert.equal(uncertain.success, false); assert.match(uncertain.message, /Comprueba el estado/); assert.equal(JSON.stringify([...storage.entries()]), before);
    (globalThis as any).fetch = async () => new Response(JSON.stringify({ success: true, solicitud: { ...sol, estado: 'APROBADA_ADMIN', documentoFirmadoId: 'doc' }, documentoId: 'doc', cuadrantesAfectados: [sol.cuadranteId] }), { status: 200 });
    const success = await aprobarSolicitudAdmin({ solicitud: sol, cuadranteId: sol.cuadranteId, adminInfo: { uid: 'admin', nombre: 'Admin' } });
    assert.equal(success.success, true); assert.equal(success.documentoId, 'doc');
    assert.ok(JSON.stringify([...storage.values()]).includes('APROBADA_ADMIN'));
    assert.equal(requests, 1);
  }
  setAuthSessionToken(null);
  console.log('[PASS] Cliente de aprobación: respuesta confirmada, fallo y resultado incierto sin éxito ficticio.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
