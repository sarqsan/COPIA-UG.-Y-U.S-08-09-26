import assert from 'node:assert/strict';
import { validarPuestosCambio } from '../src/utils/validarPuestosCambio';
const slot = (real: string, original = real) => ({ personaIdReal: real, personaIdOriginal: original });
const a = { id: 'a', cuadranteId: 'ca', fecha: '2099-01-01', titulares: { rol1: [slot('sol'), slot('otro')], rol2: [] }, imaginarias: { rol1: slot('im'), rol2: slot('im2') } };
const b = { id: 'b', cuadranteId: 'cb', fecha: '2099-01-08', titulares: { rol1: [slot('dest', 'old'), slot('otro2')], rol2: [] }, imaginarias: { rol1: slot('im3'), rol2: slot('im4') } };
const sol: any = { cuadranteId: 'ca', servicioId: 'a', fechaServicio: a.fecha, solicitantePersonaId: 'sol', destinatarioPersonaId: 'dest', slotTipo: 'rol1_1', modalidad: 'PERMUTA', servicioDevolucionId: 'b', servicioDevolucionCuadranteId: 'cb', servicioDevolucionFecha: b.fecha, servicioDevolucionSlot: 'rol1_1' };
assert.equal(validarPuestosCambio(sol, [a,b]).valido, true, 'titular real sustituido puede ofrecer su puesto');
assert.equal(validarPuestosCambio(sol, [{ ...a, titulares: { ...a.titulares, rol1: [slot('intruso', 'sol'), slot('otro')] } }, b]).valido, false, 'el titular histórico no acredita asignación actual');
assert.equal(validarPuestosCambio({ ...sol, servicioDevolucionSlot: 'rol1_2' }, [a,b]).valido, false);
assert.equal(validarPuestosCambio({ ...sol, servicioDevolucionCuadranteId: 'otro' }, [a,b]).valido, false);
assert.equal(validarPuestosCambio(sol, [a,b,{ ...b, id: 'otro' }]).valido, false, 'fechas ambiguas deben bloquearse');
assert.equal(validarPuestosCambio(sol, [a,b,{ ...b, cuadranteId: 'cc', fecha: '2099-01-09' }]).valido, false, 'ids repetidos entre cuadrantes no se confunden');
assert.equal(validarPuestosCambio({ ...sol, cuadranteId: 'otro' }, [a,b]).valido, false);
assert.equal(validarPuestosCambio({ ...sol, servicioDevolucionFecha: undefined }, [a,b]).valido, false);
const us: any = { id: 'us', cuadranteId: 'cu', fecha: '2099-02-01', diurno: { titulares: [slot('sol'), slot('x')] }, nocturno: { titulares: [slot('dest'), slot('y')] }, imaginaria: slot('z') };
assert.equal(validarPuestosCambio({ ...sol, cuadranteId: 'cu', servicioId: 'us', fechaServicio: us.fecha, slotTipo: 'diurno_1', servicioDevolucionId: 'us', servicioDevolucionCuadranteId: 'cu', servicioDevolucionFecha: us.fecha, servicioDevolucionSlot: 'nocturno_1' }, [us]).valido, true);
assert.equal(validarPuestosCambio({ ...sol, cuadranteId: 'cu', servicioId: 'us', fechaServicio: us.fecha, slotTipo: 'diurno_2', servicioDevolucionId: 'us', servicioDevolucionCuadranteId: 'cu', servicioDevolucionFecha: us.fecha, servicioDevolucionSlot: 'nocturno_1' }, [us]).valido, false);
console.log('[PASS] Prevalidación de puestos: titular real, devolución, identidad de cuadrante, fechas ambiguas y permuta U.S. mismo día.');

async function testAplicacionNoSobrescribe() {
  const { aplicarCambioServiciosAutorizado } = await import('../src/services/cuadranteService');
  const estadoInicial = [{ ...a, titulares: { ...a.titulares, rol1: [slot('intruso', 'sol'), slot('otro')] } }, b];
  const copia = JSON.stringify(estadoInicial);
  const resultado = await aplicarCambioServiciosAutorizado({
    cuadranteId: 'ca', solicitud: sol, codigoVerificacion: 'test', personas: [],
    adminInfo: { uid: 'admin-test', nombre: 'Admin' }, serviciosActuales: estadoInicial as any,
  });
  assert.equal(resultado.success, false);
  assert.equal(JSON.stringify(estadoInicial), copia, 'no debe modificar el servicio ni el titular histórico');
  console.log('[PASS] Aplicación heredada rechaza un puesto reasignado antes de cambiar datos.');
}
testAplicacionNoSobrescribe().catch(err => { console.error(err); process.exitCode = 1; });
