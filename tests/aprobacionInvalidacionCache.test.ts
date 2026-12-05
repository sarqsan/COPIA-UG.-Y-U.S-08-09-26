import assert from 'node:assert/strict';
import { resolverSolicitudAdmin, setMemorySolicitudesTest } from '../src/services/cambiosService';
import { setMemoryCuadrantesTest, setMemoryServiciosTest, getServiciosByCuadranteId, getServiciosLoadState } from '../src/services/cuadranteService';

const datos = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => datos.set(k, v), removeItem: (k: string) => datos.delete(k) };
(globalThis as any).CustomEvent = class { constructor(public type: string) {} };
let fallarEvento = false;
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: (event: any) => {
  if (fallarEvento && event.type === 'cambios_updated') throw new Error('fallo sintético de interfaz');
  return true;
} };

async function main() {
  const solicitud: any = { id: 'sol-actualizada', estado: 'PENDIENTE_ADMIN', cuadranteId: 'cuad', servicioId: 'srv' };
  setMemorySolicitudesTest([solicitud]);
  setMemoryCuadrantesTest([{ id: 'cuad', tipoServicio: 'GUARDIA', estado: 'CONFIRMADO' } as any]);
  setMemoryServiciosTest('cuad', [{ id: 'srv', fecha: '2099-01-01', marcador: 'SERVICIO_OBSOLETO' } as any]);
  fallarEvento = true;
  const respuesta = { solicitud: { ...solicitud, estado: 'APROBADA_ADMIN', documentoFirmadoId: 'doc' }, documentoId: 'doc', cuadrantesAfectados: ['cuad'] };
  const resultado = await resolverSolicitudAdmin({ solicitudId: solicitud.id, aprobada: true, adminInfo: { uid: 'admin', nombre: 'Admin' }, personas: [] }, undefined, async () => respuesta);
  assert.equal(resultado.success, true, 'El fallo de interfaz no revierte el commit');
  assert.ok(!datos.get('cuadrantes_servicios_cache_v9')?.includes('SERVICIO_OBSOLETO'), 'La invalidación no debe saltarse si falla el evento de solicitudes');
  const servicios = await getServiciosByCuadranteId('cuad');
  assert.deepEqual(servicios, [], 'Sin respuesta del servidor no se presenta el servicio anterior como confirmado');
  assert.equal(getServiciosLoadState('cuad').status, 'error');
  console.log('[PASS] Un fallo de interfaz no omite la invalidación ni revive servicios antiguos offline.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
