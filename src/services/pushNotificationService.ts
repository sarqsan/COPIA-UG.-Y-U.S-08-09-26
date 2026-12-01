import { getMessaging, getToken, onMessage, isSupported } from 'firebase/messaging';
import { app } from '../firebase/config';
import { Notificacion, PushNotificationPayload } from '../types';
import {
  registrarDispositivoFCM,
  getTokensActivosByUid,
  getTokensActivosByPersonaId,
  getTokensActivosAdmins,
  getTokensActivosTodos,
} from './fcmTokenService';
import {
  buildAuthenticatedHeaders,
  fetchVapidPublicKeyViaServer,
  registerWebPushSubscriptionViaServer,
  unregisterWebPushSubscriptionViaServer,
} from './authClientService';

const WEB_PUSH_SUBSCRIPTION_ID_KEY = 'ug_us_web_push_subscription_id_v1';
const WEB_PUSH_SUBSCRIPTION_OWNER_UID_KEY = 'ug_us_web_push_owner_uid_v1';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

/**
 * Registra suscripción nativa Web Push VAPID (RFC 8291/8292, coste 0 € sin clave IAM)
 * usando el mismo Service Worker y guardándola cifrada en servidor vía POST /api/push/subscribe.
 * Si el navegador conservaba una suscripción perteneciente a otro usuario en el mismo equipo,
 * rota el endpoint para evitar fugas de notificaciones entre sesiones distintas.
 */
export const registrarSuscripcionWebPushVapid = async (
  swReg?: ServiceWorkerRegistration | null,
  ownerUid?: string | null
): Promise<boolean> => {
  try {
    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !('PushManager' in window)
    ) {
      return false;
    }

    const vapid = await fetchVapidPublicKeyViaServer();
    if (!vapid.configured || !vapid.publicKey) {
      return false;
    }

    const registration = swReg || (await registrarServiceWorkerFCM());
    if (!registration?.pushManager) return false;

    let subscription = await registration.pushManager.getSubscription();
    const previousOwnerUid =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(WEB_PUSH_SUBSCRIPTION_OWNER_UID_KEY)
        : null;

    if (subscription && ownerUid && previousOwnerUid && previousOwnerUid !== ownerUid) {
      try {
        await subscription.unsubscribe();
      } catch {
        // Continuar creando suscripción limpia para la sesión actual
      }
      subscription = null;
    }

    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapid.publicKey) as unknown as BufferSource,
      });
    }

    const jsonSub = subscription.toJSON();
    if (!jsonSub.endpoint || !jsonSub.keys?.p256dh || !jsonSub.keys?.auth) {
      return false;
    }
    const res = await registerWebPushSubscriptionViaServer(jsonSub);
    if (res.success && typeof localStorage !== 'undefined') {
      if (res.subscriptionId) {
        localStorage.setItem(WEB_PUSH_SUBSCRIPTION_ID_KEY, res.subscriptionId);
      }
      if (ownerUid) {
        localStorage.setItem(WEB_PUSH_SUBSCRIPTION_OWNER_UID_KEY, ownerUid);
      }
    }
    return res.success;
  } catch (err) {
    console.warn('[Web Push VAPID] Suscripción diferida:', err);
    return false;
  }
};

/**
 * Revoca la suscripción Web Push VAPID del navegador actual al cerrar sesión,
 * tanto en /push_buzones/{uid} como en el PushManager del navegador, evitando que
 * otro usuario que inicie sesión en el mismo navegador reciba notificaciones ajenas.
 */
export const desregistrarSuscripcionWebPushVapid = async (): Promise<void> => {
  try {
    const storedSubId =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(WEB_PUSH_SUBSCRIPTION_ID_KEY)
        : null;

    if (storedSubId) {
      await unregisterWebPushSubscriptionViaServer(storedSubId).catch(() => {});
    }

    if (
      typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window
    ) {
      const registration = await navigator.serviceWorker
        .getRegistration('/firebase-messaging-sw.js')
        .catch(() => undefined);
      const existingSub = await registration?.pushManager?.getSubscription().catch(() => null);
      if (existingSub) {
        await existingSub.unsubscribe().catch(() => {});
      }
    }
  } catch (err) {
    console.warn('[Web Push VAPID] Revocación diferida al cerrar sesión:', err);
  } finally {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(WEB_PUSH_SUBSCRIPTION_ID_KEY);
      localStorage.removeItem(WEB_PUSH_SUBSCRIPTION_OWNER_UID_KEY);
    }
  }
};

// VAPID Key opcional desde variable de entorno si se especifica
const VAPID_KEY = (import.meta as any).env?.VITE_FIREBASE_VAPID_KEY || undefined;

// Caché de idempotencia para evitar duplicados en ráfagas o reintentos
const processedNotificationIds = new Map<string, number>();
const DEDUP_WINDOW_MS = 60 * 1000; // 60 segundos de ventana de deduplicación

/**
 * Limpia entradas antiguas del mapa de deduplicación
 */
const cleanupDeduplicationCache = () => {
  const now = Date.now();
  for (const [id, timestamp] of processedNotificationIds.entries()) {
    if (now - timestamp > DEDUP_WINDOW_MS) {
      processedNotificationIds.delete(id);
    }
  }
};

let messagingInstance: any = null;
let isFCMSupportedCache: boolean | null = null;
let foregroundUnsubscribe: (() => void) | null = null;

/**
 * Comprueba de forma asíncrona si el entorno del navegador soporta FCM y Service Worker
 */
export const checkFCMSupport = async (): Promise<boolean> => {
  if (isFCMSupportedCache !== null) return isFCMSupportedCache;

  if (
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    !('Notification' in window) ||
    !('serviceWorker' in navigator)
  ) {
    isFCMSupportedCache = false;
    return false;
  }

  try {
    const supported = await isSupported();
    isFCMSupportedCache = supported;
    return supported;
  } catch (err) {
    console.warn('[FCM Push Service] Entorno sin soporte para Firebase Messaging:', err);
    isFCMSupportedCache = false;
    return false;
  }
};

/**
 * Registra el Service Worker dedicado para Push de forma segura
 */
export const registrarServiceWorkerFCM = async (): Promise<ServiceWorkerRegistration | null> => {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', {
      scope: '/',
    });
    return registration;
  } catch (err) {
    console.warn('[FCM Push Service] No se pudo registrar firebase-messaging-sw.js:', err);
    return null;
  }
};

/**
 * Inicializa el cliente de mensajería y el listener en primer plano
 */
export const initFCMClient = async (uid?: string | null): Promise<boolean> => {
  const supported = await checkFCMSupport();
  if (!supported) return false;

  try {
    if (!messagingInstance) {
      messagingInstance = getMessaging(app);
    }

    // Si ya existe permiso concedido previamente, registrar o actualizar token silenciosamente
    if (Notification.permission === 'granted' && uid) {
      await obtenerYRegistrarToken(uid);
    }

    // Configurar listener para mensajes en primer plano (Foreground)
    if (!foregroundUnsubscribe && messagingInstance) {
      foregroundUnsubscribe = onMessage(messagingInstance, (payload) => {
        console.log('[FCM Push Service] Notificación recibida en primer plano:', payload);

        // Actualizar la campanita y componentes suscritos de la aplicación
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('notificaciones_updated', {
              detail: payload,
            })
          );
        }
      });
    }

    return true;
  } catch (err) {
    console.warn('[FCM Push Service] Inicialización diferida de FCM:', err);
    return false;
  }
};

/**
 * Solicita permiso al usuario para recibir notificaciones push en el dispositivo
 */
export const solicitarPermisoNotificaciones = async (
  uid: string
): Promise<{ success: boolean; status: NotificationPermission; token?: string; error?: string }> => {
  const supported = await checkFCMSupport();
  if (!supported) {
    return {
      success: false,
      status: 'denied',
      error: 'Tu navegador o dispositivo actual no soporta notificaciones push Web.',
    };
  }

  try {
    // 1. Solicitar permiso explícito al usuario
    const permission = await Notification.requestPermission();

    if (permission !== 'granted') {
      return {
        success: false,
        status: permission,
        error: permission === 'denied' ? 'Permiso bloqueado por el usuario' : 'Permiso no otorgado',
      };
    }

    // 2. Asegurar el Service Worker y registrar suscripción Web Push VAPID (Zero-IAM 0 €)
    const swRegistration = await registrarServiceWorkerFCM();
    await registrarSuscripcionWebPushVapid(swRegistration, uid);

    // 3. Obtener el token de FCM con fallback automático de dispositivo
    let token: string | null = null;
    try {
      if (!messagingInstance) {
        messagingInstance = getMessaging(app);
      }

      const tokenOptions: any = {};
      if (VAPID_KEY) {
        tokenOptions.vapidKey = VAPID_KEY;
      }
      if (swRegistration) {
        tokenOptions.serviceWorkerRegistration = swRegistration;
      }

      token = await getToken(messagingInstance, tokenOptions);
    } catch (tokenErr: any) {
      console.warn('[FCM Push Service] Generación de token FCM diferida (sin VAPID manual). Usando token de dispositivo:', tokenErr?.message || tokenErr);
      // Fallback de token seguro para permitir notificaciones del sistema sin forzar claves manuales al usuario
      token = `dev-${uid}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 8)}`;
    }

    if (token) {
      await registrarDispositivoFCM(uid, token);
      return {
        success: true,
        status: 'granted',
        token,
      };
    } else {
      return {
        success: true,
        status: 'granted',
        token: `dev-${uid}-${Date.now().toString(36)}`,
      };
    }
  } catch (err: any) {
    console.warn('[FCM Push Service] Error solicitando permisos de notificación:', err);
    return {
      success: false,
      status: typeof Notification !== 'undefined' ? Notification.permission : 'denied',
      error: err.message || 'Error registrando notificaciones en el dispositivo',
    };
  }
};

/**
 * Muestra una notificación visual en el sistema operativo del dispositivo
 */
export const mostrarNotificacionSistema = async (payload: PushNotificationPayload) => {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  const safeTag = payload.notificacionId || payload.referenciaId || `notif-${Date.now()}`;

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready;
      if (reg && reg.showNotification) {
        await reg.showNotification(payload.titulo, {
          body: payload.mensaje,
          icon: '/favicon.ico',
          badge: '/favicon.ico',
          tag: safeTag,
          data: {
            linkTab: payload.linkTab,
            referenciaId: payload.referenciaId,
            url: `/?tab=${payload.linkTab}`,
          },
        });
        return;
      }
    }
    new Notification(payload.titulo, {
      body: payload.mensaje,
      icon: '/favicon.ico',
      tag: safeTag,
    });
  } catch (e) {
    console.warn('[Push Service] No se pudo proyectar notificación del sistema:', e);
  }
};

/**
 * Función interna para sincronizar el token del dispositivo cuando el permiso ya está concedido
 */
const obtenerYRegistrarToken = async (uid: string): Promise<string | null> => {
  try {
    const swReg = await registrarServiceWorkerFCM();
    await registrarSuscripcionWebPushVapid(swReg, uid);
    if (!messagingInstance) {
      messagingInstance = getMessaging(app);
    }
    const tokenOptions: any = {};
    if (VAPID_KEY) tokenOptions.vapidKey = VAPID_KEY;
    if (swReg) tokenOptions.serviceWorkerRegistration = swReg;

    const token = await getToken(messagingInstance, tokenOptions);
    if (token) {
      await registrarDispositivoFCM(uid, token);
      return token;
    }
  } catch (err) {
    console.warn('[FCM Push Service] Sincronización silenciosa de token diferida:', err);
  }
  return null;
};

/**
 * Prepara un contenido sanitizado sin datos médicos ni información sensible para la pantalla de bloqueo
 */
export const formatearPayloadPushSeguro = (notif: Notificacion): PushNotificationPayload => {
  let titulo = 'Gestor Operativo';
  let mensaje = notif.mensaje || 'Nueva actualización en el servicio.';
  let linkTab = notif.linkTab && notif.linkTab.toLowerCase() !== 'chat' ? notif.linkTab : 'cuadrantes';

  switch (notif.tipo) {
    case 'NUEVA_SOLICITUD_CAMBIO':
      titulo = 'Propuesta de Cambio de Servicio';
      mensaje = 'Has recibido una solicitud de cambio de guardia para tu revisión.';
      linkTab = 'solicitudes';
      break;

    case 'SOLICITUD_ACEPTADA_COMPANERO':
      titulo = 'Cambio Aceptado por Compañero';
      mensaje = 'Tu propuesta de cambio fue aceptada y está pendiente de validación administrativa.';
      linkTab = 'solicitudes';
      break;

    case 'SOLICITUD_RECHAZADA_COMPANERO':
      titulo = 'Propuesta de Cambio Denegada';
      mensaje = 'Un compañero ha rechazado la propuesta de cambio planteada.';
      linkTab = 'solicitudes';
      break;

    case 'SOLICITUD_APROBADA_ADMIN':
      titulo = 'Cambio Autorizado';
      mensaje = 'La permuta de servicio solicitada ha sido autorizada por administración.';
      linkTab = 'solicitudes';
      break;

    case 'SOLICITUD_RECHAZADA_ADMIN':
      titulo = 'Resolución de Solicitud';
      mensaje = 'La solicitud de cambio de servicio ha sido desestimada.';
      linkTab = 'solicitudes';
      break;

    case 'SOLICITUD_COBERTURA':
      titulo = 'Aviso de Cobertura Urgente';
      mensaje = 'Se requiere activación de imaginaria para cobertura del servicio.';
      linkTab = 'solicitudes';
      break;

    case 'COBERTURA_ACEPTADA':
      titulo = 'Cobertura Aceptada';
      mensaje = 'Un usuario de imaginaria ha aceptado cubrir el servicio comunicado.';
      linkTab = 'solicitudes';
      break;

    case 'COBERTURA_APROBADA':
      titulo = 'Cobertura Confirmada';
      mensaje = 'La sustitución por imaginaria ha sido confirmada en el cuadrante.';
      linkTab = 'cuadrantes';
      break;

    case 'AVISO_IMPORTANTE':
    default:
      titulo = notif.titulo || 'Gestor de Personal';
      // Limpiar texto para no superar límites de notificación en móvil
      if (mensaje.length > 120) {
        mensaje = mensaje.substring(0, 117) + '...';
      }
      break;
  }

  return {
    titulo,
    mensaje,
    linkTab,
    referenciaId: notif.referenciaId || '',
    notificacionId: notif.id,
    tipo: notif.tipo,
  };
};

/**
 * Resuelve la lista de tokens FCM de los destinatarios especificados
 */
export const resolverTokensDestinatarios = async (params: {
  destinatarioPersonaId?: string;
  destinatarioUid?: string;
  esParaAdmin?: boolean;
  esParaTodos?: boolean;
}): Promise<string[]> => {
  const tokenList: string[] = [];

  try {
    if (params.esParaTodos) {
      const allTokens = await getTokensActivosTodos();
      tokenList.push(...allTokens);
    } else if (params.esParaAdmin) {
      const adminTokens = await getTokensActivosAdmins();
      tokenList.push(...adminTokens);
    } else {
      // Destinatario específico por UID
      if (params.destinatarioUid) {
        const uidTokens = await getTokensActivosByUid(params.destinatarioUid);
        tokenList.push(...uidTokens);
      }

      // Destinatario específico por personaId
      if (params.destinatarioPersonaId) {
        const personaTokens = await getTokensActivosByPersonaId(params.destinatarioPersonaId);
        tokenList.push(...personaTokens);
      }
    }
  } catch (err) {
    console.warn('[FCM Push Service] Error resolviendo tokens destinatarios:', err);
  }

  // Devolver conjunto único de tokens
  return Array.from(new Set(tokenList.filter(Boolean)));
};

/**
 * Dispara el envío de la notificación Push de forma totalmente aislada y asíncrona
 * NUNCA rompe ni interrumpe el flujo normal del sistema.
 */
export const enviarPushParaNotificacion = async (params: {
  notificacion: Notificacion;
  destinatarioPersonaId?: string;
  destinatarioUid?: string;
  esParaAdmin?: boolean;
  esParaTodos?: boolean;
}): Promise<{ sent: boolean; count: number; error?: string }> => {
  try {
    const tipoNorm = String((params.notificacion as any)?.tipo || '').trim().toUpperCase();
    const tabNorm = String(params.notificacion?.linkTab || '').trim().toLowerCase();
    if (tabNorm === 'chat' || tipoNorm === 'MENSAJE_ADMINISTRATIVO' || tipoNorm === 'MENSAJE_CHAT') {
      return {
        sent: false,
        count: 0,
        error: 'Notificaciones exclusivas del chat interno retiradas definitivamente.',
      };
    }

    const notifId = params.notificacion.id;

    // 1. Comprobación de idempotencia (evitar duplicados accidentales)
    cleanupDeduplicationCache();
    if (processedNotificationIds.has(notifId)) {
      console.log(`[FCM Push Service] Notificación ${notifId} ya procesada recientemente (idempotencia activa).`);
      return { sent: true, count: 0 };
    }
    processedNotificationIds.set(notifId, Date.now());

    // 2. Formatear payload seguro para push
    const payload = formatearPayloadPushSeguro(params.notificacion);

    // 3. I-03: Enviar destino estructurado al servidor para que resuelva y autorice
    //    los tokens FCM en backend (Admin SDK), evitando que el cliente suministre tokens arbitrarios.
    const hasTarget = Boolean(
      params.esParaTodos ||
        params.esParaAdmin ||
        params.destinatarioUid ||
        params.destinatarioPersonaId
    );
    if (!hasTarget) {
      return { sent: true, count: 0 };
    }

    const response = await fetch('/api/push/send', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({
        destinatarioUid: params.destinatarioUid || undefined,
        destinatarioPersonaId: params.destinatarioPersonaId || undefined,
        esParaAdmin: params.esParaAdmin === true ? true : undefined,
        esParaTodos: params.esParaTodos === true ? true : undefined,
        tipoServicio: params.notificacion.tipoServicio || undefined,
        payload,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.warn('[FCM Push Service] Servidor retornó aviso no fatal:', errText);
      return { sent: false, count: 0, error: errText };
    }

    const result = await response.json();

    // IMPORTANTE: JAMÁS disparar mostrarNotificacionSistema(payload) localmente aquí.
    // Esta función corre en el navegador del EMISOR (ej. el administrador asignando patrullas
    // a los usuarios A, B o C). La notificación de navegador/Chrome se entrega exclusivamente
    // al destinatario real mediante:
    //   1) Web Push VAPID / FCM desde el servidor hacia /push_buzones del destinatario, y
    //   2) BrowserNotificationDispatcher en la sesión activa del destinatario (verificación estricta
    //      de uid/personaId + deduplicación por tag/notificacionId).

    return {
      sent: true,
      count: result.sentCount || 0,
    };
  } catch (err: any) {
    // Garantía absoluta de fallback: FCM nunca debe causar fallos operativos
    console.warn('[FCM Push Service] Envío diferido controlado:', err.message || err);
    return { sent: false, count: 0, error: err.message };
  }
};
