import { FirestoreRestError } from './firestoreRestClient.js';

/**
 * Detecta el agotamiento de cuota de Firestore sin confundirlo con credenciales
 * inválidas, permisos denegados o una caída genérica de red.
 *
 * Cubre tanto el cliente REST Zero-IAM (HTTP 429 / RESOURCE_EXHAUSTED) como
 * Firebase Admin SDK (gRPC code 8) y el mensaje devuelto por el backend.
 */
export function isFirestoreQuotaExhaustedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    status?: unknown;
    firestoreCode?: unknown;
    message?: unknown;
  };

  if (error instanceof FirestoreRestError) {
    if (err.status === 429) return true;
    if (String(err.firestoreCode || '').toUpperCase() === 'RESOURCE_EXHAUSTED') return true;
  }

  const code = String(err.code ?? '').trim().toUpperCase();
  const status = Number(err.status);
  const firestoreCode = String(err.firestoreCode ?? '').trim().toUpperCase();
  const message = String(err.message ?? '').toUpperCase();

  if (status === 429 || code === '8' || code === 'RESOURCE_EXHAUSTED') return true;
  if (firestoreCode === 'RESOURCE_EXHAUSTED') return true;

  return (
    message.includes('RESOURCE_EXHAUSTED') ||
    (message.includes('QUOTA') && (message.includes('EXCEEDED') || message.includes('EXHAUSTED')))
  );
}

export const FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE =
  'El servicio de datos ha agotado temporalmente su capacidad gratuita diaria. Inténtalo de nuevo más tarde.';

export const FIRESTORE_QUOTA_EXHAUSTED_CODE = 'FIRESTORE_QUOTA_EXHAUSTED';
