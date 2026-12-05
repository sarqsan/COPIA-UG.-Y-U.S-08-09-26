import assert from 'node:assert/strict';
import { SerializadorPorClave } from '../src/utils/serializadorPorClave';

async function main() {
  const cola = new SerializadorPorClave();
  let terminar!: () => void;
  const demora = new Promise<void>(resolve => { terminar = resolve; });
  const eventos: string[] = [];
  const primero = cola.ejecutar('ug', async () => { eventos.push('inicio-antiguo'); await demora; eventos.push('publica-antiguo'); });
  const segundo = cola.ejecutar('ug', async () => { eventos.push('publica-confirmado'); });
  await cola.ejecutar('us', async () => { eventos.push('otra-unidad'); });
  assert.deepEqual(eventos, ['inicio-antiguo', 'otra-unidad']);
  terminar();
  await Promise.all([primero, segundo]);
  assert.deepEqual(eventos, ['inicio-antiguo', 'otra-unidad', 'publica-antiguo', 'publica-confirmado']);
  await assert.rejects(cola.ejecutar('ug', async () => { throw new Error('lectura fallida'); }), /fallida/);
  assert.equal(await cola.ejecutar('ug', async () => 42), 42);
  console.log('[PASS] Las cargas nuevas esperan a las antiguas y no comparten sus resultados.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
