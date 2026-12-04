/**
 * Regresión: visor estimado de lecturas y estados de carga.
 *
 * - La ventana del visor empieza a las 09:00 Europe/Madrid, no en UTC.
 * - El cambio de hora (CET/CEST) no desplaza el inicio de las 09:00.
 * - El contador es una estimación local, nunca oficial ni facturable.
 * - Un fallo de lectura de personas/cuadrantes/servicios se distingue de un
 *   listado vacío, para que permutas no muestre «no hay compañeros» por error.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  getMadridParts,
  getReadUsageDayKey,
  getReadUsageWindow,
  READ_USAGE_RESET_HOUR,
  READ_USAGE_TIME_ZONE,
} from '../src/services/readUsageWindow';
import {
  getReadUsageSnapshot,
  recordFirestoreRead,
  resetReadUsageForTests,
} from '../src/services/firestoreReadUsage';
import { getPersonas, getPersonasLoadState, setMemoryPersonasCache } from '../src/services/personasService';
import {
  clearMemoryServiciosTest,
  getCuadrantes,
  getCuadrantesLoadState,
  getServiciosByCuadranteId,
  getServiciosLoadState,
  setMemoryCuadrantesTest,
  setMemoryServiciosTest,
} from '../src/services/cuadranteService';

const REPO_ROOT = process.cwd();
let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err?.message || err}`);
  }
}

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

async function main() {
  console.log('\n=== VISOR DE LECTURAS Y ESTADOS DE CARGA ===\n');

  await test('V-01 constantes de ventana: 09:00 Europe/Madrid', () => {
    assert.equal(READ_USAGE_TIME_ZONE, 'Europe/Madrid');
    assert.equal(READ_USAGE_RESET_HOUR, 9);
  });

  await test('V-02 invierno (CET, UTC+1): antes de las 09:00 pertenece al día anterior', () => {
    const before = new Date('2026-01-15T07:30:00.000Z'); // 08:30 Madrid
    const after = new Date('2026-01-15T08:30:00.000Z'); // 09:30 Madrid
    assert.equal(getMadridParts(before).hour, 8);
    assert.equal(getReadUsageDayKey(before), '2026-01-14');
    assert.equal(getReadUsageDayKey(after), '2026-01-15');
    const w = getReadUsageWindow(after);
    assert.equal(w.start.toISOString(), '2026-01-15T08:00:00.000Z');
    assert.equal(w.end.toISOString(), '2026-01-16T08:00:00.000Z');
  });

  await test('V-03 verano (CEST, UTC+2): antes de las 09:00 pertenece al día anterior', () => {
    const before = new Date('2026-07-15T06:30:00.000Z'); // 08:30 Madrid
    const after = new Date('2026-07-15T07:30:00.000Z'); // 09:30 Madrid
    assert.equal(getMadridParts(before).hour, 8);
    assert.equal(getReadUsageDayKey(before), '2026-07-14');
    assert.equal(getReadUsageDayKey(after), '2026-07-15');
    const w = getReadUsageWindow(after);
    assert.equal(w.start.toISOString(), '2026-07-15T07:00:00.000Z');
    assert.equal(w.end.toISOString(), '2026-07-16T07:00:00.000Z');
  });

  await test('V-04 cambio de hora de marzo: las 09:00 siguen siendo las 09:00', () => {
    // 29/03/2026: a las 01:00 UTC se pasa de UTC+1 a UTC+2.
    const beforeReset = new Date('2026-03-29T06:59:00.000Z'); // 08:59 Madrid
    const atReset = new Date('2026-03-29T07:00:00.000Z'); // 09:00 Madrid
    assert.equal(getReadUsageDayKey(beforeReset), '2026-03-28');
    assert.equal(getReadUsageDayKey(atReset), '2026-03-29');
    const w = getReadUsageWindow(atReset);
    assert.equal(w.start.toISOString(), '2026-03-29T07:00:00.000Z');
    assert.equal(getMadridParts(w.start).hour, 9);
  });

  await test('V-05 cambio de hora de octubre: las 09:00 siguen siendo las 09:00', () => {
    // 25/10/2026: a las 01:00 UTC se pasa de UTC+2 a UTC+1.
    const beforeReset = new Date('2026-10-25T06:59:00.000Z'); // 07:59 Madrid
    const atReset = new Date('2026-10-25T07:00:00.000Z'); // 08:00 Madrid (todavía)
    const later = new Date('2026-10-25T08:00:00.000Z'); // 09:00 Madrid
    assert.equal(getReadUsageDayKey(beforeReset), '2026-10-24');
    assert.equal(getReadUsageDayKey(atReset), '2026-10-24');
    assert.equal(getReadUsageDayKey(later), '2026-10-25');
    const w = getReadUsageWindow(later);
    assert.equal(w.start.toISOString(), '2026-10-25T08:00:00.000Z');
    assert.equal(getMadridParts(w.start).hour, 9);
  });

  await test('V-06 el contador es estimación local, no oficial ni facturable', () => {
    resetReadUsageForTests();
    recordFirestoreRead('personas', 'getDocs', 22);
    recordFirestoreRead('cuadrantes', 'getDocs', 2);
    recordFirestoreRead('servicios', 'getDocs');
    const snap = getReadUsageSnapshot();
    assert.equal(snap.isEstimate, true);
    assert.equal(snap.officialBilling, false);
    assert.equal(snap.operations, 3);
    assert.equal(snap.knownDocuments, 24);
    assert.equal(snap.operationsWithoutDocumentCount, 1);
    assert.equal(snap.dayKey, getReadUsageDayKey());
    assert.ok(snap.windowStartLabel.endsWith('09:00'));
    assert.ok(snap.bySource.some((s) => s.source === 'personas' && s.knownDocuments === 22));
  });

  await test('V-07 fallo de directorio de personas se marca como error, no como vacío legítimo', async () => {
    const personas = await getPersonas({
      activoOnly: false,
      requesterRol: 'USUARIO',
      requesterPersonaId: 'persona-prueba',
      tipoServicio: 'GUARDIA',
    });
    const state = getPersonasLoadState();
    assert.deepEqual(personas, []);
    assert.equal(state.status, 'error');
    assert.match(state.message || '', /no se ha podido cargar el personal/i);
  });

  await test('V-08 fallo de cuadrantes se marca como error, no como vacío legítimo', async () => {
    const cuadrantes = await getCuadrantes({ tipoServicio: 'GUARDIA' });
    const state = getCuadrantesLoadState();
    assert.deepEqual(cuadrantes, []);
    assert.equal(state.status, 'error');
    assert.match(state.message || '', /no se han podido cargar los cuadrantes/i);
  });

  await test('V-09 fallo de servicios se marca como error, no como vacío legítimo', async () => {
    const servicios = await getServiciosByCuadranteId('cuadrante-inexistente-prueba');
    const state = getServiciosLoadState('cuadrante-inexistente-prueba');
    assert.deepEqual(servicios, []);
    assert.equal(state.status, 'error');
    assert.match(state.message || '', /no se han podido cargar los servicios/i);
  });

  await test('V-10 el modal de permutas no presenta un fallo como «no hay compañeros»', () => {
    const modal = readRepoFile('src/components/cambios/SolicitarCambioModal.tsx');
    assert.ok(modal.includes('dataLoadNotice'));
    assert.ok(modal.includes('No se puede comprobar la disponibilidad de compañeros'));
    assert.ok(modal.includes('datosNoFiables ||'));
    assert.ok(modal.includes('datosNoFiables ? ('));
    assert.ok(modal.includes('onRetryData'));
    assert.ok(modal.includes('No se puede enviar la solicitud hasta que se carguen correctamente'));
    assert.ok(!modal.includes('datosNoFiables && personas.length === 0'));
    assert.ok(!modal.includes('datosNoFiables && (personas.length === 0 || servicios.length === 0)'));
    const portal = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.ok(portal.includes('personasLoad'));
    assert.ok(portal.includes('refreshPersonas'));
    assert.ok(portal.includes('Reintentar carga'));
  });

  await test('V-13 cuadrantes disponibles en memoria se devuelven como caché, no como error', async () => {
    setMemoryCuadrantesTest([
      {
        id: 'cuadrante-cache-prueba',
        nombre: 'Cuadrante cache prueba',
        tipoServicio: 'GUARDIA',
        grupo: 'U.G.',
        estado: 'CONFIRMADO',
        fechaCreacion: '2026-01-01T00:00:00.000Z',
      } as any,
    ]);
    const cuadrantes = await getCuadrantes({ tipoServicio: 'GUARDIA' });
    const state = getCuadrantesLoadState();
    assert.equal(cuadrantes.length, 1);
    assert.equal(cuadrantes[0].id, 'cuadrante-cache-prueba');
    assert.equal(state.status, 'cached');
    assert.doesNotMatch(state.message || '', /no se han podido cargar/i);
    setMemoryCuadrantesTest([]);
  });

  await test('V-14 servicios disponibles en memoria se devuelven como caché, no como error', async () => {
    setMemoryServiciosTest('cuadrante-servicios-cache-prueba', [
      { id: 's1', fecha: '2026-01-15' } as any,
    ]);
    const servicios = await getServiciosByCuadranteId('cuadrante-servicios-cache-prueba');
    const state = getServiciosLoadState('cuadrante-servicios-cache-prueba');
    assert.equal(servicios.length, 1);
    assert.equal(state.status, 'cached');
    clearMemoryServiciosTest();
    setMemoryServiciosTest('cuadrante-servicios-cache-prueba', []);
  });

  await test('V-15 el visor está integrado en Configuración y declara su carácter estimado', () => {
    const page = readRepoFile('src/pages/ConfiguracionPage.tsx');
    const panel = readRepoFile('src/components/configuracion/ConsumoLecturasPanel.tsx');
    assert.ok(page.includes('ConsumoLecturasPanel'));
    assert.ok(panel.includes('estimación'));
    assert.ok(panel.includes('no oficial'));
    assert.ok(panel.includes('09:00 Europe/Madrid'));
    assert.ok(panel.includes('isEstimate'));
  });

  await test('V-16 el contador también es visible desde el panel principal', () => {
    const dashboard = readRepoFile('src/pages/AdminDashboardPage.tsx');
    assert.ok(dashboard.includes('ConsumoLecturasPanel'));
    assert.ok(dashboard.includes('compact'));
    const panel = readRepoFile('src/components/configuracion/ConsumoLecturasPanel.tsx');
    assert.ok(panel.includes('compact?: boolean'));
    assert.ok(panel.includes('onOpenDetail'));
    assert.ok(panel.includes('Ver desglose completo en Ajustes'));
    assert.ok(panel.includes('Estimación local del navegador'));
    assert.ok(panel.includes('no es consumo oficial'));
  });

  await test('V-12 el portal ya no descarga todos los cuadrantes confirmados en cada arranque', () => {
    const portal = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.ok(portal.includes('cargarServiciosCuadrante'));
    assert.ok(portal.includes('serviciosEnCargaRef'));
    assert.ok(!portal.includes('for (const c of confirmados)'));
  });

  await test('V-17 lectura vacía sin servidor devuelve una lista de caché, nunca undefined', async () => {
    setMemoryPersonasCache([{
      id: 'persona-cache-sintetica', nombre: 'ZZ E2E', empleo: 'ROL 1',
      grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true,
    } as any]);
    const personas = await getPersonas({ requesterRol: 'ADMIN', activoOnly: false });
    assert.ok(Array.isArray(personas));
    assert.ok(personas.some((p) => p.id === 'persona-cache-sintetica'));
    assert.equal(getPersonasLoadState().status, 'cached');
  });

  console.log(`\nRESULTADO VISOR/ESTADOS: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
