import type { Notificacion, PushNotificationPayload } from '../types';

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


export async function mostrarNotificacionSistema(payload: PushNotificationPayload): Promise<void> {
  if (typeof window === 'undefined' || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(payload.titulo, { body: payload.mensaje, icon: '/favicon.ico', tag: payload.notificacionId || payload.referenciaId });
  } catch (error) { console.warn('[Notificaciones] No se pudo mostrar el aviso local:', error); }
}
