import {
  collection,
  doc,
  setDoc,
  getDocs,
  query,
  orderBy,
  limit,
  where,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, db } from '../firebase/config';
import { AuditLog, TipoAccionAudit } from '../types';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { recordFirestoreRead } from './firestoreReadUsage';

const AUDIT_COLLECTION = 'auditLogs';

let memoryAuditLogsCache: AuditLog[] = [];

/**
 * Resuelve el UID real autenticado en Firebase Auth (NC-16).
 * Evita usar el literal ficticio 'sistema' desde cliente, que es rechazado por firestore.rules
 * (`request.resource.data.adminUid == request.auth.uid`). Los eventos de sistema se registran en servidor.
 */
function resolveAuthenticatedUid(providedUid?: string): string | null {
  const realAuthUid = auth?.currentUser?.uid?.trim() || null;
  if (realAuthUid) return realAuthUid;
  const cleanProvided = (providedUid || '').trim();
  if (cleanProvided && cleanProvided !== 'sistema' && cleanProvided !== 'sistema-init') {
    return cleanProvided;
  }
  return null;
}

export const registrarAuditLog = async (params: {
  adminUid: string;
  adminNombre: string;
  accion: TipoAccionAudit;
  cuadranteId?: string;
  fechaAfectada?: string;
  personaId?: string;
  personaNombre?: string;
  personaIdOriginal?: string;
  personaIdReal?: string;
  motivo?: string;
  detalles: string;
  cambios?: { campo: string; anterior: any; nuevo: any }[];
}): Promise<string> => {
  assertNotImpersonating('registrarAuditLog');

  const logId = `log-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const effectiveUid = resolveAuthenticatedUid(params.adminUid);
  const logData: AuditLog = {
    id: logId,
    timestamp: new Date().toISOString(),
    adminUid: effectiveUid || params.adminUid || 'sin-sesion-autenticada',
    adminNombre: params.adminNombre || 'Administrador',
    accion: params.accion,
    cuadranteId: params.cuadranteId,
    fechaAfectada: params.fechaAfectada,
    personaId: params.personaId,
    personaNombre: params.personaNombre,
    personaIdOriginal: params.personaIdOriginal,
    personaIdReal: params.personaIdReal,
    motivo: params.motivo,
    detalles: params.detalles,
    cambios: params.cambios,
  };

  memoryAuditLogsCache.unshift(logData);

  // NC-16: Solo escribir en Firestore desde cliente si existe sesión real autenticada (o entorno con UID válido)
  // evitando pérdidas silenciosas por rechazo de regla adminUid == request.auth.uid
  const hasRealFirebaseAuth = Boolean(auth?.currentUser?.uid);
  if (!hasRealFirebaseAuth) {
    return logId;
  }

  try {
    const logRef = doc(db, AUDIT_COLLECTION, logId);
    await setDoc(logRef, {
      ...sanitizeForFirestore(logData),
      adminUid: auth.currentUser!.uid,
      serverTimestamp: serverTimestamp(),
    });
  } catch (error) {
    console.warn('Error guardando audit log en Firestore:', error);
  }

  return logId;
};

export const registrarAccionAudit = async (
  accion: TipoAccionAudit,
  adminInfo: { uid: string; nombre: string },
  target?: { tipo?: string; id?: string; nombre?: string },
  detalles?: string
): Promise<string> => {
  return registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion,
    personaId: target?.id,
    personaNombre: target?.nombre,
    detalles: detalles || `Acción ${accion} ejecutada por ${adminInfo.nombre}`,
  });
};

export const getAuditLogs = async (options?: {
  maxResults?: number;
  personaId?: string;
  adminUid?: string;
  accion?: TipoAccionAudit;
}): Promise<AuditLog[]> => {
  const max = Math.min(options?.maxResults || 500, 2000);

  try {
    let q = query(collection(db, AUDIT_COLLECTION), orderBy('timestamp', 'desc'), limit(max));

    if (options?.personaId) {
      q = query(
        collection(db, AUDIT_COLLECTION),
        where('personaId', '==', options.personaId),
        orderBy('timestamp', 'desc'),
        limit(max)
      );
    } else if (options?.adminUid) {
      q = query(
        collection(db, AUDIT_COLLECTION),
        where('adminUid', '==', options.adminUid),
        orderBy('timestamp', 'desc'),
        limit(max)
      );
    }

    const snapshot = await getDocs(q);
    recordFirestoreRead('auditoria', 'getDocs', snapshot.size);
    if (!snapshot.empty) {
      const logs: AuditLog[] = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data() as AuditLog;
        logs.push({
          ...d,
          id: d.id || docSnap.id,
        });
      });
      memoryAuditLogsCache = logs;

      if (options?.accion) {
        return logs.filter((l) => l.accion === options.accion);
      }
      return logs;
    }
  } catch (error: any) {
    console.warn('Lectura de logs Firestore diferida:', error.message || error);
  }

  let logs = [...memoryAuditLogsCache];
  if (options?.personaId) {
    logs = logs.filter((l) => l.personaId === options.personaId);
  }
  if (options?.adminUid) {
    logs = logs.filter((l) => l.adminUid === options.adminUid);
  }
  if (options?.accion) {
    logs = logs.filter((l) => l.accion === options.accion);
  }
  return logs.slice(0, max);
};
