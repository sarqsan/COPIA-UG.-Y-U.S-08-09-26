import assert from 'node:assert/strict';
import { CoordinadorLecturas } from '../src/utils/coordinadorLecturas';

async function main() {
  const coordinador = new CoordinadorLecturas();
  const eventos: string[] = [];
  let liberarLectura!: () => void;
  const detenida = new Promise<void>(resolve => { liberarLectura = resolve; });
  let cache = 'inicial';
  const vieja = coordinador.leer('servicios:c', async () => {
    eventos.push('lectura-vieja');
    await detenida;
    cache = 'fotografia-anterior';
    return cache;
  });
  await Promise.resolve();
  const duplicada = coordinador.leer('servicios:c', async () => { throw new Error('No debe duplicarse'); });
  const limpiar = coordinador.invalidar(() => { eventos.push('invalidar'); cache = ''; });
  const fresca = coordinador.leer('servicios:c', async () => { eventos.push('lectura-nueva'); return cache; });
  await Promise.resolve();
  assert.deepEqual(eventos, ['lectura-vieja']);
  liberarLectura();
  assert.equal(await vieja, 'fotografia-anterior');
  assert.equal(await duplicada, 'fotografia-anterior');
  await limpiar;
  assert.equal(await fresca, '');
  assert.deepEqual(eventos, ['lectura-vieja', 'invalidar', 'lectura-nueva']);

  const orden: string[] = [];
  const a = coordinador.invalidar(() => orden.push('a'));
  const b = coordinador.invalidar(() => orden.push('b'));
  const c = coordinador.leer('maestro:US', async () => { orden.push('c'); return 42; });
  await Promise.all([a, b, c]);
  assert.deepEqual(orden, ['a', 'b', 'c']);
  await assert.rejects(coordinador.invalidar(() => { throw new Error('error de invalidación'); }));
  assert.equal(await coordinador.leer('después', async () => 1), 1, 'La barrera se libera incluso en caso de error');
  await assert.rejects(coordinador.leer('falla', async () => { throw new Error('fallo lectura'); }));
  assert.equal(await coordinador.leer('falla', async () => 2), 2, 'Una lectura fallida no bloquea el siguiente intento');
  console.log('[PASS] Lecturas concurrentes, invalidaciones encadenadas y liberación tras errores.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
