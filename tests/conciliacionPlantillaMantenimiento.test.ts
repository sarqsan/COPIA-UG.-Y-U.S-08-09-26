import assert from 'node:assert/strict';
import type { ExcelRowParsed, Persona } from '../src/types';
import { normalizeGrupo } from '../src/utils/validators';
import { aplicarConciliacionRevisada, proponerConciliacionPlantilla } from '../src/services/conciliacionPlantillaMantenimiento';

const person = (id: string, nombre: string, extra: Partial<Persona> = {}): Persona => ({
  id, nombre, empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true,
  telefono: '', fechaCreacion: '2026-01-01', fechaActualizacion: '2026-01-01', ...extra,
});
const row = (nombre: string, empleo = 'ROL 1', rowNumber = 2): ExcelRowParsed => ({
  nombre, empleo, rowNumber, grupo: 'U.G.', telefono: '', valid: true, errors: [],
});
const personas = [
  person('p-1', 'García Uno', { alias: 'Centinela', ordenRotacion: 8 }),
  person('p-2', 'García Uno'),
  person('p-inactiva', 'García Uno', { activo: false }),
  person('p-us', 'García Uno', { grupo: 'US_SEGURIDAD', tipoServicio: 'US' }),
  person('p-contradictoria', 'García Uno', { grupo: 'US_SEGURIDAD', tipoServicio: 'GUARDIA' }),
  person('p-rol', 'García Uno', { empleo: 'ROL 2' }),
];
const filas = [row('  GARCÍA   UNO  ')];
const original = structuredClone(personas);
const propuestas = proponerConciliacionPlantilla(filas, personas, 'GUARDIA');
assert.deepEqual(propuestas[0].candidatos.map((p) => p.id), ['p-1', 'p-2']);
assert.throws(() => aplicarConciliacionRevisada(filas, personas, 'GUARDIA', {}), /selección explícita/);
assert.throws(() => aplicarConciliacionRevisada(filas, personas, 'GUARDIA', { 0: 'p-us' }), /selección explícita/);
const revisada = aplicarConciliacionRevisada(filas, personas, 'GUARDIA', { 0: 'p-1' });
assert.equal(revisada[0].id, 'p-1');
assert.equal(revisada[0].alias, 'Centinela');
assert.equal(revisada[0].ordenRotacion, 1);
assert.deepEqual(personas, original, 'no modifica ni ficha ni lista original');

// Dos filas de una misma hoja pueden tener el mismo rowNumber: el índice único
// distingue las columnas, pero no se permite asignar dos veces la misma ficha.
const repetidas = [row('García Uno'), row('García Uno')];
assert.throws(() => aplicarConciliacionRevisada(repetidas, personas, 'GUARDIA', { 0: 'p-1', 1: 'p-1' }), /misma persona/);
assert.deepEqual(aplicarConciliacionRevisada(repetidas, personas, 'GUARDIA', { 0: 'p-1', 1: 'p-2' }).map((p) => p.id), ['p-1', 'p-2']);

assert.deepEqual(proponerConciliacionPlantilla([row('GARCIA UNO')], personas, 'GUARDIA')[0].candidatos, [], 'no inferir tildes ni similitud');
assert.deepEqual(proponerConciliacionPlantilla([row('García Uno', 'ROL 2')], personas, 'GUARDIA')[0].candidatos.map((p) => p.id), ['p-rol']);
assert.deepEqual(proponerConciliacionPlantilla(filas, personas, 'US')[0].candidatos.map((p) => p.id), ['p-us']);
assert.deepEqual(proponerConciliacionPlantilla([{ ...filas[0], valid: false }], personas, 'GUARDIA')[0].candidatos, []);
assert.deepEqual(proponerConciliacionPlantilla(filas, [person('repetido', 'García Uno'), person('repetido', 'García Uno')], 'GUARDIA')[0].candidatos, []);
assert.throws(() => aplicarConciliacionRevisada([], personas, 'GUARDIA', {}), /vacía/);
console.log('[PASS] Conciliación conservadora: revisión expresa, homónimos, unidad, rol e identidad sin escrituras.');

// Denominaciones admitidas por la base histórica sin retirar la variante posterior.
for (const label of ['SEGURIDAD', 'seguridad  12h', 'U.S.', 'US 12H']) {
  assert.equal(normalizeGrupo(label), 'US_SEGURIDAD', `unidad histórica ${label}`);
}
assert.equal(normalizeGrupo('GUARDIA 24H'), 'U.G.');
console.log('[PASS] Denominaciones históricas U.S. se normalizan sin escrituras.');
