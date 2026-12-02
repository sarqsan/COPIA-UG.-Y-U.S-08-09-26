/**
 * Cuentas SÍNTÉTICAS y desechables para las pruebas E2E sobre el Emulador Oficial.
 *
 * - Ninguna de estas fichas, UIDs, correos, teléfonos ni contraseñas pertenece a personas
 *   reales ni se usa en producción. El dominio @grupo.local es el técnico interno de la app
 *   y aquí solo se alimenta el emulador/stub local.
 * - Los nombres van prefijados con «ZZ E2E» para ser inequívocamente sintéticos y jamás
 *   confundirlos con datos reales ni con las cuentas ficticias de demostración (admin1/admin2).
 * - Este módulo es la ÚNICA fuente de verdad de las credenciales de prueba; lo consumen el
 *   semilla (seed), el orquestador y la especificación Playwright a través del manifiesto
 *   generado en un directorio temporal fuera del repositorio.
 */
export const E2E_PROJECT_ID = 'startup-sanctuary-sln7n'; // namespace del emulador local; nunca Google
export const E2E_FIRESTORE_DATABASE = '(default)';
export const E2E_KEY_ID = 'e2e-rs256-test-key-1';

const nowIso = () => new Date().toISOString();

export const E2E_PERSONAS = [
  {
    id: 'e2e-p-admin',
    nombre: 'ZZ E2E Admin',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    telefono: '600000001',
    activo: true,
    ordenRotacion: 1,
    cicloId: 'E2E-2026-A',
    tipoServicio: 'GUARDIA',
  },
  {
    id: 'e2e-p-gu1',
    nombre: 'ZZ E2E Guardia Uno',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    telefono: '600000002',
    activo: true,
    ordenRotacion: 2,
    cicloId: 'E2E-2026-A',
    tipoServicio: 'GUARDIA',
  },
  {
    id: 'e2e-p-gu2',
    nombre: 'ZZ E2E Guardia Dos',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    telefono: '600000003',
    activo: true,
    ordenRotacion: 3,
    cicloId: 'E2E-2026-A',
    tipoServicio: 'GUARDIA',
  },
  {
    id: 'e2e-p-us1',
    nombre: 'ZZ E2E Uso Uno',
    empleo: 'ROL 1',
    grupo: 'US_SEGURIDAD',
    telefono: '600000004',
    activo: true,
    ordenRotacion: 1,
    cicloId: 'E2E-2026-A',
    tipoServicio: 'US',
  },
  {
    id: 'e2e-p-us2',
    nombre: 'ZZ E2E Uso Dos',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    telefono: '600000005',
    activo: true,
    ordenRotacion: 2,
    cicloId: 'E2E-2026-A',
    tipoServicio: 'US',
  },
  {
    id: 'e2e-p-sus',
    nombre: 'ZZ E2E Suspendido Uno',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    telefono: '600000006',
    activo: true,
    ordenRotacion: 4,
    cicloId: 'E2E-2026-A',
    tipoServicio: 'GUARDIA',
  },
];

export const E2E_ACCOUNTS = [
  {
    uid: 'e2e-uid-admin',
    personaId: 'e2e-p-admin',
    username: 'e2eadmin',
    email: 'e2eadmin@grupo.local',
    password: 'E2e!Prueba-2026-Admin#',
    nombre: 'ZZ E2E Admin',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    accesoSuspendido: false,
  },
  {
    uid: 'e2e-uid-gu1',
    personaId: 'e2e-p-gu1',
    username: 'e2euguno',
    email: 'e2euguno@grupo.local',
    password: 'E2e!Prueba-2026-Gu1#',
    nombre: 'ZZ E2E Guardia Uno',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    accesoSuspendido: false,
  },
  {
    uid: 'e2e-uid-gu2',
    personaId: 'e2e-p-gu2',
    username: 'e2eugdos',
    email: 'e2eugdos@grupo.local',
    password: 'E2e!Prueba-2026-Gu2#',
    nombre: 'ZZ E2E Guardia Dos',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    accesoSuspendido: false,
  },
  {
    uid: 'e2e-uid-us1',
    personaId: 'e2e-p-us1',
    username: 'e2euspe1',
    email: 'e2euspe1@grupo.local',
    password: 'E2e!Prueba-2026-Us1#',
    nombre: 'ZZ E2E Uso Uno',
    rol: 'USUARIO',
    tipoServicio: 'US',
    accesoSuspendido: false,
  },
  {
    uid: 'e2e-uid-us2',
    personaId: 'e2e-p-us2',
    username: 'e2euspe2',
    email: 'e2euspe2@grupo.local',
    password: 'E2e!Prueba-2026-Us2#',
    nombre: 'ZZ E2E Uso Dos',
    rol: 'USUARIO',
    tipoServicio: 'US',
    accesoSuspendido: false,
  },
  {
    uid: 'e2e-uid-sus',
    personaId: 'e2e-p-sus',
    username: 'e2esus1',
    email: 'e2esus1@grupo.local',
    password: 'E2e!Prueba-2026-Sus#',
    nombre: 'ZZ E2E Suspendido Uno',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    accesoSuspendido: true,
  },
];

export function buildManifest() {
  return {
    projectId: E2E_PROJECT_ID,
    database: E2E_FIRESTORE_DATABASE,
    keyId: E2E_KEY_ID,
    generatedAt: nowIso(),
    synthetic: true,
    accounts: E2E_ACCOUNTS,
    personas: E2E_PERSONAS,
  };
}
