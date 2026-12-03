/**
 * Diagnóstico de acceso a datos operativos (cliente).
 *
 * Reglas:
 * - Clasifica fallos de lectura en: 'permission-denied' (reglas/ permisos deniegan),
 *   'misconfigured' (proyecto/configuración/base inexistente o inválida) o 'unavailable'
 *   (conexión caída / servicio no disponible).
 * - NUNCA incluye datos personales ni contenido de documentos: solo la fuente técnica y
 *   un mensaje de sistema.
 * - Permite al panel de administración mostrar un mensaje diferenciado en lugar de una
 *   "aplicación vacía silenciosa" o de sustituir silenciosamente los datos reales por datos
 *   ficticios.
 */
import { useSyncExternalStore } from 'react';

export type DataAccessIssueKind = 'permission-denied' | 'misconfigured' | 'unavailable';

export interface DataAccessIssue {
  /** Fuente técnica afectada: 'personas' | 'cuentas' | 'cuadrantes' | 'solicitudes_cambio' | 'patrullas' */
  source: string;
  kind: DataAccessIssueKind;
  /** Mensaje seguro, sin datos personales ni valores de documentos. */
  message: string;
  at: number;
}

const SAFE_MESSAGES: Record<DataAccessIssueKind, string> = {
  'permission-denied':
    'El acceso ha sido rechazado por las reglas de acceso de la base de datos (permisos insuficientes para esta cuenta).',
  misconfigured:
    'Error de configuración de la base de datos (proyecto o base inexistente o no autorizada para esta consulta).',
  unavailable:
    'No se han podido consultar los documentos (la base de datos no responde o la conexión ha fallado).',
};

const issues = new Map<string, DataAccessIssue>();
let cachedIssues: DataAccessIssue[] = [];
const listeners = new Set<() => void>();

const rebuildCacheAndNotify = () => {
  cachedIssues = Array.from(issues.values()).sort((a, b) => a.source.localeCompare(b.source));
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // No propagar fallos de suscriptores
    }
  });
};

const classify = (error: unknown): DataAccessIssueKind => {
  const code = String((error as { code?: unknown })?.code ?? '').toLowerCase();
  const message = String((error as { message?: unknown })?.message ?? '').toLowerCase();
  const haystack = `${code} ${message}`;
  if (
    haystack.includes('permission-denied') ||
    haystack.includes('permission_denied') ||
    haystack.includes('permission denied') ||
    haystack.includes('firestore_permission_denied') ||
    haystack.includes('caller does not have permission') ||
    haystack.includes('insufficient permissions') ||
    haystack.includes('missing or insufficient permissions') ||
    haystack.includes('unauthenticated')
  ) {
    return 'permission-denied';
  }
  if (
    haystack.includes('not-found') ||
    haystack.includes('not found') ||
    haystack.includes('invalid-argument') ||
    haystack.includes('failed-precondition') ||
    haystack.includes('unimplemented') ||
    haystack.includes('project') // p. ej. proyecto/BD inexistente o sin API habilitada
  ) {
    return 'misconfigured';
  }
  return 'unavailable';
};

/** Registra un fallo de lectura de una fuente operativa (sin datos personales). */
export const reportDataAccessIssue = (source: string, error: unknown): void => {
  const kind = classify(error);
  issues.set(source, { source, kind, message: SAFE_MESSAGES[kind], at: Date.now() });
  rebuildCacheAndNotify();
};

/** Limpia el diagnóstico de una fuente cuando la consulta se ejecuta con éxito. */
export const clearDataAccessIssue = (source: string): void => {
  if (issues.delete(source)) {
    rebuildCacheAndNotify();
  }
};

export const getDataAccessIssues = (): DataAccessIssue[] => cachedIssues;

export const subscribeDataAccessDiagnostics = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Hook React: lista estable de diagnósticos vigentes (se actualiza solo ante cambios reales). */
export const useDataAccessDiagnostics = (): DataAccessIssue[] =>
  useSyncExternalStore(subscribeDataAccessDiagnostics, getDataAccessIssues, getDataAccessIssues);
