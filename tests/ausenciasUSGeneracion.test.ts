import assert from 'node:assert/strict';
import { validarAusenciasUSParaGeneracion as validar } from '../src/utils/ausenciasUSGeneracion';
import type { SolicitudAusenciaUS } from '../src/types/usTypes';
const item = (overrides: Partial<SolicitudAusenciaUS> = {}): SolicitudAusenciaUS => ({
  id: 'sol-a', personaId: 'persona-a', personaNombre: 'Persona sintética', tipoAusencia: 'VACACIONES',
  fechaInicio: '2027-03-01', fechaFin: '2027-03-02', fechasAfectadas: ['2027-03-01', '2027-03-02'],
  estado: 'APROBADA', fechaSolicitud: '2026-01-01T00:00:00Z', ...overrides,
});
const from = '2027-03-01', to = '2027-03-31';
const remote = item();
assert.deepEqual(validar([remote], [], from, to), [remote]);
assert.deepEqual(validar([], [], from, to), []);
assert.deepEqual(validar([item({ estado: 'RECHAZADA' })], [item()], from, to), [], 'La caché no resucita una solicitud rechazada');
assert.deepEqual(validar([remote], [item({ fechasAfectadas: ['2027-03-10'] })], from, to), [remote], 'La versión confirmada prevalece');
assert.throws(() => validar([], [item()], from, to), /histórica recuperada/);
assert.deepEqual(validar([], [item({ fechasAfectadas: ['2027-02-01'] })], from, to), []);
assert.throws(() => validar([item({ personaId: '' })], [], from, to), /datos incompletos/);
assert.throws(() => validar([item({ fechasAfectadas: [] })], [], from, to), /datos incompletos/);
assert.throws(() => validar([], [item({ fechasAfectadas: [] })], from, to), /histórica recuperada/);
console.log('[PASS] Ausencias U.S.: datos confirmados prevalecen y discrepancias impiden generar.');

import { firmaMapaAusenciasUS, mapaAusenciasUSDesdeSolicitudes } from '../src/utils/ausenciasUSGeneracion';
const second = item({ id: 'sol-b', personaId: 'persona-b', tipoAusencia: 'PERMISO', fechasAfectadas: ['2027-03-02'] });
const mapa1 = mapaAusenciasUSDesdeSolicitudes([remote, second], from, to);
const mapa2 = mapaAusenciasUSDesdeSolicitudes([second, remote], from, to);
assert.equal(firmaMapaAusenciasUS(mapa1), firmaMapaAusenciasUS(mapa2), 'El orden de lectura no es una modificación');
assert.notEqual(firmaMapaAusenciasUS(mapa1), firmaMapaAusenciasUS(mapaAusenciasUSDesdeSolicitudes([remote], from, to)));
assert.notEqual(firmaMapaAusenciasUS(mapa1), firmaMapaAusenciasUS(mapaAusenciasUSDesdeSolicitudes([remote, { ...second, personaId: 'otra-persona' }], from, to)));
assert.notEqual(firmaMapaAusenciasUS(mapa1), firmaMapaAusenciasUS(mapaAusenciasUSDesdeSolicitudes([remote, { ...second, motivo: 'cambio' }], from, to)));
console.log('[PASS] La comparación detecta cambios de ausencias sin depender del orden.');
