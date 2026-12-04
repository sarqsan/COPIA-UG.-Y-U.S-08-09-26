import assert from 'node:assert/strict';
import fs from 'node:fs';
import { File } from 'node:buffer';
import ExcelJS from 'exceljs';

// Este proceso es aislado y se importa el servicio solo después de fijar el modo.
process.env.VITE_MAINTENANCE_MODE = 'true';
const maintenance = await import('../src/constants/maintenance');
const { confirmarCuadrante } = await import('../src/services/cuadranteService');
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

assert.equal(maintenance.MAINTENANCE_MODE, true);
assert.equal(maintenance.getMaintenanceImportBlock(false), null);
assert.equal(maintenance.getMaintenanceImportBlock(true), maintenance.MAINTENANCE_IMPORT_BLOCK_MESSAGE);
for (const importar of [ejecutarImportacionConfirmada, ejecutarImportacionConfirmadaUS]) {
  const result = await importar(null as any, null as any, { uid: 'test-admin', nombre: 'Admin sintético' });
  assert.deepEqual(result, { success: false, message: maintenance.MAINTENANCE_IMPORT_BLOCK_MESSAGE, count: 0 });
}

// La publicación de una simulación inválida no debe escribir.
const invalida = await confirmarCuadrante({ validacion: { valido: false, totalErrores: 1 } }, { uid: 'test-admin', nombre: 'Admin sintético' });
assert.equal(invalida.success, false);

const page = fs.readFileSync('src/pages/CuadrantesPage.tsx', 'utf8');
for (const [start, end] of [
  ['const handleConfirmarSimulacionUG', 'const handleConfirmarSimulacionUS'],
  ['const handleConfirmarSimulacionUS', '// Ver cuadrante existente'],
]) {
  const body = page.slice(page.indexOf(start), page.indexOf(end));
  assert.ok(body.startsWith(start), `No se encontró ${start}`);
  assert.ok(body.includes('if (!MAINTENANCE_MODE)'), 'La sincronización de personal queda excluida en mantenimiento');
  assert.ok(body.includes('aplicarConciliacionRevisada('));
  assert.ok(body.includes('confirmarCuadrante('));
}
assert.equal((page.match(/onEditDia=\{\(srv\) =>/g) || []).length, 2);
const templateBody = page.slice(page.indexOf('const handleCargarPlantillaDefecto'), page.indexOf('// Generar Simulación'));
assert.ok(templateBody.indexOf('if (maintenanceBlock)') >= 0);
assert.ok(templateBody.indexOf('if (maintenanceBlock)') < templateBody.indexOf('writeBatch('));
console.log('[PASS] Publicación preparada sin sincronización de personas; importación y reinicio masivo siguen bloqueados.');
