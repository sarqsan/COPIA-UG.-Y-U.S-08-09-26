import assert from 'node:assert/strict';
import { publicarTrasPersistencia } from '../src/utils/persistenciaConfirmada';

const events: string[] = [];
let resolveWrite!: () => void;
const deferred = new Promise<void>(resolve => { resolveWrite = resolve; });
const task = publicarTrasPersistencia(async () => { events.push('persistir'); await deferred; }, () => events.push('publicar'));
await Promise.resolve();
assert.deepEqual(events, ['persistir']);
resolveWrite();
await task;
assert.deepEqual(events, ['persistir', 'publicar']);
events.length = 0;
await assert.rejects(publicarTrasPersistencia(async () => { throw new Error('rechazo simulado'); }, () => events.push('publicar')), /rechazo simulado/);
assert.deepEqual(events, [], 'un fallo no debe anunciar la solicitud');
console.log('[PASS] La publicación local espera confirmación y no se ejecuta ante fallo sintético.');
