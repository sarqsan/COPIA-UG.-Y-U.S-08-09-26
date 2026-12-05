import assert from 'node:assert/strict';
import { actualizarAusenciasServicioUS } from '../src/utils/sincronizarAusenciaUS';
const srv: any = { fecha: '2099-01-10', diurno: { titulares: [{ personaIdReal: 'permuta' }] }, ausencias: [
  { personaId: 'persona', solicitudId: 'a', tipo: 'V' },
  { personaId: 'persona', solicitudId: 'b', tipo: 'P' },
  { personaId: 'otra', solicitudId: 'c', tipo: 'P' },
] };
const anterior = { id: 'a', personaId: 'persona', fechasAfectadas: ['2099-01-10'] };
const nueva = { ...anterior, personaNombre: 'Persona', tipoAusencia: 'PERMISO' };
const original = JSON.stringify(srv);
const actualizadas = actualizarAusenciasServicioUS(srv, { tipoAccion: 'MODIFICAR', solicitudId: 'a', solicitudAnterior: anterior, solicitudNueva: nueva });
assert.equal(JSON.stringify(srv), original);
assert.deepEqual(actualizadas?.filter(x => x.solicitudId !== 'a'), srv.ausencias.slice(1));
assert.equal(actualizadas?.find(x => x.solicitudId === 'a').tipo, 'P');
const anuladas = actualizarAusenciasServicioUS(srv, { tipoAccion: 'ELIMINAR', solicitudId: 'a', solicitudAnterior: anterior });
assert.deepEqual(anuladas, srv.ausencias.slice(1));
const historica = { ...srv, ausencias: [...srv.ausencias, { personaId: 'persona', tipo: 'V' }] };
const antesHistorica = JSON.stringify(historica);
assert.throws(() => actualizarAusenciasServicioUS(historica, { tipoAccion: 'ELIMINAR', solicitudId: 'a', solicitudAnterior: anterior }), /sin identificador inequívoco/);
assert.equal(JSON.stringify(historica), antesHistorica, 'No se debe borrar una ausencia histórica ambigua');
console.log('[PASS] Sincronización U.S. conserva puestos y otras ausencias.');
