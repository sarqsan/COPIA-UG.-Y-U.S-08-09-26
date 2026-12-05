import assert from 'node:assert/strict';
import { detectarAprobacionesNuevas } from '../src/utils/detectarAprobaciones';
const anteriores = new Map([['a', 'PENDIENTE_ADMIN'], ['b', 'APROBADA_ADMIN'], ['c', 'PENDIENTE_ADMIN']]);
const resultado = detectarAprobacionesNuevas(anteriores, [
  { id: 'a', estado: 'APROBADA_ADMIN', cuadranteId: 'ug', servicioDevolucionCuadranteId: 'ug-siguiente' },
  { id: 'b', estado: 'APROBADA_ADMIN', cuadranteId: 'histórico' },
  { id: 'c', estado: 'RECHAZADA_ADMIN', cuadranteId: 'rechazo' },
  { id: 'historica', estado: 'APROBADA_ADMIN', cuadranteId: 'histórico-otro' },
] as any);
assert.deepEqual(resultado.cuadrantes, ['ug', 'ug-siguiente', 'histórico-otro']);
assert.equal(resultado.estados.get('a'), 'APROBADA_ADMIN');
assert.equal(detectarAprobacionesNuevas(resultado.estados, [{ id: 'a', estado: 'APROBADA_ADMIN', cuadranteId: 'ug' }] as any).cuadrantes.length, 0);
const primera = detectarAprobacionesNuevas(new Map(), [{ id: 'tardía', estado: 'APROBADA_ADMIN', cuadranteId: 'leído-antes' }] as any);
assert.deepEqual(primera.cuadrantes, ['leído-antes'], 'una primera instantánea tardía debe invalidar lecturas anteriores');
assert.deepEqual(detectarAprobacionesNuevas(primera.estados, [{ id: 'tardía', estado: 'APROBADA_ADMIN', cuadranteId: 'leído-antes' }] as any).cuadrantes, []);
console.log('[PASS] Las transiciones y las aprobaciones recién descubiertas invalidan una vez los cuadrantes afectados.');
