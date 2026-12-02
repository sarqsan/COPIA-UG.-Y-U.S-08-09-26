/**
 * Siembra de datos SÍNTETICOS en el Emulador Oficial de Firestore.
 *
 * - Se ejecuta únicamente dentro de `firebase emulators:exec` (FIRESTORE_EMULATOR_HOST apunta
 *   a 127.0.0.1:8080) y con el proyecto local de pruebas. Nunca toca Google ni la base real.
 * - Idempotente a efectos prácticos: cada ejecución del emulador parte de cero; los IDs son
 *   deterministas y todos los documentos son sintéticos (prefijos «ZZ E2E» / «e2e-*»).
 * - Usa firebase-admin, que omite las reglas (necesario para sembrar); la VERIFICACIÓN de las
 *   reglas la hacen las pruebas E2E con tokens de usuario y el cliente SDK del navegador.
 */
import { E2E_PERSONAS, E2E_ACCOUNTS } from './accounts.mjs';

const now = () => new Date().toISOString();

export async function seedSyntheticData() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (!host || !/127\.0\.0\.1|localhost/.test(host)) {
    throw new Error(
      `[seed] FIRESTORE_EMULATOR_HOST no apunta al emulador local (valor: ${host || 'vacío'}). Abortando por seguridad.`
    );
  }
  const { initializeApp, getApps, deleteApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');

  const app =
    getApps().find((a) => a.name === 'e2e-seed') ||
    initializeApp({ projectId: 'startup-sanctuary-sln7n' }, 'e2e-seed');
  const db = getFirestore(app); // (default) del emulador

  const ts = now();

  const batch = db.batch();

  // Personas (fichas operativas sintéticas)
  for (const p of E2E_PERSONAS) {
    batch.set(db.collection('personas').doc(p.id), {
      ...p,
      fechaCreacion: ts,
      fechaActualizacion: ts,
    });
    // Proyección minimizada que lee el directorio operativo de usuarios ordinarios
    batch.set(db.collection('directorio_operativo').doc(p.id), {
      id: p.id,
      empleo: p.empleo,
      grupo: p.grupo,
      tipoServicio: p.tipoServicio,
      activo: p.activo,
      ordenRotacion: p.ordenRotacion,
      cicloId: p.cicloId,
    });
  }

  // Cuentas (estado de acceso); documento = UID (patrón del sistema: /cuentas/{uid})
  for (const a of E2E_ACCOUNTS) {
    const accountDoc = {
      id: a.uid,
      uid: a.uid,
      personaId: a.personaId,
      username: a.username,
      email: a.email,
      nombre: a.nombre,
      rol: a.rol,
      activo: true,
      telefono: undefined,
      tipoServicio: a.tipoServicio,
      fechaCreacion: ts,
      ultimoAcceso: ts,
      requiereCambioCredenciales: false,
      hashAlgorithm: 'scrypt-v1',
      mfaEnabled: false,
      accesoSuspendido: a.accesoSuspendido === true,
      ...(a.accesoSuspendido === true
        ? {
            accesoSuspensionMotivo: 'ZZ E2E — suspensión administrativa sintética de prueba',
            accesoSuspensionFecha: ts,
            accesoSuspensionAdminUid: 'e2e-uid-admin',
          }
        : {}),
    };
    // elimina campos undefined (Firestore los rechaza)
    for (const k of Object.keys(accountDoc)) {
      if (accountDoc[k] === undefined) delete accountDoc[k];
    }
    batch.set(db.collection('cuentas').doc(a.uid), accountDoc);
  }

  await batch.commit();
  await deleteApp(app);
  return { personas: E2E_PERSONAS.length, cuentas: E2E_ACCOUNTS.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seedSyntheticData()
    .then((r) => {
      console.log(`[seed] OK personas=${r.personas} cuentas=${r.cuentas}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[seed] FAIL:', err?.message || err);
      process.exit(1);
    });
}
