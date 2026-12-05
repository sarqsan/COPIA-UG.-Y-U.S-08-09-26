import assert from 'node:assert/strict';
import {
  getOffsetDate, validarViabilidadCambio, validarViabilidadPermuta,
  evaluarMotivosIncompatibilidadCambioUS,
} from '../src/utils/viabilidadCambio';
import * as cliente from '../src/services/cambiosService';

// El servidor puede importar el motor sin depender de objetos de navegador.
assert.equal(typeof globalThis.window, 'undefined');
assert.equal(getOffsetDate('2028-03-01', -1), '2028-02-29');
assert.equal(cliente.getOffsetDate, getOffsetDate);
assert.equal(cliente.validarViabilidadCambio, validarViabilidadCambio);
assert.equal(cliente.validarViabilidadPermuta, validarViabilidadPermuta);
assert.equal(cliente.evaluarMotivosIncompatibilidadCambioUS, evaluarMotivosIncompatibilidadCambioUS);

const ugA = { id: 'a', nombre: 'A', telefono: '', fechaCreacion: '', fechaActualizacion: '', activo: true, tipoServicio: 'GUARDIA', grupo: 'U.G.', empleo: 'ROL 1' } as const;
const ugB = { ...ugA, id: 'b', nombre: 'B' };
const usB = { ...ugB, tipoServicio: 'US', grupo: 'US_SEGURIDAD' } as const;
assert.equal(validarViabilidadCambio(ugA, ugB, '2099-01-10', [{ fecha: '2099-01-10', titulares: { rol1: [{ personaIdReal: 'a' }], rol2: [] }, imaginarias: {} }]).valido, true);
assert.match(validarViabilidadCambio(ugA, usB, '2099-01-10', []).motivo || '', /unidades distintas/);
assert.equal(validarViabilidadPermuta({ solicitante: ugA, destinatario: usB, fechaServicioA: '2099-01-10', fechaServicioB: '2099-01-12', servicios: [] }).valido, false);
const usA = { ...usB, id: 'a', nombre: 'A' };
assert.deepEqual(evaluarMotivosIncompatibilidadCambioUS({ solicitante: usA, destinatario: usB, fechaServicio: '2099-01-10', servicios: [{ fecha: '2099-01-10', diurno: { titulares: [{ personaIdReal: 'a' }] }, nocturno: { titulares: [] }, imaginaria: {} }], slotTipo: 'diurno_1' }), []);
console.log('[PASS] Motor compartido importable en Node y exportaciones compatibles U.G./U.S.');
