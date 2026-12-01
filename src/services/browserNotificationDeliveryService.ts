import { Notificacion, PushNotificationPayload, TipoServicio } from '../types';
import { formatearPayloadPushSeguro, mostrarNotificacionSistema } from './pushNotificationService';

export interface ActiveNotificationSession {
  uid: string;
  personaId?: string | null;
  rol: 'ADMIN' | 'USUARIO';
  tipoServicio?: TipoServicio;
  isImpersonating?: boolean;
}

export type BrowserDeliverySkipReason =
  | 'NO_ACTIVE_SESSION'
  | 'IMPERSONATION_ACTIVE'
  | 'CHAT_DEPRECATED'
  | 'ALREADY_READ'
  | 'ALREADY_SEEN'
  | 'HISTORICAL_NOTIFICATION'
  | 'NOT_RECIPIENT'
  | 'PERMISSION_NOT_GRANTED';

export interface BrowserDeliveryAttempt {
  notificationId: string;
  delivered: boolean;
  reason?: BrowserDeliverySkipReason;
  payload?: PushNotificationPayload;
}

export interface BrowserNotificationDispatcherOptions {
  /** Función que proyecta la notificación en el navegador (inyectable en pruebas). */
  showNotificationFn?: (payload: PushNotificationPayload) => Promise<void> | void;
  /** Comprueba si el navegador tiene el permiso de notificaciones activo (inyectable en pruebas). */
  isPermissionGrantedFn?: () => boolean;
  /** Reloj actual en ms (inyectable en pruebas deterministas). */
  nowFn?: () => number;
  /**
   * Margen máximo de desfase horario respecto al inicio de sesión para aceptar
   * notificaciones recién creadas sin re-disparar históricos antiguos al cargar
   * múltiples listeners de Firestore.
   */
  maxHistoryWindowMs?: number;
  /** Clave de almacenamiento de sesión opcional para deduplicación entre recargas suaves. */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

const SEEN_STORAGE_PREFIX = 'ug_us_browser_notif_seen_v1_';
const MAX_STORED_SEEN_IDS = 200;

const esNotificacionChatRetirada = (notificacion: Partial<Notificacion>): boolean => {
  const tipoNorm = String((notificacion as any)?.tipo || '').trim().toUpperCase();
  const tabNorm = String(notificacion?.linkTab || '').trim().toLowerCase();
  return (
    tabNorm === 'chat' ||
    tipoNorm === 'MENSAJE_CHAT' ||
    tipoNorm === 'MENSAJE_ADMINISTRATIVO'
  );
};

const defaultIsPermissionGranted = (): boolean => {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return false;
  }
  return Notification.permission === 'granted';
};

const defaultStorage = (): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null => {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // sessionStorage no disponible
  }
  return null;
};

/**
 * Comprueba de forma estricta y determinista si una notificación pertenece
 * exclusivamente a la sesión autenticada actual en este navegador.
 *
 * REGLAS DE AISLAMIENTO DE DESTINATARIO:
 * 1. Sin sesión activa o en modo impersonación ("Ver como usuario"): SIEMPRE false.
 * 2. Notificaciones ya leídas o de chat interno retirado: SIEMPRE false.
 * 3. Notificaciones con destinatario individual (destinatarioPersonaId o destinatarioUid,
 *    como TODAS las asignaciones y sustituciones de patrullas):
 *    - Devuelve true ÚNICAMENTE si la sesión actual coincide con ese destinatario.
 *    - Un administrador que asigna patrullas a usuarios A, B o C recibe FALSE porque
 *      su uid/personaId no coincide con A, B ni C.
 *    - Un administrador solo recibe TRUE si él mismo es el destinatario legítimo.
 * 4. Notificaciones dirigidas a administración (esParaAdmin === true sin destinatario individual):
 *    - Devuelve true únicamente si session.rol === 'ADMIN'.
 * 5. Notificaciones globales (esParaTodos === true sin destinatario individual):
 *    - Devuelve true si es ADMIN o coincide su unidad (tipoServicio).
 * 6. En cualquier otro caso: fail-closed (false).
 */
export function esNotificacionParaSesionActual(
  notificacion: Notificacion | null | undefined,
  session: ActiveNotificationSession | null | undefined
): boolean {
  if (!notificacion || !notificacion.id) return false;
  if (!session || !session.uid || session.isImpersonating === true) return false;
  if (notificacion.leida === true) return false;
  if (esNotificacionChatRetirada(notificacion)) return false;

  const targetUid =
    typeof notificacion.destinatarioUid === 'string' && notificacion.destinatarioUid.trim()
      ? notificacion.destinatarioUid.trim()
      : null;
  const targetPersonaId =
    typeof notificacion.destinatarioPersonaId === 'string' &&
    notificacion.destinatarioPersonaId.trim()
      ? notificacion.destinatarioPersonaId.trim()
      : null;

  const sessionUid = session.uid.trim();
  const sessionPersonaId =
    typeof session.personaId === 'string' && session.personaId.trim()
      ? session.personaId.trim()
      : null;

  // Caso 1: Notificación dirigida a un destinatario individual (patrullas, avisos personales, etc.)
  if (targetUid || targetPersonaId) {
    if (targetUid && targetUid === sessionUid) {
      return true;
    }
    if (targetPersonaId && sessionPersonaId && targetPersonaId === sessionPersonaId) {
      return true;
    }
    // Jamás se entrega a otro usuario ni al administrador creador si no es el destinatario
    return false;
  }

  // Caso 2: Notificación exclusiva para administradores
  if (notificacion.esParaAdmin === true) {
    return session.rol === 'ADMIN';
  }

  // Caso 3: Notificación masiva / unidad
  if (notificacion.esParaTodos === true) {
    if (session.rol === 'ADMIN') return true;
    if (!notificacion.tipoServicio || !session.tipoServicio) return true;
    return notificacion.tipoServicio === session.tipoServicio;
  }

  return false;
}

/**
 * Coordinador en cliente del lado destinatario para notificaciones del navegador (Chrome/Web).
 * Garantiza:
 * - Solo el navegador del destinatario real dispara la notificación del sistema.
 * - Cero notificaciones cruzadas hacia el administrador creador o hacia otros usuarios.
 * - Cero duplicados mediante deduplicación por `notificacion.id` + `tag`.
 * - Degradación limpia cuando el usuario tiene las notificaciones desactivadas o bloqueadas.
 * - Cero spam de notificaciones históricas anteriores al inicio de sesión.
 */
export class BrowserNotificationDispatcher {
  private readonly session: ActiveNotificationSession;
  private readonly showNotificationFn: (payload: PushNotificationPayload) => Promise<void> | void;
  private readonly isPermissionGrantedFn: () => boolean;
  private readonly nowFn: () => number;
  private readonly maxHistoryWindowMs: number;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  private readonly storageKey: string;
  private readonly sessionStartedAtMs: number;
  private readonly seenIds: Set<string>;
  private hasReceivedBaseline = false;

  constructor(
    session: ActiveNotificationSession,
    options: BrowserNotificationDispatcherOptions = {}
  ) {
    this.session = { ...session };
    this.showNotificationFn = options.showNotificationFn || mostrarNotificacionSistema;
    this.isPermissionGrantedFn = options.isPermissionGrantedFn || defaultIsPermissionGranted;
    this.nowFn = options.nowFn || (() => Date.now());
    this.maxHistoryWindowMs = options.maxHistoryWindowMs ?? 15_000;
    this.storage = options.storage !== undefined ? options.storage : defaultStorage();
    this.storageKey = `${SEEN_STORAGE_PREFIX}${session.uid}`;
    this.sessionStartedAtMs = this.nowFn();
    this.seenIds = new Set<string>(this.loadPersistedSeenIds());
  }

  private loadPersistedSeenIds(): string[] {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
    } catch {
      return [];
    }
  }

  private persistSeenIds(): void {
    if (!this.storage) return;
    try {
      const tail = Array.from(this.seenIds).slice(-MAX_STORED_SEEN_IDS);
      this.storage.setItem(this.storageKey, JSON.stringify(tail));
    } catch {
      // Ignorar cuota de almacenamiento sin afectar la app
    }
  }

  private isHistorical(notificacion: Notificacion): boolean {
    if (!notificacion.fechaCreacion) return false;
    const createdMs = Date.parse(notificacion.fechaCreacion);
    if (!Number.isFinite(createdMs)) return false;
    return createdMs < this.sessionStartedAtMs - this.maxHistoryWindowMs;
  }

  /**
   * Procesa un lote de notificaciones recibido en tiempo real para la sesión actual.
   * La primera invocación registra la línea base existente para evitar alertas antiguas;
   * las siguientes proyectan exclusivamente notificaciones nuevas cuyo destinatario sea esta sesión.
   */
  public async processIncomingNotifications(
    notificaciones: Notificacion[]
  ): Promise<BrowserDeliveryAttempt[]> {
    const list = Array.isArray(notificaciones) ? notificaciones : [];

    // 1. Primera sincronización tras iniciar sesión: sembrar IDs existentes sin disparar popups
    if (!this.hasReceivedBaseline) {
      this.hasReceivedBaseline = true;
      for (const n of list) {
        if (n?.id) {
          this.seenIds.add(n.id);
        }
      }
      this.persistSeenIds();
      return [];
    }

    const results: BrowserDeliveryAttempt[] = [];
    let seenMutated = false;

    for (const notif of list) {
      if (!notif || !notif.id) continue;

      if (this.seenIds.has(notif.id)) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'ALREADY_SEEN',
        });
        continue;
      }

      // Registrar antes del despacho para blindar frente a ráfagas simultáneas (0 duplicados)
      this.seenIds.add(notif.id);
      seenMutated = true;

      if (!this.session.uid) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'NO_ACTIVE_SESSION',
        });
        continue;
      }

      if (this.session.isImpersonating === true) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'IMPERSONATION_ACTIVE',
        });
        continue;
      }

      if (esNotificacionChatRetirada(notif)) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'CHAT_DEPRECATED',
        });
        continue;
      }

      if (notif.leida === true) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'ALREADY_READ',
        });
        continue;
      }

      if (this.isHistorical(notif)) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'HISTORICAL_NOTIFICATION',
        });
        continue;
      }

      if (!esNotificacionParaSesionActual(notif, this.session)) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'NOT_RECIPIENT',
        });
        continue;
      }

      if (!this.isPermissionGrantedFn()) {
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'PERMISSION_NOT_GRANTED',
        });
        continue;
      }

      const payload = formatearPayloadPushSeguro(notif);
      try {
        await this.showNotificationFn(payload);
        results.push({
          notificationId: notif.id,
          delivered: true,
          payload,
        });
      } catch (err) {
        console.warn('[BrowserNotificationDispatcher] Error controlado proyectando aviso:', err);
        results.push({
          notificationId: notif.id,
          delivered: false,
          reason: 'PERMISSION_NOT_GRANTED',
        });
      }
    }

    if (seenMutated) {
      this.persistSeenIds();
    }

    return results;
  }

  /**
   * Limpia el estado interno al cerrar sesión o cambiar de usuario.
   */
  public reset(clearStorage = false): void {
    this.seenIds.clear();
    this.hasReceivedBaseline = false;
    if (clearStorage && this.storage) {
      try {
        this.storage.removeItem(this.storageKey);
      } catch {
        // Ignorar
      }
    }
  }
}
