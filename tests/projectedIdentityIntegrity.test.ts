/**
 * Regresión de integridad de identidad en proyecciones Zero-IAM.
 *
 * Cubre la distinción entre:
 *   - identidad válida (alias o nombre enmascarado),
 *   - neutro legítimo verificado por sincronización (`sin_datos`),
 *   - proyección degradada heredada (neutra sin verificación) y
 *   - preservación de identidad cuando la ficha origen pierde datos.
 */
import assert from 'node:assert/strict';
import {
  buildDirectorioOperativoDoc,
  preserveProjectedIdentity,
} from './helpers/legacyZeroIamStore';
import {
  countDegradedProjectedIdentities,
  getProjectedIdentityState,
  hasUsableProjectedIdentity,
  isDegradedProjectedIdentity,
  isProjectionIdentityDegraded,
} from '../src/utils/projectedIdentity';
import { detectDegradedQuadrantIdentities } from '../src/utils/quadrantIdentityCoverage';
import type { Persona, ServicioDia } from '../src/types';

const basePersona = (over: Partial<Persona>): Persona => ({
  id: 'p-1',
  nombre: '',
  empleo: 'ROL 1',
  grupo: 'U.G.',
  tipoServicio: 'GUARDIA',
  telefono: '',
  activo: true,
  fechaCreacion: '',
  fechaActualizacion: '',
  ...over,
});

const servicio = (ids: string[]): ServicioDia =>
  ({
    id: 'srv-1',
    cuadranteId: 'q-1',
    fecha: '2026-12-03',
    diaSemana: 3,
    esFinDeSemana: false,
    horaInicio: '08:00',
    horaFin: '08:00',
    titulares: {
      rol1: [
        { personaIdOriginal: ids[0], personaIdReal: ids[0] },
        { personaIdOriginal: ids[1], personaIdReal: ids[1] },
      ],
      rol2: [
        { personaIdOriginal: ids[2], personaIdReal: ids[2] },
        { personaIdOriginal: ids[3], personaIdReal: ids[3] },
      ],
    },
    imaginarias: {
      rol1: { personaIdOriginal: ids[0], personaIdReal: ids[0] },
      rol2: { personaIdOriginal: ids[1], personaIdReal: ids[1] },
    },
    tieneModificacionesManuales: false,
    ultimaActualizacion: '',
  }) as unknown as ServicioDia;

const tests: Array<[string, () => void]> = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

test('proyección con nombre real queda verificada como ok y enmascarada', () => {
  const doc = buildDirectorioOperativoDoc(basePersona({ nombre: 'GARCIA' }));
  assert.equal(doc.nombre, 'GAR***');
  assert.equal(doc.aliasVisible, 'GAR***');
  assert.equal(getProjectedIdentityState(doc), 'ok');
  assert.equal(hasUsableProjectedIdentity(doc), true);
  assert.equal(isDegradedProjectedIdentity(doc), false);
});

test('proyección de ficha sin datos registra neutro legítimo sin_datos', () => {
  const doc = buildDirectorioOperativoDoc(basePersona({ nombre: '', alias: undefined }));
  assert.equal(doc.nombre, 'Usuario U.G.');
  assert.equal(getProjectedIdentityState(doc), 'sin_datos');
  assert.equal(isDegradedProjectedIdentity(doc), false);
});

test('neutro heredado sin verificación se detecta como degradado', () => {
  const legacy = { id: 'p-1', nombre: 'Usuario U.G.', aliasVisible: 'Usuario U.G.' };
  assert.equal(isDegradedProjectedIdentity(legacy), true);
  assert.equal(
    isProjectionIdentityDegraded(legacy, { nombre: 'GARCIA' }),
    true,
    'origen con datos + proyección neutra = degradada'
  );
  assert.equal(
    isProjectionIdentityDegraded(legacy, { nombre: '' }),
    false,
    'origen sin datos + proyección neutra = neutro legítimo, no corrupción'
  );
  assert.equal(countDegradedProjectedIdentities([legacy, { nombre: 'Fenix' }]), 1);
});

test('sincronización preserva identidad verificada si la ficha origen pierde el nombre', () => {
  const existing = buildDirectorioOperativoDoc(basePersona({ nombre: 'GARCIA' }));
  const projected = buildDirectorioOperativoDoc(basePersona({ nombre: '' }));
  const { doc, preserved } = preserveProjectedIdentity(projected, existing);
  assert.equal(preserved, true);
  assert.equal(doc.nombre, 'GAR***');
  assert.equal(doc.aliasVisible, 'GAR***');
  assert.equal(getProjectedIdentityState(doc), 'ok');
  assert.equal(isDegradedProjectedIdentity(doc), false);
});

test('no se preserva una identidad heredada no verificada', () => {
  const existing = { id: 'p-1', nombre: 'GAR***', aliasVisible: 'GAR***' };
  const projected = buildDirectorioOperativoDoc(basePersona({ nombre: '' }));
  const { doc, preserved } = preserveProjectedIdentity(projected, existing);
  assert.equal(preserved, false);
  assert.equal(getProjectedIdentityState(doc), 'sin_datos');
});

test('IDs de cuadrante ausentes o incoherentes bloquean; neutro legítimo no', () => {
  const personas: Persona[] = [
    basePersona({ id: 'p-1', nombre: 'GAR***', identidadEstado: 'ok' }),
    basePersona({ id: 'p-2', nombre: '', identidadEstado: 'sin_datos' }),
  ];
  const soloPresentes = detectDegradedQuadrantIdentities(
    personas,
    [servicio(['p-1', 'p-2', 'p-1', 'p-2'])]
  );
  assert.equal(soloPresentes.degradedCount, 0);

  const conAusente = detectDegradedQuadrantIdentities(
    personas,
    [servicio(['p-1', 'p-2', 'p-3', 'p-2'])]
  );
  assert.equal(conAusente.degradedCount, 1);
  assert.deepEqual(conAusente.personaIds, ['p-3']);

  const incoherente = detectDegradedQuadrantIdentities(
    [
      basePersona({ id: 'p-1', nombre: 'Usuario U.G.', identidadEstado: 'ok' }),
      basePersona({ id: 'p-2', nombre: '', identidadEstado: 'sin_datos' }),
    ],
    [servicio(['p-1', 'p-2', 'p-1', 'p-2'])]
  );
  assert.equal(incoherente.degradedCount, 1);
  assert.deepEqual(incoherente.personaIds, ['p-1']);
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}
console.log(`\nRESULTADO IDENTIDAD PROYECCIONES: ${tests.length - failed} PASS / ${failed} FAIL`);
if (failed > 0) process.exit(1);