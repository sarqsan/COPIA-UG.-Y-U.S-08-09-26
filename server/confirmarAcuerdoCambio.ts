import { exigirSinRestauracion } from './aislamientoRestauracion.js';
import crypto from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import type { SolicitudCambio } from '../src/types/index.js';
import { crearAceptacionAcuerdo, datosAcuerdoCambio, huellaAcuerdoCambio, verificarAceptacionAcuerdo, type ParteAcuerdo } from './aceptacionAcuerdoCambio.js';

const esId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200 && !id.includes('/');
type Identidad = { solicitudId: string; cuentaUid: string; firebaseUid: string };

async function leerContexto(db: Firestore, tx: Transaction, params: Identidad) {
  await exigirSinRestauracion(db, tx);
  if (!esId(params.solicitudId) || !esId(params.cuentaUid) || !esId(params.firebaseUid)) throw new Error('La identidad o los términos no son válidos.');
  const solRef = db.collection('solicitudes_cambio').doc(params.solicitudId);
  const [solSnap, cuentaSnap] = await Promise.all([tx.get(solRef), tx.get(db.collection('cuentas').doc(params.cuentaUid))]);
  const cuenta = cuentaSnap.data();
  if (!solSnap.exists || !cuenta || cuenta.activo !== true || cuenta.eliminadoLogico === true || cuenta.accesoSuspendido === true || !esId(cuenta.personaId) || (cuenta.uid && cuenta.uid !== params.cuentaUid)) {
    throw new Error('La solicitud o la cuenta participante no están disponibles.');
  }
  if (params.firebaseUid !== params.cuentaUid) {
    const [direct, link] = await Promise.all([tx.get(db.collection('cuentas').doc(params.firebaseUid)), tx.get(db.collection('auth_links').doc(params.firebaseUid))]);
    if (direct.exists || !link.exists || link.data()?.cuentaUid !== params.cuentaUid || link.data()?.activo === false) throw new Error('El vínculo de identidad ha cambiado.');
  }
  const personaSnap = await tx.get(db.collection('personas').doc(cuenta.personaId));
  return { solRef, ...validarDatosContextoAcuerdo(params, solSnap.id, solSnap.data()!, cuenta, personaSnap.data()) };
}

/** Validación común para ambos almacenes, con datos leídos en la transacción. */
export function validarDatosContextoAcuerdo(params: Identidad, solicitudId: string, solicitud: Record<string, any>, cuenta: Record<string, any>, persona: Record<string, any> | undefined) {
  if (!esId(params.solicitudId) || !esId(params.cuentaUid) || !esId(params.firebaseUid) || solicitudId !== params.solicitudId ||
      !cuenta || cuenta.activo !== true || cuenta.eliminadoLogico === true || cuenta.accesoSuspendido === true || !esId(cuenta.personaId) || (cuenta.uid && cuenta.uid !== params.cuentaUid)) {
    throw new Error('La solicitud o la cuenta participante no están disponibles.');
  }
  if (!persona || persona.activo !== true || persona.eliminadoLogico === true) throw new Error('La ficha participante no está activa.');
  const sol = { ...solicitud, id: solicitudId } as SolicitudCambio;
  const terminos = datosAcuerdoCambio(sol);
  if (Object.values(terminos).some(value => value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) ||
      !esId(sol.cuadranteId) || !esId(sol.servicioId) || !esId(sol.solicitantePersonaId) || !esId(sol.destinatarioPersonaId) ||
      typeof sol.slotTipo !== 'string' || !sol.slotTipo.trim() || typeof sol.fechaServicio !== 'string' || !sol.fechaServicio.trim()) {
    throw new Error('Los términos de la solicitud están incompletos o no son representables.');
  }
  const ahora = new Date().toISOString();
  if (sol.estado !== 'PENDIENTE_ADMIN' || !sol.fechaExpiracion || !Number.isFinite(Date.parse(sol.fechaExpiracion)) ||
      Date.parse(sol.fechaExpiracion) <= Date.parse(ahora)) throw new Error('La solicitud ya no está pendiente o ha caducado.');
  const parte: ParteAcuerdo = cuenta.personaId === sol.solicitantePersonaId ? 'SOLICITANTE'
    : cuenta.personaId === sol.destinatarioPersonaId ? 'DESTINATARIO' : (() => { throw new Error('La cuenta no participa en la solicitud.'); })();
  if (sol.solicitantePersonaId === sol.destinatarioPersonaId) throw new Error('Los participantes no son válidos.');
  return { cuenta, sol, ahora, parte };
}

/** Lectura privada para mostrar los términos exactos antes de pedir confirmación. */
export async function consultarAcuerdoCambio(db: Firestore, params: Identidad) {
  return db.runTransaction(async tx => {
    const { solRef, sol, ahora, parte } = await leerContexto(db, tx, params);
    const key = parte === 'SOLICITANTE' ? 'solicitante' : 'destinatario';
    const actual = await tx.get(solRef.collection('aceptaciones_acuerdo').doc(key));
    return { terminos: datosAcuerdoCambio(sol), huellaAcuerdo: huellaAcuerdoCambio(sol), parte,
      confirmado: actual.exists && verificarAceptacionAcuerdo(sol, parte, actual.data(), ahora) };
  });
}

/**
 * Confirma únicamente la versión mostrada al participante. El endpoint debe
 * exigir sesión, protección de datos y ausencia de suplantación. No acredita
 * aceptaciones pasadas: crea una constancia nueva y conserva el historial.
 */
export async function confirmarAcuerdoCambio(db: Firestore, params: Identidad & { huellaMostrada: string }) {
  if (!/^[a-f0-9]{64}$/.test(params.huellaMostrada)) throw new Error('La huella del acuerdo no es válida.');
  return db.runTransaction(async tx => {
    const { solRef, cuenta, sol, ahora, parte } = await leerContexto(db, tx, params);
    if (huellaAcuerdoCambio(sol) !== params.huellaMostrada) throw new Error('Los términos han cambiado; vuelve a revisarlos antes de confirmar.');
    const key = parte === 'SOLICITANTE' ? 'solicitante' : 'destinatario';
    const currentRef = solRef.collection('aceptaciones_acuerdo').doc(key);
    const current = await tx.get(currentRef);
    if (current.exists && current.data()?.cuentaUid === params.cuentaUid && verificarAceptacionAcuerdo(sol, parte, current.data(), ahora)) {
      return { parte, huellaAcuerdo: params.huellaMostrada };
    }
    const aceptacion = crearAceptacionAcuerdo(sol, parte, cuenta.personaId, params.cuentaUid, ahora);
    const historyId = crypto.randomUUID();
    tx.set(currentRef, aceptacion);
    tx.create(solRef.collection('historial_aceptaciones_acuerdo').doc(historyId), { id: historyId, ...aceptacion });
    return { parte, huellaAcuerdo: aceptacion.huellaAcuerdo };
  });
}
