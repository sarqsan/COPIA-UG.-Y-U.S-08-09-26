import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  updateDoc,
  query,
  where,
  orderBy,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { MAINTENANCE_MODE } from '../constants/maintenance';
import { Persona, Cuenta, StatsPersonal, Empleo, Grupo, TipoServicio } from '../types';
import { registrarAuditLog } from './auditService';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { normalizeEmpleo } from '../utils/validators';
import { getApellidoUG } from '../utils/ugNomenclatura';
import { getApprovedVisibleAlias } from '../utils/aliasHelper';
import {
  fetchOperationalPersonasDirectoryViaServer,
  sincronizarIndicesZeroIamAdmin,
} from './authClientService';
import { reportDataAccessIssue, clearDataAccessIssue } from './dataAccessDiagnostics';
import { recordFirestoreRead } from './firestoreReadUsage';
import { DIRECTORY_DEGRADED_CODE, DIRECTORY_DEGRADED_MESSAGE } from '../constants/dataIntegrity';
import {
  DataLoadState,
  cachedState,
  errorState,
  loadingState,
  successState,
} from './dataLoadState';
import { actualizarNombreCuentaPorPersonaId, eliminarCuentaPorPersonaId, asegurarCuentasParaPersonas } from './cuentasService';
import { propagarCambioPersonaEnCuadrantes, eliminarPersonaDeCuadrantes } from './cuadranteService';

const PERSONAS_COLLECTION = 'personas';

// In-memory fallback for local development/offline sandbox (synced with localStorage)
let memoryPersonasCache: Persona[] | null = null;

// Estado de la última carga de personas. No forma parte de los datos devueltos:
// permite a la UI distinguir consulta correcta, caché y fallo de lectura.
let lastPersonasLoadState: DataLoadState = { status: 'idle', message: null, at: 0 };

// Deduplicación estrictamente concurrente: la resolución de sesión puede
// solicitar el mismo censo desde AuthContext y AdminLayout en el mismo
// instante. Se comparte únicamente una petición recién iniciada y del mismo
// ámbito; cualquier escritura local invalida esas lecturas en curso.
// No se cachea el resultado: la lectura siguiente vuelve a consultar.
const PERSONAS_IN_FLIGHT_SHARE_MS = 1_500;
const personasReadsInFlight = new Map<
  string,
  { at: number; promise: Promise<Persona[]> }
>();
const personasReadKey = (options?: {
  activoOnly?: boolean;
  cicloId?: string;
  tipoServicio?: TipoServicio;
  requesterRol?: 'ADMIN' | 'USUARIO';
  requesterPersonaId?: string | null;
}): string =>
  JSON.stringify([
    options?.requesterRol || 'ADMIN',
    options?.requesterPersonaId || '',
    options?.tipoServicio || '',
    options?.activoOnly === true,
    options?.cicloId || '',
  ]);
const invalidatePersonasReadInFlight = () => {
  personasReadsInFlight.clear();
};

export const getPersonasLoadState = (): DataLoadState => lastPersonasLoadState;

/**
 * Resuelve el estado de una respuesta 200 del directorio. Que el servidor
 * responda no basta: si hay fichas sin identidad visible utilizable, la carga
 * queda marcada como degradada para que la UI avise y bloquee operaciones.
 */
const resolveDirectoryLoadState = (dirRes: {
  directorioDegradadoCount?: number;
  code?: string;
}): DataLoadState => {
  const degradedCount =
    typeof dirRes.directorioDegradadoCount === 'number'
      ? dirRes.directorioDegradadoCount
      : 0;
  if (degradedCount > 0 || dirRes.code === DIRECTORY_DEGRADED_CODE) {
    return {
      ...successState(),
      message: DIRECTORY_DEGRADED_MESSAGE,
      degradedCount: Math.max(degradedCount, 1),
    };
  }
  return successState();
};

export const guardarPersonasMemoriaYLocal = (nuevasPersonas: Persona[]) => {
  const current = memoryPersonasCache || [];
  const map = new Map<string, Persona>();
  current.forEach((p) => {
    if (p && p.id) map.set(p.id, p);
  });
  nuevasPersonas.forEach((p) => {
    if (p && p.id) map.set(p.id, p);
  });
  memoryPersonasCache = Array.from(map.values());
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('app_cached_personas', JSON.stringify(memoryPersonasCache));
    }
  } catch (e) {
    console.warn('Error guardando personas en localStorage:', e);
  }
};

export const setMemoryPersonasCache = (personas: Persona[]) => {
  guardarPersonasMemoriaYLocal(personas);
};

export const getSandboxPersonas = (): Persona[] => {
  if (!memoryPersonasCache) {
    try {
      const cached =
        typeof localStorage !== 'undefined' ? localStorage.getItem('app_cached_personas') : null;
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          const normalized = parsed.map((p) => ({
            ...p,
            // No recalcular el nombre de una proyección mínima ya resuelta:
            // las etiquetas neutras y enmascaradas deben conservarse tal cual.
            nombre:
              p.identidadEstado === 'ok' || p.identidadEstado === 'sin_datos'
                ? p.nombre
                : getApellidoUG(p.nombre),
            empleo: normalizeEmpleo(p.empleo) || 'ROL 2',
            grupo: p.grupo || (p.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
            tipoServicio: p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
          }));

          memoryPersonasCache = normalized;
          guardarPersonasMemoriaYLocal(memoryPersonasCache);
          return memoryPersonasCache;
        }
      }
    } catch (e) {
      console.warn('Error leyendo personas de localStorage:', e);
    }
    memoryPersonasCache = [];
    guardarPersonasMemoriaYLocal(memoryPersonasCache);
  }
  return memoryPersonasCache;
};

export const sanitizePersonaForUser = (
  persona: Persona,
  currentPersonaId?: string | null,
  isAdmin: boolean = false
): Persona => {
  if (isAdmin) {
    return { ...persona };
  }

  const unit: TipoServicio =
    persona.tipoServicio === 'US' || persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
  const approvedAlias =
    typeof persona.alias === 'string' && persona.alias.trim().length > 0
      ? persona.alias.trim()
      : undefined;
  const visibleLabel = getApprovedVisibleAlias(persona, unit);
  const isSelf = Boolean(currentPersonaId && persona.id === currentPersonaId);
  const identityState =
    (persona as any).identidadEstado === 'ok' ||
    (persona as any).identidadEstado === 'sin_datos'
      ? (persona as any).identidadEstado
      : undefined;
  const projectedAliasVisible =
    typeof (persona as any).aliasVisible === 'string' &&
    (persona as any).aliasVisible.trim()
      ? (persona as any).aliasVisible.trim()
      : visibleLabel;

  // Proyección estricta: elimina teléfono, notas, nombre histórico y saldos de terceros
  return {
    id: persona.id,
    ...(approvedAlias ? { alias: approvedAlias } : {}),
    nombre: visibleLabel,
    ...(projectedAliasVisible ? { aliasVisible: projectedAliasVisible } : {}),
    ...(identityState ? { identidadEstado: identityState } : {}),
    empleo: persona.empleo,
    grupo: persona.grupo,
    tipoServicio: unit,
    telefono: '',
    activo: persona.activo,
    ordenRotacion: persona.ordenRotacion,
    cicloId: persona.cicloId,
    ...(isSelf && persona.diasVacacionesAsignados !== undefined
      ? { diasVacacionesAsignados: persona.diasVacacionesAsignados }
      : {}),
    ...(isSelf && persona.diasAsuntosPropiosAsignados !== undefined
      ? { diasAsuntosPropiosAsignados: persona.diasAsuntosPropiosAsignados }
      : {}),
    ...(isSelf && persona.diasPermisoAsignados !== undefined
      ? { diasPermisoAsignados: persona.diasPermisoAsignados }
      : {}),
    notas: '',
    fechaCreacion: '',
    fechaActualizacion: '',
  };
};

export const getPersonasPublicas = async (
  currentPersonaId?: string | null,
  isAdmin: boolean = false,
  tipoServicio?: TipoServicio
): Promise<Persona[]> => {
  const todas = await getPersonas({
    activoOnly: true,
    tipoServicio,
    requesterRol: isAdmin ? 'ADMIN' : 'USUARIO',
    requesterPersonaId: currentPersonaId,
  });
  return todas.map((p) => sanitizePersonaForUser(p, currentPersonaId, isAdmin));
};

const fetchPersonas = async (options?: {
  activoOnly?: boolean;
  cicloId?: string;
  tipoServicio?: TipoServicio;
  requesterRol?: 'ADMIN' | 'USUARIO';
  requesterPersonaId?: string | null;
}): Promise<Persona[]> => {
  lastPersonasLoadState = loadingState();
  const applyFiltersAndSort = (lista: Persona[]): Persona[] => {
    let resultado = lista;
    if (options?.tipoServicio) {
      resultado = resultado.filter(
        (p) => (p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === options.tipoServicio
      );
    }
    if (options?.activoOnly) {
      resultado = resultado.filter((p) => p.activo);
    }
    if (options?.cicloId) {
      resultado = resultado.filter((p) => p.cicloId === options.cicloId);
    }
    return [...resultado].sort((a, b) => {
      const ordA = a.ordenRotacion !== undefined && a.ordenRotacion !== null ? a.ordenRotacion : 9999;
      const ordB = b.ordenRotacion !== undefined && b.ordenRotacion !== null ? b.ordenRotacion : 9999;
      if (ordA !== ordB) return ordA - ordB;
      return (a.alias || a.nombre || '').localeCompare(b.alias || b.nombre || '');
    });
  };

  // Para usuarios ordinarios (no ADMIN), consultar el directorio operativo proyectado del servidor
  // para garantizar que nunca lleguen al navegador fichas completas ni datos personales de terceros.
  if (options?.requesterRol === 'USUARIO') {
    const dirRes = await fetchOperationalPersonasDirectoryViaServer({
      activoOnly: options.activoOnly,
      tipoServicio: options.tipoServicio,
    });
    if (dirRes.success && Array.isArray(dirRes.personas)) {
      recordFirestoreRead('personas', 'server-directory', dirRes.personas.length);
      const sanitized = (dirRes.personas as Persona[]).map((p) =>
        sanitizePersonaForUser(p, options.requesterPersonaId, false)
      );
      clearDataAccessIssue('personas');
      guardarPersonasMemoriaYLocal(sanitized);
      lastPersonasLoadState = resolveDirectoryLoadState(dirRes);
      return applyFiltersAndSort(sanitized);
    }
    // El directorio proyectado falló: preservar el motivo técnico (sin datos
    // personales) para distinguir reglas/permisos de una caída de red. La caché
    // sigue siendo estrictamente sanitaria, pero jamás se presenta como carga
    // correcta ni como prueba de que la plantilla esté completa.
    const dirError = new Error(
      String(dirRes.error || 'directorio-operativo-no-disponible')
    ) as Error & { code?: string; httpStatus?: number };
    if (dirRes.code) dirError.code = dirRes.code;
    if (typeof dirRes.httpStatus === 'number') dirError.httpStatus = dirRes.httpStatus;
    reportDataAccessIssue('personas', dirError);
    const fallbackSanitized = getSandboxPersonas().map((p) =>
      sanitizePersonaForUser(p, options.requesterPersonaId, false)
    );
    lastPersonasLoadState =
      fallbackSanitized.length > 0
        ? cachedState(
            dirRes.code === 'FIRESTORE_PERMISSION_DENIED'
              ? 'No se puede actualizar el personal porque las reglas de acceso han rechazado la consulta. Los datos mostrados pueden estar incompletos.'
              : 'No se ha podido actualizar el personal; se muestran datos guardados en este dispositivo que pueden estar incompletos.'
          )
        : errorState(
            dirRes.code === 'FIRESTORE_PERMISSION_DENIED'
              ? 'El acceso al personal ha sido rechazado por las reglas de acceso. Reintenta; si continúa, avisa al administrador.'
              : 'No se ha podido cargar el personal. Reintenta antes de solicitar una permuta o un cambio.'
          );
    return applyFiltersAndSort(fallbackSanitized);
  }

  try {
    const colRef = collection(db, PERSONAS_COLLECTION);
    let q = query(colRef, orderBy('fechaCreacion', 'desc'));

    if (options?.activoOnly) {
      q = query(colRef, where('activo', '==', true), orderBy('fechaCreacion', 'desc'));
    }

    const snapshot = await getDocs(q);
    recordFirestoreRead('personas', 'getDocs', snapshot.size);
    if (!snapshot.empty) {
      const personas: Persona[] = [];
      snapshot.forEach((docSnap) => {
        const data = docSnap.data() as Omit<Persona, 'id'> & { eliminadoLogico?: boolean };
        if (data.eliminadoLogico) return;
        const personaItem: Persona = {
          id: docSnap.id,
          ...data,
          grupo: data.grupo || (data.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
          tipoServicio: data.tipoServicio || (data.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
        };
        personas.push(personaItem);
      });

      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
        reportDataAccessIssue('personas', Object.assign(new Error('Personal sin confirmación del servidor.'), { code: 'unavailable' }));
        if (MAINTENANCE_MODE) {
          lastPersonasLoadState = errorState('No se ha podido verificar el personal en el servidor.');
          return [];
        }
        lastPersonasLoadState = cachedState();
        return applyFiltersAndSort(personas);
      }
      clearDataAccessIssue('personas');
      guardarPersonasMemoriaYLocal(personas);
      lastPersonasLoadState = successState();
      return applyFiltersAndSort(personas);
    }
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
      // Un resultado vacío de caché no acredita que el servidor esté vacío.
      // Conservar los datos locales, marcándolos como no confirmados.
      reportDataAccessIssue('personas', Object.assign(new Error('Personal sin confirmación del servidor.'), { code: 'unavailable' }));
      if (MAINTENANCE_MODE) {
        lastPersonasLoadState = errorState('No se ha podido verificar el personal en el servidor.');
        return [];
      }
      const fallback = applyFiltersAndSort(getSandboxPersonas());
      lastPersonasLoadState = fallback.length > 0 ? cachedState() : errorState();
      return fallback;
    }
    // Vacío confirmado por el servidor: devolver siempre una lista, sin borrar
    // la caché local ni inventar registros.
    clearDataAccessIssue('personas');
    lastPersonasLoadState = successState();
    return [];
  } catch (error: any) {
    if (MAINTENANCE_MODE) {
      reportDataAccessIssue('personas', error);
      lastPersonasLoadState = errorState('No se ha podido verificar el personal en el servidor.');
      return [];
    }
    // Si Firestore deniega la colección completa (usuario ordinario), recurrir al directorio proyectado
    const dirRes = await fetchOperationalPersonasDirectoryViaServer({
      activoOnly: options?.activoOnly,
      tipoServicio: options?.tipoServicio,
    });
    if (dirRes.success && Array.isArray(dirRes.personas)) {
      recordFirestoreRead('personas', 'server-directory', dirRes.personas.length);
      const sanitized = (dirRes.personas as Persona[]).map((p) =>
        sanitizePersonaForUser(p, options?.requesterPersonaId, options?.requesterRol === 'ADMIN')
      );
      clearDataAccessIssue('personas');
      guardarPersonasMemoriaYLocal(sanitized);
      lastPersonasLoadState = resolveDirectoryLoadState(dirRes);
      return applyFiltersAndSort(sanitized);
    }
    // Conserva el código estable del directorio (p. ej. reglas que deniegan)
    // para que el aviso no lo confunda con una caída de red o un vacío real.
    const directoryError = new Error(
      String(dirRes.error || error?.message || 'directorio-operativo-no-disponible')
    ) as Error & { code?: string; httpStatus?: number };
    if (dirRes.code) directoryError.code = dirRes.code;
    if (typeof dirRes.httpStatus === 'number') directoryError.httpStatus = dirRes.httpStatus;
    reportDataAccessIssue('personas', directoryError);
    console.warn('Lectura Firestore diferida (usando memoria):', error.message || error);
    const fallback = applyFiltersAndSort(getSandboxPersonas());
    lastPersonasLoadState =
      fallback.length > 0
        ? cachedState(
            dirRes.code === 'FIRESTORE_PERMISSION_DENIED'
              ? 'No se puede actualizar el personal porque las reglas de acceso han rechazado la consulta. Los datos mostrados pueden estar incompletos.'
              : 'No se ha podido actualizar el personal; se muestran datos guardados en este dispositivo que pueden estar incompletos.'
          )
        : errorState(
            dirRes.code === 'FIRESTORE_PERMISSION_DENIED'
              ? 'El acceso al personal ha sido rechazado por las reglas de acceso. Reintenta; si continúa, avisa al administrador.'
              : 'No se ha podido cargar el personal. Reintenta antes de solicitar una permuta o un cambio.'
          );
    return fallback;
  }
};

export const getPersonas = async (options?: {
  activoOnly?: boolean;
  cicloId?: string;
  tipoServicio?: TipoServicio;
  requesterRol?: 'ADMIN' | 'USUARIO';
  requesterPersonaId?: string | null;
}): Promise<Persona[]> => {
  // Sólo se comparte la promesa mientras está en vuelo y para el mismo
  // ámbito/rol. No se cachea el resultado: un alta/baja/edición debe verse
  // en la siguiente consulta.
  const key = personasReadKey(options);
  const existing = personasReadsInFlight.get(key);
  if (existing && Date.now() - existing.at < PERSONAS_IN_FLIGHT_SHARE_MS) {
    return existing.promise;
  }
  const run = fetchPersonas(options);
  personasReadsInFlight.set(key, { at: Date.now(), promise: run });
  const clearInFlight = () => {
    if (personasReadsInFlight.get(key)?.promise === run) {
      personasReadsInFlight.delete(key);
    }
  };
  // No crear una promesa rechazada sin observador cuando falle la consulta.
  run.then(clearInFlight, clearInFlight);
  return run;
};

export const getPersonaById = async (id: string): Promise<Persona | null> => {
  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const data = docSnap.data() as Omit<Persona, 'id'>;
      return {
        id: docSnap.id,
        ...data,
        grupo: data.grupo || 'U.G.',
      };
    }
  } catch (error) {
    console.warn('Error leyendo persona de Firestore:', error);
  }

  const local = getSandboxPersonas();
  return local.find((p) => p.id === id) || null;
};

export const crearPersona = async (
  datos: {
    nombre: string;
    empleo: Empleo;
    grupo: Grupo;
    telefono?: string;
    activo?: boolean;
    cicloId?: string;
    notas?: string;
  },
  adminInfo: { uid: string; nombre: string }
): Promise<Persona> => {
  assertNotImpersonating('crearPersona');
  const personaRef = doc(collection(db, PERSONAS_COLLECTION));
  const now = new Date().toISOString();

  const esUS = datos.grupo === 'US_SEGURIDAD' || (datos as any).tipoServicio === 'US';
  const nuevaPersona: Persona = {
    id: personaRef.id,
    nombre: datos.nombre.trim(),
    empleo: datos.empleo,
    grupo: datos.grupo || (esUS ? 'US_SEGURIDAD' : 'U.G.'),
    tipoServicio: esUS ? 'US' : 'GUARDIA',
    telefono: (datos.telefono || '').trim(),
    activo: datos.activo !== undefined ? datos.activo : true,
    cicloId: datos.cicloId || (esUS ? 'Ciclo U.S. 2026' : 'Ciclo Actual 2026'),
    notas: datos.notas || '',
    fechaCreacion: now,
    fechaActualizacion: now,
  };

  try {
    await setDoc(personaRef, nuevaPersona);
    sincronizarIndicesZeroIamAdmin({ force: true }).catch(() => {});
  } catch (error) {
    console.warn('Error guardando persona en Firestore:', error);
  }

  // Update memory cache
  const local = getSandboxPersonas();
  local.unshift(nuevaPersona);
  guardarPersonasMemoriaYLocal(local);
  invalidatePersonasReadInFlight();

  try {
    await asegurarCuentasParaPersonas([nuevaPersona], false);
  } catch (err) {
    console.warn('Error asegurando cuenta para nueva persona:', err);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CREAR_PERSONA',
    personaId: nuevaPersona.id,
    personaNombre: nuevaPersona.nombre,
    detalles: `Alta manual de persona: ${nuevaPersona.nombre} (${nuevaPersona.empleo} - ${nuevaPersona.grupo})`,
  });

  return nuevaPersona;
};

export const actualizarPersona = async (
  id: string,
  datos: Partial<Omit<Persona, 'id' | 'fechaCreacion'>>,
  adminInfo: { uid: string; nombre: string }
): Promise<Persona | null> => {
  assertNotImpersonating('actualizarPersona');
  const local = getSandboxPersonas();
  const index = local.findIndex((p) => p.id === id);
  const anterior = index >= 0 ? local[index] : null;

  const now = new Date().toISOString();
  const updates: any = {
    ...datos,
    fechaActualizacion: now,
  };
  if (datos.nombre !== undefined) updates.nombre = datos.nombre.trim();

  const personaActualizada: Persona = {
    ...(anterior || ({} as Persona)),
    ...updates,
    id,
  };

  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    await setDoc(docRef, updates, { merge: true });
    sincronizarIndicesZeroIamAdmin({ force: true }).catch(() => {});
  } catch (error) {
    console.warn('Error actualizando persona en Firestore:', error);
  }

  if (index >= 0) {
    local[index] = personaActualizada;
    guardarPersonasMemoriaYLocal(local);
    invalidatePersonasReadInFlight();
  }

  const cambios: { campo: string; anterior: any; nuevo: any }[] = [];
  if (anterior) {
    Object.keys(datos).forEach((key) => {
      const k = key as keyof typeof datos;
      if ((anterior as any)[k] !== (datos as any)[k]) {
        cambios.push({
          campo: key,
          anterior: (anterior as any)[k],
          nuevo: (datos as any)[k],
        });
      }
    });
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_PERSONA',
    personaId: id,
    personaNombre: personaActualizada.nombre || 'Persona',
    detalles: `Modificación de datos de ficha para ${personaActualizada.nombre}${
      anterior && anterior.nombre !== personaActualizada.nombre
        ? ` (Renombrado de ${anterior.nombre} a ${personaActualizada.nombre})`
        : ''
    }`,
    cambios,
  });

  // PROPAGACIÓN GLOBAL: Si cambió el nombre o empleo, actualizar en Cuentas y Cuadrantes
  if (datos.nombre && anterior && anterior.nombre !== personaActualizada.nombre) {
    try {
      await actualizarNombreCuentaPorPersonaId(id, personaActualizada.nombre, adminInfo);
      propagarCambioPersonaEnCuadrantes(id, personaActualizada.nombre, personaActualizada.empleo);
    } catch (err) {
      console.warn('Error propagando cambio de nombre globalmente:', err);
    }
  }

  return personaActualizada;
};

/**
 * Elimina completamente a una persona del sistema, eliminando automáticamente su cuenta vinculada
 * y desvinculándola de cuadrantes.
 */
export const eliminarPersona = async (
  id: string,
  adminInfo: { uid: string; nombre: string }
): Promise<boolean> => {
  assertNotImpersonating('eliminarPersona');
  const local = getSandboxPersonas();
  const index = local.findIndex((p) => p.id === id);
  if (index < 0) return false;

  const personaEliminada = local[index];

  // 1. Retirar de la lista operativa activa
  local.splice(index, 1);
  guardarPersonasMemoriaYLocal(local);
  invalidatePersonasReadInFlight();

  // 2. NC-10: Baja lógica en Firestore (preserva trazabilidad y cumple allow delete: if false)
  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    await setDoc(
      docRef,
      {
        activo: false,
        eliminadoLogico: true,
        eliminadoEn: new Date().toISOString(),
        eliminadoPorUid: adminInfo.uid,
      },
      { merge: true }
    );
  } catch (error) {
    console.warn('Error registrando baja lógica de persona en Firestore:', error);
  }

  // 3. Eliminar automáticamente la cuenta de acceso vinculada
  try {
    await eliminarCuentaPorPersonaId(id, adminInfo);
  } catch (err) {
    console.warn('Error eliminando cuenta vinculada:', err);
  }

  // 4. Limpiar en cuadrantes
  try {
    eliminarPersonaDeCuadrantes(id);
  } catch (err) {
    console.warn('Error limpiando persona en cuadrantes:', err);
  }

  // 5. Registrar en auditoría
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_PERSONA',
    personaId: id,
    personaNombre: personaEliminada.nombre,
    detalles: `Baja y eliminación completa de la ficha de ${personaEliminada.nombre} (${personaEliminada.empleo}) y su cuenta asociada`,
  });

  return true;
};

export const toggleEstadoPersona = async (
  id: string,
  nuevoEstado: boolean,
  adminInfo: { uid: string; nombre: string },
  motivo?: string
): Promise<boolean> => {
  assertNotImpersonating('toggleEstadoPersona');
  const local = getSandboxPersonas();
  const index = local.findIndex((p) => p.id === id);
  if (index < 0) return false;

  const anterior = local[index];
  const now = new Date().toISOString();
  local[index] = {
    ...anterior,
    activo: nuevoEstado,
    fechaActualizacion: now,
  };
  guardarPersonasMemoriaYLocal(local);
  invalidatePersonasReadInFlight();

  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    await setDoc(docRef, {
      activo: nuevoEstado,
      fechaActualizacion: now,
    }, { merge: true });
  } catch (error) {
    console.warn('Error actualizando estado en Firestore:', error);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: nuevoEstado ? 'ACTIVAR_PERSONA' : 'DESACTIVAR_PERSONA',
    personaId: id,
    personaNombre: anterior.nombre,
    detalles: nuevoEstado
      ? `Persona ${anterior.nombre} reactivada como activa en el grupo`
      : `Persona ${anterior.nombre} marcada como inactiva (conservada en histórico)${
          motivo ? ` - Motivo: ${motivo}` : ''
        }`,
    cambios: [{ campo: 'activo', anterior: anterior.activo, nuevo: nuevoEstado }],
  });

  return true;
};

export const calcularStats = (personas: Persona[], cuentas: Cuenta[]): StatsPersonal => {
  const totalPersonal = personas.length;
  const personasActivas = personas.filter((p) => p.activo);
  const personalActivo = personasActivas.length;
  const personalInactivo = totalPersonal - personalActivo;

  // Calculado dinámicamente a partir de personas activas
  const rol1Activos = personasActivas.filter((p) => p.empleo === 'ROL 1').length;
  const rol2Activos = personasActivas.filter((p) => p.empleo === 'ROL 2').length;

  const cuentasActivas = cuentas.filter((c) => c.activo).length;
  const cuentasDesactivadas = cuentas.filter((c) => !c.activo).length;
  const totalCuentas = cuentas.length;

  // Personas activas que aún no tienen cuenta activa
  const personasConCuenta = new Set(
    cuentas.filter((c) => c.personaId && c.activo).map((c) => c.personaId)
  );
  const cuentasPendientes = personasActivas.filter((p) => !personasConCuenta.has(p.id)).length;

  return {
    totalPersonal,
    personalActivo,
    personalInactivo,
    rol1Activos,
    rol2Activos,
    cuentasActivas,
    cuentasPendientes,
    cuentasDesactivadas,
    totalCuentas,
  };
};
