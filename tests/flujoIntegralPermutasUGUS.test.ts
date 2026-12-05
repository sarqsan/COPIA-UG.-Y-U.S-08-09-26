/**
 * REGRESIÓN INTEGRAL DE CAMBIOS / PERMUTAS U.G. Y U.S.
 *
 * Cubre el ciclo completo solicitado:
 *  1. Solicitud entre dos usuarios de la misma unidad.
 *  2. Notificación al destinatario y al solicitante.
 *  3. Respuesta del destinatario: aceptar, rechazar o contraofertar.
 *  4. Notificación al solicitante y aviso a Administración.
 *  5. Aceptación de la contraoferta por el solicitante.
 *  6. Autorización/rechazo administrativo, documento justificativo y
 *     aplicación efectiva en el cuadrante (titular real, titular original,
 *     devolución y métricas).
 *  7. Aislamiento estricto U.G./U.S. en candidatos y notificaciones.
 */
import assert from 'node:assert/strict';

const mockStorage: Record<string, string> = {};
(global as any).localStorage = {
  getItem: (key: string) => mockStorage[key] || null,
  setItem: (key: string, val: string) => {
    mockStorage[key] = val;
  },
  removeItem: (key: string) => {
    delete mockStorage[key];
  },
  clear: () => {
    Object.keys(mockStorage).forEach((k) => delete mockStorage[k]);
  },
};
(global as any).window = {
  localStorage: (global as any).localStorage,
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { hostname: 'localhost' },
};

import {
  crearSolicitudCambio as crearSolicitudCambioReal,
  responderSolicitudCompanero as responderSolicitudCompaneroReal,
  aceptarContraofertaSolicitante as aceptarContraofertaSolicitanteReal,
  cancelarSolicitudCambio as cancelarSolicitudCambioReal,
  resolverSolicitudAdmin,
  rechazarSolicitudAdmin as rechazarSolicitudAdminReal,
  getCandidatosViablesPermuta,
  getSolicitudCambioById,
  getDocumentoFirmado,
  clearMemorySolicitudesTest,
} from '../src/services/cambiosService';
import {
  setMemoryServiciosTest,
  clearMemoryServiciosTest,
  getMemoryServiciosTest,
  setMemoryCuadrantesTest,
  getServiciosByCuadranteId,
  getCuadrantes,
} from '../src/services/cuadranteService';
import { getNotificaciones, crearNotificacion } from '../src/services/notificacionesService';

// Simulación explícita en memoria; el envío real está cubierto en Firestore Emulator.
const solicitudesSimuladas = new Map<string, any>();
const crearSolicitudCambio = (params: Parameters<typeof crearSolicitudCambioReal>[0]) =>
  crearSolicitudCambioReal({ firmaSolicitante: 'FIRMA_SOLICITANTE_TEST', ...params }, async (solicitud, avisos) => {
    solicitudesSimuladas.set(solicitud.id, structuredClone(solicitud));
    for (const aviso of avisos) await crearNotificacion(aviso);
  });
const motorSimulado: NonNullable<Parameters<typeof responderSolicitudCompaneroReal>[1]> = async (id, planificar) => {
  const actual = solicitudesSimuladas.get(id);
  if (!actual) throw new Error('Solicitud no encontrada en simulación');
  const plan = planificar(structuredClone(actual));
  const solicitud = { ...actual, ...plan.cambios };
  solicitudesSimuladas.set(id, solicitud);
  for (const aviso of plan.avisos) await crearNotificacion(aviso);
  return { solicitud, message: plan.message };
};
const responderSolicitudCompanero = (params: Parameters<typeof responderSolicitudCompaneroReal>[0]) =>
  responderSolicitudCompaneroReal({ firmaDestinatario: 'FIRMA_TEST', ...params }, motorSimulado);
const aceptarContraofertaSolicitante = (params: Parameters<typeof aceptarContraofertaSolicitanteReal>[0]) =>
  aceptarContraofertaSolicitanteReal(params, motorSimulado);
const cancelarSolicitudCambio = (params: Parameters<typeof cancelarSolicitudCambioReal>[0]) =>
  cancelarSolicitudCambioReal(params, motorSimulado);
const rechazarSolicitudAdmin = (params: Parameters<typeof rechazarSolicitudAdminReal>[0]) =>
  rechazarSolicitudAdminReal(params, motorSimulado);
import type { Persona, SolicitudCambio } from '../src/types';
import { MockDb } from './helpers/mockAprobacionDb';
import { aprobarCambioTransaccional } from '../server/aprobacionCambioTransaccional';
import { crearAceptacionAcuerdo } from '../server/aceptacionAcuerdoCambio';
import { getOffsetDate } from '../src/utils/viabilidadCambio';
import { verifyCambioDocumentIntegrity } from '../server/securityConfig';

// Emula la persistencia de Firestore, no la decisión: la aprobación ejecuta
// la función de servidor real, con constancias sintéticas para ambos actores.
let aprobacionDb: MockDb | null = null;
const aprobarSolicitudAdmin = async (params: { solicitud: SolicitudCambio; adminInfo: { uid: string; nombre: string }; cuadranteId: string; firmaAdmin?: string; personas: Persona[]; servicios: any[] }) => {
  const actual = solicitudesSimuladas.get(params.solicitud.id);
  if (!actual) return { success: false, message: 'Solicitud sintética inexistente.' };
  const motor = async () => {
    const db = new MockDb();
    const unidad = actual.tipoServicio === 'US' ? 'US' : 'GUARDIA';
    db.docs.set(`cuentas/${params.adminInfo.uid}`, { uid: params.adminInfo.uid, rol: 'ADMIN', activo: true });
    params.personas.forEach(p => db.docs.set(`personas/${p.id}`, structuredClone(p)));
    const fechas = params.servicios.map(s => s.fecha).sort();
    const inicio = getOffsetDate(fechas[0], -1);
    const fin = getOffsetDate(fechas[fechas.length - 1], 1);
    db.docs.set(`cuadrantes/${params.cuadranteId}`, { id: params.cuadranteId, tipoServicio: unidad, estado: 'CONFIRMADO', fechaInicio: inicio, fechaFin: fin });
    for (let fecha = inicio; fecha <= fin; fecha = getOffsetDate(fecha, 1)) {
      const servicio = params.servicios.find(s => s.fecha === fecha) || {
        id: `vacio-${fecha}`, cuadranteId: params.cuadranteId, fecha,
        ...(unidad === 'US' ? { diurno: { titulares: [] }, nocturno: { titulares: [] } } : { titulares: { rol1: [], rol2: [] }, imaginarias: {} }),
      };
      db.docs.set(`cuadrantes/${params.cuadranteId}/servicios/${servicio.id}`, structuredClone(servicio));
    }
    db.docs.set(`solicitudes_cambio/${actual.id}`, structuredClone(actual));
    for (const [rol, pid] of [['SOLICITANTE', actual.solicitantePersonaId], ['DESTINATARIO', actual.destinatarioPersonaId]] as const) {
      db.docs.set(`solicitudes_cambio/${actual.id}/aceptaciones_acuerdo/${rol.toLowerCase()}`,
        crearAceptacionAcuerdo(actual, rol, pid, `uid-${pid}`, new Date().toISOString()));
    }
    const resultado = await aprobarCambioTransaccional(db as any, actual.id, params.adminInfo);
    aprobacionDb = db;
    solicitudesSimuladas.set(actual.id, resultado.solicitud);
    return resultado;
  };
  return resolverSolicitudAdmin({ solicitudId: actual.id, aprobada: true, adminInfo: params.adminInfo, personas: params.personas }, motorSimulado, motor);
};
const serviciosAprobados = (cid: string) => [...aprobacionDb!.docs.entries()]
  .filter(([path]) => path.startsWith(`cuadrantes/${cid}/servicios/`)).map(([, data]) => data as any);
const cuadranteAprobado = (cid: string) => aprobacionDb!.docs.get(`cuadrantes/${cid}`)!;
const documentoAprobado = (id: string) => aprobacionDb!.docs.get(`documentos_cambios_firmados/${id}`)!;

let total = 0;
let passed = 0;
let failed = 0;

function check(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      total++;
      passed++;
      console.log(`  ✅ [PASS] ${name}`);
    })
    .catch((err) => {
      total++;
      failed++;
      console.error(`  ❌ [FAIL] ${name}`);
      console.error(`         ${err?.stack || err?.message || err}`);
    });
}

const slot = (id: string) => ({
  personaIdOriginal: id,
  personaIdReal: id,
  estadoAsignacion: 'PROGRAMADO',
  tipoOrigen: 'GENERADO_AUTOMATICO',
});

const mkPersona = (
  id: string,
  nombre: string,
  empleo: string,
  unidad: 'GUARDIA' | 'US'
): Persona =>
  ({
    id,
    nombre,
    alias: id,
    empleo: empleo as any,
    grupo: unidad === 'US' ? 'US_SEGURIDAD' : 'U.G.',
    tipoServicio: unidad,
    telefono: '',
    activo: true,
    fechaCreacion: '2026-01-01',
    fechaActualizacion: '2026-01-01',
  } as Persona);

const HOY = new Date().toISOString().split('T')[0];
const fechaFutura = (offset: number) => {
  const d = new Date(`${HOY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().split('T')[0];
};
const F_A = fechaFutura(10);
const F_B = fechaFutura(16);
const F_CONTRA = fechaFutura(20);
const F_US = fechaFutura(11);
const F_US_DEV = fechaFutura(17);
const F_US_MISMO_DIA = fechaFutura(12);

function buildUGFixtures() {
  const sol = mkPersona('ug-sol', 'Solicitante UG', 'ROL 1', 'GUARDIA');
  const dest = mkPersona('ug-dest', 'Destinatario UG', 'ROL 1', 'GUARDIA');
  const otroRol = mkPersona('ug-r2', 'Rol2 UG', 'ROL 2', 'GUARDIA');
  const intrusoUS = mkPersona('us-intruso', 'Intruso US', 'ROL 1', 'US');
  const servicios: any[] = [
    {
      id: 'ug-srv-a',
      cuadranteId: 'cuad-ug',
      fecha: F_A,
      diaSemana: 2,
      esFinDeSemana: false,
      esLaborable: true,
      esNocturnoProlongado: false,
      titulares: { rol1: [slot(sol.id), slot('ug-x')], rol2: [slot(otroRol.id), slot('ug-y')] },
      imaginarias: { rol1: slot('ug-z'), rol2: slot('ug-w') },
      tieneModificacionesManuales: false,
      ultimaActualizacion: '',
    },
    {
      id: 'ug-srv-b',
      cuadranteId: 'cuad-ug',
      fecha: F_B,
      diaSemana: 1,
      esFinDeSemana: false,
      esLaborable: true,
      esNocturnoProlongado: false,
      titulares: { rol1: [slot(dest.id), slot('ug-x2')], rol2: [slot(otroRol.id), slot('ug-y2')] },
      imaginarias: { rol1: slot('ug-z2'), rol2: slot('ug-w2') },
      tieneModificacionesManuales: false,
      ultimaActualizacion: '',
    },
    {
      id: 'ug-srv-contra',
      cuadranteId: 'cuad-ug',
      fecha: F_CONTRA,
      diaSemana: 5,
      esFinDeSemana: false,
      esLaborable: true,
      esNocturnoProlongado: false,
      titulares: { rol1: [slot('ug-x3'), slot('ug-x4')], rol2: [slot('ug-y3'), slot('ug-y4')] },
      imaginarias: { rol1: slot('ug-z3'), rol2: slot(dest.id) },
      tieneModificacionesManuales: false,
      ultimaActualizacion: '',
    },
  ];
  return { sol, dest, otroRol, intrusoUS, personas: [sol, dest, otroRol, intrusoUS], servicios };
}

function buildUSFixtures() {
  const sol = mkPersona('us-sol', 'Solicitante US', 'ROL 1', 'US');
  const dest = mkPersona('us-dest', 'Destinatario US', 'ROL 1', 'US');
  const otro = mkPersona('us-r2', 'Rol2 US', 'ROL 2', 'US');
  const intrusoUG = mkPersona('ug-intruso', 'Intruso UG', 'ROL 1', 'GUARDIA');
  const servicios: any[] = [
    {
      id: 'us-srv-a',
      cuadranteId: 'cuad-us',
      fecha: F_US,
      diaSemana: 3,
      esFinDeSemana: false,
      esLaborable: true,
      esNocturnoProlongado: false,
      diurno: { horaInicio: '07:00', horaFin: '19:00', horas: 12, titulares: [slot(sol.id), slot('us-a')] },
      nocturno: { horaInicio: '19:00', horaFin: '07:00', horas: 12, titulares: [slot('us-b'), slot('us-c')] },
      imaginaria: slot('us-i'),
      presentes: [],
      ausencias: [],
      tieneModificacionesManuales: false,
      ultimaActualizacion: '',
    },
    {
      id: 'us-srv-dev',
      cuadranteId: 'cuad-us',
      fecha: F_US_DEV,
      diaSemana: 2,
      esFinDeSemana: false,
      esLaborable: true,
      esNocturnoProlongado: false,
      diurno: { horaInicio: '07:00', horaFin: '19:00', horas: 12, titulares: [slot('us-d'), slot('us-e')] },
      nocturno: { horaInicio: '19:00', horaFin: '07:00', horas: 12, titulares: [slot(dest.id), slot('us-f')] },
      imaginaria: slot('us-j'),
      presentes: [],
      ausencias: [],
      tieneModificacionesManuales: false,
      ultimaActualizacion: '',
    },
    {
      id: 'us-srv-mismo-dia',
      cuadranteId: 'cuad-us',
      fecha: F_US_MISMO_DIA,
      diaSemana: 4,
      esFinDeSemana: false,
      esLaborable: true,
      esNocturnoProlongado: false,
      diurno: { horaInicio: '07:00', horaFin: '19:00', horas: 12, titulares: [slot(sol.id), slot('us-g')] },
      nocturno: { horaInicio: '19:00', horaFin: '07:00', horas: 12, titulares: [slot(dest.id), slot('us-h')] },
      imaginaria: slot('us-k'),
      presentes: [],
      ausencias: [],
      tieneModificacionesManuales: false,
      ultimaActualizacion: '',
    },
  ];
  return { sol, dest, otro, intrusoUG, personas: [sol, dest, otro, intrusoUG], servicios };
}

function installCuadrantes() {
  setMemoryCuadrantesTest([
    {
      id: 'cuad-ug',
      nombre: 'Cuadrante U.G.',
      tipoServicio: 'GUARDIA',
      fechaInicio: HOY,
      fechaFin: fechaFutura(40),
      estado: 'CONFIRMADO',
      fechaCreacion: HOY,
    } as any,
    {
      id: 'cuad-us',
      nombre: 'Cuadrante U.S.',
      tipoServicio: 'US',
      fechaInicio: HOY,
      fechaFin: fechaFutura(40),
      estado: 'CONFIRMADO',
      fechaCreacion: HOY,
    } as any,
  ]);
}

async function notificacionesDe(
  personaId: string,
  uid: string,
  unidad: 'GUARDIA' | 'US',
  referenciaId: string
) {
  const lista = await getNotificaciones(personaId, uid, false, unidad);
  return lista.filter((n) => n.referenciaId === referenciaId);
}

async function notificacionesAdmin(unidad: 'GUARDIA' | 'US', referenciaId: string) {
  const lista = await getNotificaciones('admin-persona', 'admin-uid', true, unidad);
  return lista.filter((n) => n.referenciaId === referenciaId);
}

async function main() {
  console.log('\n======================================================================');
  console.log('🧪 FLUJO INTEGRAL DE CAMBIOS Y PERMUTAS U.G. / U.S.');
  console.log('======================================================================\n');

  // -----------------------------------------------------------------------
  // BLOQUE 1 — AISLAMIENTO DE CANDIDATOS
  // -----------------------------------------------------------------------
  console.log('--- BLOQUE 1: Aislamiento U.G./U.S. en candidatos ---');
  {
    const { sol, dest, intrusoUS, personas, servicios } = buildUGFixtures();
    const candidatos = getCandidatosViablesPermuta(
      sol,
      F_A,
      servicios,
      personas,
      'rol1_1',
      'SERVICIO',
      HOY
    );
    await check('U.G.: no aparece ningún candidato de U.S.', () => {
      assert.ok(candidatos.some((c) => c.persona.id === dest.id), 'El compañero U.G. sí debe aparecer');
      assert.ok(
        candidatos.every((c) => c.persona.id !== intrusoUS.id),
        'El usuario U.S. no debe aparecer entre candidatos de U.G.'
      );
    });
  }
  {
    const { sol, dest, intrusoUG, personas, servicios } = buildUSFixtures();
    const candidatos = getCandidatosViablesPermuta(
      sol,
      F_US,
      servicios,
      personas,
      'diurno_1',
      'SERVICIO',
      HOY
    );
    await check('U.S.: no aparece ningún candidato de U.G.', () => {
      assert.ok(candidatos.some((c) => c.persona.id === dest.id), 'El compañero U.S. sí debe aparecer');
      assert.ok(
        candidatos.every((c) => c.persona.id !== intrusoUG.id),
        'El usuario U.G. no debe aparecer entre candidatos de U.S.'
      );
    });
  }

  // -----------------------------------------------------------------------
  // BLOQUE 2 — FLUJO COMPLETO U.G.
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 2: Flujo completo U.G. ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ug = buildUGFixtures();
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ug.servicios)));

  const solUG = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ug.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: ug.dest,
    destinatarioUid: 'uid-ug-dest',
    servicioDevolucionId: 'ug-srv-b',
    servicioDevolucionFecha: F_B,
    servicioDevolucionSlot: 'rol1_1',
    servicioDevolucionTipo: 'SERVICIO',
    modalidad: 'PERMUTA',
    motivo: 'Permuta U.G. de prueba',
    servicios: ug.servicios as any,
  });

  await check('U.G.: la solicitud se crea y queda PENDIENTE_COMPAÑERO', async () => {
    assert.equal(solUG.success, true, solUG.message);
    const guardada = await getSolicitudCambioById(solUG.solicitud!.id);
    assert.equal(guardada?.estado, 'PENDIENTE_COMPAÑERO');
    assert.equal(guardada?.tipoServicio, 'GUARDIA');
  });

  await check('U.G.: el destinatario y el solicitante reciben la notificación', async () => {
    const dest = await notificacionesDe('ug-dest', 'uid-ug-dest', 'GUARDIA', solUG.solicitud!.id);
    const sol = await notificacionesDe('ug-sol', 'uid-ug-sol', 'GUARDIA', solUG.solicitud!.id);
    assert.ok(dest.some((n) => n.tipo === 'NUEVA_SOLICITUD_CAMBIO' && n.tipoServicio === 'GUARDIA'));
    assert.ok(sol.some((n) => n.titulo === 'Solicitud de Cambio Enviada'));
  });

  const respUG = await responderSolicitudCompanero({
    solicitudId: solUG.solicitud!.id,
    accion: 'ACEPTAR',
    personaInfo: { id: 'ug-dest', nombre: 'Destinatario UG', empleo: 'ROL 1' },
    personas: ug.personas,
    servicios: ug.servicios as any,
  });

  await check('U.G.: el destinatario acepta y pasa a PENDIENTE_ADMIN', async () => {
    assert.equal(respUG.success, true, respUG.message);
    const guardada = await getSolicitudCambioById(solUG.solicitud!.id);
    assert.equal(guardada?.estado, 'PENDIENTE_ADMIN');
  });

  await check('U.G.: solicitante, destinatario y administración reciben aviso', async () => {
    const sol = await notificacionesDe('ug-sol', 'uid-ug-sol', 'GUARDIA', solUG.solicitud!.id);
    const dest = await notificacionesDe('ug-dest', 'uid-ug-dest', 'GUARDIA', solUG.solicitud!.id);
    const admin = await notificacionesAdmin('GUARDIA', solUG.solicitud!.id);
    assert.ok(sol.some((n) => n.tipo === 'SOLICITUD_ACEPTADA_COMPANERO'));
    assert.ok(dest.some((n) => n.tipo === 'SOLICITUD_ACEPTADA_COMPANERO'));
    assert.ok(admin.some((n) => n.tipo === 'SOLICITUD_PENDIENTE_ADMIN'));
  });

  const aprUG = await aprobarSolicitudAdmin({
    solicitud: solUG.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    cuadranteId: 'cuad-ug',
    firmaAdmin: 'FIRMA_ADMIN_TEST',
    personas: ug.personas,
    servicios: ug.servicios as any,
  });

  await check('U.G.: administración autoriza y genera documento justificativo', async () => {
    assert.equal(aprUG.success, true, aprUG.message);
    assert.ok(aprUG.documentoId, 'Debe devolverse documentoId');
    const doc = documentoAprobado(aprUG.documentoId!);
    assert.ok(doc, 'El documento debe quedar registrado');
    assert.equal(verifyCambioDocumentIntegrity(doc).valido, true);
    assert.equal(doc?.tipoServicio, 'GUARDIA');
    assert.ok(doc?.codigoVerificacion?.startsWith('CSV-'));
    const guardada = await getSolicitudCambioById(solUG.solicitud!.id);
    assert.equal(guardada?.estado, 'APROBADA_ADMIN');
  });

  await check('U.G.: el cuadrante aplica cambio y devolución preservando originales', async () => {
    const srvs = serviciosAprobados('cuad-ug');
    const srvA = srvs.find((s) => s.id === 'ug-srv-a')!;
    const srvB = srvs.find((s) => s.id === 'ug-srv-b')!;
    assert.equal(srvA.titulares.rol1[0].personaIdReal, 'ug-dest');
    assert.equal(srvA.titulares.rol1[0].personaIdOriginal, 'ug-sol');
    assert.equal(srvB.titulares.rol1[0].personaIdReal, 'ug-sol');
    assert.equal(srvB.titulares.rol1[0].personaIdOriginal, 'ug-dest');
  });

  await check('U.G.: el cuadrante queda marcado y las métricas recalculadas', async () => {
    const srvs = serviciosAprobados('cuad-ug');
    const srvA = srvs.find((s) => s.id === 'ug-srv-a')!;
    assert.equal(srvA.titulares.rol1[0].tipoOrigen, 'MODIFICADO_MANUAL');
    assert.match(srvA.titulares.rol1[0].motivoCambio || '', /Cambio autorizado/);
    const c = cuadranteAprobado('cuad-ug');
    assert.ok(c?.metricasEquilibrio, 'Debe recalcular metricasEquilibrio de U.G.');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 3 — FLUJO COMPLETO U.S.
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 3: Flujo completo U.S. ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const us = buildUSFixtures();
  setMemoryServiciosTest('cuad-us', JSON.parse(JSON.stringify(us.servicios)));

  const solUS = await crearSolicitudCambio({
    cuadranteId: 'cuad-us',
    servicioId: 'us-srv-a',
    fechaServicio: F_US,
    puesto: 'ROL 1',
    slotTipo: 'diurno_1',
    tipoCambio: 'SERVICIO',
    solicitante: us.sol,
    solicitanteUid: 'uid-us-sol',
    destinatario: us.dest,
    destinatarioUid: 'uid-us-dest',
    servicioDevolucionId: 'us-srv-dev',
    servicioDevolucionFecha: F_US_DEV,
    servicioDevolucionSlot: 'nocturno_1',
    servicioDevolucionTipo: 'SERVICIO',
    modalidad: 'PERMUTA',
    motivo: 'Permuta U.S. de prueba',
    servicios: us.servicios as any,
  });

  await check('U.S.: la solicitud se crea con tipoServicio US', async () => {
    assert.equal(solUS.success, true, solUS.message);
    const guardada = await getSolicitudCambioById(solUS.solicitud!.id);
    assert.equal(guardada?.estado, 'PENDIENTE_COMPAÑERO');
    assert.equal(guardada?.tipoServicio, 'US');
  });

  await check('U.S.: las notificaciones iniciales conservan la unidad US', async () => {
    const dest = await notificacionesDe('us-dest', 'uid-us-dest', 'US', solUS.solicitud!.id);
    const sol = await notificacionesDe('us-sol', 'uid-us-sol', 'US', solUS.solicitud!.id);
    assert.ok(dest.some((n) => n.tipo === 'NUEVA_SOLICITUD_CAMBIO' && n.tipoServicio === 'US'));
    assert.ok(sol.some((n) => n.titulo === 'Solicitud de Cambio Enviada' && n.tipoServicio === 'US'));
  });

  await check('U.S.: un usuario U.G. no recibe notificaciones dirigidas a U.S.', async () => {
    const intruso = await notificacionesDe('ug-intruso', 'uid-ug-intruso', 'GUARDIA', solUS.solicitud!.id);
    assert.equal(intruso.length, 0, 'El usuario U.G. no debe ver notificaciones privadas de U.S.');
  });

  const respUS = await responderSolicitudCompanero({
    solicitudId: solUS.solicitud!.id,
    accion: 'ACEPTAR',
    personaInfo: { id: 'us-dest', nombre: 'Destinatario US', empleo: 'ROL 1' },
    personas: us.personas,
    servicios: us.servicios as any,
  });

  await check('U.S.: el destinatario acepta y pasa a PENDIENTE_ADMIN', async () => {
    assert.equal(respUS.success, true, respUS.message);
    const guardada = await getSolicitudCambioById(solUS.solicitud!.id);
    assert.equal(guardada?.estado, 'PENDIENTE_ADMIN');
  });

  await check('U.S.: todas las notificaciones del trámite conservan tipoServicio US', async () => {
    const sol = await notificacionesDe('us-sol', 'uid-us-sol', 'US', solUS.solicitud!.id);
    const dest = await notificacionesDe('us-dest', 'uid-us-dest', 'US', solUS.solicitud!.id);
    const admin = await notificacionesAdmin('US', solUS.solicitud!.id);
    const aceptacionSol = sol.find((n) => n.tipo === 'SOLICITUD_ACEPTADA_COMPANERO');
    const aceptacionDest = dest.find((n) => n.tipo === 'SOLICITUD_ACEPTADA_COMPANERO');
    const avisoAdmin = admin.find((n) => n.tipo === 'SOLICITUD_PENDIENTE_ADMIN');
    assert.ok(aceptacionSol, 'El solicitante U.S. recibe la aceptación');
    assert.ok(aceptacionDest, 'El destinatario U.S. recibe la confirmación');
    assert.ok(avisoAdmin, 'Administración recibe el aviso');
    assert.equal(aceptacionSol?.tipoServicio, 'US', 'La aceptación al solicitante no debe etiquetarse como U.G.');
    assert.equal(aceptacionDest?.tipoServicio, 'US', 'La confirmación al destinatario no debe etiquetarse como U.G.');
    assert.equal(avisoAdmin?.tipoServicio, 'US', 'El aviso a administración no debe etiquetarse como U.G.');
  });

  const aprUS = await aprobarSolicitudAdmin({
    solicitud: solUS.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    cuadranteId: 'cuad-us',
    firmaAdmin: 'FIRMA_ADMIN_TEST',
    personas: us.personas,
    servicios: us.servicios as any,
  });

  await check('U.S.: administración autoriza y genera documento US-CSV', async () => {
    assert.equal(aprUS.success, true, aprUS.message);
    const doc = documentoAprobado(aprUS.documentoId!);
    assert.ok(doc, 'El documento U.S. debe quedar registrado');
    assert.equal(verifyCambioDocumentIntegrity(doc).valido, true);
    assert.equal(doc?.tipoServicio, 'US');
    assert.ok(doc?.codigoVerificacion?.startsWith('US-CSV-'));
  });

  await check('U.S.: el cuadrante aplica cambio y devolución preservando originales', async () => {
    const srvs = serviciosAprobados('cuad-us');
    const srvA = srvs.find((s) => s.id === 'us-srv-a')!;
    const srvDev = srvs.find((s) => s.id === 'us-srv-dev')!;
    assert.equal((srvA as any).diurno.titulares[0].personaIdReal, 'us-dest');
    assert.equal((srvA as any).diurno.titulares[0].personaIdOriginal, 'us-sol');
    assert.equal((srvDev as any).nocturno.titulares[0].personaIdReal, 'us-sol');
    assert.equal((srvDev as any).nocturno.titulares[0].personaIdOriginal, 'us-dest');
  });

  await check('U.S.: el cuadrante queda marcado y las métricas US recalculadas', async () => {
    const srvs = serviciosAprobados('cuad-us');
    const srvA = srvs.find((s) => s.id === 'us-srv-a')!;
    assert.equal((srvA as any).diurno.titulares[0].tipoOrigen, 'MODIFICADO_MANUAL');
    assert.match((srvA as any).diurno.titulares[0].motivoCambio || '', /Cambio autorizado/);
    const c = cuadranteAprobado('cuad-us');
    assert.ok(c?.metricasEquilibrioUS, 'Debe recalcular metricasEquilibrioUS');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 4 — PERMUTA U.S. EL MISMO DÍA (DIURNO ↔ NOCTURNO)
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 4: Permuta U.S. el mismo día ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  setMemoryServiciosTest('cuad-us', JSON.parse(JSON.stringify(us.servicios)));

  const solUSMismoDia = await crearSolicitudCambio({
    cuadranteId: 'cuad-us',
    servicioId: 'us-srv-mismo-dia',
    fechaServicio: F_US_MISMO_DIA,
    puesto: 'ROL 1',
    slotTipo: 'diurno_1',
    tipoCambio: 'SERVICIO',
    solicitante: us.sol,
    solicitanteUid: 'uid-us-sol',
    destinatario: us.dest,
    destinatarioUid: 'uid-us-dest',
    servicioDevolucionId: 'us-srv-mismo-dia',
    servicioDevolucionFecha: F_US_MISMO_DIA,
    servicioDevolucionSlot: 'nocturno_1',
    servicioDevolucionTipo: 'SERVICIO',
    modalidad: 'PERMUTA',
    motivo: 'Permuta U.S. mismo día',
    servicios: us.servicios as any,
  });

  await check('U.S.: se puede solicitar la permuta diurno ↔ nocturno el mismo día', () => {
    assert.equal(solUSMismoDia.success, true, solUSMismoDia.message);
  });

  await responderSolicitudCompanero({
    solicitudId: solUSMismoDia.solicitud!.id,
    accion: 'ACEPTAR',
    personaInfo: { id: 'us-dest', nombre: 'Destinatario US', empleo: 'ROL 1' },
    personas: us.personas,
    servicios: us.servicios as any,
  });
  const aprUSMismoDia = await aprobarSolicitudAdmin({
    solicitud: solUSMismoDia.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    cuadranteId: 'cuad-us',
    personas: us.personas,
    servicios: us.servicios as any,
  });

  await check('U.S.: la permuta del mismo día intercambia ambos turnos', async () => {
    assert.equal(aprUSMismoDia.success, true, aprUSMismoDia.message);
    const srvs = serviciosAprobados('cuad-us');
    const srv = srvs.find((s) => s.id === 'us-srv-mismo-dia')!;
    assert.equal((srv as any).diurno.titulares[0].personaIdReal, 'us-dest', 'El diurno debe pasar al destinatario');
    assert.equal((srv as any).diurno.titulares[0].personaIdOriginal, 'us-sol');
    assert.equal((srv as any).nocturno.titulares[0].personaIdReal, 'us-sol', 'El nocturno debe pasar al solicitante');
    assert.equal((srv as any).nocturno.titulares[0].personaIdOriginal, 'us-dest');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 5 — RECHAZO DEL COMPAÑERO
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 5: Rechazo del compañero ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ugRechazo = buildUGFixtures();
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ugRechazo.servicios)));

  const solRechazo = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ug.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: ug.dest,
    destinatarioUid: 'uid-ug-dest',
    modalidad: 'CAMBIO_INDIVIDUAL',
    motivo: 'Cambio individual de prueba',
    servicios: ugRechazo.servicios as any,
  });
  if (!solRechazo.success || !solRechazo.solicitud) {
    console.error('DEBUG solRechazo:', solRechazo);
  }
  const respRechazo = await responderSolicitudCompanero({
    solicitudId: solRechazo.solicitud!.id,
    accion: 'RECHAZAR',
    motivoRechazo: 'No puedo ese día',
    personaInfo: { id: 'ug-dest', nombre: 'Destinatario UG', empleo: 'ROL 1' },
    personas: ugRechazo.personas,
    servicios: ugRechazo.servicios as any,
  });

  await check('U.G.: el rechazo cierra la solicitud y avisa al solicitante', async () => {
    assert.equal(respRechazo.success, true, respRechazo.message);
    const guardada = await getSolicitudCambioById(solRechazo.solicitud!.id);
    assert.equal(guardada?.estado, 'RECHAZADA_COMPAÑERO');
    const sol = await notificacionesDe('ug-sol', 'uid-ug-sol', 'GUARDIA', solRechazo.solicitud!.id);
    assert.ok(sol.some((n) => n.tipo === 'SOLICITUD_RECHAZADA_COMPANERO'));
  });

  await check('U.G.: una solicitud rechazada no puede resolverse por administración', async () => {
    const res = await aprobarSolicitudAdmin({
      solicitud: solRechazo.solicitud as SolicitudCambio,
      adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
      cuadranteId: 'cuad-ug',
      personas: ugRechazo.personas,
      servicios: ugRechazo.servicios as any,
    });
    assert.equal(res.success, false, 'No debe autorizarse una solicitud cerrada');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 6 — CONTRAOFERTA
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 6: Contraoferta y aceptación del solicitante ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ugContra = buildUGFixtures();
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ugContra.servicios)));

  const solContra = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ug.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: ug.dest,
    destinatarioUid: 'uid-ug-dest',
    modalidad: 'PERMUTA',
    motivo: 'Permuta con contraoferta',
    servicios: ugContra.servicios as any,
  });
  const respContra = await responderSolicitudCompanero({
    solicitudId: solContra.solicitud!.id,
    accion: 'CONTRAOFERTA',
    contraofertaServicioId: 'ug-srv-contra',
    contraofertaCuadranteId: 'cuad-ug',
    contraofertaFecha: F_CONTRA,
    contraofertaSlot: 'imaginaria_rol2',
    personaInfo: { id: 'ug-dest', nombre: 'Destinatario UG', empleo: 'ROL 1' },
    personas: ugContra.personas,
    servicios: ugContra.servicios as any,
  });

  await check('U.G.: la contraoferta queda registrada y notifica al solicitante', async () => {
    assert.equal(respContra.success, true, respContra.message);
    const guardada = await getSolicitudCambioById(solContra.solicitud!.id);
    assert.equal(guardada?.estado, 'CONTRAOFERTA_COMPAÑERO');
    assert.equal(guardada?.servicioDevolucionFecha, F_CONTRA);
    const sol = await notificacionesDe('ug-sol', 'uid-ug-sol', 'GUARDIA', solContra.solicitud!.id);
    assert.ok(sol.some((n) => n.titulo === 'Contraoferta de Cambio de Servicio'));
  });

  const aceptarContra = await aceptarContraofertaSolicitante({
    solicitudId: solContra.solicitud!.id,
    firmaSolicitante: 'FIRMA_SOLICITANTE_TEST',
    personaInfo: { id: 'ug-sol', nombre: 'Solicitante UG' },
  });

  await check('U.G.: el solicitante acepta la contraoferta y avisa a administración', async () => {
    assert.equal(aceptarContra.success, true, aceptarContra.message);
    const guardada = await getSolicitudCambioById(solContra.solicitud!.id);
    assert.equal(guardada?.estado, 'PENDIENTE_ADMIN');
    const admin = await notificacionesAdmin('GUARDIA', solContra.solicitud!.id);
    assert.ok(admin.some((n) => n.tipo === 'SOLICITUD_PENDIENTE_ADMIN'));
  });

  const aprContra = await aprobarSolicitudAdmin({
    solicitud: solContra.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    cuadranteId: 'cuad-ug',
    personas: ugContra.personas,
    servicios: ugContra.servicios as any,
  });

  await check('U.G.: la contraoferta autorizada aplica la devolución pactada', async () => {
    assert.equal(aprContra.success, true, aprContra.message);
    const srvs = serviciosAprobados('cuad-ug');
    const srvA = srvs.find((s) => s.id === 'ug-srv-a')!;
    const srvContra = srvs.find((s) => s.id === 'ug-srv-contra')!;
    assert.equal(srvA.titulares.rol1[0].personaIdReal, 'ug-dest');
    assert.equal(srvContra.imaginarias.rol2.personaIdReal, 'ug-sol');
    assert.equal(srvContra.imaginarias.rol2.personaIdOriginal, 'ug-dest');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 7 — RECHAZO ADMINISTRATIVO
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 7: Rechazo administrativo ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ugRechazoAdmin = buildUGFixtures();
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ugRechazoAdmin.servicios)));

  const solRechazoAdmin = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ug.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: ug.dest,
    destinatarioUid: 'uid-ug-dest',
    modalidad: 'CAMBIO_INDIVIDUAL',
    motivo: 'Cambio para rechazo admin',
    servicios: ugRechazoAdmin.servicios as any,
  });
  await responderSolicitudCompanero({
    solicitudId: solRechazoAdmin.solicitud!.id,
    accion: 'ACEPTAR',
    personaInfo: { id: 'ug-dest', nombre: 'Destinatario UG', empleo: 'ROL 1' },
    personas: ugRechazoAdmin.personas,
    servicios: ugRechazoAdmin.servicios as any,
  });
  const serviciosAntesRechazo = getMemoryServiciosTest('cuad-ug');
  const rechAdmin = await rechazarSolicitudAdmin({
    solicitud: solRechazoAdmin.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    motivoRechazo: 'No procede',
    personas: ugRechazoAdmin.personas,
  });

  await check('U.G.: el rechazo administrativo notifica a ambos y no altera el cuadrante', async () => {
    assert.equal(rechAdmin.success, true, rechAdmin.message);
    const guardada = await getSolicitudCambioById(solRechazoAdmin.solicitud!.id);
    assert.equal(guardada?.estado, 'RECHAZADA_ADMIN');
    const sol = await notificacionesDe('ug-sol', 'uid-ug-sol', 'GUARDIA', solRechazoAdmin.solicitud!.id);
    const dest = await notificacionesDe('ug-dest', 'uid-ug-dest', 'GUARDIA', solRechazoAdmin.solicitud!.id);
    assert.ok(sol.some((n) => n.tipo === 'SOLICITUD_RECHAZADA_ADMIN'));
    assert.ok(dest.some((n) => n.tipo === 'SOLICITUD_RECHAZADA_ADMIN'));
    const srvs = getMemoryServiciosTest('cuad-ug');
    assert.deepEqual(srvs, serviciosAntesRechazo, 'El rechazo no modifica los servicios locales');
    const srvA = srvs.find((s) => s.id === 'ug-srv-a')!;
    assert.equal(srvA.titulares.rol1[0].personaIdReal, 'ug-sol');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 8 — AISLAMIENTO ESTRICTO ENTRE UNIDADES (ALTA Y MOTOR)
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 8: Bloqueo de operaciones entre U.G. y U.S. ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ugAislamiento = buildUGFixtures();
  const usAislamiento = buildUSFixtures();
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ugAislamiento.servicios)));
  setMemoryServiciosTest('cuad-us', JSON.parse(JSON.stringify(usAislamiento.servicios)));

  const solicitudCruzada = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ugAislamiento.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: usAislamiento.sol,
    destinatarioUid: 'uid-us-sol',
    modalidad: 'CAMBIO_INDIVIDUAL',
    motivo: 'Intento cruzado U.G. -> U.S.',
    servicios: ugAislamiento.servicios as any,
  });

  await check('No se puede crear una solicitud U.G. -> U.S. aunque se invoque el servicio', async () => {
    assert.equal(solicitudCruzada.success, false, 'La creación directa debe rechazar unidades distintas');
    assert.match(solicitudCruzada.message, /misma unidad/i);
    const todas = await getSolicitudCambioById(solicitudCruzada.solicitud?.id || 'inexistente');
    assert.equal(todas, null, 'No debe persistirse ninguna solicitud cruzada');
  });

  await check('U.G. sólo ofrece candidatos U.G. y U.S. sólo candidatos U.S. (roster mixto)', () => {
    const candidatosUG = getCandidatosViablesPermuta(
      ugAislamiento.sol,
      F_A,
      ugAislamiento.servicios,
      [...ugAislamiento.personas, usAislamiento.sol, usAislamiento.dest],
      'rol1_1',
      'SERVICIO',
      HOY
    );
    assert.ok(candidatosUG.every((c) => c.persona.grupo === 'U.G.'));
    assert.ok(candidatosUG.some((c) => c.persona.id === 'ug-dest'));
    assert.ok(!candidatosUG.some((c) => c.persona.id === 'us-sol'));

    const candidatosUS = getCandidatosViablesPermuta(
      usAislamiento.sol,
      F_US,
      usAislamiento.servicios,
      [...usAislamiento.personas, ugAislamiento.sol, ugAislamiento.dest],
      'diurno_1',
      'SERVICIO',
      HOY
    );
    assert.ok(candidatosUS.every((c) => c.persona.grupo === 'US_SEGURIDAD'));
    assert.ok(candidatosUS.some((c) => c.persona.id === 'us-dest'));
    assert.ok(!candidatosUS.some((c) => c.persona.id === 'ug-sol'));
  });

  // -----------------------------------------------------------------------
  // BLOQUE 9 — SLOT REAL U.S. EN DEVOLUCIÓN (SEGUNDO TITULAR)
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 9: Permuta U.S. con devolución en segundo slot ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const usSlots = buildUSFixtures();
  // El destinatario ocupa diurno_2 del servicio de devolución.
  const srvDev = usSlots.servicios.find((s) => s.id === 'us-srv-dev')!;
  srvDev.diurno.titulares = [slot('us-d'), slot(usSlots.dest.id)];
  srvDev.nocturno.titulares = [slot('us-e'), slot('us-f')];
  setMemoryServiciosTest('cuad-us', JSON.parse(JSON.stringify(usSlots.servicios)));

  const candidatosSlot2 = getCandidatosViablesPermuta(
    usSlots.sol,
    F_US,
    usSlots.servicios,
    usSlots.personas,
    'diurno_1',
    'SERVICIO',
    HOY
  );
  const candSlot2 = candidatosSlot2.find((c) => c.persona.id === 'us-dest');
  await check('U.S.: el selector conserva el slot real diurno_2 del compañero', () => {
    const sv = candSlot2?.serviciosViables.find((s) => s.fecha === F_US_DEV);
    assert.equal(sv?.slotTipo, 'diurno_2', 'Debe devolver diurno_2 y no diurno_1');
  });

  const solSlot2 = await crearSolicitudCambio({
    cuadranteId: 'cuad-us',
    servicioId: 'us-srv-a',
    fechaServicio: F_US,
    puesto: 'ROL 1',
    slotTipo: 'diurno_1',
    tipoCambio: 'SERVICIO',
    solicitante: usSlots.sol,
    solicitanteUid: 'uid-us-sol',
    destinatario: usSlots.dest,
    destinatarioUid: 'uid-us-dest',
    servicioDevolucionId: 'us-srv-dev',
    servicioDevolucionFecha: F_US_DEV,
    servicioDevolucionSlot: 'diurno_2',
    servicioDevolucionTipo: 'SERVICIO',
    modalidad: 'PERMUTA',
    motivo: 'Permuta con slot 2',
    servicios: usSlots.servicios as any,
  });
  await responderSolicitudCompanero({
    solicitudId: solSlot2.solicitud!.id,
    accion: 'ACEPTAR',
    personaInfo: { id: 'us-dest', nombre: 'Destinatario US', empleo: 'ROL 1' },
    personas: usSlots.personas,
    servicios: usSlots.servicios as any,
  });
  const aprSlot2 = await aprobarSolicitudAdmin({
    solicitud: solSlot2.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    cuadranteId: 'cuad-us',
    personas: usSlots.personas,
    servicios: usSlots.servicios as any,
  });
  await check('U.S.: la devolución se aplica en diurno_2 sin mover diurno_1', async () => {
    assert.equal(aprSlot2.success, true, aprSlot2.message);
    const srvs = serviciosAprobados('cuad-us');
    const srv = srvs.find((s) => s.id === 'us-srv-dev')! as any;
    assert.equal(srv.diurno.titulares[0].personaIdReal, 'us-d');
    assert.equal(srv.diurno.titulares[1].personaIdReal, 'us-sol');
    assert.equal(srv.diurno.titulares[1].personaIdOriginal, 'us-dest');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 10 — PERMUTA U.G. SERVICIO ↔ IMAGINARIA EL MISMO DÍA
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 10: Permuta U.G. servicio ↔ imaginaria el mismo día ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ugMismoDia = buildUGFixtures();
  const srvUgMismoDia = ugMismoDia.servicios.find((s) => s.id === 'ug-srv-a')!;
  srvUgMismoDia.imaginarias.rol1 = slot(ugMismoDia.dest.id);
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ugMismoDia.servicios)));

  const solUgMismoDia = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ugMismoDia.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: ugMismoDia.dest,
    destinatarioUid: 'uid-ug-dest',
    servicioDevolucionId: 'ug-srv-a',
    servicioDevolucionFecha: F_A,
    servicioDevolucionSlot: 'imaginaria_rol1',
    servicioDevolucionTipo: 'IMAGINARIA',
    modalidad: 'PERMUTA',
    motivo: 'Permuta U.G. mismo día servicio/imaginaria',
    servicios: ugMismoDia.servicios as any,
  });
  await check('U.G.: se puede solicitar servicio ↔ imaginaria el mismo día', () => {
    assert.equal(solUgMismoDia.success, true, solUgMismoDia.message);
  });
  await responderSolicitudCompanero({
    solicitudId: solUgMismoDia.solicitud!.id,
    accion: 'ACEPTAR',
    personaInfo: { id: 'ug-dest', nombre: 'Destinatario UG', empleo: 'ROL 1' },
    personas: ugMismoDia.personas,
    servicios: ugMismoDia.servicios as any,
  });
  const aprUgMismoDia = await aprobarSolicitudAdmin({
    solicitud: solUgMismoDia.solicitud as SolicitudCambio,
    adminInfo: { uid: 'admin-uid', nombre: 'Administración' },
    cuadranteId: 'cuad-ug',
    personas: ugMismoDia.personas,
    servicios: ugMismoDia.servicios as any,
  });
  await check('U.G.: la permuta del mismo día consolida titular e imaginaria', async () => {
    assert.equal(aprUgMismoDia.success, true, aprUgMismoDia.message);
    const srvs = serviciosAprobados('cuad-ug');
    const srv = srvs.find((s) => s.id === 'ug-srv-a')!;
    assert.equal(srv.titulares.rol1[0].personaIdReal, 'ug-dest');
    assert.equal(srv.titulares.rol1[0].personaIdOriginal, 'ug-sol');
    assert.equal(srv.imaginarias.rol1!.personaIdReal, 'ug-sol');
    assert.equal(srv.imaginarias.rol1!.personaIdOriginal, 'ug-dest');
  });

  // -----------------------------------------------------------------------
  // BLOQUE 11 — CANCELACIÓN POR EL SOLICITANTE
  // -----------------------------------------------------------------------
  console.log('\n--- BLOQUE 11: Cancelación de solicitud pendiente ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  installCuadrantes();
  const ugCancel = buildUGFixtures();
  setMemoryServiciosTest('cuad-ug', JSON.parse(JSON.stringify(ugCancel.servicios)));
  const solCancel = await crearSolicitudCambio({
    cuadranteId: 'cuad-ug',
    servicioId: 'ug-srv-a',
    fechaServicio: F_A,
    puesto: 'ROL 1',
    slotTipo: 'rol1_1',
    tipoCambio: 'SERVICIO',
    solicitante: ugCancel.sol,
    solicitanteUid: 'uid-ug-sol',
    destinatario: ugCancel.dest,
    destinatarioUid: 'uid-ug-dest',
    modalidad: 'CAMBIO_INDIVIDUAL',
    motivo: 'Solicitud a cancelar',
    servicios: ugCancel.servicios as any,
  });
  const cancel = await cancelarSolicitudCambio({
    solicitudId: solCancel.solicitud!.id,
    personaInfo: { id: 'ug-sol', nombre: 'Solicitante UG' },
    motivo: 'Ya no me interesa',
  });
  await check('El solicitante puede cancelar y el destinatario no puede aceptar después', async () => {
    assert.equal(cancel.success, true, cancel.message);
    const guardada = await getSolicitudCambioById(solCancel.solicitud!.id);
    assert.equal(guardada?.estado, 'CANCELADA');
    const resp = await responderSolicitudCompanero({
      solicitudId: solCancel.solicitud!.id,
      accion: 'ACEPTAR',
      personaInfo: { id: 'ug-dest', nombre: 'Destinatario UG', empleo: 'ROL 1' },
      personas: ugCancel.personas,
      servicios: ugCancel.servicios as any,
    });
    assert.equal(resp.success, false, 'Una solicitud cancelada no admite aceptación');
  });

  console.log('\n======================================================================');
  console.log(`📊 RESULTADOS: ${passed} superados de ${total} tests (${failed} fallos)`);
  console.log('======================================================================\n');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Error fatal en la batería integral:', err);
  process.exit(1);
});
