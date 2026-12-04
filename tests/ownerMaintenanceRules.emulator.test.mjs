// Solo contra el emulador Firestore; nunca usa el UID ni datos de producción.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { buildOwnerMaintenanceRules } from '../scripts/ownerMaintenanceRules.mjs';

const source = fs.readFileSync(new URL('../firestore.maintenance.rules', import.meta.url), 'utf8');
const ownerUid = 'sintetico-owner-firebase';
const { rules } = buildOwnerMaintenanceRules(source, ownerUid);
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
const env = await initializeTestEnvironment({
  projectId: process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test',
  firestore: { rules, host, port: Number(port) },
});
try {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await db.doc('cuentas/sintetico-owner-cuenta').set({ uid: 'sintetico-owner-cuenta', rol: 'ADMIN', activo: true, tipoServicio: 'GUARDIA' });
    await db.doc(`auth_links/${ownerUid}`).set({ firebaseUid: ownerUid, cuentaUid: 'sintetico-owner-cuenta' });
    await db.doc('cuentas/sintetico-admin-otro').set({ uid: 'sintetico-admin-otro', rol: 'ADMIN', activo: true, tipoServicio: 'GUARDIA' });
    await db.doc('cuentas/sintetico-usuario').set({ uid: 'sintetico-usuario', rol: 'USUARIO', activo: true, tipoServicio: 'GUARDIA' });
    await db.doc('cuadrantes/sintetico-cuadrante').set({ id: 'sintetico-cuadrante', grupo: 'U.G.' });
    await db.doc('aceptaciones_proteccion_datos/sintetico-owner-cuenta').set({ uid: 'sintetico-owner-cuenta', version: 'v-anterior', estado: 'ACEPTADO', evidencia: 'conservar' });
    for (let i = 0; i < 7; i++) {
      await db.doc(`incidencias_ausencia/paginacion-${i}`).set({ id: `paginacion-${i}`, fechaComunicacion: '2026-01-01T00:00:00Z' });
    }
  });
  const owner = env.authenticatedContext(ownerUid).firestore();
  const admin = env.authenticatedContext('sintetico-admin-otro', { rol: 'ADMIN', activo: true }).firestore();
  const user = env.authenticatedContext('sintetico-usuario', { rol: 'USUARIO', activo: true }).firestore();
  const anonymous = env.unauthenticatedContext().firestore();
  await assertSucceeds(owner.doc('cuentas/sintetico-owner-cuenta').get());
  await assertSucceeds(owner.doc(`auth_links/${ownerUid}`).get());
  await assertSucceeds(owner.doc('cuadrantes/sintetico-cuadrante').get());
  // La publicación debe poder comprobar que ni el padre ni un servicio huérfano existen.
  await assertSucceeds(owner.doc('cuadrantes/sintetico-inexistente').get());
  await assertSucceeds(owner.doc('cuadrantes/sintetico-inexistente/servicios/sintetico-inexistente').get());
  await assertSucceeds(owner.doc('cuadrantes/sintetico-cuadrante').update({ grupo: 'U.G.' }));
  await assertFails(owner.doc('cuadrantes/sintetico-cuadrante').delete()); // no amplía permisos normales
  const acceptanceRef = owner.doc('aceptaciones_proteccion_datos/sintetico-owner-cuenta');
  const beforeAcceptance = (await assertSucceeds(acceptanceRef.get())).data();
  await assertFails(acceptanceRef.set({
    uid: 'sintetico-owner-cuenta', version: '2026-11-27-v4',
    textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4',
    textoSha256: 'd8e02236cd0a4c1fc1ddfb7f8ffaccc412976bd618a40a093c5143f8c4859ab6',
    estado: 'ACEPTADO', fechaHoraAceptacion: '2026-12-01T00:00:00Z',
  }));
  assert.deepEqual((await assertSucceeds(acceptanceRef.get())).data(), beforeAcceptance);

  await assertFails(admin.doc('cuadrantes/sintetico-cuadrante').get());
  await assertFails(admin.doc('cuadrantes/sintetico-cuadrante').update({ grupo: 'U.G.' }));
  await assertFails(admin.doc('cuentas/sintetico-admin-otro').get());
  await assertFails(user.doc('cuentas/sintetico-usuario').get());
  await assertFails(user.doc('cuadrantes/sintetico-cuadrante').get());
  await assertFails(anonymous.doc('cuadrantes/sintetico-cuadrante').get());

  // Misma consulta y cursor que la lectura de incidencias; fechas idénticas
  // comprueban que no se pierden documentos en los límites de página.
  const ids = [];
  let cursor;
  while (true) {
    let q = owner.collection('incidencias_ausencia').orderBy('fechaComunicacion', 'desc').limit(3);
    if (cursor) q = q.startAfter(cursor);
    const page = await assertSucceeds(q.get());
    ids.push(...page.docs.map(doc => doc.id));
    if (page.size < 3) break;
    cursor = page.docs[page.docs.length - 1];
  }
  assert.deepEqual(ids.slice().sort(), Array.from({ length: 7 }, (_, i) => `paginacion-${i}`).sort());
  await env.withSecurityRulesDisabled(async ctx => {
    for (let i = 0; i < 7; i++) await ctx.firestore().doc(`incidencias_ausencia/paginacion-${i}`).delete();
  });

  await env.withSecurityRulesDisabled(async ctx => {
    await ctx.firestore().doc('cuentas/sintetico-owner-cuenta').update({ activo: false });
  });
  await assertFails(owner.doc('cuadrantes/sintetico-cuadrante').get());
  await env.withSecurityRulesDisabled(async ctx => {
    await ctx.firestore().doc('cuentas/sintetico-owner-cuenta').update({ activo: true, rol: 'USUARIO' });
  });
  await assertFails(owner.doc('cuadrantes/sintetico-cuadrante').get());
  console.log('[PASS] Emulador: propietario vinculado, otro ADMIN, usuario y anónimo; reglas normales preservadas.');
} finally {
  await env.cleanup();
}
