import assert from 'node:assert/strict';
import { resolverSolicitudAdmin, setMemorySolicitudesTest, clearMemorySolicitudesTest, getSolicitudCambioById } from '../src/services/cambiosService';
import { setMemoryCuadrantesTest, setMemoryServiciosTest, clearMemoryServiciosTest } from '../src/services/cuadranteService';
const storage = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (key: string) => storage.get(key) || null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} };
async function main() {
  clearMemorySolicitudesTest(); clearMemoryServiciosTest();
  const sol: any = { id: 'rechazo-cache', estado: 'PENDIENTE_ADMIN', cuadranteId: 'c', servicioId: 's', fechaServicio: '2099-01-10', slotTipo: 'rol1_1', solicitantePersonaId: 'a', destinatarioPersonaId: 'b', solicitanteNombre: 'A', destinatarioNombre: 'B', solicitanteGrupo: 'U.G.', destinatarioGrupo: 'U.G.' };
  const servicio: any = { id: 's', cuadranteId: 'c', fecha: '2099-01-10', titulares: { rol1: [{ personaIdReal: 'otro', personaIdOriginal: 'a' }], rol2: [] }, imaginarias: {} };
  const personas: any[] = ['a', 'b'].map(id => ({ id, nombre: id.toUpperCase(), activo: true, empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA' }));
  setMemoryCuadrantesTest([{ id: 'c', tipoServicio: 'GUARDIA', fechaInicio: '2099-01-01', fechaFin: '2099-01-31', estado: 'CONFIRMADO' } as any]);
  setMemoryServiciosTest('c', [servicio]); setMemorySolicitudesTest([sol]);
  const result = await resolverSolicitudAdmin({ solicitudId: sol.id, aprobada: true, adminInfo: { uid: 'admin', nombre: 'Admin' }, personas, servicios: [servicio] });
  assert.equal(result.success, false); assert.match(result.message, /puesto principal/);
  const cached = await getSolicitudCambioById(sol.id);
  assert.equal(cached?.estado, 'PENDIENTE_ADMIN');
  assert.equal(cached?.fechaResolucionAdmin, undefined); assert.equal(cached?.adminResolucionUid, undefined);
  assert.equal(cached?.documentoFirmadoId, undefined); assert.equal(sol.fechaResolucionAdmin, undefined);
  console.log('[PASS] Una aprobación rechazada por puesto obsoleto no modifica la solicitud en caché.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
