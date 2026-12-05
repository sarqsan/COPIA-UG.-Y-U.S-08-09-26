import crypto from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';

/** Un único documento coordina instancias distintas del servidor. Una caída no
 * libera automáticamente el bloqueo: el estado puede haber quedado parcial. */
export const RESTAURACION_LOCK_COLLECTION = 'operaciones_criticas';
export const RESTAURACION_LOCK_ID = 'restauracion';
export class RestauracionEnCursoError extends Error {
  readonly code = 'RESTAURACION_EN_CURSO';
  constructor() { super('Hay una restauración en curso o pendiente de recuperación.'); }
}

/** La lectura debe formar parte de la misma transacción que la escritura. */
export async function exigirSinRestauracion(db: Firestore, tx: Transaction): Promise<void> {
  const snap = await tx.get(db.collection(RESTAURACION_LOCK_COLLECTION).doc(RESTAURACION_LOCK_ID));
  if (snap.exists) throw new RestauracionEnCursoError();
}

export async function conAislamientoRestauracion<T>(db: Firestore, backupId: string,
  actor: { uid: string; nombre: string }, restaurar: () => Promise<T>): Promise<T> {
  const ref = db.collection(RESTAURACION_LOCK_COLLECTION).doc(RESTAURACION_LOCK_ID);
  const token = crypto.randomBytes(24).toString('hex');
  const esRecuperacion = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const existente = snap.data();
    // Una restauración parcial solo admite el respaldo de emergencia indicado
    // por la operación fallida. La intervención explícita no es un TTL.
    const recuperacion = snap.exists && existente?.estado === 'RECUPERACION' && existente?.backupEmergenciaId === backupId;
    if (snap.exists && !recuperacion) throw new RestauracionEnCursoError();
    tx.set(ref, { estado: 'EJECUTANDO', token, backupId, actorUid: actor.uid, inicio: new Date().toISOString() });
    return recuperacion;
  });
  const actualizarSiPropio = async (estado?: { estado: string; backupEmergenciaId?: string }) => {
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data()?.token !== token) throw new Error('El control de restauración ha cambiado inesperadamente.');
      if (estado) tx.update(ref, estado); else tx.delete(ref);
    });
  };
  try {
    const resultado = await restaurar();
    await actualizarSiPropio();
    return resultado;
  } catch (err: any) {
    // El fallo del respaldo de emergencia ocurre antes de modificar datos.
    // Otros errores desconocidos mantienen el bloqueo: no se puede demostrar
    // que no haya habido escrituras. El fallo parcial conserva el respaldo
    // verificable como única vía de recuperación automática.
    try {
      if (err?.code === 'EMERGENCY_BACKUP_FAILED') {
        // En recuperación los datos ya eran parciales antes de esta llamada.
        if (esRecuperacion) await actualizarSiPropio({ estado: 'RECUPERACION', backupEmergenciaId: backupId });
        else await actualizarSiPropio();
      } else if (err?.code === 'RESTORE_PARTIAL_FAILURE' && typeof err.backupEmergenciaId === 'string')
        // En una recuperación fallida el nuevo resguardo refleja datos ya
        // parciales; se conserva la referencia al último respaldo íntegro.
        await actualizarSiPropio({ estado: 'RECUPERACION', backupEmergenciaId: esRecuperacion ? backupId : err.backupEmergenciaId });
      else await actualizarSiPropio({ estado: 'ESTADO_INCIERTO' });
    } catch { /* Conserva el documento si no pudo confirmarse el cambio de estado. */ }
    if (esRecuperacion && err && typeof err === 'object') {
      err.restauracionYaParcial = true;
      err.respaldoRecuperacionId = backupId;
      if (err.code === 'RESTORE_PARTIAL_FAILURE') {
        err.backupEmergenciaId = backupId;
        err.procedimientoRecuperacion = `Reintenta la recuperación desde el respaldo íntegro previo ${backupId}.`;
      }
    }
    throw err;
  }
}
