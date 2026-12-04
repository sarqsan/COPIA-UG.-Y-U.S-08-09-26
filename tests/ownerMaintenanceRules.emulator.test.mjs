// Solo contra el emulador Firestore; nunca usa el UID ni datos de producción.
import fs from 'node:fs';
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
  });
  const owner = env.authenticatedContext(ownerUid).firestore();
  const admin = env.authenticatedContext('sintetico-admin-otro', { rol: 'ADMIN', activo: true }).firestore();
  const user = env.authenticatedContext('sintetico-usuario', { rol: 'USUARIO', activo: true }).firestore();
  const anonymous = env.unauthenticatedContext().firestore();
  await assertSucceeds(owner.doc('cuentas/sintetico-owner-cuenta').get());
  await assertSucceeds(owner.doc(`auth_links/${ownerUid}`).get());
  await assertSucceeds(owner.doc('cuadrantes/sintetico-cuadrante').get());
  await assertSucceeds(owner.doc('cuadrantes/sintetico-cuadrante').update({ grupo: 'U.G.' }));
  await assertFails(owner.doc('cuadrantes/sintetico-cuadrante').delete()); // no amplía permisos normales
  await assertFails(admin.doc('cuadrantes/sintetico-cuadrante').get());
  await assertFails(admin.doc('cuadrantes/sintetico-cuadrante').update({ grupo: 'U.G.' }));
  await assertFails(admin.doc('cuentas/sintetico-admin-otro').get());
  await assertFails(user.doc('cuentas/sintetico-usuario').get());
  await assertFails(user.doc('cuadrantes/sintetico-cuadrante').get());
  await assertFails(anonymous.doc('cuadrantes/sintetico-cuadrante').get());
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
