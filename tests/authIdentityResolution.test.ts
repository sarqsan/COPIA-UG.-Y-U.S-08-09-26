/**
 * Regresión del defecto de recuperación: la contraseña temporal DEBE aplicarse
 * a la identidad que el formulario de login prueba primero y que puede validar
 * la credencial. Antes se priorizaba el `technicalEmail` del vínculo y se podía
 * cambiar una identidad distinta, dejando al usuario sin acceso.
 *
 * Casos: canónica + heredada coexistentes, vínculo verificado, conflicto,
 * identidad ajena, deshabilitada, sin proveedor password y ausencia total.
 */
import assert from 'node:assert/strict';
import {
  identityHasPasswordCapability,
  normalizeAuthIdentityFromProviderData,
  resolveLoginIdentityForPasswordReset,
} from '../server/authIdentityResolution';
import {
  buildCanonicalTechnicalEmail,
  buildLoginTechnicalIdentifierCandidates,
} from '../src/utils/authIdentifierHelper';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  ✘ ${name}`);
    console.error(`    ${err?.stack || err?.message || err}`);
  }
}

const cuenta = { uid: 'user-garcia-1', username: 'garciarol1', email: 'garcia.rol1@portal.es' };
const canonical = buildCanonicalTechnicalEmail('garciarol1');
const fallbacks = buildLoginTechnicalIdentifierCandidates('garciarol1').fallbackTechnicalIds;
const loginOrder = [canonical, ...fallbacks];

const canonicalIdentity = {
  uid: 'user-garcia-1',
  email: canonical,
  disabled: false,
  providerIds: ['password'],
};
const legacyLinkedIdentity = {
  uid: 'fb-legacy-secundario',
  email: 'garcia.rol1@portal.es',
  disabled: false,
  providerIds: ['password'],
};

async function run() {
  console.log('\n=== RESOLUCIÓN DE IDENTIDAD PARA RESTABLECIMIENTO ===\n');

  await test('Orden de candidatos idéntico al login (canónico primero)', () => {
    assert.equal(canonical, 'garciarol1@grupo.local');
    assert.deepEqual(loginOrder, [
      'garciarol1@grupo.local',
      'garciarol1@portal.local',
      'garciarol1@portal.es',
      'garcia.rol1@grupo.local',
      'garcia.rol1@portal.local',
      'garcia.rol1@portal.es',
    ]);
  });

  await test('Canónica propietaria + heredada vinculada: SELECCIONA CANÓNICA (defecto corregido)', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [legacyLinkedIdentity, canonicalIdentity],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: legacyLinkedIdentity.uid,
    });
    // El login usa la canónica; es además UID directo de la cuenta. El vínculo
    // heredado no se toca y no debe bloquear la recuperación de la canónica.
    assert.equal(r.kind, 'SELECTED');
    if (r.kind === 'SELECTED') {
      assert.equal(r.identity.uid, 'user-garcia-1');
      assert.equal(r.correspondence, 'AUTH_UID_IGUAL_CUENTA_UID');
    }
  });

  await test('Canónica + heredada con vínculo canónico: selecciona canónica', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [legacyLinkedIdentity, canonicalIdentity],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: canonicalIdentity.uid,
    });
    assert.equal(r.kind, 'SELECTED');
    if (r.kind === 'SELECTED') {
      assert.equal(r.identity.uid, 'user-garcia-1');
      assert.equal(r.matchedCandidate, canonical);
      assert.equal(r.loginCandidateIndex, 0);
    }
  });

  await test('Sin vínculo y canónica con UID de cuenta: selecciona canónica aunque exista heredada', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [legacyLinkedIdentity, canonicalIdentity],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: null,
    });
    assert.equal(r.kind, 'SELECTED');
    if (r.kind === 'SELECTED') assert.equal(r.identity.email, canonical);
  });

  await test('Sólo identidad heredada vinculada: se selecciona y preserva ese UID', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [legacyLinkedIdentity],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: legacyLinkedIdentity.uid,
    });
    assert.equal(r.kind, 'SELECTED');
    if (r.kind === 'SELECTED') {
      assert.equal(r.identity.uid, 'fb-legacy-secundario');
      assert.equal(r.correspondence, 'VINCULO_AUTH_LINKS_VERIFICADO');
      assert.equal(r.matchedCandidate, 'garcia.rol1@portal.es');
    }
  });

  await test('Identidad canónica ajena: mismatch y no se toca ninguna otra', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [{ ...canonicalIdentity, uid: 'uid-ajeno' }, legacyLinkedIdentity],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: null,
    });
    assert.equal(r.kind, 'IDENTITY_ACCOUNT_MISMATCH');
  });

  await test('Identidad canónica deshabilitada: se detiene aunque haya heredada válida', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [{ ...canonicalIdentity, disabled: true }, legacyLinkedIdentity],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: legacyLinkedIdentity.uid,
    });
    assert.equal(r.kind, 'AUTH_IDENTITY_DISABLED');
  });

  await test('Canónica Google-only: se salta (login no la usaría) y se usa heredada con password', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [
        { ...canonicalIdentity, providerIds: ['google.com'] },
        legacyLinkedIdentity,
      ],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: legacyLinkedIdentity.uid,
    });
    assert.equal(r.kind, 'SELECTED');
    if (r.kind === 'SELECTED') assert.equal(r.identity.uid, legacyLinkedIdentity.uid);
  });

  await test('Sólo identidad Google-only: AUTH_IDENTITY_NOT_FOUND (usar activación inicial)', () => {
    const r = resolveLoginIdentityForPasswordReset({
      loginCandidateEmails: loginOrder,
      existingIdentities: [{ ...canonicalIdentity, providerIds: ['google.com'] }],
      cuentaUid: cuenta.uid,
      verifiedPasswordLinkUid: null,
    });
    assert.equal(r.kind, 'AUTH_IDENTITY_NOT_FOUND');
    if (r.kind === 'AUTH_IDENTITY_NOT_FOUND') {
      assert.equal(r.existingWithoutPassword.length, 1);
    }
  });

  await test('Normalización Admin SDK providerData / Auth batchGet providerUserInfo', () => {
    const a = normalizeAuthIdentityFromProviderData({
      uid: 'u1',
      email: 'U@Grupo.Local',
      providerData: [{ providerId: 'password' }],
    });
    assert.deepEqual(a, {
      uid: 'u1',
      email: 'u@grupo.local',
      disabled: false,
      providerIds: ['password'],
      hasPassword: true,
    });
    const b = normalizeAuthIdentityFromProviderData({
      uid: 'u2',
      email: 'u2@grupo.local',
      providerUserInfo: [{ providerId: 'google.com' }],
    });
    assert.equal(b?.hasPassword, false);
    const c = normalizeAuthIdentityFromProviderData({
      uid: 'u3',
      email: 'u3@grupo.local',
      passwordHash: 'abc',
    });
    assert.equal(c?.hasPassword, true);
    assert.equal(
      identityHasPasswordCapability({ providerIds: ['google.com', 'password'] }),
      true
    );
    assert.equal(identityHasPasswordCapability({ providerIds: ['google.com'] }), false);
  });

  console.log(`\nResultado: ${passed} OK / ${failed} fallos\n`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
