// Solo datos sintéticos en el emulador local; nunca usa credenciales ni datos reales.
import assert from 'node:assert/strict';
import { deleteApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { createFirebaseAdminServerStore } from '../server/firebaseAdminStore';

async function main() {
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Emulador local obligatorio');
  const projectId = 'demo-ug-us-rules-test';
  const store = await createFirebaseAdminServerStore({ appName: 'directorio-admin-test', projectId, databaseId: '(default)', useEmulator: true });
  const app = getApps().find((a) => a.name === 'directorio-admin-test')!;
  const db = getFirestore(app);
  const batch = db.batch();
  const ids = Array.from({ length: 35 }, (_, n) => `synthetic-directory-${n}`);
  for (let n = 0; n < ids.length; n++) {
    batch.set(db.collection('cuentas').doc(`synthetic-directory-account-${n}`), {
      personaId: ids[n], alias: `Alias Sintetico ${n}`, nombre: `Nombre Sintetico ${n}`, activo: true,
      email: 'privado@example.test', passwordHash: 'no-retornar', aliasPendiente: 'no-retornar',
    });
  }
  batch.set(db.collection('cuentas').doc('synthetic-directory-disabled'), { personaId: ids[0], activo: false, alias: 'No visible' });
  batch.set(db.collection('cuentas').doc('synthetic-directory-deleted'), { personaId: ids[0], activo: true, eliminadoLogico: true, alias: 'No visible' });
  batch.set(db.collection('cuentas').doc('synthetic-directory-outside'), { personaId: 'otra-unidad', activo: true, alias: 'No visible' });
  await batch.commit();
  try {
    const hints = await store.listAccountIdentityHints!(ids);
    assert.equal(hints.length, 35, 'consulta por lotes devuelve solo cuentas activas de las fichas solicitadas');
    assert.equal(new Set(hints.map((p) => p.personaId)).size, 35);
    assert.deepEqual(Object.keys(hints[0]).sort(), ['activo', 'alias', 'nombre', 'personaId']);
    assert.ok(!JSON.stringify(hints).includes('no-retornar'));
    assert.deepEqual(await store.listAccountIdentityHints!([]), []);
  } finally {
    const cleanup = db.batch();
    for (let n = 0; n < ids.length; n++) cleanup.delete(db.collection('cuentas').doc(`synthetic-directory-account-${n}`));
    for (const name of ['disabled', 'deleted', 'outside']) cleanup.delete(db.collection('cuentas').doc(`synthetic-directory-${name}`));
    await cleanup.commit();
    await deleteApp(app);
  }
  console.log('[PASS] Firebase Admin Firestore: consulta de identidad dirigida por lotes, sin campos privados.');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
