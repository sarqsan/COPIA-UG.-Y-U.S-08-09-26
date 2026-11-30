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

  await runTest('P1-02: formatAliasForCuadranteExport respeta Admin, propio alias y terceros', () => {
    const adminPrincipalOpts = buildCuadranteExportPrivacyOptions({ isAdmin: true });
    const admin2Opts = buildCuadranteExportPrivacyOptions({ isAdmin: true });
    const rol1Opts = buildCuadranteExportPrivacyOptions({
      isAdmin: false,
      viewerPersonaId: 'ug-p1',
    });

    assert.equal(formatAliasForCuadranteExport('Santiago', 'ug-p1', adminPrincipalOpts), 'Santiago');
    assert.equal(formatAliasForCuadranteExport('Arquero', 'ug-p3', adminPrincipalOpts), 'Arquero');
    assert.equal(formatAliasForCuadranteExport('Usuario', 'ug-p4', admin2Opts), 'Usuario');

    // Para Rol 1 (Santiago): propio completo, terceros enmascarados, <=3 completo
    assert.equal(formatAliasForCuadranteExport('Santiago', 'ug-p1', rol1Opts), 'Santiago');
    assert.equal(formatAliasForCuadranteExport('Arquero', 'ug-p3', rol1Opts), 'Arq****');
    assert.equal(formatAliasForCuadranteExport('Usuario', 'ug-p4', rol1Opts), 'Usu****');
    assert.equal(formatAliasForCuadranteExport('Ana', 'ug-p2', rol1Opts), 'Ana');
    assert.equal(formatAliasForCuadranteExport('Al', 'ug-p5', rol1Opts), 'Al');
  });

  await runTest('P1-03: Excel U.G. descargado por Administrador Principal y ADMIN2 muestra todos los alias completos', async () => {
    for (const label of ['Administrador Principal', 'ADMIN2']) {
      const wb = await generarWorkbookCuadranteExcel(
        cuadranteUG,
        serviciosUG,
        personasUG,
        patrullasUG,
        { isAdmin: true }
      );
      const reloaded = await roundTripWorkbook(wb);

      const wsSep = reloaded.getWorksheet('Septiembre');
      assert.ok(wsSep, `[${label}] Falta hoja Septiembre`);
      const nombresSep = collectSheetColumnStrings(wsSep, 3, 6).slice(0, 5);
      assert.deepEqual(nombresSep, ['Santiago', 'Ana', 'Arquero', 'Usuario', 'Al']);

      const wsPat = reloaded.getWorksheet('Patrullas U.G.');
      assert.ok(wsPat, `[${label}] Falta hoja Patrullas U.G.`);
      assert.equal(String(wsPat.getCell(5, 7).value), 'Arquero');
      assert.equal(String(wsPat.getCell(6, 7).value), 'Usuario');
      assert.ok(String(wsPat.getCell(6, 10).value).includes('Santiago ➔ Usuario'));

      const wsEsp = reloaded.getWorksheet('Servicios Especiales');
      assert.ok(wsEsp, `[${label}] Falta hoja Servicios Especiales`);
      assert.equal(String(wsEsp.getCell(5, 6).value), 'Santiago');
      assert.equal(String(wsEsp.getCell(5, 8).value), 'Arquero');
      assert.equal(String(wsEsp.getCell(5, 9).value), 'Usuario');

      const wsRes = reloaded.getWorksheet('Resumen Semestral');
      assert.ok(wsRes, `[${label}] Falta hoja Resumen Semestral`);
      const nombresRes = collectSheetColumnStrings(wsRes, 3, 5).slice(0, 5);
      assert.deepEqual(nombresRes, ['Santiago', 'Ana', 'Arquero', 'Usuario', 'Al']);
    }
  });

  await runTest('P1-04: Excel U.G. descargado por Rol 1 (Santiago) deja su alias completo y enmascara terceros en TODAS las hojas', async () => {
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
    assert.deepEqual(nombresSep, ['Santiago', 'Ana', 'Arq****', 'Usu****', 'Al']);

    const wsPat = reloaded.getWorksheet('Patrullas U.G.')!;
    assert.equal(String(wsPat.getCell(5, 7).value), 'Arq****');
    assert.equal(String(wsPat.getCell(6, 7).value), 'Usu****');
    assert.ok(String(wsPat.getCell(6, 10).value).includes('Santiago ➔ Usu****'));

    const wsEsp = reloaded.getWorksheet('Servicios Especiales')!;
    assert.equal(String(wsEsp.getCell(5, 6).value), 'Santiago');
    assert.equal(String(wsEsp.getCell(5, 7).value), 'Ana');
    assert.equal(String(wsEsp.getCell(5, 8).value), 'Arq****');
    assert.equal(String(wsEsp.getCell(5, 9).value), 'Usu****');
    assert.equal(String(wsEsp.getCell(5, 11).value), 'Al');

    const wsRes = reloaded.getWorksheet('Resumen Semestral')!;
    const nombresRes = collectSheetColumnStrings(wsRes, 3, 5).slice(0, 5);
    assert.deepEqual(nombresRes, ['Santiago', 'Ana', 'Arq****', 'Usu****', 'Al']);

    // Garantía antifuga en todo el binario .xlsx
    const allCells = collectAllCellStrings(reloaded);
    assert.equal(
      allCells.some((v) => v.includes('Arquero') || v.includes('ARQUERO')),
      false,
      'El archivo .xlsx para Rol 1 filtró el alias completo de Arquero'
    );
    assert.equal(
      allCells.some((v) => v === 'Usuario' || v.includes('➔ Usuario')),
      false,
      'El archivo .xlsx para Rol 1 filtró el alias completo de Usuario'
    );
  });

  await runTest('P1-05: Excel U.G. descargado por Rol 2 (Arquero) deja su alias completo y enmascara Santiago/Usuario en TODAS las hojas', async () => {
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
    assert.deepEqual(nombresSep, ['San*****', 'Ana', 'Arquero', 'Usu****', 'Al']);

    const wsPat = reloaded.getWorksheet('Patrullas U.G.')!;
    assert.equal(String(wsPat.getCell(5, 7).value), 'Arquero');
    assert.equal(String(wsPat.getCell(6, 7).value), 'Usu****');
    assert.ok(String(wsPat.getCell(6, 10).value).includes('San***** ➔ Usu****'));

    const allCells = collectAllCellStrings(reloaded);
    assert.equal(
      allCells.some((v) => v.includes('Santiago') || v.includes('SANTIAGO')),
      false,
      'El archivo .xlsx para Rol 2 filtró el alias completo de Santiago'
    );
  });

  await runTest('P1-06: Excel U.S. aplica enmascaramiento para Rol 1/2 sin alterar métricas ni turnos operativos', async () => {
    const wbAdmin = generarWorkbookCuadranteUS(
      cuadranteUS,
      serviciosUS,
      personasUS,
      '2026-09',
      { isAdmin: true }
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
      ['Santiago', 'Arquero', 'Usuario', 'Ana']
    );
    assert.deepEqual(
      [6, 7, 8, 9].map((r) => String(wsRol2.getCell(r, 2).value)),
      ['San*****', 'Arquero', 'Usu****', 'Ana']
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

    // Nunca filtrar alias completos de terceros ni nombres internos en el binario U.S.
    const allRol2Cells = collectAllCellStrings(reloadedRol2);
    assert.equal(allRol2Cells.some((v) => v.includes('Santiago')), false);
    assert.equal(allRol2Cells.some((v) => v.includes('NOMBRE INTERNO')), false);
  });

  await runTest('P1-07: Excel de Diligencia de Cambio (Hoja 2 Cuadrante del Mes) respeta privacidad para Rol 1/2 y completo para Admin', async () => {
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
      ['Santiago', 'Ana', 'Arquero', 'Usuario', 'Al']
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
      ['San*****', 'Ana', 'Arquero', 'Usu****', 'Al']
    );
  });

  await runTest('P1-08: Integración en Impresión/PDF A4 y vistas de descarga (U.G. y U.S.) + integridad de archivos congelados', () => {
    const modalPrintSrc = fs.readFileSync(
      path.resolve('src/components/cuadrante/CuadranteImpresionA4Modal.tsx'),
      'utf8'
    );
    assert.ok(
      modalPrintSrc.includes('formatAliasForCuadranteExport'),
      'CuadranteImpresionA4Modal debe aplicar formatAliasForCuadranteExport al contenido imprimible/PDF'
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
      '36b9b9879acce66d64e908b5d1c005695dcd187763d3c7278923add7bc736b8a',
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

  console.log(`\nResultado Bloque 1: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
