import assert from 'node:assert/strict';
import { listarServiciosContraoferta, personaAsignadaEnSlot } from '../src/utils/serviciosContraoferta';

const ug = { id: 'id', cuadranteId: 'c1', fecha: '2099-01-02', titulares: {
  rol1: [{ personaIdOriginal: 'sol', personaIdReal: 'sol' }, { personaIdOriginal: 'otro', personaIdReal: 'dest' }],
  rol2: [{ personaIdOriginal: 'dest', personaIdReal: 'tercero' }],
}, imaginarias: { rol1: { personaIdReal: 'dest' }, rol2: { personaIdReal: 'otro' } } };
const us = { id: 'us', cuadranteId: 'c2', fecha: '2099-01-02', diurno: { titulares: [{ personaIdReal: 'dest' }, { personaIdReal: 'otro' }] }, nocturno: { titulares: [{ personaIdReal: 'tercero' }, { personaIdReal: 'dest' }] }, imaginaria: { personaIdReal: 'dest' } };
const optionsUG = listarServiciosContraoferta([ug, us, { ...ug, fecha: '2000-01-01' }, { ...ug, cuadranteId: '' }], 'dest', 'GUARDIA', '2099-01-01');
assert.deepEqual(optionsUG.map(o => o.slotTipo).sort(), ['imaginaria_rol1', 'rol1_2']);
assert.equal(personaAsignadaEnSlot(ug, 'rol2_1'), 'tercero', 'no usar titular original como titular real');
assert.equal(personaAsignadaEnSlot(ug, 'rol1_imag'), 'dest');
const optionsUS = listarServiciosContraoferta([ug, us], 'dest', 'US', '2099-01-01');
assert.deepEqual(optionsUS.map(o => o.slotTipo).sort(), ['diurno_1', 'imaginaria_us', 'nocturno_2']);
assert.equal(new Set(optionsUS.map(o => o.key)).size, 3, 'varios turnos del mismo día son seleccionables separadamente');
assert.ok(optionsUS.every(o => o.cuadranteId === 'c2' && o.servicioId === 'us'));
assert.equal(listarServiciosContraoferta([ug, us], 'sol', 'US', '2099-01-01').length, 0);
console.log('[PASS] Contraoferta: puestos reales propios U.G./U.S., sin confundir titulares históricos ni turnos del mismo día.');
