import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Contexto autenticado aislado por petición HTTP para arquitectura Zero-IAM.
 * Cada operación de Firestore REST utiliza EXCLUSIVAMENTE el Firebase ID Token
 * verificado de la petición en curso, sometido estrictamente a `firestore.rules`.
 */
export interface ZeroIamRequestAuthContext {
  firebaseIdToken: string;
  firebaseUid: string;
  cuentaUid?: string;
  rol?: 'ADMIN' | 'USUARIO';
  personaId?: string | null;
  tipoServicio?: 'GUARDIA' | 'US';
}

const zeroIamContextStorage = new AsyncLocalStorage<ZeroIamRequestAuthContext>();

export function runWithZeroIamAuthContext<T>(
  ctx: ZeroIamRequestAuthContext,
  fn: () => T
): T {
  return zeroIamContextStorage.run(ctx, fn);
}

export function getZeroIamAuthContext(): ZeroIamRequestAuthContext | undefined {
  return zeroIamContextStorage.getStore();
}

export function updateZeroIamAuthContext(
  patch: Partial<ZeroIamRequestAuthContext>
): void {
  const current = zeroIamContextStorage.getStore();
  if (!current) return;
  Object.assign(current, patch);
}

