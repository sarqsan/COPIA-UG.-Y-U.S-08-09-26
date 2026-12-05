import { exigirSinRestauracion } from './aislamientoRestauracion.js';
import type { Firestore } from 'firebase-admin/firestore';
import crypto from 'node:crypto';
import { fechaValida } from './planAprobacionCambio.js';
import { planCoberturaAusencia, type ServicioCoberturaPendiente } from './planCoberturaAusencia.js';
import { getOffsetDate } from '../src/utils/viabilidadCambio.js';
import { sanitizeForFirestore } from '../src/utils/firestoreSanitizer.js';

const LIMITE = 2000;
const idValido = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('/');

/**
 * Prototipo interno: registra una ausencia ya validada por su llamador y un
 * aviso de revisión en el mismo commit. No es un endpoint y no sustituye las
 * validaciones de identidad, cupos, plazos, ni el resto de escritores activos.
 * No asigna coberturas ni altera la permuta; los datos ambiguos producen una
 * revisión manual, no un rechazo de la ausencia.
 */
export async function altaAusenciaUSConCobertura(db: Firestore, ausencia: Record<string, any>,
  opcionesPrueba?: { despuesDeLeer?: () => Promise<void> }): Promise<{ revisionNecesaria: boolean; afectados: ServicioCoberturaPendiente[] }> {
  if (!idValido(ausencia.id) || !idValido(ausencia.personaId) || !fechaValida(ausencia.fechaInicio) ||
      !fechaValida(ausencia.fechaFin) || ausencia.fechaInicio > ausencia.fechaFin ||
      !['PENDIENTE_ADMIN', 'APROBADA'].includes(ausencia.estado)) throw new Error('Ausencia U.S. no válida.');
  const dias = (Date.parse(`${ausencia.fechaFin}T00:00:00Z`) - Date.parse(`${ausencia.fechaInicio}T00:00:00Z`)) / 86400000 + 1;
  if (!Number.isInteger(dias) || dias > 366) throw new Error('Periodo de ausencia fuera del límite seguro.');
  const inicio = getOffsetDate(ausencia.fechaInicio, -1);
  return db.runTransaction(async tx => {
    await exigirSinRestauracion(db, tx);
    const masters = await tx.get(db.collection('cuadrantes').limit(LIMITE + 1));
    let incompleto = masters.size > LIMITE;
    const seleccionados = masters.docs.filter(doc => {
      const c = doc.data();
      const us = c.tipoServicio === 'US' || c.grupo === 'US_SEGURIDAD' || Boolean(c.configuracionUS);
      if (!us || c.estado !== 'CONFIRMADO') return false;
      if (!fechaValida(c.fechaInicio) || !fechaValida(c.fechaFin) || c.fechaInicio > c.fechaFin) {
        incompleto = true; return false;
      }
      return c.fechaInicio <= ausencia.fechaFin && c.fechaFin >= inicio;
    });
    const snapshots = await Promise.all(seleccionados.map(doc => tx.get(doc.ref.collection('servicios').limit(LIMITE + 1))));
    if (snapshots.some(s => s.size > LIMITE)) incompleto = true;
    const servicios: any[] = snapshots.flatMap((snap, i) => snap.docs.map(doc => {
      const data = doc.data();
      const c = seleccionados[i].data();
      if ((data.id && data.id !== doc.id) || (data.cuadranteId && data.cuadranteId !== seleccionados[i].id) ||
          !fechaValida(data.fecha) || data.fecha < c.fechaInicio || data.fecha > c.fechaFin) incompleto = true;
      return { ...data, id: doc.id, cuadranteId: seleccionados[i].id };
    }));
    let afectados: ServicioCoberturaPendiente[] = [];
    if (!incompleto) {
      try { afectados = planCoberturaAusencia({ unidad: 'US', personaId: ausencia.personaId,
        fechaInicio: ausencia.fechaInicio, fechaFin: ausencia.fechaFin, servicios }); }
      catch { incompleto = true; }
    }
    // Si no existe cuadrante para cada día, no se puede afirmar que la lista
    // de afectaciones sea completa. Se conserva la ausencia y se pide revisión.
    for (let offset = 0; offset < dias; offset++) {
      const dia = getOffsetDate(ausencia.fechaInicio, offset);
      if (seleccionados.filter(c => c.data().fechaInicio <= dia && c.data().fechaFin >= dia).length !== 1 ||
          servicios.filter(s => s.fecha === dia).length !== 1) incompleto = true;
    }
    if (seleccionados.filter(c => c.data().fechaInicio <= inicio && c.data().fechaFin >= inicio).length !== 1 ||
        servicios.filter(s => s.fecha === inicio).length !== 1) incompleto = true;
    if (opcionesPrueba?.despuesDeLeer) await opcionesPrueba.despuesDeLeer();
    const revisionNecesaria = incompleto || afectados.length > 0;
    const now = new Date().toISOString();
    const id = crypto.createHash('sha256').update(ausencia.id).digest('hex').slice(0, 32);
    // Todas las escrituras siguen a las lecturas. Un conflicto en el aviso
    // aborta también la creación de la ausencia.
    tx.create(db.collection('ausencias_us').doc(ausencia.id), sanitizeForFirestore({ ...ausencia,
      revisionCoberturaPendiente: revisionNecesaria, coberturaVerificada: !incompleto,
      serviciosCoberturaPendiente: afectados }));
    if (revisionNecesaria) tx.create(db.collection('notificaciones').doc(`notif-ausencia-cobertura-${id}`), {
      id: `notif-ausencia-cobertura-${id}`, tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: 'US',
      titulo: 'Revisión de cobertura por ausencia',
      mensaje: incompleto ? 'Una ausencia requiere revisar el cuadrante y su cobertura.' : 'Una ausencia afecta a servicios asignados; revisa la cobertura.',
      fechaCreacion: now, leida: false, leidoPor: [], esParaTodos: false, esParaAdmin: true,
      linkTab: 'cuadrantes', referenciaId: ausencia.id,
    });
    return { revisionNecesaria, afectados };
  });
}
