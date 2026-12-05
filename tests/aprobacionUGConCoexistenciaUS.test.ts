import { MockDb } from './helpers/mockAprobacionDb';
import { aprobarCambioTransaccional } from '../server/aprobacionCambioTransaccional';
import { crearAceptacionAcuerdo } from '../server/aceptacionAcuerdoCambio';
import { CuadranteMaestro, Persona, SolicitudCambio } from '../src/types';

console.log('======================================================================');
console.log('🧪 TEST REGRESIÓN: AUTORIZACIÓN U.G. COEXISTIENDO CON CUADRANTE U.S.');
console.log('======================================================================');

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string) {
  if (cond) {
    passed++;
    console.log(`  ✅ [PASS] ${msg}`);
  } else {
    failed++;
    console.error(`  ❌ [FAIL] ${msg}`);
    process.exitCode = 1;
  }
}

async function run() {
  const personas: Persona[] = [
    {
      id: 'ug-sanchez',
      nombre: 'SANCHEZ',
      empleo: 'ROL 2',
      activo: true,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600111111',
      fechaCreacion: '2026-01-01',
      fechaActualizacion: '2026-01-01',
    },
    {
      id: 'ug-dest',
      nombre: 'PEREZ',
      empleo: 'ROL 2',
      activo: true,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600222222',
      fechaCreacion: '2026-01-01',
      fechaActualizacion: '2026-01-01',
    },
    {
      id: 'ug-rol1-a',
      nombre: 'USUARIO R1 A',
      empleo: 'ROL 1',
      activo: true,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600333333',
      fechaCreacion: '2026-01-01',
      fechaActualizacion: '2026-01-01',
    },
    {
      id: 'ug-rol1-b',
      nombre: 'USUARIO R1 B',
      empleo: 'ROL 1',
      activo: true,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600444444',
      fechaCreacion: '2026-01-01',
      fechaActualizacion: '2026-01-01',
    },
    {
      id: 'ug-rol2-b',
      nombre: 'USUARIO R2 B',
      empleo: 'ROL 2',
      activo: true,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      telefono: '600555555',
      fechaCreacion: '2026-01-01',
      fechaActualizacion: '2026-01-01',
    },
    {
      id: 'us-1',
      nombre: 'USUARIO US 1',
      empleo: 'ROL 2',
      activo: true,
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      telefono: '600666666',
      fechaCreacion: '2026-01-01',
      fechaActualizacion: '2026-01-01',
    },
  ];

  // El cuadrante U.S. aparece ANTES en caché por fechaCreacion más reciente
  // y cubre la misma fecha 2099-11-25 que el cuadrante U.G.
  const cuadranteUSReciente: CuadranteMaestro = {
    id: 'cuadrante-us-nov-2026',
    nombre: 'Cuadrante U.S. Noviembre 2026',
    fechaInicio: '2099-11-01',
    fechaFin: '2099-11-30',
    tipoServicio: 'US',
    estado: 'CONFIRMADO',
    fechaCreacion: '2099-11-10T10:00:00.000Z',
    fechaModificacion: '2099-11-10T10:00:00.000Z',
    modificadoPorUid: 'admin-1',
  } as any;

  const cuadranteUG: CuadranteMaestro = {
    id: 'cuadrante-ug-nov-2026',
    nombre: 'Cuadrante U.G. Noviembre 2026',
    fechaInicio: '2099-11-01',
    fechaFin: '2099-11-30',
    tipoServicio: 'GUARDIA',
    estado: 'CONFIRMADO',
    fechaCreacion: '2099-10-20T10:00:00.000Z',
    fechaModificacion: '2099-10-20T10:00:00.000Z',
    modificadoPorUid: 'admin-1',
  } as any;

  const serviciosUS: any[] = [
    {
      id: 'srv-us-2099-11-25',
      cuadranteId: 'cuadrante-us-nov-2026',
      fecha: '2099-11-25',
      esFinDeSemana: false,
      diurno: { titulares: [{ personaIdOriginal: 'us-1', personaIdReal: 'us-1' }], totalHoras: 12 },
      nocturno: { titulares: [{ personaIdOriginal: 'us-2', personaIdReal: 'us-2' }], totalHoras: 12 },
      imaginaria: { personaIdOriginal: 'us-3', personaIdReal: 'us-3' },
      presentes: [],
      ausencias: [],
    },
  ];

  const serviciosUG: any[] = [
    {
      id: 'srv-ug-2099-11-25',
      cuadranteId: 'cuadrante-ug-nov-2026',
      fecha: '2099-11-25',
      esFinDeSemana: false,
      titulares: {
        rol1: [
          { personaIdOriginal: 'ug-rol1-a', personaIdReal: 'ug-rol1-a', tipoOrigen: 'ASIGNADO_AUTOMATICO' },
          { personaIdOriginal: 'ug-rol1-b', personaIdReal: 'ug-rol1-b', tipoOrigen: 'ASIGNADO_AUTOMATICO' },
        ],
        rol2: [
          { personaIdOriginal: 'ug-sanchez', personaIdReal: 'ug-sanchez', tipoOrigen: 'ASIGNADO_AUTOMATICO' },
          { personaIdOriginal: 'ug-rol2-b', personaIdReal: 'ug-rol2-b', tipoOrigen: 'ASIGNADO_AUTOMATICO' },
        ],
      },
      imaginarias: {
        rol1: { personaIdOriginal: 'ug-imag-1', personaIdReal: 'ug-imag-1' },
        rol2: { personaIdOriginal: 'ug-imag-2', personaIdReal: 'ug-imag-2' },
      },
    },
  ];

  const solUG: SolicitudCambio = {
    id: 'cambio-ug-25-nov',
    cuadranteId: 'cuadrante-ug-nov-2026',
    tipoServicio: 'GUARDIA',
    servicioId: 'srv-ug-2099-11-25',
    fechaServicio: '2099-11-25',
    puesto: 'ROL 2',
    slotTipo: 'rol2_1',
    tipoCambio: 'SERVICIO',
    modalidad: 'CAMBIO_INDIVIDUAL',
    solicitantePersonaId: 'ug-sanchez',
    solicitanteNombre: 'SANCHEZ',
    solicitanteEmpleo: 'ROL 2',
    solicitanteGrupo: 'U.G.',
    destinatarioPersonaId: 'ug-dest',
    destinatarioNombre: 'PEREZ',
    destinatarioEmpleo: 'ROL 2',
    destinatarioGrupo: 'U.G.',
    motivo: 'Cambio guardia U.G. 25 noviembre',
    fechaSolicitud: '2099-11-14T10:48:00.000Z',
    estado: 'PENDIENTE_ADMIN',
    firmaSolicitante: 'firma-a', firmaDestinatario: 'firma-b',
    fechaFirmaSolicitante: '2026-01-01T00:00:00Z', fechaFirmaDestinatario: '2026-01-01T00:00:00Z',
    fechaExpiracion: '2099-11-24T00:00:00Z',
    esValido: true,
  };

  // Base transaccional sintética: ambas unidades coexisten en las mismas
  // fechas. Solo se leen/escriben los servicios de la unidad de la solicitud.
  const db = new MockDb();
  db.docs.set('cuentas/admin-1', { uid: 'admin-1', rol: 'ADMIN', activo: true });
  personas.forEach(p => db.docs.set(`personas/${p.id}`, p));
  const periodo = { fechaInicio: '2099-11-24', fechaFin: '2099-11-26' };
  db.docs.set(`cuadrantes/${cuadranteUG.id}`, { ...cuadranteUG, ...periodo });
  db.docs.set(`cuadrantes/${cuadranteUSReciente.id}`, { ...cuadranteUSReciente, ...periodo });
  for (const dia of ['24', '25', '26']) {
    const fecha = `2099-11-${dia}`;
    const ug = dia === '25' ? serviciosUG[0] : {
      id: `ug-${dia}`, cuadranteId: cuadranteUG.id, fecha,
      titulares: { rol1: [], rol2: [] }, imaginarias: {},
    };
    const us = dia === '25' ? serviciosUS[0] : {
      id: `us-${dia}`, cuadranteId: cuadranteUSReciente.id, fecha,
      diurno: { titulares: [] }, nocturno: { titulares: [] },
    };
    db.docs.set(`cuadrantes/${cuadranteUG.id}/servicios/${ug.id}`, ug);
    db.docs.set(`cuadrantes/${cuadranteUSReciente.id}/servicios/${us.id}`, us);
  }
  db.docs.set(`solicitudes_cambio/${solUG.id}`, solUG);
  for (const [rol, pid] of [['SOLICITANTE', solUG.solicitantePersonaId], ['DESTINATARIO', solUG.destinatarioPersonaId]] as const) {
    db.docs.set(`solicitudes_cambio/${solUG.id}/aceptaciones_acuerdo/${rol.toLowerCase()}`,
      crearAceptacionAcuerdo(solUG, rol, pid, `uid-${pid}`, '2026-01-01T00:00:00Z'));
  }
  const antesUS = structuredClone([...db.docs.entries()].filter(([path]) => path.startsWith(`cuadrantes/${cuadranteUSReciente.id}`)));
  const res = await aprobarCambioTransaccional(db as any, solUG.id, { uid: 'admin-1', nombre: 'Administración' });
  const srvUG = db.docs.get(`cuadrantes/${cuadranteUG.id}/servicios/${serviciosUG[0].id}`)!;
  const cUG = db.docs.get(`cuadrantes/${cuadranteUG.id}`)!;
  const despuesUS = [...db.docs.entries()].filter(([path]) => path.startsWith(`cuadrantes/${cuadranteUSReciente.id}`));
  assert(res.solicitud.estado === 'APROBADA_ADMIN', 'Autorización transaccional U.G. exitosa con U.S. coexistiendo');
  assert(srvUG.titulares.rol2[0].personaIdReal === 'ug-dest', 'El titular real U.G. queda actualizado');
  assert(srvUG.titulares.rol2[0].personaIdOriginal === 'ug-sanchez', 'Se conserva el titular original U.G.');
  assert(JSON.stringify(antesUS) === JSON.stringify(despuesUS), 'El cuadrante U.S. completo permanece intacto');
  assert(Boolean(cUG.metricasEquilibrio), 'El cuadrante U.G. recalcula sus métricas');
  assert(!db.docs.get(`cuadrantes/${cuadranteUSReciente.id}`)?.metricasEquilibrio, 'U.S. no recibe métricas U.G.');

  console.log('======================================================================');
  console.log(`📊 RESULTADOS: ${passed} superados de ${passed + failed} tests (${failed} fallos)`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
  process.exit(0);
}

run().catch((err) => {
  console.error('Error fatal:', err);
  process.exit(1);
});
