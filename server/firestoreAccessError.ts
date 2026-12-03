import { FirestoreRestError } from './firestoreRestClient.js';
import {
  FIRESTORE_QUOTA_EXHAUSTED_CODE,
  FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
  isFirestoreQuotaExhaustedError,
} from './firestoreQuota.js';

/**
 * Clasificación segura de fallos de lectura de Firestore para el contrato HTTP.
 *
 * Un PERMISSION_DENIED de reglas NO es un error interno ni una caída de red:
 * debe llegar al cliente con un código estable para que no se confunda con
 * datos vacíos ni con una caché desactualizada. No expone consultas, rutas de
 * documentos, tokens ni mensajes internos de Google.
 */

export const FIRESTORE_PERMISSION_DENIED_CODE = 'FIRESTORE_PERMISSION_DENIED';
export const FIRESTORE_PERMISSION_DENIED_PUBLIC_MESSAGE =
  'El acceso a los datos ha sido rechazado por las reglas de acceso. Los datos no se han perdido: avisa al administrador del sistema.';

export const FIRESTORE_UNAVAILABLE_CODE = 'FIRESTORE_UNAVAILABLE';
export const FIRESTORE_UNAVAILABLE_PUBLIC_MESSAGE =
  'No se han podido consultar los datos en este momento. Reintenta más tarde.';

export interface SafeFirestoreErrorPayload {
  httpStatus: number;
  code: string;
  error: string;
}

export function isFirestorePermissionDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    status?: unknown;
    firestoreCode?: unknown;
    message?: unknown;
  };

  if (error instanceof FirestoreRestError) {
    if (err.status === 403) return true;
    if (String(err.firestoreCode || '').toUpperCase() === 'PERMISSION_DENIED') return true;
  }

  const code = String(err.code ?? '').trim().toUpperCase();
  const status = Number(err.status);
  const firestoreCode = String(err.firestoreCode ?? '').trim().toUpperCase();
  const message = String(err.message ?? '').toUpperCase();

  if (status === 403 || firestoreCode === 'PERMISSION_DENIED') return true;
  if (code === '7' || code === 'PERMISSION-DENIED' || code === 'PERMISSION_DENIED') return true;
  return (
    message.includes('PERMISSION_DENIED') ||
    message.includes('PERMISSION-DENIED') ||
    message.includes('PERMISSION DENIED') ||
    message.includes('MISSING OR INSUFFICIENT PERMISSIONS') ||
    message.includes('INSUFFICIENT PERMISSIONS') ||
    message.includes('CALLER DOES NOT HAVE PERMISSION')
  );
}

/**
 * Convierte un error de lectura en una respuesta HTTP segura y estable.
 * - 403: reglas de Firestore deniegan la operación.
 * - 503: cuota agotada o servicio no disponible.
 * - 500: cualquier otro fallo no clasificable.
 */
export function mapFirestoreReadError(
  error: unknown,
  fallbackMessage = 'No se pudieron consultar los datos.'
): SafeFirestoreErrorPayload {
  if (isFirestorePermissionDeniedError(error)) {
    return {
      httpStatus: 403,
      code: FIRESTORE_PERMISSION_DENIED_CODE,
      error: FIRESTORE_PERMISSION_DENIED_PUBLIC_MESSAGE,
    };
  }
  if (isFirestoreQuotaExhaustedError(error)) {
    return {
      httpStatus: 503,
      code: FIRESTORE_QUOTA_EXHAUSTED_CODE,
      error: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
    };
  }
  return {
    httpStatus: 500,
    code: FIRESTORE_UNAVAILABLE_CODE,
    error: fallbackMessage,
  };
}