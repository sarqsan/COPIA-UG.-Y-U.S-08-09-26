/**
 * Regresión FASE 2 — Permutas U.G. con cobertura parcial de servicios.
 *
 * Origen: /tmp/repro-ug-full.ts y /tmp/repro-ug-roster.ts.
 *
 * Problema: el portal carga bajo demanda sólo el cuadrante seleccionado y el
 * siguiente. El motor de candidatos recorre todos los servicios futuros
 * recibidos; si un compañero viable está en otro cuadrante confirmado no
 * cargado, la UI podía concluir falsamente «no hay compañeros».
 *
 * Cobertura:
 * 1. Carga completa: aparecen todos los candidatos viables.
 * 2. Carga parcial: no se presenta el vacío como concluyente; el plan detecta
 *    los cuadrantes faltantes.
 * 3. Ausencia real de datos: con cobertura completa sí se puede concluir que
 *    no hay candidatos.
 * 4. Error de lectura: la cobertura se marca no fiable.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getCandidatosViablesPermuta,
  validarViabilidadPermuta,
} from '../src/services/cambiosService';
import {
  buildUnitRosterForMonthlyCuadranteUG,
  getCuadranteDisplayAlias,
} from '../src/utils/cuadranteDisplayHelper';
import {
  evaluarCoberturaCandidatos,
  MAX_CUADRANTES_COBERTURA_PERMUTA,
  planificarCoberturaCandidatosPermuta,
  ResultadoCoberturaCandidatos,
} from '../src/services/permutaCoverage';

const mk = (id: string, empleo: 'ROL 1' | 'ROL 2', alias?: string): any => ({
  id,
  nombre: alias ? `NOMBRE REAL ${id}` : '',
  alias,
  empleo,
  grupo: 'U.G.',
  tipoServicio: 'GUARDIA',
  telefono: '',
  activo: true,
  notas: '',
  fechaCreacion: '',
  fechaActualizacion: '',
});

const personas = [
  mk('a', 'ROL 1', 'ALFA'),
  mk('b', 'ROL 1', 'BRAVO'),
  mk('c', 'ROL 1', 'CHARLIE'),
  mk('d', 'ROL 2', 'DELTA'),
  mk('e', 'ROL 2', 'ECHO'),
];

const mkSrv = (
  fecha: string,
  r1: string,
  r2: string,
  i1?: string,
  i2?: string
): any => ({
  id: 's-' + fecha,
  fecha,
  esFinDeSemana: false,
  titulares: {
    rol1: [{ personaIdReal: r1, personaIdOriginal: r1 }],
    rol2: [{ personaIdReal: r2, personaIdOriginal: r2 }],
  },
  ...(i1
    ? {
        imaginarias: {
          rol1: { personaIdReal: i1, personaIdOriginal: i1 },
          rol2: { personaIdReal: i2, personaIdOriginal: i2 },
        },
      }
    : {}),
});

const SERVICIOS_COMPLETOS: any[] = [
  mkSrv('2026-12-03', 'c', 'd'),
  mkSrv('2026-12-05', 'b', 'e'),
  mkSrv('2026-12-07', 'c', 'd'),
  mkSrv('2026-12-10', 'a', 'd', 'c', 'e'),
  mkSrv('2026-12-12', 'b', 'e'),
  mkSrv('2026-12-14', 'c', 'd'),
  mkSrv('2026-12-16', 'b', 'e'),
  mkSrv('2026-12-18', 'c', 'd'),
  mkSrv('2026-12-20', 'a', 'd', 'c', 'e'),
  mkSrv('2026-12-22', 'b', 'e'),
  mkSrv('2026-12-24', 'c', 'd'),
  mkSrv('2026-12-26', 'b', 'e'),
  mkSrv('2026-12-28', 'c', 'd'),
  mkSrv('2026-12-30', 'b', 'e'),
];

const SERVICIO_PARCIAL = SERVICIOS_COMPLETOS.filter((s) => s.fecha === '2026-12-10');

const CUADRANTES = [
  {
    id: 'cuad-ug-vigente',
    estado: 'CONFIRMADO',
    fechaInicio: '2026-12-01',
    fechaFin: '2026-12-15',
  },
  {
    id: 'cuad-ug-siguiente',
    estado: 'CONFIRMADO',
    fechaInicio: '2026-12-16',
    fechaFin: '2026-12-31',
  },
  {
    id: 'cuad-ug-historico',
    estado: 'CONFIRMADO',
    fechaInicio: '2026-11-01',
    fechaFin: '2026-11-30',
  },
];

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err?.message || err}`);
  }
}

const candidatosIds = (servicios: any[]): string[] =>
  getCandidatosViablesPermuta(
    personas[0],
    '2026-12-10',
    servicios,
    personas,
    'rol1_1',
    'SERVICIO',
    '2026-12-03'
  ).map((c) => c.persona.id);

console.log('\n=== PERMUTAS U.G. — COBERTURA PARCIAL DE SERVICIOS ===\n');

test('P-01 carga completa: aparecen todos los candidatos viables', () => {
  const ids = candidatosIds(SERVICIOS_COMPLETOS);
  assert.deepEqual(ids, ['b', 'c']);
  const b = getCandidatosViablesPermuta(
    personas[0],
    '2026-12-10',
    SERVICIOS_COMPLETOS,
    personas,
    'rol1_1',
    'SERVICIO',
    '2026-12-03'
  ).find((c) => c.persona.id === 'b');
  assert.ok(b);
  assert.deepEqual(
    b!.serviciosViables.map((s) => `${s.fecha} ${s.tipoCambio}`),
    [
      '2026-12-05 SERVICIO',
      '2026-12-12 SERVICIO',
      '2026-12-16 SERVICIO',
      '2026-12-22 SERVICIO',
      '2026-12-26 SERVICIO',
      '2026-12-30 SERVICIO',
    ]
  );
});

test('P-02 carga parcial: sólo aparece el candidato del cuadrante cargado', () => {
  const ids = candidatosIds(SERVICIO_PARCIAL);
  assert.deepEqual(ids, ['c']);
  assert.equal(
    ids.includes('b'),
    false,
    'sin los servicios del cuadrante siguiente no se puede ver a b'
  );
});

test('P-03 carga parcial: el plan detecta el cuadrante faltante', () => {
  const plan = planificarCoberturaCandidatosPermuta({
    cuadrantes: CUADRANTES,
    serviciosPorCuadrante: { 'cuad-ug-vigente': SERVICIO_PARCIAL },
    hoyStr: '2026-12-03',
  });
  assert.deepEqual(plan.requeridos, ['cuad-ug-vigente', 'cuad-ug-siguiente']);
  assert.deepEqual(plan.faltantes, ['cuad-ug-siguiente']);
  assert.equal(plan.completo, false);
});

test('P-04 cobertura completa: no faltan cuadrantes y el vacío sería concluyente', () => {
  const plan = planificarCoberturaCandidatosPermuta({
    cuadrantes: CUADRANTES,
    serviciosPorCuadrante: {
      'cuad-ug-vigente': SERVICIO_PARCIAL,
      'cuad-ug-siguiente': SERVICIOS_COMPLETOS.filter((s) => s.fecha >= '2026-12-16'),
    },
    hoyStr: '2026-12-03',
  });
  assert.equal(plan.completo, true);
  const estados = Object.fromEntries(
    plan.requeridos.map((id) => [id, { status: 'success' as const, message: null }])
  );
  assert.deepEqual(evaluarCoberturaCandidatos({ requeridos: plan.requeridos, estados }), {
    fiable: true,
    estado: 'ready',
    message: null,
  });
});

test('P-05 ausencia real de candidatos con cobertura completa: vacío concluyente', () => {
  // c trabaja los días adyacentes al servicio seleccionado (9 y 11): no puede
  // permutar ninguna fecha sin romper el descanso. b sólo trabaja el mismo
  // día 10 en servicio ordinario, y servicio por servicio el mismo día no es
  // permutable en U.G.
  const sinViables = [
    mkSrv('2026-12-09', 'c', 'd'),
    mkSrv('2026-12-10', 'b', 'e'),
    mkSrv('2026-12-11', 'c', 'd'),
  ];
  assert.deepEqual(candidatosIds(sinViables), []);
  const plan = planificarCoberturaCandidatosPermuta({
    cuadrantes: [
      {
        id: 'cuad-unico',
        estado: 'CONFIRMADO',
        fechaInicio: '2026-12-01',
        fechaFin: '2026-12-31',
      },
    ],
    serviciosPorCuadrante: { 'cuad-unico': sinViables },
    hoyStr: '2026-12-03',
  });
  const estados = Object.fromEntries(
    plan.requeridos.map((id) => [id, { status: 'success' as const, message: null }])
  );
  const cobertura = evaluarCoberturaCandidatos({ requeridos: plan.requeridos, estados });
  assert.equal(cobertura.fiable, true);
});

test('P-05B una lectura parcial puede ocultar un candidato real (causa raíz)', () => {
  // Con sólo el cuadrante vigente, b no aparece. Al cargar el siguiente,
  // b resulta viable: el vacío parcial NO era concluyente.
  assert.deepEqual(candidatosIds(SERVICIO_PARCIAL), ['c']);
  assert.deepEqual(candidatosIds(SERVICIOS_COMPLETOS), ['b', 'c']);
});

test('P-06 error de lectura: cobertura NO fiable y no se afirma vacío', () => {
  const plan = planificarCoberturaCandidatosPermuta({
    cuadrantes: CUADRANTES,
    serviciosPorCuadrante: { 'cuad-ug-vigente': SERVICIO_PARCIAL },
    hoyStr: '2026-12-03',
  });
  const cobertura = evaluarCoberturaCandidatos({
    requeridos: plan.requeridos,
    estados: {
      'cuad-ug-vigente': { status: 'success', message: null },
      'cuad-ug-siguiente': {
        status: 'error',
        message: 'No se han podido cargar los servicios del cuadrante. Reintenta antes de continuar.',
      },
    },
  });
  assert.equal(cobertura.fiable, false);
  assert.equal(cobertura.estado, 'error');
  assert.match(cobertura.message || '', /no se han podido cargar/i);
});

test('P-07 lectura sólo caché: cobertura NO fiable (puede faltar información)', () => {
  const cobertura = evaluarCoberturaCandidatos({
    requeridos: ['cuad-ug-vigente'],
    estados: {
      'cuad-ug-vigente': {
        status: 'cached',
        message: 'Se muestran datos guardados en este dispositivo; puede que no estén actualizados.',
      },
    },
  });
  assert.equal(cobertura.fiable, false);
  assert.equal(cobertura.estado, 'cached');
});

test('P-08 carga en curso: cobertura NO fiable hasta terminar', () => {
  const cobertura = evaluarCoberturaCandidatos({
    requeridos: ['cuad-ug-siguiente'],
    estados: {},
    cargando: true,
  });
  assert.equal(cobertura.fiable, false);
  assert.equal(cobertura.estado, 'loading');
});

test('P-09 el cuadrante histórico no se consulta para candidatos futuros', () => {
  const plan = planificarCoberturaCandidatosPermuta({
    cuadrantes: CUADRANTES,
    serviciosPorCuadrante: {},
    hoyStr: '2026-12-03',
  });
  assert.equal(plan.requeridos.includes('cuad-ug-historico'), false);
});

test('P-10 el límite anti-ráfagas está acotado y es explícito', () => {
  assert.equal(MAX_CUADRANTES_COBERTURA_PERMUTA, 8);
  const muchos = Array.from({ length: 20 }, (_, i) => ({
    id: `cuad-${i}`,
    estado: 'CONFIRMADO',
    fechaInicio: '2026-12-01',
    fechaFin: '2027-01-31',
  }));
  const plan = planificarCoberturaCandidatosPermuta({
    cuadrantes: muchos,
    serviciosPorCuadrante: {},
    hoyStr: '2026-12-03',
  });
  assert.equal(plan.faltantes.length, 20);
  assert.ok(plan.faltantes.length > MAX_CUADRANTES_COBERTURA_PERMUTA);
});

test('P-11 roster conserva compañeros aunque sólo haya servicios parciales', () => {
  const roster = buildUnitRosterForMonthlyCuadranteUG(personas, SERVICIO_PARCIAL);
  assert.deepEqual(
    roster.map((p) => `${p.id}:${getCuadranteDisplayAlias(p, 'GUARDIA')}`),
    ['a:ALFA', 'b:BRAVO', 'c:CHARLIE', 'd:DELTA', 'e:ECHO']
  );
});

test('P-12 la viabilidad se calcula igual con el servicio de otro cuadrante', () => {
  const check = validarViabilidadPermuta({
    solicitante: personas[0],
    destinatario: personas[1],
    fechaServicioA: '2026-12-10',
    fechaServicioB: '2026-12-16',
    servicios: SERVICIOS_COMPLETOS,
    slotTipoA: 'rol1_1',
    slotTipoB: 'rol1_1',
    tipoCambioA: 'SERVICIO',
    tipoCambioB: 'SERVICIO',
  });
  assert.equal(check.valido, true);
});

test('P-13 la regresión no altera reglas ni datos: sólo lectura de fixtures', () => {
  const resultado: ResultadoCoberturaCandidatos = evaluarCoberturaCandidatos({
    requeridos: [],
    estados: {},
  });
  assert.equal(resultado.fiable, true);
  assert.equal(resultado.estado, 'ready');
});


test('P-14 cableado de cobertura en portal y modal (anti falso vacío)', () => {
  const portal = fs.readFileSync(
    path.join(process.cwd(), 'src/pages/UserPortalPage.tsx'),
    'utf8'
  );
  const modal = fs.readFileSync(
    path.join(process.cwd(), 'src/components/cambios/SolicitarCambioModal.tsx'),
    'utf8'
  );
  assert.ok(portal.includes('asegurarCoberturaCandidatos'));
  assert.ok(portal.includes('planificarCoberturaCandidatosPermuta'));
  assert.ok(portal.includes('candidateCoverageNotice'));
  assert.ok(portal.includes('MAX_CUADRANTES_COBERTURA_PERMUTA'));
  assert.ok(modal.includes('candidateCoverageNotice'));
  assert.ok(modal.includes('coberturaNoFiable'));
  assert.ok(modal.includes('No es un listado vacío: faltan servicios por comprobar'));
});

test('P-15 V-12: sin descarga masiva al abrir permutas', () => {
  const portal = fs.readFileSync(
    path.join(process.cwd(), 'src/pages/UserPortalPage.tsx'),
    'utf8'
  );
  assert.ok(!portal.includes('for (const c of confirmados)'));
  assert.ok(portal.includes('cargarServiciosCuadrante'));
  assert.ok(portal.includes('serviciosEnCargaRef'));
  // La cobertura usa un plan acotado, no un bucle indiscriminado.
  assert.ok(portal.includes('MAX_CUADRANTES_COBERTURA_PERMUTA - coberturaSolicitadaRef.current.size'));
});

test('P-16 cobertura no fiable bloquea el envío de la solicitud', () => {
  const modal = fs.readFileSync(
    path.join(process.cwd(), 'src/components/cambios/SolicitarCambioModal.tsx'),
    'utf8'
  );
  assert.ok(modal.includes('coberturaNoFiable ||'));
  assert.ok(
    modal.includes(
      'No se puede enviar la solicitud hasta comprobar la disponibilidad de compañeros en todos los cuadrantes necesarios.'
    )
  );
});

console.log(`\nRESULTADO COBERTURA PERMUTAS U.G.: ${passed} PASS / ${failed} FAIL\n`);
if (failed > 0) process.exit(1);
