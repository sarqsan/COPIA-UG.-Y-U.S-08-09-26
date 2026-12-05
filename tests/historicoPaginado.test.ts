import assert from 'node:assert/strict';
import { readAllPages } from '../src/utils/readAllPages';

// Fechas iguales en los límites: el cursor identifica el documento completo.
const source = Array.from({ length: 1001 }, (_, i) => ({ id: `doc-${i}`, fecha: '2026-01-01' }));
const cursors: (string | undefined)[] = [];
const result = await readAllPages<(typeof source)[number]>(async cursor => {
  cursors.push(cursor?.id);
  const offset = cursor ? source.indexOf(cursor) + 1 : 0;
  return source.slice(offset, offset + 500);
}, 500);
assert.deepEqual(result, source);
assert.deepEqual(cursors, [undefined, 'doc-499', 'doc-999']);
assert.deepEqual(await readAllPages(async () => [], 500), []);
let calls = 0;
await assert.rejects(readAllPages(async () => {
  calls++;
  if (calls === 2) throw new Error('sin conexión');
  return source.slice(0, 500);
}, 500), /sin conexión/);
await assert.rejects(readAllPages(async () => [], 0), /Tamaño/);
console.log('[PASS] Historial paginado completo, empates, vacío y error sin éxito parcial.');
