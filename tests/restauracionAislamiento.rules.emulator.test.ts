// Reglas reales en emulador local: las tres variantes protegen las mismas escrituras.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, writeBatch, type Firestore } from 'firebase/firestore';

async function main() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Emulador loopback obligatorio.');
  const projectId = process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test';
  if (!projectId.startsWith('demo-')) throw new Error('Proyecto sintético obligatorio.');
  const [hostname, port] = host.split(':');
  for (const rulesFile of ['firestore.rules', 'firestore.maintenance.rules', 'firestore.owner-maintenance.rules']) {
    const env = await initializeTestEnvironment({ projectId, firestore: { host: hostname, port: Number(port), rules: fs.readFileSync(rulesFile, 'utf8') } });
    const admin = env.authenticatedContext('admin-1-uid').firestore() as unknown as Firestore;
    const user = env.authenticatedContext('us-restauracion').firestore() as unknown as Firestore;
    try {
      await env.clearFirestore();
      await env.withSecurityRulesDisabled(async ctx => {
        const db = ctx.firestore() as unknown as Firestore;
        await setDoc(doc(db, 'cuentas', 'admin-1-uid'), { uid: 'admin-1-uid', rol: 'ADMIN', activo: true, tipoServicio: 'GUARDIA' });
        await setDoc(doc(db, 'cuentas', 'us-restauracion'), { uid: 'us-restauracion', rol: 'USUARIO', activo: true, tipoServicio: 'US', personaId: 'persona-us-restauracion' });
      });
      const documentos: Array<[string, string, any]> = [
        ['personas', 'p', { id: 'p', tipoServicio: 'US' }],
        ['cuadrantes', 'c', { id: 'c', tipoServicio: 'US', estado: 'CONFIRMADO' }],
        ['cuadrantes/c/servicios', 's', { id: 's', cuadranteId: 'c', fecha: '2099-01-01' }],
        ['solicitudes_cambio', 'sol', { id: 'sol', estado: 'PENDIENTE_ADMIN' }],
        ['incidencias_ausencia', 'i', { id: 'i', estado: 'COMUNICADA_PENDIENTE_COBERTURA' }],
        ['ausencias_us', 'a', { id: 'a', personaId: 'persona-us-restauracion', estado: 'PENDIENTE_ADMIN' }],
        ['imaginarias_activadas_us', 'x', { id: 'x' }],
        ['compensacion_imaginarias_us', 'y', { id: 'y' }],
        ['patrullas', 'pat', { id: 'pat' }],
      ];
      for (const [col, id, data] of documentos) {
        if (col === 'solicitudes_cambio') {
          await env.withSecurityRulesDisabled(async ctx => setDoc(doc(ctx.firestore() as unknown as Firestore, col, id), data));
          await assertSucceeds(updateDoc(doc(admin, col, id), { estado: 'RECHAZADA_ADMIN' }));
          await env.withSecurityRulesDisabled(async ctx => setDoc(doc(ctx.firestore() as unknown as Firestore, col, id), data));
        } else await assertSucceeds(setDoc(doc(admin, col, id), data));
      }
      await assertFails(setDoc(doc(admin, 'operaciones_criticas', 'restauracion'), { estado: 'EJECUTANDO' }));
      await env.withSecurityRulesDisabled(async ctx => setDoc(doc(ctx.firestore() as unknown as Firestore, 'operaciones_criticas', 'restauracion'), { estado: 'EJECUTANDO' }));
      await assertFails(getDoc(doc(admin, 'operaciones_criticas', 'restauracion')));
      for (const [col, id] of documentos) await assertFails(updateDoc(doc(admin, col, id), col === 'solicitudes_cambio' ? { estado: 'RECHAZADA_ADMIN' } : { prueba: true }));
      const batch = writeBatch(admin);
      batch.update(doc(admin, 'cuadrantes', 'c', 'servicios', 's'), { prueba: true });
      batch.update(doc(admin, 'cuadrantes', 'c'), { prueba: true });
      await assertFails(batch.commit());
      if (rulesFile === 'firestore.rules') {
        await assertFails(setDoc(doc(user, 'ausencias_us', 'propia'), { id: 'propia', personaId: 'persona-us-restauracion', estado: 'PENDIENTE_ADMIN' }));
      }
      await env.withSecurityRulesDisabled(async ctx => {
        const db = ctx.firestore() as unknown as Firestore;
        assert.equal((await getDoc(doc(db, 'cuadrantes', 'c', 'servicios', 's'))).data()?.prueba, undefined);
      });
      console.log(`[PASS] ${rulesFile}: restauración impide escrituras de datos protegidos y lotes parciales.`);
    } finally { await env.clearFirestore(); await env.cleanup(); }
  }
  // Dejar activas las reglas normales si se encadena otra suite en este emulador.
  const normal = await initializeTestEnvironment({ projectId, firestore: { host: hostname, port: Number(port), rules: fs.readFileSync('firestore.rules', 'utf8') } });
  await normal.cleanup();
}
main().catch(err => { console.error(err); process.exitCode = 1; });
