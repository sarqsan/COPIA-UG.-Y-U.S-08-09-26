/**
 * Diagnóstico de mantenimiento administrativo (sin datos personales).
 *
 * La sincronización de proyecciones Zero-IAM es crítica: si falla, los
 * usuarios ordinarios pueden seguir viendo proyecciones antiguas o
 * incompletas mientras el ADMIN ve los datos maestros correctos.
 * El error debe ser visible y reintentable, nunca silencioso.
 */
import { useSyncExternalStore } from 'react';

export interface AdminMaintenanceIssue {
  /** Operación técnica afectada, p. ej. 'indices'. */
  operation: string;
  /** Mensaje seguro para el administrador, sin PII ni detalles internos. */
  message: string;
  /** Código estable opcional (p. ej. FIRESTORE_PERMISSION_DENIED). */
  code?: string;
  at: number;
}

const issues = new Map<string, AdminMaintenanceIssue>();
let cachedIssues: AdminMaintenanceIssue[] = [];
const listeners = new Set<() => void>();

const rebuild = () => {
  cachedIssues = Array.from(issues.values()).sort((a, b) => a.operation.localeCompare(b.operation));
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // No propagar fallos de suscriptores.
    }
  });
};

export const reportAdminMaintenanceIssue = (
  operation: string,
  message: string,
  code?: string
): void => {
  issues.set(operation, {
    operation,
    message: message || 'La operación de mantenimiento no se ha completado.',
    code,
    at: Date.now(),
  });
  rebuild();
};

export const clearAdminMaintenanceIssue = (operation: string): void => {
  if (issues.delete(operation)) rebuild();
};

export const getAdminMaintenanceIssues = (): AdminMaintenanceIssue[] => cachedIssues;

export const subscribeAdminMaintenanceDiagnostics = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useAdminMaintenanceDiagnostics = (): AdminMaintenanceIssue[] =>
  useSyncExternalStore(
    subscribeAdminMaintenanceDiagnostics,
    getAdminMaintenanceIssues,
    getAdminMaintenanceIssues
  );

export const ADMIN_INDICES_SYNC_OPERATION = 'indices-zero-iam';