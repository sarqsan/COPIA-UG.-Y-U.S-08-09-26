// Huella de reglas actualizada tras restringir la cola de sincronización U.S. a ADMIN.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

import {
  maskThirdPartyAlias,
  formatAliasForCuadranteExport,
  buildCuadranteExportPrivacyOptions,
} from '../src/utils/cuadrantePrivacyMask';
import {
  getCuadranteDisplayAlias,
  extractDailyAssignedPersonnelUG,
  extractDailyAssignedPersonnelUS,
} from '../src/utils/cuadranteDisplayHelper';
import { maskDisplayName } from '../src/utils/nameMask';
import { generarWorkbookCuadranteExcel } from '../src/services/excelCuadranteExport';
import { generarWorkbookCuadranteUS } from '../src/services/excelUSCuadranteExport';
import { generarDocumentoCambioExcelData } from '../src/services/documentoCambioExcelService';
import type {
  CuadranteMaestro,
  DocumentoCambioFirmado,
  Persona,
  ServicioDia,
} from '../src/types';
import type { Patrulla } from '../src/types/patrullaTypes';
import type { ServicioDiaUS } from '../src/types/usTypes';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err?.stack || err}`);
    failed++;
  }
}

async function roundTripWorkbook(workbook: ExcelJS.Workbook): Promise<ExcelJS.Workbook> {
  const buffer = await workbook.xlsx.writeBuffer();
  const reloaded = new ExcelJS.Workbook();
  await reloaded.xlsx.load(buffer as any);
  return reloaded;
}

function collectAllCellStrings(workbook: ExcelJS.Workbook): string[] {
  const values: string[] = [];
  workbook.worksheets.forEach((ws) => {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.value !== null && cell.value !== undefined) {
          values.push(String(cell.value));
        }
      });
    });
  });
  return values;
}

function collectSheetColumnStrings(ws: ExcelJS.Worksheet, colNumber: number, fromRow: number): string[] {
  const out: string[] = [];
  for (let r = fromRow; r <= ws.rowCount; r++) {
    const val = ws.getCell(r, colNumber).value;
    if (val !== null && val !== undefined && String(val).trim().length > 0) {
      out.push(String(val).trim());
    }
  }
  return out;
}

// ============================================================================
// DATOS DE PRUEBA CONTROLADOS (U.G. Y U.S.)
// ============================================================================
const NOW_ISO = '2026-08-15T10:00:00.000Z';

const personasUG: Persona[] = [
  {
    id: 'ug-p1',
    nombre: 'SANTIAGO',
    alias: 'Santiago',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    ordenRotacion: 1,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'ug-p2',
    nombre: 'ANA',
    alias: 'Ana',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    ordenRotacion: 2,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'ug-p3',
    nombre: 'ARQUERO',
    alias: 'Arquero',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    ordenRotacion: 1,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'ug-p4',
    nombre: 'USUARIO',
    alias: 'Usuario',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    ordenRotacion: 2,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'ug-p5',
    nombre: 'AL',
    alias: 'Al',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    ordenRotacion: 3,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
];

const cuadranteUG: CuadranteMaestro = {
  id: 'cuad-ug-test',
  cicloId: 'ciclo-ug-test',
  nombre: 'Ciclo Prueba UG 2026-2027',
  fechaInicio: '2026-09-01',
  fechaFin: '2027-02-28',
  totalDias: 181,
  totalPersonas: 5,
  totalRol1: 2,
  totalRol2: 3,
  estado: 'CONFIRMADO',
  tipoServicio: 'GUARDIA',
  fechaCreacion: NOW_ISO,
  creadoPorUid: 'admin-principal',
  metricasEquilibrio: {} as any,
};

const mkSlotUG = (id: string, empleo: 'ROL 1' | 'ROL 2') => ({
  personaIdOriginal: id,
  personaIdReal: id,
  empleoRequerido: empleo,
  estadoAsignacion: 'PROGRAMADO' as const,
  tipoOrigen: 'GENERADO_AUTOMATICO' as const,
});

const mkSlotUS = (id: string) => ({
  personaIdOriginal: id,
  personaIdReal: id,
  estadoAsignacion: 'PROGRAMADO' as const,
  tipoOrigen: 'GENERADO_AUTOMATICO' as const,
});

const serviciosUG: ServicioDia[] = [
  {
    id: 'srv-ug-2026-09-01',
    cuadranteId: 'cuad-ug-test',
    fecha: '2026-09-01',
    diaSemana: 2,
    esFinDeSemana: false,
    horaInicio: '09:00',
    horaFin: '09:00',
    tieneModificacionesManuales: false,
    ultimaActualizacion: NOW_ISO,
    titulares: {
      rol1: [mkSlotUG('ug-p1', 'ROL 1'), mkSlotUG('ug-p2', 'ROL 1')],
      rol2: [mkSlotUG('ug-p3', 'ROL 2'), mkSlotUG('ug-p4', 'ROL 2')],
    },
    imaginarias: {
      rol1: mkSlotUG('ug-p2', 'ROL 1'),
      rol2: mkSlotUG('ug-p5', 'ROL 2'),
    },
  },
  {
    id: 'srv-ug-2026-12-25',
    cuadranteId: 'cuad-ug-test',
    fecha: '2026-12-25',
    diaSemana: 5,
    esFinDeSemana: false,
    esDiaEspecial: true,
    horaInicio: '09:00',
    horaFin: '09:00',
    tieneModificacionesManuales: false,
    ultimaActualizacion: NOW_ISO,
    titulares: {
      rol1: [mkSlotUG('ug-p1', 'ROL 1'), mkSlotUG('ug-p2', 'ROL 1')],
      rol2: [mkSlotUG('ug-p3', 'ROL 2'), mkSlotUG('ug-p4', 'ROL 2')],
    },
    imaginarias: {
      rol1: mkSlotUG('ug-p2', 'ROL 1'),
      rol2: mkSlotUG('ug-p5', 'ROL 2'),
    },
  },
];

const patrullasUG: Patrulla[] = [
  {
    id: 'pat-1',
    numeroSecuencial: 1,
    fecha: '2026-09-02',
    hora: '10:00',
    tipoJornada: 'DÍA',
    horasComputables: 0,
    personaId: 'ug-p3',
    personaNombre: 'Arquero',
    personaEmpleo: 'ROL 2',
    cuadranteId: 'cuad-ug-test',
    estado: 'PROGRAMADA',
    origenAsignacion: 'MANUAL_ADMIN',
    creadoPorUid: 'admin-principal',
    creadoPorNombre: 'Administrador Principal',
    fechaCreacion: '2026-09-01T12:00:00.000Z',
  },
  {
    id: 'pat-2',
    numeroSecuencial: 2,
    fecha: '2026-09-03',
    hora: '17:00',
    tipoJornada: 'NOCHE',
    horasComputables: 0,
    personaId: 'ug-p4',
    personaNombre: 'Usuario',
    personaEmpleo: 'ROL 2',
    cuadranteId: 'cuad-ug-test',
    estado: 'SUSTITUIDA',
    origenAsignacion: 'MANUAL_ADMIN',
    creadoPorUid: 'admin-principal',
    creadoPorNombre: 'Administrador Principal',
    fechaCreacion: '2026-09-01T12:05:00.000Z',
    personaOriginalId: 'ug-p1',
    personaOriginalNombre: 'Santiago',
    personaSustitutaId: 'ug-p4',
    personaSustitutaNombre: 'Usuario',
    motivoSustitucion: 'Reajuste operativo',
  },
];

const personasUS: Persona[] = [
  {
    id: 'us-p1',
    nombre: 'NOMBRE INTERNO 1',
    alias: 'Santiago',
    empleo: 'ROL 1',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
    ordenRotacion: 1,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'us-p2',
    nombre: 'NOMBRE INTERNO 2',
    alias: 'Arquero',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
    ordenRotacion: 2,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'us-p3',
    nombre: 'NOMBRE INTERNO 3',
    alias: 'Usuario',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
    ordenRotacion: 3,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
  {
    id: 'us-p4',
    nombre: 'NOMBRE INTERNO 4',
    alias: 'Ana',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
    ordenRotacion: 4,
    telefono: '',
    fechaCreacion: NOW_ISO,
    fechaActualizacion: NOW_ISO,
  },
];

const cuadranteUS: CuadranteMaestro = {
  id: 'cuad-us-test',
  cicloId: 'ciclo-us-test',
  nombre: 'Ciclo Prueba US 2026',
  fechaInicio: '2026-09-01',
  fechaFin: '2026-09-30',
  totalDias: 30,
  totalPersonas: 4,
  totalRol1: 1,
  totalRol2: 3,
  estado: 'CONFIRMADO',
  tipoServicio: 'US',
  fechaCreacion: NOW_ISO,
  creadoPorUid: 'admin-principal',
  metricasEquilibrio: {} as any,
};

const serviciosUS: ServicioDiaUS[] = [
  {
    id: 'srv-us-2026-09-01',
    cuadranteId: 'cuad-us-test',
    fecha: '2026-09-01',
    diaSemana: 2,
    esFinDeSemana: false,
    esFestivo: false,
    esLaborable: true,
    esNocturnoProlongado: false,
    tieneModificacionesManuales: false,
    ultimaActualizacion: NOW_ISO,
    diurno: {
      horaInicio: '07:00',
      horaFin: '19:00',
      horas: 12,
      titulares: [mkSlotUS('us-p1'), mkSlotUS('us-p2')],
    },
    nocturno: {
      horaInicio: '19:00',
      horaFin: '07:00',
      horas: 12,
      titulares: [mkSlotUS('us-p3'), mkSlotUS('us-p3')],
    },
    imaginaria: mkSlotUS('us-p4'),
    presentes: [],
    ausencias: [],
  },
];

const documentoCambioUG: DocumentoCambioFirmado = {
  id: 'doc-cambio-ug-1',
  solicitudId: 'sol-1',
  cuadranteId: 'cuad-ug-test',
  codigoVerificacion: 'CSV-TEST-001',
  fechaEmision: '2026-09-01T08:00:00.000Z',
  tipoCambio: 'SERVICIO',
  slotTipoA: 'rol2_1',
  fechaServicioA: '2026-09-01',
  motivo: 'Permuta de prueba',
  detalles: 'Permuta autorizada de prueba',
  personaA: {
    id: 'ug-p3',
    nombre: 'Arquero',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    firma: 'FIRMA-A',
    fechaFirma: '2026-09-01T07:00:00.000Z',
  },
  personaB: {
    id: 'ug-p4',
    nombre: 'Usuario',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    firma: 'FIRMA-B',
    fechaFirma: '2026-09-01T07:30:00.000Z',
  },
  autorizacionAdmin: {
    adminUid: 'admin-principal',
    adminNombre: 'Administrador Principal',
    fechaAutorizacion: '2026-09-01T08:00:00.000Z',
    resolucion: 'AUTORIZADO',
  },
};

async function main() {
  console.log('\n======================================================================');
  console.log('BLOQUE 1 — SUITE DE PRUEBAS: PRIVACIDAD DE ALIAS EN DESCARGAS CUADRANTE');
  console.log('======================================================================\n');

  await runTest('P1-01: Regla exacta de enmascaramiento (ejemplos oficiales y bordes <= 3)', () => {
    assert.equal(maskThirdPartyAlias('Santiago'), 'San*****');
    assert.equal(maskThirdPartyAlias('Arquero'), 'Arq****');
    assert.equal(maskThirdPartyAlias('Usuario'), 'Usu****');
    assert.equal(maskThirdPartyAlias('Ana'), 'Ana');
    assert.equal(maskThirdPartyAlias('Al'), 'Al');
    assert.equal(maskThirdPartyAlias('A'), 'A');
    assert.equal(maskThirdPartyAlias(''), '');
    assert.equal(maskThirdPartyAlias('Ángel'), 'Áng**');
    assert.equal(maskThirdPartyAlias('Ñandú'), 'Ñan**');
    assert.equal(maskThirdPartyAlias('José Luis'), 'Jos******');
  });

  await runTest('P1-02: formatAliasForCuadranteExport — salida explícita ADMIN y enmascaramiento por defecto', () => {
    const adminOpts = buildCuadranteExportPrivacyOptions({ isAdmin: true, isAdminScheduleExport: true });
    const admin2Opts = buildCuadranteExportPrivacyOptions({ isAdmin: true, isAdminScheduleExport: true });
    const rol1Opts = buildCuadranteExportPrivacyOptions({
      isAdmin: false,
      viewerPersonaId: 'ug-p1',
    });

    // ADMIN: devuelve tal cual la etiqueta pre-resuelta (alias exacto elegido o dato disponible)
    assert.equal(formatAliasForCuadranteExport('Santiago', 'ug-p1', adminOpts), 'Santiago');
    assert.equal(formatAliasForCuadranteExport('Arquero', 'ug-p3', adminOpts), 'Arquero');
    assert.equal(formatAliasForCuadranteExport('MARTINEZ GARCIA', 'ug-p3', admin2Opts), 'MARTINEZ GARCIA');

    // ORDINARIO: la etiqueta se enmascara aunque ya sea un alias aprobado
    assert.equal(formatAliasForCuadranteExport('Arquero', 'ug-p3', rol1Opts), 'Arq****');
    assert.equal(formatAliasForCuadranteExport('Usuario', 'ug-p4', rol1Opts), 'Usu****');
    assert.equal(formatAliasForCuadranteExport('MAR*****', 'ug-p2', rol1Opts), 'MAR*****');
    assert.equal(formatAliasForCuadranteExport('Ana', 'ug-p2', rol1Opts), 'An*');

    // Rol indeterminable (sin options) => FAIL-CLOSED: se enmascara el texto recibido
    assert.equal(formatAliasForCuadranteExport('Arquero', 'ug-p3'), 'Arq****');
    assert.equal(
      formatAliasForCuadranteExport('MARTINEZ GARCIA'),
      maskDisplayName('MARTINEZ GARCIA')
    );
  });

  await runTest('P1-03: Excel U.G. descargado por Administrador Principal y ADMIN2 muestra nombres completos solo con permiso de exportación', async () => {
    for (const label of ['Administrador Principal', 'ADMIN2']) {
      const wb = await generarWorkbookCuadranteExcel(
        cuadranteUG,
        serviciosUG,
        personasUG,
        patrullasUG,
        { isAdmin: true, isAdminScheduleExport: true }
      );
      const reloaded = await roundTripWorkbook(wb);

      const wsSep = reloaded.getWorksheet('Septiembre');
      assert.ok(wsSep, `[${label}] Falta hoja Septiembre`);
      const nombresSep = collectSheetColumnStrings(wsSep, 3, 6).slice(0, 5);
      assert.deepEqual(nombresSep, ['SANTIAGO', 'ANA', 'ARQUERO', 'USUARIO', 'AL']);

      const wsPat = reloaded.getWorksheet('Patrullas U.G.');
      assert.ok(wsPat, `[${label}] Falta hoja Patrullas U.G.`);
      assert.equal(String(wsPat.getCell(5, 7).value), 'ARQUERO');
      assert.equal(String(wsPat.getCell(6, 7).value), 'USUARIO');
      assert.ok(String(wsPat.getCell(6, 10).value).includes('SANTIAGO ➔ USUARIO'));

      const wsEsp = reloaded.getWorksheet('Servicios Especiales');
      assert.ok(wsEsp, `[${label}] Falta hoja Servicios Especiales`);
      assert.equal(String(wsEsp.getCell(5, 6).value), 'SANTIAGO');
      assert.equal(String(wsEsp.getCell(5, 8).value), 'ARQUERO');
      assert.equal(String(wsEsp.getCell(5, 9).value), 'USUARIO');

      const wsRes = reloaded.getWorksheet('Resumen Semestral');
      assert.ok(wsRes, `[${label}] Falta hoja Resumen Semestral`);
      const nombresRes = collectSheetColumnStrings(wsRes, 3, 5).slice(0, 5);
      assert.deepEqual(nombresRes, ['SANTIAGO', 'ANA', 'ARQUERO', 'USUARIO', 'AL']);
    }
  });

  await runTest('P1-04: Excel U.G. — usuario ordinario (Rol 1) ve etiquetas parcialmente ocultas', async () => {
    const wb = await generarWorkbookCuadranteExcel(
      cuadranteUG,
      serviciosUG,
      personasUG,
      patrullasUG,
      { isAdmin: false, viewerPersonaId: 'ug-p1' }
    );
    const reloaded = await roundTripWorkbook(wb);

    const wsSep = reloaded.getWorksheet('Septiembre')!;
    const nombresSep = collectSheetColumnStrings(wsSep, 3, 6).slice(0, 5);
    assert.deepEqual(nombresSep, ['San*****', 'An*', 'Arq****', 'Usu****', 'A*']);

    const wsPat = reloaded.getWorksheet('Patrullas U.G.')!;
    assert.equal(String(wsPat.getCell(5, 7).value), 'Arq****');
    assert.equal(String(wsPat.getCell(6, 7).value), 'Usu****');
    assert.ok(String(wsPat.getCell(6, 10).value).includes('San***** ➔ Usu****'));

    const wsEsp = reloaded.getWorksheet('Servicios Especiales')!;
    assert.equal(String(wsEsp.getCell(5, 6).value), 'San*****');
    assert.equal(String(wsEsp.getCell(5, 7).value), 'An*');
    assert.equal(String(wsEsp.getCell(5, 8).value), 'Arq****');
    assert.equal(String(wsEsp.getCell(5, 9).value), 'Usu****');
    assert.equal(String(wsEsp.getCell(5, 11).value), 'A*');

    const wsRes = reloaded.getWorksheet('Resumen Semestral')!;
    const nombresRes = collectSheetColumnStrings(wsRes, 3, 5).slice(0, 5);
    assert.deepEqual(nombresRes, ['San*****', 'An*', 'Arq****', 'Usu****', 'A*']);

    // Garantía antifuga: ningún nombre histórico en mayúsculas del fixture aparece en el .xlsx
    const allCells = collectAllCellStrings(reloaded);
    assert.equal(allCells.some((v) => v === 'SANTIAGO' || v === 'ARQUERO' || v === 'USUARIO'), false,
      'El .xlsx para Rol 1 filtró el nombre histórico del fixture');
  });

  await runTest('P1-05: Excel U.G. — usuario ordinario (Rol 2) ve etiquetas parcialmente ocultas', async () => {
    const wb = await generarWorkbookCuadranteExcel(
      cuadranteUG,
      serviciosUG,
      personasUG,
      patrullasUG,
      { isAdmin: false, viewerPersonaId: 'ug-p3' }
    );
    const reloaded = await roundTripWorkbook(wb);

    const wsSep = reloaded.getWorksheet('Septiembre')!;
    const nombresSep = collectSheetColumnStrings(wsSep, 3, 6).slice(0, 5);
    assert.deepEqual(nombresSep, ['San*****', 'An*', 'Arq****', 'Usu****', 'A*']);

    const wsPat = reloaded.getWorksheet('Patrullas U.G.')!;
    assert.equal(String(wsPat.getCell(5, 7).value), 'Arq****');
    assert.equal(String(wsPat.getCell(6, 7).value), 'Usu****');
    assert.ok(String(wsPat.getCell(6, 10).value).includes('San***** ➔ Usu****'));

    const allCells = collectAllCellStrings(reloaded);
    assert.equal(allCells.some((v) => v === 'SANTIAGO' || v === 'ARQUERO' || v === 'USUARIO'), false,
      'El .xlsx para Rol 2 filtró el nombre histórico del fixture');
  });

  await runTest('P1-06: Excel U.S. aplica enmascaramiento para Rol 1/2 sin alterar métricas ni turnos operativos', async () => {
    const wbAdmin = generarWorkbookCuadranteUS(
      cuadranteUS,
      serviciosUS,
      personasUS,
      '2026-09',
      { isAdmin: true, isAdminScheduleExport: true }
    );
    const wbRol2 = generarWorkbookCuadranteUS(
      cuadranteUS,
      serviciosUS,
      personasUS,
      '2026-09',
      { isAdmin: false, viewerPersonaId: 'us-p2' }
    );

    const reloadedAdmin = await roundTripWorkbook(wbAdmin);
    const reloadedRol2 = await roundTripWorkbook(wbRol2);

    const wsAdmin = reloadedAdmin.getWorksheet('Sep 2026')!;
    const wsRol2 = reloadedRol2.getWorksheet('Sep 2026')!;

    assert.deepEqual(
      [6, 7, 8, 9].map((r) => String(wsAdmin.getCell(r, 2).value)),
      ['NOMBRE INTERNO 1', 'NOMBRE INTERNO 2', 'NOMBRE INTERNO 3', 'NOMBRE INTERNO 4']
    );
    assert.deepEqual(
      [6, 7, 8, 9].map((r) => String(wsRol2.getCell(r, 2).value)),
      ['San*****', 'Arq****', 'Usu****', 'An*']
    );

    // Verificar que los códigos operativos (D, N, I) y horas computables son 100% idénticos
    for (let r = 6; r <= 9; r++) {
      assert.equal(
        wsRol2.getCell(r, 4).value,
        wsAdmin.getCell(r, 4).value,
        `El turno del día 1 cambió en la fila ${r}`
      );
      // Columna de horas computables (4 + 1 día + 9 = col 14)
      assert.equal(
        wsRol2.getCell(r, 14).value,
        wsAdmin.getCell(r, 14).value,
        `Las horas computables cambiaron en la fila ${r}`
      );
    }

    // Nunca filtrar nombres internos brutos en el binario U.S. (los alias aprobados SÍ son visibles, regla 2026-12)
    const allRol2Cells = collectAllCellStrings(reloadedRol2);
    assert.equal(allRol2Cells.some((v) => v.includes('NOMBRE INTERNO')), false);
  });

  await runTest('P1-06B: salida ADMIN explícita, vistas previas y notas libres en libros serializados', async () => {
    const persona = { ...personasUG[0], nombre: 'NOMBRE COMPLETO SINTETICO', alias: 'NOMBRE COMPLETO SINTETICO' };
    const patrulla = { ...patrullasUG[0], personaId: persona.id, personaNombre: persona.nombre,
      observaciones: `Detalle sensible ${persona.nombre}` };
    const antes = JSON.stringify({ persona, patrulla });
    for (const options of [undefined, { isAdmin: false }, { isAdmin: false, isAdminScheduleExport: true }, { isAdmin: true }]) {
      const wb = await generarWorkbookCuadranteExcel(cuadranteUG, serviciosUG, [persona], [patrulla], options);
      const reloaded = await roundTripWorkbook(wb);
      const text = collectAllCellStrings(reloaded).join('|');
      assert.ok(!text.includes(persona.nombre), 'Vista previa o descarga ordinaria contiene nombre completo');
      assert.ok(!text.includes('Detalle sensible'), 'Texto libre de patrulla no debe llegar a salida no privilegiada');
      assert.ok(text.includes('NOM**********************'), 'La salida debe incluir una etiqueta parcial');
    }
    const admin = await roundTripWorkbook(await generarWorkbookCuadranteExcel(
      cuadranteUG, serviciosUG, [persona], [patrulla], { isAdmin: true, isAdminScheduleExport: true }
    ));
    assert.ok(collectAllCellStrings(admin).some((v) => v.includes(persona.nombre)), 'La descarga ADMIN debe contener el nombre real');
    const us = { ...personasUS[0], nombre: persona.nombre, alias: persona.nombre };
    for (const options of [undefined, { isAdmin: false, isAdminScheduleExport: true }, { isAdmin: true }]) {
      const wb = await roundTripWorkbook(generarWorkbookCuadranteUS(cuadranteUS, serviciosUS, [us], '2026-09', options));
      assert.ok(!collectAllCellStrings(wb).some((v) => v.includes(persona.nombre)), 'U.S. no debe revelar el nombre fuera de la descarga ADMIN');
    }
    const adminUS = await roundTripWorkbook(generarWorkbookCuadranteUS(
      cuadranteUS, serviciosUS, [us], '2026-09', { isAdmin: true, isAdminScheduleExport: true }
    ));
    assert.ok(collectAllCellStrings(adminUS).some((v) => v.includes(persona.nombre)), 'La descarga U.S. ADMIN debe contener el nombre real');
    assert.equal(JSON.stringify({ persona, patrulla }), antes, 'La generación no debe modificar las identidades ni patrullas');
  });

  await runTest('P1-07: copias de diligencias ocultan nombres para todos los roles', async () => {
    const resAdmin = await generarDocumentoCambioExcelData(documentoCambioUG, {
      cuadranteProp: cuadranteUG,
      serviciosProp: serviciosUG,
      personasProp: personasUG,
      privacyOptions: { isAdmin: true },
    });
    assert.equal(resAdmin.success, true);
    assert.ok(resAdmin.buffer);

    const wbAdmin = new ExcelJS.Workbook();
    await wbAdmin.xlsx.load(resAdmin.buffer as any);
    const wsCuadAdmin = wbAdmin.getWorksheet('Septiembre 2026')!;
    assert.deepEqual(
      collectSheetColumnStrings(wsCuadAdmin, 3, 6).slice(0, 5),
      ['San*****', 'An*', 'Arq****', 'Usu****', 'A*']
    );

    const resRol2 = await generarDocumentoCambioExcelData(documentoCambioUG, {
      cuadranteProp: cuadranteUG,
      serviciosProp: serviciosUG,
      personasProp: personasUG,
      privacyOptions: { isAdmin: false, viewerPersonaId: 'ug-p3' },
    });
    assert.equal(resRol2.success, true);
    assert.ok(resRol2.buffer);

    const wbRol2 = new ExcelJS.Workbook();
    await wbRol2.xlsx.load(resRol2.buffer as any);
    const wsCuadRol2 = wbRol2.getWorksheet('Septiembre 2026')!;
    assert.deepEqual(
      collectSheetColumnStrings(wsCuadRol2, 3, 6).slice(0, 5),
      ['San*****', 'An*', 'Arq****', 'Usu****', 'A*']
    );
  });

  await runTest('P1-07B: diligencias UG y US no revelan nombres en celdas ni notas, sin modificar originales', async () => {
    for (const isUS of [false, true]) {
      const persona = { ...(isUS ? personasUS[0] : personasUG[0]), nombre: 'IDENTIDAD COMPLETA SINTETICA', alias: 'ALIAS COMPLETO SINTETICO' };
      const documento = { ...documentoCambioUG, cuadranteId: isUS ? cuadranteUS.id : cuadranteUG.id,
        motivo: `Motivo ${persona.nombre}`, detalles: `Detalle ${persona.alias}`,
        personaA: { ...documentoCambioUG.personaA, id: persona.id, nombre: persona.nombre, firma: persona.nombre },
        autorizacionAdmin: { ...documentoCambioUG.autorizacionAdmin, adminNombre: 'ADMINISTRADOR SINTETICO COMPLETO', firma: persona.nombre } };
      const input = JSON.stringify({ persona, documento });
      for (const privacyOptions of [undefined, { isAdmin: false }, { isAdmin: true }, { isAdmin: true, isAdminScheduleExport: true }]) {
        const result = await generarDocumentoCambioExcelData(documento, { cuadranteProp: isUS ? cuadranteUS : cuadranteUG,
          serviciosProp: (isUS ? serviciosUS : serviciosUG) as any, personasProp: [persona], privacyOptions });
        assert.equal(result.success, true, result.message);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(result.buffer as any);
        const text = collectAllCellStrings(workbook).join('|');
        const notes: string[] = [];
        workbook.worksheets.forEach(ws => ws.eachRow(row => row.eachCell(cell => { if (cell.note) notes.push(JSON.stringify(cell.note)); })));
        for (const secret of [persona.nombre, persona.alias, 'ADMINISTRADOR SINTETICO COMPLETO']) {
          assert.ok(!text.includes(secret), `Nombre completo en celdas: ${secret}`);
          assert.ok(!notes.join('|').includes(secret), `Nombre completo en notas: ${secret}`);
        }
        assert.ok(text.includes('DATOS PARCIALMENTE OCULTOS'));
        assert.ok(text.includes('Copia informativa con datos parcialmente ocultos'));
        assert.ok(!text.includes('validez reglamentaria'), 'La copia redactada no debe afirmar validez jurídica');
      }
      assert.equal(JSON.stringify({ persona, documento }), input);
    }
  });

  await runTest('P1-08: Integración en Impresión/PDF A4 y vistas de descarga (U.G. y U.S.) + integridad de archivos congelados', () => {
    const modalPrintSrc = fs.readFileSync(
      path.resolve('src/components/cuadrante/CuadranteImpresionA4Modal.tsx'),
      'utf8'
    );
    assert.ok(
      modalPrintSrc.includes('getCuadranteDisplayAlias'),
      'CuadranteImpresionA4Modal debe aplicar getCuadranteDisplayAlias (alias exacto o «Mar***» fail-closed) al contenido imprimible/PDF'
    );
    assert.ok(
      modalPrintSrc.includes('exportPrivacyOptions'),
      'CuadranteImpresionA4Modal debe construir exportPrivacyOptions con rol y personaId'
    );

    const vistaUGSrc = fs.readFileSync(
      path.resolve('src/components/cuadrante/CuadranteMensualView.tsx'),
      'utf8'
    );
    assert.ok(vistaUGSrc.includes('buildCuadranteExportPrivacyOptions'));
    assert.ok(vistaUGSrc.includes('isAdmin={effectiveIsAdminForExport}'));

    const vistaUSSrc = fs.readFileSync(
      path.resolve('src/components/cuadrante/CuadranteUSMensualView.tsx'),
      'utf8'
    );
    assert.ok(vistaUSSrc.includes('buildCuadranteExportPrivacyOptions'));

    // Verificar activos congelados intocados (firestore.rules v4 y proteccionDatosAviso.ts v4)
    const rulesHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.resolve('firestore.rules')))
      .digest('hex');
    assert.equal(
      rulesHash,
      '9359514e92387ef0b3a976f7a7874208e883e1ac15cee2c31cfc59ff742b8809',
      'firestore.rules v4 no debe haberse modificado'
    );

    const avisoHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.resolve('src/constants/proteccionDatosAviso.ts')))
      .digest('hex');
    assert.equal(
      avisoHash,
      '09868a8a1dd5f5d7274f422b2a5862e578119d8c504a7d769ba90ffd432dd666',
      'proteccionDatosAviso.ts v4 no debe haberse modificado'
    );
  });

  // ==========================================================================
  // BLOQUE 2 — ORDEN 2026-12: MATRIZ DE PRIVACIDAD (adversarial)
  // ==========================================================================
  const personasPrivacidadBase: Persona[] = [
    {
      id: 'nx-ug-1', nombre: 'MARTINEZ GARCIA, JOSE', empleo: 'ROL 1', grupo: 'U.G.',
      tipoServicio: 'GUARDIA', activo: true, ordenRotacion: 1, telefono: '',
      fechaCreacion: NOW_ISO, fechaActualizacion: NOW_ISO,
    } as any,
    {
      id: 'nx-ug-2', nombre: 'LOPEZ, MARIA', alias: 'MarLibre', empleo: 'ROL 2', grupo: 'U.G.',
      tipoServicio: 'GUARDIA', activo: true, ordenRotacion: 2, telefono: '',
      fechaCreacion: NOW_ISO, fechaActualizacion: NOW_ISO,
    } as any,
    {
      id: 'nx-us-1', nombre: 'MARTINEZ GARCIA, JOSE', empleo: 'ROL 1', grupo: 'US_SEGURIDAD',
      tipoServicio: 'US', activo: true, ordenRotacion: 1, telefono: '',
      fechaCreacion: NOW_ISO, fechaActualizacion: NOW_ISO,
    } as any,
    {
      id: 'nx-us-2', nombre: 'LOPEZ, MARIA', alias: 'MarLibre', empleo: 'ROL 2', grupo: 'US_SEGURIDAD',
      tipoServicio: 'US', activo: true, ordenRotacion: 2, telefono: '',
      fechaCreacion: NOW_ISO, fechaActualizacion: NOW_ISO,
    } as any,
  ];

  await runTest('P2-01: ADMIN ve el alias EXACTO elegido (GU y US); nunca sustituye por el nombre real', () => {
    const [ugNoAlias, ugAlias, usNoAlias, usAlias] = personasPrivacidadBase;
    assert.equal(getCuadranteDisplayAlias(ugAlias, 'GUARDIA', { isAdmin: true }), 'MarLibre');
    assert.equal(getCuadranteDisplayAlias(usAlias, 'US', { isAdmin: true }), 'MarLibre');
    // Sin alias: dato disponible almacenado, sin invención ni reconstrucción
    assert.equal(getCuadranteDisplayAlias(ugNoAlias, 'GUARDIA', { isAdmin: true }), 'MARTINEZ GARCIA, JOSE');
    assert.equal(getCuadranteDisplayAlias(usNoAlias, 'US', { isAdmin: true }), 'MARTINEZ GARCIA, JOSE');
  });

  await runTest('P2-02: Usuario ordinario U.G. (Rol 1) — alias íntegro o «Mar***», nunca nombre completo', () => {
    const [ugNoAlias, ugAlias] = personasPrivacidadBase;
    assert.equal(getCuadranteDisplayAlias(ugAlias, 'GUARDIA'), 'MarLibre');
    assert.equal(getCuadranteDisplayAlias(ugAlias, 'GUARDIA', { isAdmin: false }), 'MarLibre');
    const vis = getCuadranteDisplayAlias(ugNoAlias, 'GUARDIA');
    assert.equal(vis, maskDisplayName('MARTINEZ GARCIA, JOSE'));
    assert.equal(vis.startsWith('MAR'), true);
    assert.equal(vis.includes('GARCIA'), false);
    assert.equal(vis.includes('JOSE'), false);
  });

  await runTest('P2-03: Usuario ordinario U.G. (Rol 2) — MISMO comportamiento que Rol 1', () => {
    const [ugNoAlias, ugAlias] = personasPrivacidadBase;
    // Rol 2 es ordinario: comportamiento idéntico, sin privilegio adicional
    assert.equal(getCuadranteDisplayAlias(ugAlias, 'GUARDIA'), 'MarLibre');
    assert.equal(getCuadranteDisplayAlias(ugNoAlias, 'GUARDIA'), maskDisplayName('MARTINEZ GARCIA, JOSE'));
  });

  await runTest('P2-04: Usuario ordinario U.S. — idéntico a U.G. (paridad absoluta GU=US)', () => {
    const [ugNoAlias, ugAlias, usNoAlias, usAlias] = personasPrivacidadBase;
    assert.equal(getCuadranteDisplayAlias(usAlias, 'US'), 'MarLibre');
    assert.equal(getCuadranteDisplayAlias(usAlias, 'US'), getCuadranteDisplayAlias(ugAlias, 'GUARDIA'));
    assert.equal(getCuadranteDisplayAlias(usNoAlias, 'US'), maskDisplayName('MARTINEZ GARCIA, JOSE'));
    assert.equal(getCuadranteDisplayAlias(usNoAlias, 'US'), getCuadranteDisplayAlias(ugNoAlias, 'GUARDIA'));
    // isAdmin también idéntico en ambas unidades
    assert.equal(getCuadranteDisplayAlias(usAlias, 'US', { isAdmin: true }), getCuadranteDisplayAlias(ugAlias, 'GUARDIA', { isAdmin: true }));
    assert.equal(getCuadranteDisplayAlias(usNoAlias, 'US', { isAdmin: true }), getCuadranteDisplayAlias(ugNoAlias, 'GUARDIA', { isAdmin: true }));
  });

  await runTest('P2-05: Alias PENDIENTE ≠ alias aprobado — nunca se muestra el alias propuesto sin aprobar', () => {
    const pendiente = {
      id: 'nx-pend',
      nombre: 'MARTINEZ GARCIA, JOSE',
      aliasPendiente: 'AliasPirata',
      aliasPropuesto: 'AliasPirata',
      aliasPropuesta: 'AliasPirata',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
      ordenRotacion: 3,
      telefono: '',
      fechaCreacion: NOW_ISO,
      fechaActualizacion: NOW_ISO,
    } as any;
    const vis = getCuadranteDisplayAlias(pendiente, 'GUARDIA');
    assert.equal(vis.includes('AliasPirata'), false, 'El alias pendiente NUNCA debe ser visible');
    assert.equal(vis, maskDisplayName('MARTINEZ GARCIA, JOSE'));
  });

  await runTest('P2-06: Sin dato identificativo utilizable ⇒ etiqueta neutra («Usuario U.G.» / «Usuario U.S.»)', () => {
    assert.equal(getCuadranteDisplayAlias(null, 'GUARDIA'), 'Usuario U.G.');
    assert.equal(getCuadranteDisplayAlias(null, 'US'), 'Usuario U.S.');
    assert.equal(getCuadranteDisplayAlias({ id: 'nx-e', nombre: '', empleo: 'ROL 1' } as any, 'GUARDIA'), 'Usuario U.G.');
    // Administrador sin dato disponible tampoco inventa
    assert.equal(getCuadranteDisplayAlias(null, 'GUARDIA', { isAdmin: true }), 'Usuario U.G.');
  });

  await runTest('P2-07: Cargas diarias GU/US — paridad de resolución con isAdmin y sin él', () => {
    const personasUGParity: any[] = [personasPrivacidadBase[0], personasPrivacidadBase[1]];
    const personasUSParity: any[] = [personasPrivacidadBase[2], personasPrivacidadBase[3]];
    const diaUG: any = {
      id: 'srv-p2', cuadranteId: 'c', fecha: '2026-09-10', diaSemana: 4, esFinDeSemana: false,
      horaInicio: '09:00', horaFin: '09:00', tieneModificacionesManuales: false, ultimaActualizacion: NOW_ISO,
      titulares: {
        rol1: [{ personaIdReal: 'nx-ug-1', personaIdOriginal: 'nx-ug-1', estadoAsignacion: 'PROGRAMADO' }],
        rol2: [{ personaIdReal: 'nx-ug-2', personaIdOriginal: 'nx-ug-2', estadoAsignacion: 'PROGRAMADO' }],
      },
    };
    const diaUS: any = {
      id: 'srv-p2', cuadranteId: 'c', fecha: '2026-09-10', diaSemana: 4, esFinDeSemana: false,
      esFestivo: false, esLaborable: true, esNocturnoProlongado: false,
      tieneModificacionesManuales: false, ultimaActualizacion: NOW_ISO,
      diurno: {
        titulares: [
          { personaIdReal: 'nx-us-1', personaIdOriginal: 'nx-us-1', estadoAsignacion: 'PROGRAMADO' },
          { personaIdReal: 'nx-us-2', personaIdOriginal: 'nx-us-2', estadoAsignacion: 'PROGRAMADO' },
        ],
        horaInicio: '07:00', horaFin: '19:00', horas: 12,
      },
      nocturno: { titulares: [], horaInicio: '19:00', horaFin: '07:00', horas: 12 },
    };
    const outUG = extractDailyAssignedPersonnelUG(diaUG, personasUGParity as any, null, { isAdmin: false });
    const outUS = extractDailyAssignedPersonnelUS(diaUS, personasUSParity as any, null, { isAdmin: false });
    const assigned = (arr: { aliasVisible: string; esUsuarioActual: boolean }[]) =>
      arr.map((e) => e.aliasVisible).filter((l) => l !== 'Sin asignar').sort();
    assert.deepEqual(assigned(outUS), assigned(outUG), 'Las etiquetas de asignados deben ser idénticas GU=US');
    // Con admin: mismos textos (alias íntegro en ambos; dato disponible para el sin alias)
    const outUGAdmin = extractDailyAssignedPersonnelUG(diaUG, personasUGParity as any, null, { isAdmin: true });
    const outUSAdmin = extractDailyAssignedPersonnelUS(diaUS, personasUSParity as any, null, { isAdmin: true });
    assert.deepEqual(assigned(outUSAdmin), assigned(outUGAdmin));
    assert.equal(assigned(outUGAdmin).includes('MARTINEZ GARCIA, JOSE'), true);
    assert.equal(assigned(outUGAdmin).includes('MarLibre'), true);
    assert.equal(assigned(outUG).includes(maskDisplayName('MARTINEZ GARCIA, JOSE')), true);
    assert.equal(assigned(outUG).includes('MarLibre'), true);
    assert.equal(assigned(outUG).includes('MARTINEZ GARCIA, JOSE'), false, 'El ordinario nunca ve el nombre completo');
  });

  await runTest('P2-08: Exportación ordinaria con fixture SIN alias — se enmascara; admin ve el dato disponible', async () => {
    const noAliasFixture: Persona[] = [
      {
        id: 'xp-1', nombre: 'MARTINEZ GARCIA, JOSE', empleo: 'ROL 1', grupo: 'U.G.',
        tipoServicio: 'GUARDIA', activo: true, ordenRotacion: 1, telefono: '',
        fechaCreacion: NOW_ISO, fechaActualizacion: NOW_ISO,
      } as any,
      {
        id: 'xp-2', nombre: 'LOPEZ, MARIA', alias: 'MarLibre', empleo: 'ROL 2', grupo: 'U.G.',
        tipoServicio: 'GUARDIA', activo: true, ordenRotacion: 2, telefono: '',
        fechaCreacion: NOW_ISO, fechaActualizacion: NOW_ISO,
      } as any,
    ];
    const serviciosFixture: ServicioDia[] = [
      {
        id: 'srv-xp-1', cuadranteId: 'cuad-xp', fecha: '2026-09-01', diaSemana: 2,
        esFinDeSemana: false, horaInicio: '09:00', horaFin: '09:00',
        tieneModificacionesManuales: false, ultimaActualizacion: NOW_ISO,
        titulares: {
          rol1: [mkSlotUG('xp-1', 'ROL 1'), mkSlotUG('xp-2', 'ROL 1')],
          rol2: [mkSlotUG('xp-2', 'ROL 2'), mkSlotUG('xp-2', 'ROL 2')],
        },
      } as any,
    ];
    const cuadranteFixture = { ...cuadranteUG, id: 'cuad-xp', nombre: 'Ciclo Privacidad SinAlias' };

    const wbOrd = await generarWorkbookCuadranteExcel(
      cuadranteFixture, serviciosFixture, noAliasFixture, [],
      { isAdmin: false, viewerPersonaId: 'xp-1' }
    );
    const relOrd = await roundTripWorkbook(wbOrd);
    const cellsOrd = collectAllCellStrings(relOrd);
    assert.equal(cellsOrd.some((v) => v.includes('MARTINEZ GARCIA')), false,
      'Ordinary export leaked raw surname fixture (xp-1)');
    assert.equal(cellsOrd.some((v) => v.includes('GARCIA, JOSE')), false);
    assert.equal(cellsOrd.some((v) => v.includes('MarLibre')), false,
      'La exportación ordinaria no debe revelar la etiqueta completa');

    const wbAdm = await generarWorkbookCuadranteExcel(
      cuadranteFixture, serviciosFixture, noAliasFixture, [],
      { isAdmin: true, isAdminScheduleExport: true }
    );
    const relAdm = await roundTripWorkbook(wbAdm);
    const cellsAdm = collectAllCellStrings(relAdm);
    assert.equal(cellsAdm.some((v) => v.includes('MARTINEZ GARCIA')), true,
      'Admin export must show the available stored data for the no-alias fixture');

    // U.S. paridad para el mismo fixture
    const usFixture: Persona[] = noAliasFixture.map((p) => ({ ...p, id: p.id.replace('xp', 'xpu'), grupo: 'US_SEGURIDAD' as any, tipoServicio: 'US' as any }));
    const serviciosUSFixture: ServicioDiaUS[] = [
      {
        id: 'srv-xpu-1', cuadranteId: 'cuad-xpu', fecha: '2026-09-01', diaSemana: 2,
        esFinDeSemana: false, esFestivo: false, esLaborable: true, esNocturnoProlongado: false,
        tieneModificacionesManuales: false, ultimaActualizacion: NOW_ISO,
        diurno: { titulares: [mkSlotUS('xpu-1'), mkSlotUS('xpu-2')], horaInicio: '07:00', horaFin: '19:00', horas: 12 },
        nocturno: { titulares: [], horaInicio: '19:00', horaFin: '07:00', horas: 12 },
      } as any,
    ];
    const cuadranteUSFixture = { ...cuadranteUS, id: 'cuad-xpu', nombre: 'Ciclo Privacidad SinAlias US' };
    const wbUSOrd = generarWorkbookCuadranteUS(cuadranteUSFixture, serviciosUSFixture, usFixture, '2026-09',
      { isAdmin: false, viewerPersonaId: 'xpu-2' });
    const relUSOrd = await roundTripWorkbook(wbUSOrd);
    const cellsUSOrd = collectAllCellStrings(relUSOrd);
    assert.equal(cellsUSOrd.some((v) => v.includes('MARTINEZ GARCIA')), false,
      'US ordinary export leaked raw surname fixture');
    assert.equal(cellsUSOrd.some((v) => v.includes('MarLibre')), false);

    const wbUSAdm = generarWorkbookCuadranteUS(cuadranteUSFixture, serviciosUSFixture, usFixture, '2026-09',
      { isAdmin: true, isAdminScheduleExport: true });
    const relUSAdm = await roundTripWorkbook(wbUSAdm);
    const cellsUSAdm = collectAllCellStrings(relUSAdm);
    assert.equal(cellsUSAdm.some((v) => v.includes('MARTINEZ GARCIA')), true);
  });

  // ==========================================================================
  console.log(`\nResultado Bloque 1: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
