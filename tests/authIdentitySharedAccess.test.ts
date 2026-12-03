/**
 * Estado compartido de acceso (vínculo histórico vs identidad Auth verificada)
 * y contrato único de máscara/desambiguación.
 */
import assert from 'node:assert/strict';
import {
  resolveAccountAuthAccess,
  type AuthLinkForAccessResolution,
} from '../server/authIdentityResolution';
import {
  buildCanonicalTechnicalEmail,
  buildLoginTechnicalIdentifierCandidates,
} from '../src/utils/authIdentifierHelper';
import {
  disambiguateVisibleLabels,
  maskDisplayName,
} from '../src/utils/nameMask';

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

const canonical = buildCanonicalTechnicalEmail('garciarol1');
const fallbacks = buildLoginTechnicalIdentifierCandidates('garciarol1').fallbackTechnicalIds;
const loginOrder = [canonical, ...fallbacks];
const canonicalIdentity = {
  uid: 'user-garcia-1',
  email: canonical,
  disabled: false,
  providerIds: ['password'],
};

// ===========================================================================
// Estado compartido de acceso y máscara/desambiguación
// ===========================================================================
const sharedLink = (over: Partial<AuthLinkForAccessResolution>): AuthLinkForAccessResolution => ({
  firebaseUid: 'fb-link-1',
  cuentaUid: 'user-garcia-1',
  personaId: 'pers-garcia-1',
  authMethod: 'PASSWORD_LOCAL',
  technicalEmail: canonical,
  ...over,
});

async function runSharedAccessAndMaskChecks() {
  console.log('\n=== ESTADO COMPARTIDO DE ACCESO / MÁSCARA ===\n');

  await test('Vínculo PASSWORD_LOCAL sin consulta real NO acredita contraseña (UNVERIFIED)', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [],
      links: [sharedLink({})],
    });
    assert.equal(r.state, 'CONFLICT');
    assert.equal(r.code, 'AUTH_LINK_UNVERIFIED');
    assert.equal(r.verification, 'UNVERIFIED');
    assert.equal(r.canActivateInitial, false);
    assert.equal(r.canResetPassword, false);
    assert.match(r.message, /no se ha verificado/i);
  });

  await test('Sólo Google/externo sin verificación real NO permite activar (M-2 fail-closed)', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [],
      links: [
        sharedLink({
          firebaseUid: 'fb-google-1',
          authMethod: 'GOOGLE_RECOVERY',
          technicalEmail: 'recuperacion@gmail.com',
        }),
      ],
    });
    assert.equal(r.state, 'PENDING_ACTIVATION');
    assert.equal(r.canActivateInitial, false);
    assert.equal(r.canResetPassword, false);
    assert.equal(r.verification, 'UNVERIFIED');
    assert.equal(r.code, 'AUTH_IDENTITY_UNVERIFIED');
  });

  await test('M-2: NOT_FOUND verificado por lookup permite activación ordinaria', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [],
      links: [],
      verification: 'VERIFIED',
    });
    assert.equal(r.state, 'NOT_FOUND');
    assert.equal(r.code, 'NO_AUTH_IDENTITY');
    assert.equal(r.verification, 'VERIFIED');
    assert.equal(r.canActivateInitial, true);
    assert.equal(r.canResetPassword, false);
  });

  await test('M-2: NOT_FOUND sin verificación queda bloqueado', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [],
      links: [],
    });
    assert.equal(r.state, 'NOT_FOUND');
    assert.equal(r.code, 'AUTH_IDENTITY_UNVERIFIED');
    assert.equal(r.verification, 'UNVERIFIED');
    assert.equal(r.canActivateInitial, false);
    assert.equal(r.canResetPassword, false);
  });

  await test('M-2: identidad existente sin vínculo local no permite crear otra', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [
        {
          uid: 'fb-ajena-1',
          email: 'otra.identidad@externa.invalid',
          disabled: false,
          providerIds: ['password'],
        },
      ],
      links: [],
      verification: 'VERIFIED',
    });
    assert.equal(r.state, 'CONFLICT');
    assert.equal(r.code, 'UNLINKED_AUTH_IDENTITY');
    assert.equal(r.canActivateInitial, false);
    assert.equal(r.canResetPassword, false);
  });

  await test('M-2: vínculo Google verificado conserva recuperación y permite crear acceso ordinario', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [
        {
          uid: 'fb-google-1',
          email: 'recuperacion@gmail.com',
          disabled: false,
          providerIds: ['google.com'],
        },
      ],
      links: [
        sharedLink({
          firebaseUid: 'fb-google-1',
          authMethod: 'GOOGLE_RECOVERY',
          technicalEmail: 'recuperacion@gmail.com',
        }),
      ],
      verification: 'VERIFIED',
    });
    assert.equal(r.state, 'PENDING_ACTIVATION');
    assert.equal(r.code, 'NO_PASSWORD_IDENTITY');
    assert.equal(r.canActivateInitial, true);
    assert.equal(r.canResetPassword, false);
  });

  await test('Vínculo PASSWORD_LOCAL con identidad real verificada => ACTIVATED y reset', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [{ ...canonicalIdentity }],
      links: [sharedLink({})],
      verification: 'VERIFIED',
    });
    assert.equal(r.state, 'ACTIVATED');
    assert.equal(r.code, 'PASSWORD_IDENTITY_VERIFIED');
    assert.equal(r.verification, 'VERIFIED');
    assert.equal(r.canActivateInitial, false);
    assert.equal(r.canResetPassword, true);
  });

  await test('Identidad con proveedor password pero sin evidencia VERIFIED no activa', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [{ ...canonicalIdentity }],
      links: [sharedLink({})],
    });
    assert.equal(r.state, 'CONFLICT');
    assert.equal(r.code, 'AUTH_LINK_UNVERIFIED');
    assert.equal(r.canResetPassword, false);
  });

  await test('Vínculo heredado/legado sin identidad real verificada => conflicto fail-closed', () => {
    const r = resolveAccountAuthAccess({
      cuentaUid: 'user-garcia-1',
      loginCandidateEmails: loginOrder,
      identities: [],
      links: [
        sharedLink({
          authMethod: 'PASSWORD_LOCAL',
          technicalEmail: 'garciarol1@grupo.local',
        }),
      ],
      verification: 'VERIFIED',
    });
    assert.equal(r.state, 'CONFLICT');
    assert.equal(r.code, 'STALE_AUTH_LINK');
    assert.equal(r.canActivateInitial, false);
  });

  await test('Máscara: tres caracteres alfanuméricos visibles y espacios ocultos', () => {
    assert.equal(maskDisplayName('Santiago Arquero'), 'San*************');
    assert.equal(maskDisplayName('Francisco Pérez'), 'Fra************');
    assert.equal(maskDisplayName('Ana'), 'Ana');
    assert.equal(maskDisplayName('MARTINEZ GARCIA'), 'MAR************');
    assert.equal(maskDisplayName('  Ana  María '), 'Ana*******');
  });

  await test('Desambiguación: dos etiquetas idénticas de IDs distintos reciben sufijos', () => {
    const labels = disambiguateVisibleLabels({
      items: [
        { id: 'a', label: maskDisplayName('Santiago Arquero') },
        { id: 'b', label: maskDisplayName('Santiago Arquero') },
        { id: 'a', label: maskDisplayName('Santiago Arquero') },
      ],
      getLabel: (x) => x.label,
      getId: (x) => x.id,
    });
    assert.deepEqual(labels, ['San*************', 'San************* (2)', 'San*************']);
  });
}


runSharedAccessAndMaskChecks().then(() => {
  console.log(`\nResultado estado/máscara: ${passed} OK / ${failed} fallos\n`);
  process.exit(failed === 0 ? 0 : 1);
});
