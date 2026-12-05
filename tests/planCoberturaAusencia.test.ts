import assert from 'node:assert/strict';
import { planCoberturaAusencia } from '../server/planCoberturaAusencia';

const slot = (original: string, real: string) => ({ personaIdOriginal: original, personaIdReal: real });
const ug = { id: 'ug-s', cuadranteId: 'ug-c', fecha: '2099-05-10',
  titulares: { rol1: [slot('a', 'b')], rol2: [] }, imaginarias: { rol1: slot('c', 'c') } };
const us = { id: 'us-s', cuadranteId: 'us-c', fecha: '2099-05-10',
  diurno: { titulares: [slot('a', 'b')] }, nocturno: { titulares: [slot('c', 'd')] },
  imaginaria: slot('e', 'f'), presentes: [slot('g', 'h')] };
const snapshot = structuredClone({ ug, us });
const plan = (unidad: 'GUARDIA' | 'US', personaId: string, fechaInicio: string, fechaFin: string, servicios: any[]) =>
  planCoberturaAusencia({ unidad, personaId, fechaInicio, fechaFin, servicios });
assert.deepEqual(plan('GUARDIA', 'b', '2099-05-10', '2099-05-10', [ug]),
  [{ cuadranteId: 'ug-c', servicioId: 'ug-s', fechaServicio: '2099-05-10', puesto: 'rol1_1', fechaAusencia: '2099-05-10' }]);
assert.equal(plan('GUARDIA', 'a', '2099-05-10', '2099-05-10', [ug]).length, 0, 'El original cedió el puesto.');
assert.equal(plan('GUARDIA', 'b', '2099-05-11', '2099-05-11', [ug])[0].fechaAusencia, '2099-05-11', 'Una guardia puede cubrir parte del día siguiente.');
assert.equal(plan('US', 'b', '2099-05-11', '2099-05-11', [us]).length, 0, 'El diurno no se prolonga al día siguiente.');
assert.equal(plan('US', 'd', '2099-05-11', '2099-05-11', [us])[0].puesto, 'nocturno_1');
assert.equal(plan('US', 'f', '2099-05-11', '2099-05-11', [us])[0].puesto, 'imaginaria_us');
assert.equal(plan('US', 'h', '2099-05-10', '2099-05-10', [us])[0].puesto, 'presente_1');
assert.deepEqual({ ug, us }, snapshot, 'El planificador no altera servicios ni ausencias.');
assert.throws(() => plan('US', 'd', '2099-02-30', '2099-03-01', [us]), /datos incompletos/);
assert.throws(() => plan('US', 'd', '2099-05-10', '2099-05-10', [us, us]), /duplicados/);
assert.throws(() => plan('US', 'd', '2099-05-10', '2099-05-10', [{ ...us, nocturno: null }]), /incompletos/);
console.log('[PASS] Plan de cobertura: titular real, U.G./U.S., servicio nocturno y datos incompletos.');
