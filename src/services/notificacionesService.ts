import {
  collection,
  doc,
  getDocs,
  setDoc,
  updateDoc,
  query,
  where,
  orderBy,
  arrayUnion,
  writeBatch,
  limit,
  onSnapshot,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { Notificacion, TipoNotificacion, Empleo, TipoServicio } from '../types';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { assertNotImpersonating, isImpersonating } from '../utils/impersonationGuard';
import { recordFirestoreRead } from './firestoreReadUsage';

const NOTIFICACIONES_COLLECTION = 'notificaciones';
const NOTIFICACIONES_STORAGE_KEY = 'notificaciones_cache_v3';
// El histórico completo de notificaciones no es necesario para operar. Se
// limita la descarga inicial y cada listener; la caché local conserva lo ya
// recibido y las notificaciones dirigidas/no leídas siguen llegando por sus
// consultas específicas en el caso de usuarios ordinarios.
const NOTIFICACIONES_MAX_RECIENTES = 300;

const INITIAL_NOTIFICATIONS: Notificacion[] = [
  {
    id: 'notif-bienvenida',
    tipo: 'AVISO_IMPORTANTE',
    titulo: 'Bienvenido al Sistema Operativo',
    mensaje: 'Cuadrantes de 24h (U.G.) y 12h (U.S.), gestión de imaginarias, cambios y coberturas activos.',
    fechaCreacion: '2026-01-01T09:00:00.000Z',
    leida: false,
    leidoPor: [],
    esParaTodos: true,
    tipoServicio: 'GUARDIA',
  },
];

// Caché en memoria para entorno de desarrollo / fallback sin conexión
let memoryNotificacionesCache: Notificacion[] = [...INITIAL_NOTIFICATIONS];

// Lecturas recientes y suscripciones compartidas: la misma sesión puede tener
// AuthContext + Header + Portal escuchando exactamente las mismas consultas.
// Se comparte el listener de Firestore, no la entrega ni el filtrado por usuario.
const NOTIFICACIONES_READ_CACHE_TTL_MS = 8000;
const notificacionesReadCache = new Map<
  string,
  { expiresAt: number; promise: Promise<Notificacion[]> }
>();

const notifyLocalListeners = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('notificaciones_updated'));
  }
};

const loadNotifStorage = () => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(NOTIFICACIONES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryNotificacionesCache = parsed;
      }
    }
  } catch (e) {
    console.warn('Error cargando notificaciones de localStorage:', e);
  }
};

const saveNotifStorage = (notify: boolean = true) => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(NOTIFICACIONES_STORAGE_KEY, JSON.stringify(memoryNotificacionesCache));
  } catch (e) {
    console.warn('Error guardando notificaciones en localStorage:', e);
  }
  if (notify) {
    // Las escrituras locales invalidan la caché de lectura para no servir datos
    // anteriores a la propia acción del usuario.
    notificacionesReadCache.clear();
    notifyLocalListeners();
  }
};

loadNotifStorage();

export class ChatNotificationRemovedError extends Error {
  constructor(message = 'Las notificaciones exclusivas del chat interno han sido retiradas definitivamente.') {
    super(message);
    this.name = 'ChatNotificationRemovedError';
  }
}

export const esNotificacionExclusivaChat = (params: {
  tipo?: string | null;
  linkTab?: string | null;
}): boolean => {
  const tipoNorm = String(params.tipo || '').trim().toUpperCase();
  const tabNorm = String(params.linkTab || '').trim().toLowerCase();
  return (
    tabNorm === 'chat' ||
    tipoNorm === 'MENSAJE_ADMINISTRATIVO' ||
    tipoNorm === 'MENSAJE_CHAT'
  );
};

/**
 * Crea y envía una notificación operativa independiente en el sistema
 */
export type NuevaNotificacion = {
  tipo: TipoNotificacion;
  titulo: string;
  mensaje: string;
  destinatarioPersonaId?: string;
  destinatarioUid?: string;
  destinatarioEmpleo?: Empleo;
  esParaAdmin?: boolean;
  esParaTodos?: boolean;
  linkTab?: string;
  referenciaId?: string;
  cuadranteId?: string;
  servicioId?: string;
  tipoServicio?: TipoServicio;
};


/** Construye el documento sin publicarlo ni escribirlo. */
export const prepararNotificacion = (params: NuevaNotificacion): Notificacion => {
  if (esNotificacionExclusivaChat({ tipo: params.tipo as string, linkTab: params.linkTab })) {
    throw new ChatNotificationRemovedError();
  }
  const notifId = `notif-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  return {
    id: notifId,
    tipo: params.tipo,
    titulo: params.titulo,
    mensaje: params.mensaje,
    destinatarioPersonaId: params.destinatarioPersonaId,
    destinatarioUid: params.destinatarioUid,
    destinatarioEmpleo: params.destinatarioEmpleo,
    esParaAdmin: params.esParaAdmin || false,
    esParaTodos: params.esParaTodos || false,
    fechaCreacion: new Date().toISOString(),
    leida: false,
    leidoPor: [],
    linkTab: params.linkTab,
    referenciaId: params.referenciaId,
    cuadranteId: params.cuadranteId,
    servicioId: params.servicioId,
    tipoServicio: params.tipoServicio || 'GUARDIA',
  };
};

export const registrarNotificacionLocal = (notificacion: Notificacion) => {
  const idx = memoryNotificacionesCache.findIndex((n) => n.id === notificacion.id);
  if (idx >= 0) memoryNotificacionesCache[idx] = notificacion;
  else memoryNotificacionesCache.unshift(notificacion);
  saveNotifStorage();
};

/** Solicitud y avisos se guardan juntos; no hay éxito parcial ni caché anticipada. */
export const guardarSolicitudConNotificaciones = async (solicitud: Record<string, any>, avisos: NuevaNotificacion[]): Promise<void> => {
  assertNotImpersonating('crearSolicitudCambio');
  const notificaciones = avisos.map(prepararNotificacion);
  const batch = writeBatch(db);
  batch.set(doc(db, 'solicitudes_cambio', solicitud.id), sanitizeForFirestore(solicitud));
  for (const notificacion of notificaciones) {
    batch.set(doc(db, NOTIFICACIONES_COLLECTION, notificacion.id), sanitizeForFirestore(notificacion));
  }
  await batch.commit();
  try {
    notificaciones.forEach(registrarNotificacionLocal);
  } catch (err) {
    // El lote ya está confirmado: nunca convertir un fallo de caché en un
    // supuesto fallo de envío que induzca al usuario a duplicar la solicitud.
    console.warn('No se pudo actualizar la caché local de notificaciones.', err);
  }
};

/** Alta de ausencia y aviso de revisión: se confirman en el mismo lote.
 * No determina automáticamente la cobertura; Administración debe revisarla.
 */
export const guardarAusenciaConNotificaciones = async (
  coleccion: 'ausencias_us' | 'incidencias_ausencia', ausencia: Record<string, any>, avisos: NuevaNotificacion[]
): Promise<void> => {
  assertNotImpersonating('registrarAusencia');
  if (!ausencia.id || !avisos.some(aviso => aviso.esParaAdmin === true)) {
    throw new Error('La ausencia necesita identificación y aviso para administración.');
  }
  const notificaciones = avisos.map(prepararNotificacion);
  const batch = writeBatch(db);
  batch.set(doc(db, coleccion, ausencia.id), sanitizeForFirestore(ausencia));
  for (const aviso of notificaciones) batch.set(doc(db, NOTIFICACIONES_COLLECTION, aviso.id), sanitizeForFirestore(aviso));
  await batch.commit();
  try { notificaciones.forEach(registrarNotificacionLocal); }
  catch (err) { console.warn('Ausencia confirmada; no se pudo actualizar la caché de avisos.', err); }
};

export const crearNotificacion = async (params: NuevaNotificacion): Promise<Notificacion> => {
  assertNotImpersonating('crearNotificacion');
  const notificacion = prepararNotificacion(params);
  const notifId = notificacion.id;
  registrarNotificacionLocal(notificacion);

  // Persistir en Firestore directamente
  try {
    const docRef = doc(db, NOTIFICACIONES_COLLECTION, notifId);
    await setDoc(docRef, sanitizeForFirestore(notificacion));
  } catch (err: any) {
    console.warn('Persistencia de notificación en Firestore diferida:', err.message || err);
  }

  return notificacion;
};

/**
 * Obtiene las notificaciones que corresponden a un usuario o administrador.
 * C-02: Para usuarios ordinarios ejecuta exclusivamente consultas filtradas compatibles
 * con firestore.rules (destinatarioPersonaId, destinatarioUid y globales de su unidad).
 */
const fetchNotificaciones = async (
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false,
  tipoServicio?: TipoServicio
): Promise<Notificacion[]> => {
  loadNotifStorage();
  try {
    const colRef = collection(db, NOTIFICACIONES_COLLECTION);
    const firestoreNotifs: Notificacion[] = [];

    if (isAdmin) {
      const q = query(
        colRef,
        orderBy('fechaCreacion', 'desc'),
        limit(NOTIFICACIONES_MAX_RECIENTES)
      );
      const snapshot = await getDocs(q);
      recordFirestoreRead('notificaciones', 'getDocs', snapshot.size);

      if (snapshot.empty) {
        if (memoryNotificacionesCache.length === 0 && !isImpersonating()) {
          for (const initNotif of INITIAL_NOTIFICATIONS) {
            try {
              await setDoc(doc(db, NOTIFICACIONES_COLLECTION, initNotif.id), initNotif);
            } catch {
              // Ignore
            }
          }
        }
      } else {
        snapshot.forEach((docSnap) => {
          const item = docSnap.data() as Notificacion;
          firestoreNotifs.push({ ...item, id: item.id || docSnap.id });
        });
      }
    } else {
      const userQueries = [];
      if (personaId) {
        userQueries.push(
          query(
            colRef,
            where('destinatarioPersonaId', '==', personaId),
            limit(NOTIFICACIONES_MAX_RECIENTES)
          )
        );
      }
      if (uid) {
        userQueries.push(
          query(colRef, where('destinatarioUid', '==', uid), limit(NOTIFICACIONES_MAX_RECIENTES))
        );
      }
      if (tipoServicio) {
        userQueries.push(
          query(
            colRef,
            where('esParaTodos', '==', true),
            where('tipoServicio', '==', tipoServicio),
            limit(NOTIFICACIONES_MAX_RECIENTES)
          )
        );
      }

      if (userQueries.length > 0) {
        const settled = await Promise.allSettled(userQueries.map((uq) => getDocs(uq)));
        for (const res of settled) {
          if (res.status === 'fulfilled') recordFirestoreRead('notificaciones', 'getDocs', res.value.size);
        }
        const byId = new Map<string, Notificacion>();
        for (const res of settled) {
          if (res.status === 'fulfilled') {
            res.value.forEach((docSnap) => {
              const item = docSnap.data() as Notificacion;
              const id = item.id || docSnap.id;
              byId.set(id, { ...item, id });
            });
          }
        }
        firestoreNotifs.push(...byId.values());
      }
    }

    if (firestoreNotifs.length > 0) {
      // Merge seguro: Firestore + Local Cache para no perder nunca notificaciones recién emitidas
      const mergedMap = new Map<string, Notificacion>();
      memoryNotificacionesCache.forEach((n) => {
        if (n && n.id) mergedMap.set(n.id, n);
      });
      firestoreNotifs.forEach((n) => {
        if (n && n.id) {
          const localItem = mergedMap.get(n.id);
          const combinedLeidoPor = Array.from(
            new Set([...(localItem?.leidoPor || []), ...(n.leidoPor || [])])
          );
          const estaLeidaLocal = !!localItem?.leida;
          const estaLeidaRemoto = !!n.leida;
          mergedMap.set(n.id, {
            ...n,
            leida: estaLeidaLocal || estaLeidaRemoto,
            leidoPor: combinedLeidoPor,
            fechaLeida: localItem?.fechaLeida || n.fechaLeida,
          });
        }
      });

      memoryNotificacionesCache = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
      );
      saveNotifStorage(false);
    }
  } catch (err: any) {
    console.warn('Lectura de notificaciones de Firestore diferida (usando memoria):', err.message || err);
  }

  // Identificadores posibles del usuario actual
  const userKeys: string[] = [];
  if (uid) userKeys.push(uid);
  if (personaId) {
    userKeys.push(personaId);
    userKeys.push(`user-${personaId}`);
  }
  if (isAdmin) {
    userKeys.push('ADMIN_GLOBAL');
    if (uid) userKeys.push(`admin-${uid}`);
  }

  // Filtrar y mapear estado de lectura específico para este usuario
  return memoryNotificacionesCache
    .filter((item) => {
      // 1. Notificaciones expresamente dirigidas a este usuario por su personaId o UID
      if (personaId && item.destinatarioPersonaId === personaId) return true;
      if (uid && item.destinatarioUid === uid) return true;

      // 2. Notificaciones globales para toda la plantilla
      if (item.esParaTodos) return true;

      // 3. Si el usuario actual es Administrador:
      if (isAdmin) {
        // Recibe notificaciones dirigidas al rol de administración o que requieran gestión administrativa
        if (item.esParaAdmin) return true;
        // Si no tiene destinatario específico de persona ni UID, es un aviso global/sistema para el Administrador
        if (!item.destinatarioPersonaId && !item.destinatarioUid) return true;
        // NUNCA recibir notificaciones personales privadas dirigidas a otros usuarios
        return false;
      }

      return false;
    })
    .map((item) => {
      const leidoPorArr = Array.isArray(item.leidoPor) ? item.leidoPor : [];
      
      // Comprobar si este usuario específico ha leído la notificación
      const leidaPorEsteUsuario = userKeys.some((k) => leidoPorArr.includes(k));

      // Si es una notificación 1-a-1 dirigida exclusivamente a este usuario
      const esDirigidaAUsuario =
        (personaId && item.destinatarioPersonaId === personaId) ||
        (uid && item.destinatarioUid === uid);

      const estaLeida = leidaPorEsteUsuario || (esDirigidaAUsuario && item.leida && leidoPorArr.length > 0);

      return {
        ...item,
        linkTab: item.linkTab?.toLowerCase() === 'chat' ? undefined : item.linkTab,
        leida: !!estaLeida,
      };
    })
    .sort((a, b) => new Date(b.fechaCreacion).getTime() - new Date(a.fechaCreacion).getTime());
};

/**
 * Lectura deduplicada durante unos segundos. AuthContext, Header, Portal y el
 * modal pueden pedir la misma lista al abrirse; se reutiliza la misma promesa
 * sin alterar el filtrado final por persona/UID/rol.
 */
export const getNotificaciones = (
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false,
  tipoServicio?: TipoServicio
): Promise<Notificacion[]> => {
  const key = JSON.stringify([personaId || '', uid || '', isAdmin, tipoServicio || '']);
  const now = Date.now();
  const cached = notificacionesReadCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }
  const promise = fetchNotificaciones(personaId, uid, isAdmin, tipoServicio);
  notificacionesReadCache.set(key, {
    expiresAt: now + NOTIFICACIONES_READ_CACHE_TTL_MS,
    promise,
  });
  return promise;
};

interface SharedNotifSubscription {
  callbacks: Set<(notificaciones: Notificacion[]) => void>;
  lastResult: Notificacion[] | null;
  unsubscribe: () => void;
}

const sharedNotifSubscriptions = new Map<string, SharedNotifSubscription>();

/**
 * Suscripción en tiempo real a las notificaciones para sincronización instantánea entre dispositivos.
 * C-02: Para usuarios ordinarios utiliza únicamente suscripciones filtradas compatibles con firestore.rules.
 * Varias vistas con la misma sesión comparten los listeners de Firestore; cada una
 * conserva su callback y el aislamiento de destinatario.
 */
export const subscribeNotificaciones = (
  callback: (notificaciones: Notificacion[]) => void,
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false,
  tipoServicio?: TipoServicio
): (() => void) => {
  const subscriptionKey = JSON.stringify([
    personaId || '',
    uid || '',
    isAdmin,
    tipoServicio || '',
  ]);

  const existing = sharedNotifSubscriptions.get(subscriptionKey);
  if (existing) {
    existing.callbacks.add(callback);
    // Los listeners ya establecidos no repiten su snapshot inicial: se entrega
    // el último resultado conocido para conservar la semántica de suscripción.
    if (existing.lastResult) {
      const snapshot = existing.lastResult;
      queueMicrotask(() => {
        if (existing.callbacks.has(callback)) {
          try {
            callback(snapshot);
          } catch {
            // Un consumidor no puede romper la entrega al resto.
          }
        }
      });
    }
    return () => {
      const current = sharedNotifSubscriptions.get(subscriptionKey);
      if (!current) return;
      current.callbacks.delete(callback);
      if (current.callbacks.size === 0) {
        current.unsubscribe();
        sharedNotifSubscriptions.delete(subscriptionKey);
      }
    };
  }

  try {
    const colRef = collection(db, NOTIFICACIONES_COLLECTION);
    const targetQueries = isAdmin
      ? [
          query(
            colRef,
            orderBy('fechaCreacion', 'desc'),
            limit(NOTIFICACIONES_MAX_RECIENTES)
          ),
        ]
      : [
          ...(personaId
            ? [
                query(
                  colRef,
                  where('destinatarioPersonaId', '==', personaId),
                  limit(NOTIFICACIONES_MAX_RECIENTES)
                ),
              ]
            : []),
          ...(uid
            ? [
                query(
                  colRef,
                  where('destinatarioUid', '==', uid),
                  limit(NOTIFICACIONES_MAX_RECIENTES)
                ),
              ]
            : []),
          ...(tipoServicio
            ? [
                query(
                  colRef,
                  where('esParaTodos', '==', true),
                  where('tipoServicio', '==', tipoServicio),
                  limit(NOTIFICACIONES_MAX_RECIENTES)
                ),
              ]
            : []),
        ];

    if (targetQueries.length === 0) {
      return () => {};
    }

    const callbacks = new Set<(notificaciones: Notificacion[]) => void>([callback]);

    const emitFiltered = (firestoreNotifs: Notificacion[]) => {
      const mergedMap = new Map<string, Notificacion>();
      memoryNotificacionesCache.forEach((n) => {
        if (n && n.id) mergedMap.set(n.id, n);
      });
      firestoreNotifs.forEach((n) => {
        if (n && n.id) {
          const localItem = mergedMap.get(n.id);
          const combinedLeidoPor = Array.from(
            new Set([...(localItem?.leidoPor || []), ...(n.leidoPor || [])])
          );
          const estaLeidaLocal = !!localItem?.leida;
          const estaLeidaRemoto = !!n.leida;
          mergedMap.set(n.id, {
            ...n,
            leida: estaLeidaLocal || estaLeidaRemoto,
            leidoPor: combinedLeidoPor,
            fechaLeida: localItem?.fechaLeida || n.fechaLeida,
          });
        }
      });

      memoryNotificacionesCache = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
      );
      saveNotifStorage(false);

      const userKeys: string[] = [];
      if (uid) userKeys.push(uid);
      if (personaId) {
        userKeys.push(personaId);
        userKeys.push(`user-${personaId}`);
      }
      if (isAdmin) {
        userKeys.push('ADMIN_GLOBAL');
        if (uid) userKeys.push(`admin-${uid}`);
      }

      const resultado = memoryNotificacionesCache
        .filter((item) => {
          if (personaId && item.destinatarioPersonaId === personaId) return true;
          if (uid && item.destinatarioUid === uid) return true;

          if (item.esParaTodos) {
            if (isAdmin || !tipoServicio || !item.tipoServicio) return true;
            return item.tipoServicio === tipoServicio;
          }

          if (isAdmin) {
            if (item.esParaAdmin) return true;
            if (!item.destinatarioPersonaId && !item.destinatarioUid) return true;
            return false;
          }

          return false;
        })
        .map((item) => {
          const leidoPorArr = Array.isArray(item.leidoPor) ? item.leidoPor : [];
          const leidaPorEsteUsuario = userKeys.some((k) => leidoPorArr.includes(k));
          const esDirigidaAUsuario =
            (personaId && item.destinatarioPersonaId === personaId) ||
            (uid && item.destinatarioUid === uid);
          const estaLeida = leidaPorEsteUsuario || (esDirigidaAUsuario && item.leida && leidoPorArr.length > 0);

          return {
            ...item,
            linkTab: item.linkTab?.toLowerCase() === 'chat' ? undefined : item.linkTab,
            leida: !!estaLeida,
          };
        })
        .sort((a, b) => new Date(b.fechaCreacion).getTime() - new Date(a.fechaCreacion).getTime());

      shared.lastResult = resultado;
      callbacks.forEach((cb) => {
        try {
          cb(resultado);
        } catch {
          // Un consumidor no puede romper la entrega al resto.
        }
      });
    };

    const unsubscribers = targetQueries.map((qItem) =>
      onSnapshot(
        qItem,
        (snapshot) => {
          recordFirestoreRead('notificaciones', 'onSnapshot', snapshot.size);
          const firestoreNotifs: Notificacion[] = [];
          snapshot.forEach((docSnap) => {
            const d = docSnap.data() as Notificacion;
            firestoreNotifs.push({ ...d, id: d.id || docSnap.id });
          });
          emitFiltered(firestoreNotifs);
        },
        (err) => {
          console.warn('Listener de notificaciones en tiempo real diferido:', err.message || err);
        }
      )
    );

    const shared: SharedNotifSubscription = {
      callbacks,
      lastResult: null,
      unsubscribe: () => {
        unsubscribers.forEach((u) => u());
      },
    };
    sharedNotifSubscriptions.set(subscriptionKey, shared);

    return () => {
      const current = sharedNotifSubscriptions.get(subscriptionKey);
      if (!current) return;
      current.callbacks.delete(callback);
      if (current.callbacks.size === 0) {
        current.unsubscribe();
        sharedNotifSubscriptions.delete(subscriptionKey);
      }
    };
  } catch (err: any) {
    console.warn('Error configurando listener de notificaciones:', err.message || err);
    return () => {};
  }
};

/**
 * Construye el payload mínimo autorizado para marcar una notificación como leída
 * en Firestore (sin tocar nunca titulo ni mensaje y usando el campo canónico fechaLeida).
 */
export const buildMarkNotificationReadPayload = (
  item: Pick<Notificacion, 'destinatarioPersonaId' | 'destinatarioUid' | 'esParaAdmin' | 'esParaTodos'> | undefined,
  readerKeys: string | string[],
  nowIso: string,
  isAdmin: boolean = false
): Record<string, any> => {
  const keys = Array.isArray(readerKeys) ? readerKeys : [readerKeys];
  const updatePayload: Record<string, any> = {
    leidoPor: arrayUnion(...keys),
  };
  const esPrivadaOAdmin = Boolean(
    item?.destinatarioPersonaId ||
      item?.destinatarioUid ||
      (isAdmin && item?.esParaAdmin)
  );
  if (esPrivadaOAdmin) {
    updatePayload.leida = true;
    updatePayload.fechaLeida = nowIso;
  }
  return updatePayload;
};

/**
 * Marca una notificación como leída para un usuario o en general.
 * Utiliza updateDoc únicamente con los campos permitidos por firestore.rules
 * (leidoPor y, en notificaciones individuales, leida + fechaLeida), sin alterar titulo ni mensaje.
 */
export const marcarNotificacionLeida = async (
  notificacionId: string,
  userIdentifier?: string | null
): Promise<void> => {
  assertNotImpersonating('marcarNotificacionLeida');
  const item = memoryNotificacionesCache.find((n) => n.id === notificacionId);
  const now = new Date().toISOString();
  const readerKey = userIdentifier || 'unknown-user';

  if (item) {
    if (!item.leidoPor) item.leidoPor = [];
    if (!item.leidoPor.includes(readerKey)) {
      item.leidoPor.push(readerKey);
    }
    // Solo marcar globalmente como leída si es un mensaje privado 1 a 1
    if (item.destinatarioPersonaId || item.destinatarioUid) {
      item.leida = true;
      item.fechaLeida = now;
    }
    saveNotifStorage();
  }

  try {
    const docRef = doc(db, NOTIFICACIONES_COLLECTION, notificacionId);
    const updatePayload = buildMarkNotificationReadPayload(item, readerKey, now, false);
    await updateDoc(docRef, updatePayload);
  } catch (err: any) {
    console.warn('Actualización de notificación en Firestore diferida:', err.message || err);
  }
};

/**
 * Marca todas las notificaciones relevantes como leídas para este usuario,
 * incluyendo las notificaciones globales de su unidad operativa (tipoServicio).
 */
export const marcarTodasNotificacionesLeidas = async (
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false,
  tipoServicio?: TipoServicio
): Promise<void> => {
  assertNotImpersonating('marcarTodasNotificacionesLeidas');
  const items = await getNotificaciones(personaId, uid, isAdmin, tipoServicio);
  const now = new Date().toISOString();
  const readerKey = uid || (personaId ? `user-${personaId}` : isAdmin ? 'ADMIN_GLOBAL' : 'user');
  const userKeys: string[] = [readerKey];
  if (uid && !userKeys.includes(uid)) userKeys.push(uid);
  if (personaId) {
    if (!userKeys.includes(`user-${personaId}`)) userKeys.push(`user-${personaId}`);
    if (!userKeys.includes(personaId)) userKeys.push(personaId);
  }
  if (isAdmin && !userKeys.includes('ADMIN_GLOBAL')) userKeys.push('ADMIN_GLOBAL');

  items.forEach((n) => {
    n.leida = true;
    n.fechaLeida = now;
    const cacheItem = memoryNotificacionesCache.find((ci) => ci.id === n.id);
    if (cacheItem) {
      if (!cacheItem.leidoPor) cacheItem.leidoPor = [];
      userKeys.forEach((k) => {
        if (!cacheItem.leidoPor.includes(k)) {
          cacheItem.leidoPor.push(k);
        }
      });
      if (
        cacheItem.destinatarioPersonaId ||
        cacheItem.destinatarioUid ||
        (isAdmin && cacheItem.esParaAdmin)
      ) {
        cacheItem.leida = true;
        cacheItem.fechaLeida = now;
      }
    }
  });
  saveNotifStorage();

  try {
    const BATCH_SIZE = 400;
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const chunk = items.slice(i, i + BATCH_SIZE);
      const batch = writeBatch(db);
      chunk.forEach((n) => {
        const ref = doc(db, NOTIFICACIONES_COLLECTION, n.id);
        const updateData = buildMarkNotificationReadPayload(n, userKeys, now, isAdmin);
        batch.update(ref, updateData);
      });
      await batch.commit();
    }
  } catch (err: any) {
    console.warn('Batch marcar todas leídas en Firestore diferido:', err.message || err);
  }
};
