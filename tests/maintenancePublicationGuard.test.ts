import assert from 'node:assert/strict';
import fs from 'node:fs';
import { File } from 'node:buffer';
import ExcelJS from 'exceljs';

// Este proceso es aislado y se importa el servicio solo después de fijar el modo.
process.env.VITE_MAINTENANCE_MODE = 'true';
const maintenance = await import('../src/constants/maintenance');
const { confirmarCuadrante, modificarServicioUSManual } = await import('../src/services/cuadranteService');
const { ejecutarImportacionConfirmada, ejecutarImportacionConfirmadaUS, validarRolesExplicitosMantenimiento } = await import('../src/services/excelService');
const { limpiarTodasSolicitudesAusenciaUS } = await import('../src/services/ausenciasUSService');

assert.equal(maintenance.getMaintenanceUSBulkResetBlock(false), null);
assert.equal(maintenance.getMaintenanceUSBulkResetBlock(true), maintenance.MAINTENANCE_US_BULK_RESET_BLOCK_MESSAGE);
assert.deepEqual(await limpiarTodasSolicitudesAusenciaUS(), {
  success: false, message: maintenance.MAINTENANCE_US_BULK_RESET_BLOCK_MESSAGE, eliminadas: 0,
});

const workbookFile = async (rows: string[][]) => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Plantilla');
  rows.forEach((r) => ws.addRow(r));
  return new File([Buffer.from(await wb.xlsx.writeBuffer())], 'synthetic.xlsx') as unknown as globalThis.File;
};
await validarRolesExplicitosMantenimiento(await workbookFile([['ROL', 'APELLIDO'], ['ROL 1', 'PRUEBA']]));
await assert.rejects(validarRolesExplicitosMantenimiento(await workbookFile([['ROL', 'APELLIDO'], ['', 'PRUEBA']])), /rol válido/);
await assert.rejects(validarRolesExplicitosMantenimiento(await workbookFile([['ROL', 'APELLIDO'], ['OTRO', 'PRUEBA']])), /rol válido/);
await assert.rejects(validarRolesExplicitosMantenimiento(await workbookFile([['APELLIDO'], ['PRUEBA']])), /columna ROL/);
await assert.rejects(validarRolesExplicitosMantenimiento(await workbookFile([['ROL', 'ROL', 'APELLIDO'], ['ROL 1', 'ROL 2', 'PRUEBA']])), /columna ROL/);

assert.equal(maintenance.getMaintenancePublicationBlock(false), null);
assert.equal(maintenance.getMaintenancePublicationBlock(true), maintenance.MAINTENANCE_PUBLICATION_BLOCK_MESSAGE);
assert.equal(maintenance.MAINTENANCE_MODE, true);
assert.equal(maintenance.getMaintenanceImportBlock(false), null);
assert.equal(maintenance.getMaintenanceImportBlock(true), maintenance.MAINTENANCE_IMPORT_BLOCK_MESSAGE);
for (const importar of [ejecutarImportacionConfirmada, ejecutarImportacionConfirmadaUS]) {
  const result = await importar(null as any, null as any, { uid: 'test-admin', nombre: 'Admin sintético' });
  assert.deepEqual(result, { success: false, message: maintenance.MAINTENANCE_IMPORT_BLOCK_MESSAGE, count: 0 });
}

assert.equal(maintenance.getMaintenanceUSEditBlock(false), null);
assert.equal(maintenance.getMaintenanceUSEditBlock(true), maintenance.MAINTENANCE_US_EDIT_BLOCK_MESSAGE);
const unreadableEdit = new Proxy({}, { get: () => { throw new Error('Se accedió al servicio bloqueado'); } });
for (const params of [null, unreadableEdit]) {
  const result = await modificarServicioUSManual(params as any);
  assert.deepEqual(result, { success: false, message: maintenance.MAINTENANCE_US_EDIT_BLOCK_MESSAGE, servicioActualizado: null });
}

// Una simulación incompleta causaría un error si se intentara leer o guardar.
// La contención debe responder antes de tocarla, en ambas entradas de servicio.
const unreadableSimulation = new Proxy({}, { get: () => { throw new Error('Se accedió a la simulación bloqueada'); } });
for (const sim of [null, unreadableSimulation, { validacion: { valido: true }, cuadrante: { id: 'sintetico' }, servicios: [] }]) {
  const result = await confirmarCuadrante(sim as any, { uid: 'test-admin', nombre: 'Admin sintético' });
  assert.equal(result.success, false);
  assert.equal(result.message, maintenance.MAINTENANCE_PUBLICATION_BLOCK_MESSAGE);
}

// Comprobación estructural complementaria: ambos controladores de interfaz
// verifican la contención ANTES de cualquier reconciliación de personal/cuentas.
const page = fs.readFileSync('src/pages/CuadrantesPage.tsx', 'utf8');
for (const [start, end] of [
  ['const handleConfirmarSimulacionUG', 'const handleConfirmarSimulacionUS'],
  ['const handleConfirmarSimulacionUS', '// Ver cuadrante existente'],
]) {
  const body = page.slice(page.indexOf(start), page.indexOf(end));
  assert.ok(body.startsWith(start), `No se encontró ${start}`);
  const guard = body.indexOf('if (publicationBlock) throw new Error(publicationBlock)');
  assert.ok(guard >= 0, `Falta la contención en ${start}`);
  for (const operation of ['getPersonas(', 'setMemoryPersonasCache(', 'guardarPersonasMemoriaYLocal(', 'writeBatch(', 'asegurarCuentasParaPersonas(', 'confirmarCuadrante(']) {
    const position = body.indexOf(operation);
    assert.ok(position < 0 || guard < position, `${operation} se ejecuta antes de la contención en ${start}`);
  }
}
assert.equal((page.match(/onEditDia=\{getMaintenanceUSEditBlock\(\) \? undefined/g) || []).length, 2);
const templateBody = page.slice(page.indexOf('const handleCargarPlantillaDefecto'), page.indexOf('// Generar Simulación'));
assert.ok(templateBody.indexOf('if (maintenanceBlock)') >= 0);
assert.ok(templateBody.indexOf('if (maintenanceBlock)') < templateBody.indexOf('writeBatch('));
console.log('[PASS] Publicación, importación y edición U.S. en mantenimiento detenidas antes de sincronizar o escribir; modo normal sin bloqueo.');
