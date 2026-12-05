// Nunca toca producción: reproduce una regeneración durante restauración.
import assert from 'node:assert/strict';
import { initializeApp as initWeb } from 'firebase/app';
import { connectFirestoreEmulator, getFirestore as webFirestore, terminate } from 'firebase/firestore';
import { initializeApp as initAdmin, deleteApp } from 'firebase-admin/app';
import { getFirestore as adminFirestore } from 'firebase-admin/firestore';

async function main() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Emulador loopback requerido.');
  const projectId = process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test';
  if (!projectId.startsWith('demo-')) throw new Error('Proyecto sintético requerido.');
  process.env.VITE_USE_FIREBASE_EMULATORS = 'true';
  process.env.VITE_FIRESTORE_EMULATOR_HOST = host;
  process.env.VITE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const app = initWeb({ projectId, apiKey: 'sintetica', appId: 'sintetica' });
  const client = webFirestore(app);
  const [hostname, port] = host.split(':');
  connectFirestoreEmulator(client, hostname, Number(port), { mockUserToken: { sub: 'admin-regeneracion', user_id: 'admin-regeneracion' } });
  const adminApp = initAdmin({ projectId }, 'semilla-regeneracion');
  const store = adminFirestore(adminApp);
  const datos = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => datos.set(k, v), removeItem: (k: string) => datos.delete(k) };
  try {
    await store.collection('cuentas').doc('admin-regeneracion').set({ uid: 'admin-regeneracion', rol: 'ADMIN', activo: true, tipoServicio: 'GUARDIA' });
    const original = store.collection('cuadrantes').doc('ug-regeneracion-original');
    await original.set({ id: original.id, tipoServicio: 'GUARDIA', estado: 'CONFIRMADO', fechaInicio: '2099-01-01', fechaFin: '2099-01-01' });
    const antes = (await original.get()).data();
    const antesCuadrantes = (await store.collection('cuadrantes').get()).docs.map(d => [d.id, d.data()]);
    await store.collection('operaciones_criticas').doc('restauracion').set({ estado: 'EJECUTANDO' });
    const personas = Array.from({ length: 22 }, (_, i) => ({ id: `persona-sint-${i}`, nombre: `Sintético ${i}`, empleo: i < 11 ? 'ROL 1' : 'ROL 2', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true, ordenRotacion: (i % 11) + 1 })) as any;
    const { regenerarCuadranteLimpioUG } = await import('../src/services/cuadranteService');
    const resultado = await regenerarCuadranteLimpioUG(personas, { uid: 'admin-regeneracion', nombre: 'Admin sintético' });
    assert.equal(resultado.success, false);
    assert.match(resultado.message, /pueden haberse aplicado/);
    assert.deepEqual((await original.get()).data(), antes);
    assert.deepEqual((await store.collection('cuadrantes').get()).docs.map(d => [d.id, d.data()]), antesCuadrantes);
    console.log('[PASS] Regeneración rechazada durante restauración, sin falso éxito ni cambios confirmados.');
  } finally {
    await store.collection('operaciones_criticas').doc('restauracion').delete();
    await store.collection('cuadrantes').doc('ug-regeneracion-original').delete();
    await store.collection('cuentas').doc('admin-regeneracion').delete();
    await terminate(client); await deleteApp(adminApp);
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
