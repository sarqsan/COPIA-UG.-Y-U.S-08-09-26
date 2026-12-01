/**
 * SUSPENSIÓN Y REACTIVACIÓN INDIVIDUAL DEL ACCESO
 * ================================================
 * Estado de ACCESO independiente del estado de la cuenta (`activo`).
 *
 * Garantías de diseño (fail-closed):
 * - La cuenta se CONSERVA siempre: jamás se borra, desactiva ni recrea. Conserva UID,
 *   identificador, rol, unidad, personaId, relaciones, cuadrantes, servicios e históricos.
 * - Una cuenta suspendida NO puede iniciar sesión aunque introduzca credenciales correctas;
 *   la restricción se comprueba en el servidor (middleware y login), no solo en la UI.
 * - Al suspender se invalidan las sesiones anteriores (tokenValidAfter monotónico).
 * - La reactivación no recrea nada: únicamente limpia el estado de acceso.
 * - Cada cambio queda registrado en la auditoría append-only con fecha, administrador
 *   responsable y motivo. Nunca se registran contraseñas ni secretos.
 * - Criterio uniforme y objetivo: el mecanismo es idéntico para cualquier cuenta,
 *   con independencia de su titular. Nunca se usa como represalia por reclamaciones,
 *   denuncias o ejercicio de derechos; el motivo es obligatorio y auditado.
 */

export const SUSPENSION_MOTIVO_MIN = 10;
export const SUSPENSION_MOTIVO_MAX = 500;

export interface SuspensionValidationResult {
  /** true si el motivo es válido; false en caso contrario. */
  ok: boolean;
  /** Motivo normalizado ('' si !ok). */
  motivo: string;
  code?: 'INVALID_MOTIVO';
  error?: string;
}

/** Normaliza y valida el motivo. Obligatorio, controlado y acotado. */
export function validateSuspensionMotivo(
  value: unknown,
  contexto: 'suspender' | 'reactivar' = 'suspender'
): SuspensionValidationResult {
  const motivo = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (motivo.length < SUSPENSION_MOTIVO_MIN) {
    return {
      ok: false,
      motivo: '',
      code: 'INVALID_MOTIVO',
      error: `El motivo es obligatorio y debe describir, con al menos ${SUSPENSION_MOTIVO_MIN} caracteres, la causa objetiva ${contexto === 'suspender' ? 'de la suspensión' : 'de la reactivación'} (p. ej. «Incidente de acceso INC-2026-014: credenciales comprometidas notificadas por el titular»).`,
    };
  }
  if (motivo.length > SUSPENSION_MOTIVO_MAX) {
    return {
      ok: false,
      motivo: '',
      code: 'INVALID_MOTIVO',
      error: `El motivo supera el máximo de ${SUSPENSION_MOTIVO_MAX} caracteres.`,
    };
  }
  return { ok: true, motivo };
}

export function isAccountSuspended(account: unknown): boolean {
  return Boolean(
    account && typeof account === 'object' && (account as Record<string, unknown>).accesoSuspendido === true
  );
}

export const ACCOUNT_SUSPENDED_CODE = 'ACCOUNT_SUSPENDED' as const;
export const ACCOUNT_SUSPENDED_MESSAGE =
  'Tu acceso se encuentra suspendido por decisión administrativa. Contacta con los administradores.';
export const ACCOUNT_ALREADY_SUSPENDED_MESSAGE =
  'La cuenta ya tiene el acceso suspendido. No se ha modificado nada.';
export const ACCOUNT_NOT_SUSPENDED_MESSAGE =
  'La cuenta no tiene el acceso suspendido. No se ha modificado nada.';

/** Campos a escribir al SUSPENDER (operación única y atómica sobre /cuentas). */
export function buildSuspensionFields(params: {
  motivo: string;
  adminUid: string;
  nowIso: string;
  nextTokenValidAfter: number;
}) {
  return {
    accesoSuspendido: true as const,
    accesoSuspensionMotivo: params.motivo,
    accesoSuspensionFecha: params.nowIso,
    accesoSuspensionAdminUid: params.adminUid,
    // Invalidación inmediata de sesiones anteriores (monótono).
    tokenValidAfter: params.nextTokenValidAfter,
  };
}

/** Campos a escribir al REACTIVAR. tokenValidAfter NO se reescribe: las sesiones previas a la suspensión siguen invalidadas. */
export function buildReactivationFields(params: {
  motivo: string;
  adminUid: string;
  nowIso: string;
}) {
  return {
    accesoSuspendido: false as const,
    accesoReactivacionMotivo: params.motivo,
    accesoReactivacionFecha: params.nowIso,
    accesoReactivacionAdminUid: params.adminUid,
  };
}

/** Detalle de auditoría (append-only). Incluye responsable, fecha y motivo; jamás contraseñas ni tokens. */
export function buildSuspensionAuditDetail(params: {
  accion: 'SUSPENDER' | 'REACTIVAR';
  targetUid: string;
  adminUid: string;
  motivo: string;
  nowIso: string;
}): string {
  const motivoSeguro = params.motivo.slice(0, 300);
  return (
    `${params.accion === 'SUSPENDER' ? 'Suspensión' : 'Reactivación'} de acceso individual: ` +
    `cuenta=${params.targetUid}, por=${params.adminUid}, fecha=${params.nowIso}, ` +
    `motivo=${motivoSeguro} · La cuenta conserva activo=true, UID, rol, unidad, personaId y relaciones; ` +
    `${params.accion === 'SUSPENDER' ? 'sesiones anteriores invalidadas (tokenValidAfter).' : 'sin recreación ni recuperación de datos.'}`
  );
}
