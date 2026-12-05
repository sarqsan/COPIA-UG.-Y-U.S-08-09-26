import assert from 'node:assert/strict';
import { aprobarSolicitudAdmin, resolverSolicitudAdmin, setMemorySolicitudesTest } from '../src/services/cambiosService';
import { setMemoryServiciosTest } from '../src/services/cuadranteService';

const storage = new Map<string, string>();
let writes = 0;
(globalThis as any).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => { writes++; storage.set(k, v); },
  removeItem: (k: string) => { writes++; storage.delete(k); },
};
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} };
let requests = 0;
(globalThis as any).fetch = async () => { requests++; throw new Error('No se debe acceder a red'); };

async function main() {
  for (const unidad of ['GUARDIA', 'US'] as const) {
    const sol: any = { id: `cambio-${unidad}`, estado: 'PENDIENTE_ADMIN', tipoServicio: unidad,
      cuadranteId: `c-${unidad}`, servicioId: 's', fechaServicio: '2099-01-01', slotTipo: unidad === 'US' ? 'diurno_1' : 'rol1_1',
      solicitantePersonaId: 'a', destinatarioPersonaId: 'b' };
    const srv: any = unidad === 'US'
      ? { id: 's', cuadranteId: sol.cuadranteId, fecha: sol.fechaServicio, diurno: { titulares: [{ personaIdOriginal: 'a', personaIdReal: 'a' }] } }
      : { id: 's', cuadranteId: sol.cuadranteId, fecha: sol.fechaServicio, titulares: { rol1: [{ personaIdOriginal: 'a', personaIdReal: 'a' }], rol2: [] }, imaginarias: {} };
    setMemorySolicitudesTest([sol]);
    setMemoryServiciosTest(sol.cuadranteId, [srv]);
    const beforeStorage = JSON.stringify([...storage.entries()]);
    const beforeData = JSON.stringify({ sol, srv });
    const beforeWrites = writes;
    // Dos intentos concurrentes y ambas entradas públicas deben fallar sin efectos.
    const results = await Promise.all([
      aprobarSolicitudAdmin({ solicitud: sol, cuadranteId: sol.cuadranteId, adminInfo: { uid: 'admin', nombre: 'Admin' }, servicios: [srv], personas: [] }),
      resolverSolicitudAdmin({ solicitudId: sol.id, aprobada: true, adminInfo: { uid: 'admin', nombre: 'Admin' }, servicios: [srv], personas: [] }),
    ]);
    for (const result of results) {
      assert.equal(result.success, false);
      assert.match(result.message, /temporalmente bloqueada/);
      assert.equal(result.documentoId, undefined);
    }
    assert.equal(JSON.stringify({ sol, srv }), beforeData, `${unidad}: sin mutación en memoria`);
    assert.equal(JSON.stringify([...storage.entries()]), beforeStorage, `${unidad}: sin modificación de caché`);
    assert.equal(writes, beforeWrites, `${unidad}: sin escrituras locales`);
    assert.equal(requests, 0, `${unidad}: sin solicitudes HTTP`);
  }
  console.log('[PASS] Aprobación pausada en U.G. y U.S.: intentos concurrentes sin efectos locales ni HTTP.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
