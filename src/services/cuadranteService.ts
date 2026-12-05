import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  getDoc,
  setDoc,
  writeBatch,
  runTransaction,
  updateDoc,
  query,
  where,
  orderBy,
} from 'firebase/firestore';
import { db, FIREBASE_RUNTIME_ENV } from '../firebase/config';
import { CoordinadorLecturas } from '../utils/coordinadorLecturas';
import { aplicarEdicionUSConfirmada } from '../utils/edicionServicioUS';
import { aplicarEdicionUGConfirmada } from '../utils/edicionServicioUG';
import { getCuadranteDisplayAlias } from '../utils/cuadranteDisplayHelper';
import { actualizarAusenciasServicioUS } from '../utils/sincronizarAusenciaUS';
import { validarPuestosCambio } from '../utils/validarPuestosCambio';
import { firmaMapaAusenciasUS, mapaAusenciasUSDesdeSolicitudes, validarAusenciasUSParaGeneracion, type MapaAusenciasUS } from '../utils/ausenciasUSGeneracion';
import { MAINTENANCE_MODE } from '../constants/maintenance';
import {
  CuadranteMaestro,
  ServicioDia,
  CuadranteSimulacionResult,
  Persona,
  SlotServicioTipo,
  TipoServicio,
  DocumentoCambioFirmado,
} from '../types';
import { registrarDocumentoFirmadoDirecto } from './cambiosService';
import { CuadranteSimulacionUSResult, ServicioDiaUS } from '../types/usTypes';
import { registrarAuditLog } from './auditService';
import { validarCuadrante } from './cuadranteValidatorService';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { calcularMetricasCuadrante } from './cuadranteMetricsService';
import { calcularMetricasCuadranteUS } from './cuadranteUSMetricsService';
import { generarSimulacionCuadrante } from './cuadranteGeneratorService';
import {
  generarSimulacionCuadranteUS,
  ajustarCuadranteUSHorasYPresentes,
} from './cuadranteUSGeneratorService';
import { generateInitialMockPersonas } from './seedService';
import { reportDataAccessIssue, clearDataAccessIssue } from './dataAccessDiagnostics';
import { recordFirestoreRead } from './firestoreReadUsage';
import {
  DataLoadState,
  cachedState,
  errorState,
  loadingState,
  successState,
} from './dataLoadState';
import { getPersonas } from './personasService';
import { asegurarCuentasParaPersonas } from './cuentasService';
import {
  extraerFotografiaRol1,
  compararFotografiasRol1,
  compararConservacionCuadrante,
  ResumenComparacionConservacion,
} from './cuadranteComparisonService';
import { getDaysDiff, addDaysToDateStr } from '../utils/dateUtils';

const CUADRANTES_COLLECTION = 'cuadrantes';
const CUADRANTES_STORAGE_KEY = 'cuadrantes_maestros_cache_v9';
const SERVICIOS_STORAGE_KEY = 'cuadrantes_servicios_cache_v9';

// Caché en memoria para modo Sandbox / offline
let memoryCuadrantesCache: CuadranteMaestro[] = [];
let memoryServiciosCache: Map<string, ServicioDia[]> = new Map();
// La memoria prevalece tras una invalidación, incluso si localStorage falló.
let ignorarCacheLocalAnterior = false;
// Revisión monotónica del contenido de cuadrantes/servicios. Sólo cambia
// cuando cambia el JSON persistido, no en cada lectura idéntica.
let cuadrantesDataRevision = 0;
let lastSerializedCuadrantes = '';
let lastSerializedServicios = '';

/** Revisión del contenido local de cuadrantes y servicios para consumidores. */
export const getCuadrantesDataRevision = (): number => cuadrantesDataRevision;

// Estado de las últimas lecturas para que la UI no confunda un fallo con un vacío.
let lastCuadrantesLoadState: DataLoadState = { status: 'idle', message: null, at: 0 };
const serviciosLoadStates = new Map<string, DataLoadState>();
// Peticiones simultáneas idénticas comparten una única lectura.
const lecturasCuadrante = new CoordinadorLecturas();
// Una aprobación exige una fotografía del servidor antes de reutilizar caché.
const maestrosPorVerificar = new Set<string>();
const serviciosPorVerificar = new Set<string>();

export const getCuadrantesLoadState = (): DataLoadState => lastCuadrantesLoadState;
export const getServiciosLoadState = (cuadranteId: string): DataLoadState =>
  serviciosLoadStates.get(cuadranteId) || { status: 'idle', message: null, at: 0 };

// Helper para normalizar tipoServicio en cualquier cuadrante
export const normalizeCuadrante = (c: any): CuadranteMaestro => {
  if (!c) return c;
  const isUS = c.tipoServicio === 'US' || c.id?.includes('-us-') || Boolean(c.configuracionUS);
  if (!isUS) {
    return {
      ...c,
      tipoServicio: c.tipoServicio || 'GUARDIA',
      grupoId: c.grupoId || 'GUARDIA',
    };
  }
  // Normativa vigente U.S.: no se descuentan horas a las horas mensuales trabajadas (0h de ajuste)
  const configUS = c.configuracionUS || {};
  return {
    ...c,
    tipoServicio: 'US',
    grupoId: 'US',
    ajusteHoras: 0,
    configuracionUS: {
      ...configUS,
      ajusteHoras: 0,
    },
    horasMaximasPeriodo:
      c.horasMaximasPeriodo && c.horasMaximasPeriodo < 150 && c.totalDias >= 35
        ? 154
        : c.horasMaximasPeriodo,
  };
};

/** La transacción del servidor es la autoridad tras una aprobación. */
export async function invalidarCuadrantesTrasCambio(ids: string[]): Promise<void> {
  await lecturasCuadrante.invalidar(() => {
    ignorarCacheLocalAnterior = true;
    const afectados = new Set(ids);
    for (const id of afectados) { memoryServiciosCache.delete(id); serviciosPorVerificar.add(id); }
    memoryCuadrantesCache = memoryCuadrantesCache.filter(c => !afectados.has(c.id));
    for (const key of ['GUARDIA', 'US', '__ALL__']) maestrosPorVerificar.add(key);
    saveLocalCache();
  });
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cuadrante_updated'));
}

// Helpers de caché para tests automatizados
export const setMemoryServiciosTest = (cuadranteId: string, servicios: ServicioDia[]) => {
  memoryServiciosCache.set(cuadranteId, servicios);
  saveLocalCache();
};


/** Solo para verificar efectos locales en pruebas, sin forzar lecturas remotas. */
export const getMemoryServiciosTest = (cuadranteId: string): ServicioDia[] =>
  structuredClone(memoryServiciosCache.get(cuadranteId) || []);

export const clearMemoryServiciosTest = () => {
  memoryServiciosCache.clear();
  saveLocalCache();
};

export const setMemoryCuadrantesTest = (cuadrantes: CuadranteMaestro[]) => {
  memoryCuadrantesCache = cuadrantes.map(normalizeCuadrante);
  saveLocalCache();
};

const loadLocalCache = () => {
  if (ignorarCacheLocalAnterior || typeof window === 'undefined' || !window.localStorage) return;
  try {
    const rawC = localStorage.getItem(CUADRANTES_STORAGE_KEY);
    if (rawC) {
      const parsed = JSON.parse(rawC);
      if (Array.isArray(parsed)) {
        memoryCuadrantesCache = parsed.map(normalizeCuadrante);
      }
    }
    const rawS = localStorage.getItem(SERVICIOS_STORAGE_KEY);
    if (rawS) {
      const parsed = JSON.parse(rawS);
      memoryServiciosCache = new Map(Object.entries(parsed));
    }
  } catch (e) {
    console.warn('Error loading cuadrantes from localStorage:', e);
  }
};

const saveLocalCache = () => {
  const nextCuadrantes = JSON.stringify(memoryCuadrantesCache);
  const obj: Record<string, ServicioDia[]> = {};
  memoryServiciosCache.forEach((val, key) => {
    obj[key] = val;
  });
  const nextServicios = JSON.stringify(obj);
  if (
    nextCuadrantes !== lastSerializedCuadrantes ||
    nextServicios !== lastSerializedServicios
  ) {
    lastSerializedCuadrantes = nextCuadrantes;
    lastSerializedServicios = nextServicios;
    cuadrantesDataRevision += 1;
  }
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    localStorage.setItem(CUADRANTES_STORAGE_KEY, nextCuadrantes);
    localStorage.setItem(SERVICIOS_STORAGE_KEY, nextServicios);
  } catch (e) {
    console.warn('Error saving cuadrantes to localStorage:', e);
  }
};

// Helper para limpiar campos undefined antes de persistir en Firestore
export function sanitizeForFirestore<T>(data: T): T {
  if (data === null || data === undefined) {
    return null as unknown as T;
  }
  if (Array.isArray(data)) {
    return data.map((item) => sanitizeForFirestore(item)) as unknown as T;
  }
  if (typeof data === 'object') {
    const result: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) {
        result[key] = sanitizeForFirestore(value);
      }
    }
    return result as T;
  }
  return data;
}

loadLocalCache();

/**
 * Genera y confirma de forma transparente el cuadrante inicial si la base de datos está vacía.
 */
export const asegurarCuadranteInicial = async (tipoServicio: TipoServicio = 'GUARDIA'): Promise<CuadranteMaestro | null> => {
  return null;
};

/**
 * Obtiene la lista de todos los cuadrantes (opcionalmente filtrados por grupo)
 */

const fetchCuadrantes = async (options?: { tipoServicio?: TipoServicio }, verificarServidor = false): Promise<CuadranteMaestro[]> => {
  lastCuadrantesLoadState = loadingState();
  if (!verificarServidor) loadLocalCache();
  const reqTipo = options?.tipoServicio || 'GUARDIA';
  try {
    const colRef = collection(db, CUADRANTES_COLLECTION);
    const byId = new Map<string, CuadranteMaestro>();
    let unitServedFromCacheOnly = false;
    let globalFromCacheOnly = false;

    if (options?.tipoServicio) {
      // C-02: Consultas filtradas compatibles con firestore.rules ("Rules are not filters")
      // sin orderBy en Firestore (evita requerir índices compuestos; se ordena en memoria).
      // Se ejecutan en paralelo los predicados canónico e histórico para preservar documentos previos.
      const unitQueries =
        options.tipoServicio === 'US'
          ? [
              query(colRef, where('tipoServicio', '==', 'US')),
              query(colRef, where('grupo', '==', 'US_SEGURIDAD')),
            ]
          : [
              query(colRef, where('tipoServicio', '==', 'GUARDIA')),
              query(colRef, where('grupo', '==', 'U.G.')),
            ];

      const settled = await Promise.allSettled(unitQueries.map((uq) => verificarServidor ? getDocsFromServer(uq) : getDocs(uq)));
      if (MAINTENANCE_MODE || verificarServidor) {
        const rejected = settled.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
        if (rejected) throw rejected.reason;
        if (settled.some((result) => result.status === 'fulfilled' && (result.value.metadata.fromCache || result.value.metadata.hasPendingWrites))) {
          throw Object.assign(new Error('Consulta de cuadrantes sin confirmación del servidor.'), { code: 'unavailable' });
        }
      }
      let allSuccessfulFromCache = true;
      let totalDocs = 0;
      let successfulQueries = 0;
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          successfulQueries += 1;
          recordFirestoreRead('cuadrantes', 'getDocs', res.value.size);
          totalDocs += res.value.size;
          if (!res.value.metadata.fromCache) allSuccessfulFromCache = false;
        }
      }
      unitServedFromCacheOnly =
        successfulQueries === settled.length && allSuccessfulFromCache && totalDocs === 0;
      let anySuccess = false;
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          anySuccess = true;
          res.value.forEach((docSnap) => {
            const item = docSnap.data() as CuadranteMaestro & { eliminadoLogico?: boolean };
            if (!item.eliminadoLogico) {
              const norm = normalizeCuadrante({ ...item, id: item.id || docSnap.id });
              byId.set(norm.id, norm);
            }
          });
        }
      }
      if (!anySuccess) {
        const firstErr = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
        throw firstErr?.reason || new Error('Error consultando cuadrantes filtrados por unidad.');
      }
    } else {
      // Consulta global reservada a sesiones ADMIN (p. ej. respaldos o mantenimiento)
      const q = query(colRef, orderBy('fechaCreacion', 'desc'));
      const snapshot = await (verificarServidor ? getDocsFromServer(q) : getDocs(q));
      recordFirestoreRead('cuadrantes', 'getDocs', snapshot.size);
      if (MAINTENANCE_MODE && (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites)) {
        throw Object.assign(new Error('Consulta de cuadrantes sin confirmación del servidor.'), { code: 'unavailable' });
      }
      globalFromCacheOnly = snapshot.metadata.fromCache && snapshot.empty;
      snapshot.forEach((docSnap) => {
        const item = docSnap.data() as CuadranteMaestro & { eliminadoLogico?: boolean };
        if (!item.eliminadoLogico) {
          const norm = normalizeCuadrante({ ...item, id: item.id || docSnap.id });
          byId.set(norm.id, norm);
        }
      });
    }

    // Tras una aprobación, nunca mezclar fotografías previas con datos del servidor.
    if (verificarServidor) {
      const recibidos = Array.from(byId.values());
      memoryCuadrantesCache = options?.tipoServicio
        ? [...memoryCuadrantesCache.filter(c => (c.tipoServicio || 'GUARDIA') !== options.tipoServicio), ...recibidos]
        : recibidos;
      saveLocalCache();
      clearDataAccessIssue('cuadrantes');
      lastCuadrantesLoadState = successState();
      return recibidos.sort((a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime());
    }

    // En mantenimiento la verificación muestra únicamente documentos que han
    // llegado del servidor, sin mezclar ni sobrescribir la caché del dispositivo.
    if (MAINTENANCE_MODE) {
      clearDataAccessIssue('cuadrantes');
      lastCuadrantesLoadState = successState();
      return Array.from(byId.values()).sort(
        (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
      );
    }

    const fromCacheOnly = options?.tipoServicio ? unitServedFromCacheOnly : globalFromCacheOnly;
    if (fromCacheOnly) {
      // Firestore resolvió sin servidor y sin documentos. Solo puede afirmarse
      // que hay datos si existen en este dispositivo para la unidad solicitada.
      const localForType = options?.tipoServicio
        ? memoryCuadrantesCache.filter(
            (c) => (c.tipoServicio || 'GUARDIA') === options.tipoServicio
          )
        : memoryCuadrantesCache;
      if (localForType.length > 0) {
        lastCuadrantesLoadState = cachedState();
        clearDataAccessIssue('cuadrantes');
        return localForType;
      }
      // No se inicializa un cuadrante nuevo a partir de una lectura no
      // confirmada por el servidor: eso podría crear datos por un falso vacío.
      lastCuadrantesLoadState = errorState(
        'No se han podido cargar los cuadrantes: el servidor no ha respondido y no hay datos guardados en este dispositivo.'
      );
      reportDataAccessIssue(
        'cuadrantes',
        Object.assign(new Error('Firestore sirvió una consulta vacía solo desde caché local.'), {
          code: 'unavailable',
        })
      );
      return [] as CuadranteMaestro[];
    }
    clearDataAccessIssue('cuadrantes');
    lastCuadrantesLoadState = successState();

    const todosCuadrantes = Array.from(byId.values());
    
    if (todosCuadrantes.length > 0) {
      // Merge seguro: Firestore + Local Cache para no perder nunca cuadrantes de la otra unidad
      const mergedMap = new Map<string, CuadranteMaestro>();
      memoryCuadrantesCache.forEach((c) => {
        if (c && c.id) mergedMap.set(c.id, normalizeCuadrante(c));
      });
      todosCuadrantes.forEach((c) => {
        if (c && c.id) mergedMap.set(c.id, normalizeCuadrante(c));
      });
      memoryCuadrantesCache = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
      );
      saveLocalCache();

      const filtered = options?.tipoServicio
        ? memoryCuadrantesCache.filter((c) => (c.tipoServicio || 'GUARDIA') === options.tipoServicio)
        : memoryCuadrantesCache;

      if (filtered.length === 0 && typeof window !== 'undefined' && localStorage.getItem('cuadrantes_manually_cleared') !== 'true') {
        const inicial = await asegurarCuadranteInicial(reqTipo);
        if (inicial) {
          return [inicial];
        }
      }
      return filtered;
    }

    // Si Firestore no tiene cuadrantes para este tipo, inicializar el predeterminado si no existen
    const existingLocal = options?.tipoServicio
      ? memoryCuadrantesCache.filter((c) => (c.tipoServicio || 'GUARDIA') === options.tipoServicio)
      : memoryCuadrantesCache;

    if (existingLocal.length > 0) {
      return existingLocal;
    }

    if (typeof window !== 'undefined' && localStorage.getItem('cuadrantes_manually_cleared') !== 'true') {
      const inicial = await asegurarCuadranteInicial(reqTipo);
      if (inicial) {
        return [inicial];
      }
    }

    return [];
  } catch (err: any) {
    reportDataAccessIssue('cuadrantes', err);
    if (MAINTENANCE_MODE || verificarServidor) {
      lastCuadrantesLoadState = errorState('No se han podido verificar los cuadrantes en el servidor.');
      return [];
    }
    console.warn('Lectura Firestore de cuadrantes diferida (usando memoria):', err.message || err);
    lastCuadrantesLoadState =
      memoryCuadrantesCache.length > 0
        ? cachedState()
        : errorState('No se han podido cargar los cuadrantes. Reintenta antes de continuar.');
  }

  const filtered = [...memoryCuadrantesCache]
    .filter((c) => !options?.tipoServicio || (c.tipoServicio || 'GUARDIA') === options.tipoServicio)
    .sort(
      (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
    );

  if (filtered.length === 0 && typeof window !== 'undefined' && localStorage.getItem('cuadrantes_manually_cleared') !== 'true') {
    const inicial = await asegurarCuadranteInicial(reqTipo);
    if (inicial) {
      return [inicial];
    }
  }

  return filtered;
};

/**
 * Obtiene cuadrantes compartiendo la misma petición cuando varias vistas la
 * solicitan a la vez. La deduplicación sólo dura mientras la lectura está en
 * vuelo: nunca sirve datos obsoletos tras una escritura.
 */
export const getCuadrantes = async (options?: {
  tipoServicio?: TipoServicio;
}): Promise<CuadranteMaestro[]> => {
  const key = options?.tipoServicio || '__ALL__';
  return lecturasCuadrante.leer(`maestro:${key}`, async () => {
    const verificar = maestrosPorVerificar.has(key);
    const resultado = await fetchCuadrantes(options, verificar);
    if (verificar && lastCuadrantesLoadState.status === 'success') maestrosPorVerificar.delete(key);
    return resultado;
  });
};

/**
 * Obtiene un cuadrante por ID
 */
export const getCuadranteById = async (
  cuadranteId: string
): Promise<CuadranteMaestro | null> => {
  try {
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    const docSnap = await getDoc(docRef);
    if (MAINTENANCE_MODE && (docSnap.metadata.fromCache || docSnap.metadata.hasPendingWrites)) {
      throw Object.assign(new Error('Cuadrante sin confirmación del servidor.'), { code: 'unavailable' });
    }
    if (docSnap.exists()) {
      return normalizeCuadrante(docSnap.data());
    }
  } catch (err: any) {
    if (MAINTENANCE_MODE) reportDataAccessIssue('cuadrantes', err);
    console.warn('Lectura de cuadrante individual diferida:', err.message || err);
  }

  if (MAINTENANCE_MODE) return null;
  const found = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  return found ? normalizeCuadrante(found) : null;
};

const fetchServiciosByCuadranteId = async (
  cuadranteId: string, verificarServidor = false
): Promise<ServicioDia[]> => {
  serviciosLoadStates.set(cuadranteId, loadingState());
  const cachedLocal = memoryServiciosCache.get(cuadranteId) || [];
  let servicios: ServicioDia[] = [];
  let readFailed = false;
  try {
    const srvCol = collection(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios');
    const q = query(srvCol, orderBy('fecha', 'asc'));
    const snapshot = await (verificarServidor ? getDocsFromServer(q) : getDocs(q));
    recordFirestoreRead('servicios', 'getDocs', snapshot.size);
    if (MAINTENANCE_MODE || verificarServidor) {
      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
        throw Object.assign(new Error('Servicios sin confirmación del servidor.'), { code: 'unavailable' });
      }
      const confirmed: ServicioDia[] = [];
      snapshot.forEach((docSnap) => confirmed.push(docSnap.data() as ServicioDia));
      if (verificarServidor) { memoryServiciosCache.set(cuadranteId, confirmed); saveLocalCache(); }
      clearDataAccessIssue('cuadrantes');
      serviciosLoadStates.set(cuadranteId, successState());
      return confirmed;
    }
    const servedFromCacheOnly = snapshot.metadata.fromCache && snapshot.empty;
    const servedFromCacheWithData = snapshot.metadata.fromCache && !snapshot.empty;
    if (servedFromCacheWithData) {
      serviciosLoadStates.set(cuadranteId, cachedState());
    }
    if (servedFromCacheOnly && cachedLocal.length > 0) {
      // Hay datos locales del cuadrante: se sirven como caché, no como vacío.
      serviciosLoadStates.set(cuadranteId, cachedState());
      servicios = cachedLocal;
    } else if (servedFromCacheOnly) {
      throw Object.assign(
        new Error('Firestore sirvió servicios vacíos solo desde caché local.'),
        { code: 'unavailable' }
      );
    }
    snapshot.forEach((docSnap) => {
      servicios.push(docSnap.data() as ServicioDia);
    });
    if (servicios.length > 0) {
      // En entornos con bloqueo de escrituras (AI Studio Preview), preservar ediciones locales
      // más recientes en memoria/localStorage para no perder permutas o ajustes manuales aún no persistidos en Firestore.
      if (FIREBASE_RUNTIME_ENV.blockWrites && cachedLocal.length > 0) {
        const cachedByIdOrFecha = new Map<string, ServicioDia>();
        cachedLocal.forEach((sc) => {
          if (sc?.id) cachedByIdOrFecha.set(`id:${sc.id}`, sc);
          if (sc?.fecha) cachedByIdOrFecha.set(`fecha:${sc.fecha}`, sc);
        });
        servicios = servicios.map((srvRemote) => {
          const localMatch =
            (srvRemote?.id ? cachedByIdOrFecha.get(`id:${srvRemote.id}`) : undefined) ||
            (srvRemote?.fecha ? cachedByIdOrFecha.get(`fecha:${srvRemote.fecha}`) : undefined);
          if (!localMatch) return srvRemote;
          const tRemote = new Date(srvRemote.ultimaActualizacion || 0).getTime();
          const tLocal = new Date(localMatch.ultimaActualizacion || 0).getTime();
          if (tLocal > tRemote || (localMatch.tieneModificacionesManuales && !srvRemote.tieneModificacionesManuales)) {
            return localMatch;
          }
          return srvRemote;
        });
      }
      memoryServiciosCache.set(cuadranteId, servicios);
      saveLocalCache();
    }
  } catch (err: any) {
    readFailed = true;
    reportDataAccessIssue('cuadrantes', err);
    if (MAINTENANCE_MODE || verificarServidor) {
      serviciosLoadStates.set(cuadranteId, errorState('No se han podido verificar los servicios en el servidor.'));
      return [];
    }
    console.warn('Lectura de servicios de cuadrante diferida (usando memoria):', err.message || err);
  }

  if (servicios.length === 0) {
    servicios = cachedLocal;
  }

  if (readFailed) {
    serviciosLoadStates.set(
      cuadranteId,
      servicios.length > 0
        ? cachedState()
        : errorState('No se han podido cargar los servicios del cuadrante. Reintenta antes de continuar.')
    );
  } else if (getServiciosLoadState(cuadranteId).status !== 'cached') {
    serviciosLoadStates.set(cuadranteId, successState());
  }

  // Si son servicios de la U.S. y no tienen ediciones manuales previas, aplicar normalización estricta (7h/laborable, 24 y 31 Dic festivos 0h)
  const tieneManuales = servicios.some(
    (s: any) =>
      s.tieneModificacionesManuales ||
      (s.presentes && s.presentes.some((p: any) => p.tipoOrigen === 'MODIFICADO_MANUAL')) ||
      (s.diurno?.titulares && s.diurno.titulares.some((t: any) => t.tipoOrigen === 'MODIFICADO_MANUAL')) ||
      (s.nocturno?.titulares && s.nocturno.titulares.some((t: any) => t.tipoOrigen === 'MODIFICADO_MANUAL')) ||
      (s.imaginaria && s.imaginaria.tipoOrigen === 'MODIFICADO_MANUAL')
  );
  if (!tieneManuales && servicios.length > 0 && (Boolean((servicios[0] as any)?.diurno) || cuadranteId.includes('-us-'))) {
    try {
      const personasUS = await getPersonas({ activoOnly: false, tipoServicio: 'US' });
      const resultado = ajustarCuadranteUSHorasYPresentes(
        servicios as unknown as ServicioDiaUS[],
        personasUS
      );
      if (resultado.modificados) {
        servicios = resultado.serviciosAjustados as unknown as ServicioDia[];
        memoryServiciosCache.set(cuadranteId, servicios);
        saveLocalCache();
      }
    } catch (e) {
      console.warn('Aviso aplicando ajuste normativo a cuadrante US:', e);
    }
  }

  return servicios;
};


/**
 * Comparte lecturas simultáneas del mismo cuadrante; no mantiene caché temporal
 * para no servir servicios anteriores a una permuta o modificación recién escrita.
 */
export const getServiciosByCuadranteId = async (
  cuadranteId: string
): Promise<ServicioDia[]> => {
  return lecturasCuadrante.leer(`servicios:${cuadranteId}`, async () => {
    const verificar = serviciosPorVerificar.has(cuadranteId);
    const resultado = await fetchServiciosByCuadranteId(cuadranteId, verificar);
    if (verificar && getServiciosLoadState(cuadranteId).status === 'success') serviciosPorVerificar.delete(cuadranteId);
    return resultado;
  });
};

/**
 * Obtiene los IDs y nombres de las personas que se encuentran asignadas
 * DE SERVICIO (Titulares 24h) o DE IMAGINARIA incompatibles con patrullas.
 * Regla de compatibilidad de patrulla:
 * - Patrulla en D => No Servicio titular en D (24h), No Saliente de guardia (Titular en D-1),
 *   No Imaginaria en D, No Imaginaria en D+1.
 * - EXCEPCIÓN NORMATIVA: El personal que estuvo de IMAGINARIA el día anterior (D-1)
 *   SÍ puede ser nombrado para una patrulla al día siguiente (D).
 * Esta lista se utiliza para excluirlos de la selección de patrullas.
 */
export const obtenerPersonalEnServicioOImaginaria = async (
  fecha: string,
  options?: { cuadranteId?: string }
): Promise<{
  titularesIds: string[];
  salientesGuardiaIds: string[];
  imaginariasIds: string[];
  todosExcluidosIds: string[];
  detalles: { id: string; rol: string; puesto: string }[];
}> => {
  loadLocalCache();
  const titulares = new Set<string>();
  const salientesGuardia = new Set<string>();
  const imaginarias = new Set<string>();
  const detalles: { id: string; rol: string; puesto: string }[] = [];

  const getFechaOffset = (baseFecha: string, offsetDays: number): string => {
    const d = new Date(baseFecha + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + offsetDays);
    return d.toISOString().split('T')[0];
  };

  const fechaAyer = getFechaOffset(fecha, -1);
  const fechaManana = getFechaOffset(fecha, 1);

  const registrarPersona = (
    id: string | undefined,
    puesto: string,
    tipo: 'TITULAR' | 'SALIENTE_GUARDIA' | 'IMAGINARIA' = 'TITULAR'
  ) => {
    if (!id || id.trim() === '') return;
    const cleanId = id.trim();
    if (tipo === 'IMAGINARIA') {
      imaginarias.add(cleanId);
    } else if (tipo === 'SALIENTE_GUARDIA') {
      salientesGuardia.add(cleanId);
    } else {
      titulares.add(cleanId);
    }
    if (!detalles.some((d) => d.id === cleanId)) {
      detalles.push({ id: cleanId, rol: tipo, puesto });
    }
  };

  const procesarServicios = (srvHoy?: ServicioDia, srvAyer?: ServicioDia, srvManana?: ServicioDia) => {
    // 1. Día D: Titulares (24h) e Imaginarias
    if (srvHoy) {
      srvHoy.titulares?.rol1?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Titular R1 #${i + 1} (Día D)`, 'TITULAR');
      });
      srvHoy.titulares?.rol2?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Titular R2 #${i + 1} (Día D)`, 'TITULAR');
      });
      if (srvHoy.imaginarias?.rol1) {
        const id = srvHoy.imaginarias.rol1.personaIdReal || srvHoy.imaginarias.rol1.personaIdOriginal || (srvHoy.imaginarias.rol1 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R1 (Día D)', 'IMAGINARIA');
      }
      if (srvHoy.imaginarias?.rol2) {
        const id = srvHoy.imaginarias.rol2.personaIdReal || srvHoy.imaginarias.rol2.personaIdOriginal || (srvHoy.imaginarias.rol2 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R2 (Día D)', 'IMAGINARIA');
      }
    }

    // 2. Día D-1 (Ayer): Titulares de guardia 24h (Saliente de guardia en Día D).
    // EXCEPCIÓN NORMATIVA OBLIGATORIA: Quien estuvo de IMAGINARIA el día anterior (D-1)
    // SÍ puede ser nombrado para patrulla al día siguiente (D).
    if (srvAyer) {
      srvAyer.titulares?.rol1?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Saliente de guardia 24h R1 #${i + 1} (Día anterior D-1)`, 'SALIENTE_GUARDIA');
      });
      srvAyer.titulares?.rol2?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Saliente de guardia 24h R2 #${i + 1} (Día anterior D-1)`, 'SALIENTE_GUARDIA');
      });
    }

    // 3. Día D+1 (Mañana): Imaginarias
    if (srvManana) {
      if (srvManana.imaginarias?.rol1) {
        const id = srvManana.imaginarias.rol1.personaIdReal || srvManana.imaginarias.rol1.personaIdOriginal || (srvManana.imaginarias.rol1 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R1 día siguiente (D+1)', 'IMAGINARIA');
      }
      if (srvManana.imaginarias?.rol2) {
        const id = srvManana.imaginarias.rol2.personaIdReal || srvManana.imaginarias.rol2.personaIdOriginal || (srvManana.imaginarias.rol2 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R2 día siguiente (D+1)', 'IMAGINARIA');
      }
    }
  };

  let resolvedFromCuadrantes = false;

  try {
    const cuadrantesGuardia = await getCuadrantes({ tipoServicio: 'GUARDIA' });
    if (MAINTENANCE_MODE && getCuadrantesLoadState().status !== 'success') {
      throw new Error('No se pueden verificar los cuadrantes para comprobar las incompatibilidades.');
    }
    if (cuadrantesGuardia.length > 0) {
      // Ordenar por prioridad: cuadranteId explícito -> CONFIRMADO -> más reciente (modificación / creación)
      const ordenados = [...cuadrantesGuardia].sort((a, b) => {
        if (options?.cuadranteId) {
          if (a.id === options.cuadranteId && b.id !== options.cuadranteId) return -1;
          if (b.id === options.cuadranteId && a.id !== options.cuadranteId) return 1;
        }
        const aConf = a.estado === 'CONFIRMADO' ? 1 : 0;
        const bConf = b.estado === 'CONFIRMADO' ? 1 : 0;
        if (aConf !== bConf) return bConf - aConf;
        const tA = Math.max(new Date(a.fechaModificacion || 0).getTime(), new Date(a.fechaCreacion || 0).getTime());
        const tB = Math.max(new Date(b.fechaModificacion || 0).getTime(), new Date(b.fechaCreacion || 0).getTime());
        return tB - tA;
      });

      const cubreFecha = (c: CuadranteMaestro, target: string) =>
        (!c.fechaInicio || c.fechaInicio <= target) && (!c.fechaFin || c.fechaFin >= target);

      const candidatosIds = new Set<string>();
      for (const target of [fecha, fechaAyer, fechaManana]) {
        const match = ordenados.find((c) => cubreFecha(c, target));
        if (match) {
          candidatosIds.add(match.id);
        }
      }

      const serviciosPorCuadrante = new Map<string, ServicioDia[]>();
      for (const cid of candidatosIds) {
        const srvs = await getServiciosByCuadranteId(cid);
        if (MAINTENANCE_MODE && getServiciosLoadState(cid).status !== 'success') {
          throw new Error('No se pueden verificar los servicios para comprobar las incompatibilidades.');
        }
        if (Array.isArray(srvs) && srvs.length > 0) {
          serviciosPorCuadrante.set(cid, srvs);
        }
      }

      const buscarServicioAutorizado = (targetFecha: string): ServicioDia | undefined => {
        for (const c of ordenados) {
          if (!cubreFecha(c, targetFecha)) continue;
          const srvs = serviciosPorCuadrante.get(c.id);
          if (!srvs) continue;
          const found = srvs.find((s) => s && s.fecha === targetFecha);
          if (found) return found;
        }
        return undefined;
      };

      const srvHoy = buscarServicioAutorizado(fecha);
      const srvAyer = buscarServicioAutorizado(fechaAyer);
      const srvManana = buscarServicioAutorizado(fechaManana);

      if (srvHoy || srvAyer || srvManana) {
        procesarServicios(srvHoy, srvAyer, srvManana);
        resolvedFromCuadrantes = true;
      }
    }
  } catch (err) {
    if (MAINTENANCE_MODE) throw err;
    console.warn('Búsqueda de servicios/imaginarias en Firestore diferida:', err);
  }

  // No usar memoria no confirmada al preparar operaciones administrativas.
  // Fallback para tests unitarios o caché local sin metadatos de cuadrante.
  if (!resolvedFromCuadrantes && !MAINTENANCE_MODE) {
    if (options?.cuadranteId && memoryServiciosCache.has(options.cuadranteId)) {
      const list = memoryServiciosCache.get(options.cuadranteId) || [];
      procesarServicios(
        list.find((s) => s && s.fecha === fecha),
        list.find((s) => s && s.fecha === fechaAyer),
        list.find((s) => s && s.fecha === fechaManana)
      );
    } else {
      for (const [, serviciosList] of memoryServiciosCache.entries()) {
        if (!Array.isArray(serviciosList)) continue;
        procesarServicios(
          serviciosList.find((s) => s && s.fecha === fecha),
          serviciosList.find((s) => s && s.fecha === fechaAyer),
          serviciosList.find((s) => s && s.fecha === fechaManana)
        );
      }
    }
  }

  const todosExcluidos = new Set<string>([...titulares, ...salientesGuardia, ...imaginarias]);

  return {
    titularesIds: Array.from(titulares),
    salientesGuardiaIds: Array.from(salientesGuardia),
    imaginariasIds: Array.from(imaginarias),
    todosExcluidosIds: Array.from(todosExcluidos),
    detalles,
  };
};

/**
 * Guarda y confirma un cuadrante previamente simulado en Firestore.
 * Transiciona el estado a 'CONFIRMAR_CUADRANTE' y crea todos los servicios con batch write.
 */
export const confirmarCuadrante = async (
  simulacion: CuadranteSimulacionResult | CuadranteSimulacionUSResult | any,
  adminInfo: { uid: string; nombre: string }
): Promise<{ success: boolean; cuadranteId?: string; message: string }> => {
  assertNotImpersonating('confirmarCuadrante');
  // Validación previa operativa
  if (!simulacion.validacion.valido) {
    return {
      success: false,
      message: `No se puede confirmar el cuadrante porque contiene ${simulacion.validacion.totalErrores} errores de restricciones duras.`,
    };
  }

  const tipoServicioFinal: TipoServicio =
    simulacion.cuadrante.tipoServicio ||
    (simulacion.serviciosUS || (simulacion.cuadrante as any).configuracionUS || simulacion.cuadrante.id?.includes('-us-') ? 'US' : 'GUARDIA');

  const cuadranteConfirmado: CuadranteMaestro = {
    ...simulacion.cuadrante,
    tipoServicio: tipoServicioFinal,
    grupoId: tipoServicioFinal,
    estado: 'CONFIRMADO',
    fechaCreacion: new Date().toISOString(),
    creadoPorUid: adminInfo.uid,
    creadoPorNombre: adminInfo.nombre,
  };

  const cuadranteId = cuadranteConfirmado.id;
  const servicios = simulacion.serviciosUS || simulacion.servicios || simulacion.serviciosStandard || [];

  // En mantenimiento la publicación debe ser totalmente confirmada, sin
  // escrituras parciales ni éxito ficticio cuando falla Firestore.
  if (MAINTENANCE_MODE) {
    const compensaciones = simulacion.compensacionesImaginariaAplicadas || [];
    if (!Array.isArray(servicios) || !Array.isArray(compensaciones) || servicios.length + compensaciones.length > 400) {
      return { success: false, message: 'El cuadrante supera el límite seguro de publicación atómica. No se ha publicado.' };
    }
    if (servicios.length === 0) return { success: false, message: 'El cuadrante no contiene servicios. No se ha publicado.' };
    const idsValidos = (ids: any[]) => ids.every(id => typeof id === 'string' && id.length > 0 && !id.includes('/')) && new Set(ids).size === ids.length;
    if (!idsValidos(servicios.map((s: any) => s?.id)) || !idsValidos(compensaciones.map((c: any) => c?.registroId))) {
      return { success: false, message: 'Hay identificadores de servicios o compensaciones inválidos o duplicados. No se ha publicado.' };
    }
    let ausenciasVerificadas: MapaAusenciasUS = {};
    let ausenciaIds: string[] = [];
    if (tipoServicioFinal === 'US') {
      if (typeof simulacion.firmaAusenciasOrigen !== 'string') {
        return { success: false, message: 'La simulación no incluye la fuente de ausencias verificada. Vuelve a generarla.' };
      }
      try {
        const { getMapaAusenciasAprobadasUS } = await import('./ausenciasUSService');
        ausenciasVerificadas = await getMapaAusenciasAprobadasUS(cuadranteConfirmado.fechaInicio, cuadranteConfirmado.fechaFin);
        if (firmaMapaAusenciasUS(ausenciasVerificadas) !== simulacion.firmaAusenciasOrigen) {
          return { success: false, message: 'Las ausencias U.S. han cambiado desde la simulación. Vuelve a generar el cuadrante.' };
        }
        ausenciaIds = Array.from(new Set(Object.values(ausenciasVerificadas).flat().map(a => a.solicitudId).filter((id): id is string => !!id)));
        if (!idsValidos(ausenciaIds) || servicios.length + compensaciones.length + ausenciaIds.length > 400) {
          return { success: false, message: 'Demasiadas ausencias para verificar la publicación de forma segura.' };
        }
      } catch {
        return { success: false, message: 'No se han podido verificar las ausencias U.S. antes de publicar. No se ha publicado.' };
      }
    }
    try {
      const ref = doc(db, CUADRANTES_COLLECTION, cuadranteId);
      await runTransaction(db, async (transaction) => {
        const servicioRefs = servicios.map((srv: any) => doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', srv.id));
        const compensacionRefs = compensaciones.map((c: any) => doc(db, 'imaginarias_activadas_us', c.registroId));
        const ausenciaRefs = ausenciaIds.map(id => doc(db, 'ausencias_us', id));
        const [existing, ...others] = await Promise.all([ref, ...servicioRefs, ...compensacionRefs, ...ausenciaRefs].map(r => transaction.get(r)));
        if (existing.exists() || others.slice(0, servicios.length).some(s => s.exists())) {
          throw Object.assign(new Error('Ya existe un cuadrante o servicio con este identificador.'), { code: 'cuadrante-existente' });
        }
        for (let i = 0; i < compensaciones.length; i++) {
          const c = compensaciones[i];
          const snap = others[servicios.length + i];
          if (!snap.exists() || snap.data().compensada !== false || snap.data().personaId !== c.personaId || !c.fechaPermisoAsignada || !c.motivo) {
            throw Object.assign(new Error('Una compensación ha cambiado o ya no está pendiente. Vuelve a generar la simulación.'), { code: 'compensacion-cambiada' });
          }
        }
        if (tipoServicioFinal === 'US') {
          const snaps = others.slice(servicios.length + compensaciones.length);
          if (snaps.some(s => !s.exists())) {
            throw Object.assign(new Error('Las ausencias U.S. han cambiado durante la publicación. Vuelve a generar el cuadrante.'), { code: 'ausencia-cambiada' });
          }
          try {
            const documentos = snaps.map(s => ({ ...s.data(), id: s.id } as any));
            const aprobadas = validarAusenciasUSParaGeneracion(documentos, [], cuadranteConfirmado.fechaInicio, cuadranteConfirmado.fechaFin);
            if (firmaMapaAusenciasUS(mapaAusenciasUSDesdeSolicitudes(aprobadas, cuadranteConfirmado.fechaInicio, cuadranteConfirmado.fechaFin)) !== firmaMapaAusenciasUS(ausenciasVerificadas)) {
              throw new Error('Ausencias distintas');
            }
          } catch {
            throw Object.assign(new Error('Las ausencias U.S. han cambiado durante la publicación. Vuelve a generar el cuadrante.'), { code: 'ausencia-cambiada' });
          }
        }
        transaction.set(ref, sanitizeForFirestore(cuadranteConfirmado));
        servicios.forEach((srv: any, i: number) => transaction.set(servicioRefs[i], sanitizeForFirestore(srv)));
        compensaciones.forEach((c: any, i: number) => transaction.update(compensacionRefs[i], {
          compensada: true, cuadranteCompensacionId: cuadranteId,
          fechaCompensacion: c.fechaPermisoAsignada, motivoCompensacion: c.motivo,
        }));
      });
    } catch (err: any) {
      if (err?.code === 'compensacion-cambiada' || err?.code === 'ausencia-cambiada') return { success: false, message: err.message };
      if (err?.code === 'cuadrante-existente') {
        return { success: false, message: 'Ya existe un cuadrante con este identificador. No se ha sobrescrito.' };
      }
      reportDataAccessIssue('cuadrantes', err);
      return { success: false, message: 'No se pudo publicar el cuadrante en el servidor. No se ha confirmado la operación.' };
    }
  }

  // Actualizar caché en memoria preservando cuadrantes de ambas unidades
  const idx = memoryCuadrantesCache.findIndex((c) => c.id === cuadranteId);
  if (idx >= 0) {
    memoryCuadrantesCache[idx] = normalizeCuadrante(cuadranteConfirmado);
  } else {
    memoryCuadrantesCache.unshift(normalizeCuadrante(cuadranteConfirmado));
  }
  memoryServiciosCache.set(cuadranteId, [...servicios]);

  // La operación en mantenimiento ya se confirmó atómicamente arriba.
  if (!MAINTENANCE_MODE) try {
    // 1. Guardar documento maestro
    const batch = writeBatch(db);
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    batch.set(docRef, sanitizeForFirestore(cuadranteConfirmado));

    // 2. Guardar cada servicio en la subcolección /servicios (en chunks de 400 docs para límites de batch)
    const chunkSize = 400;
    for (let i = 0; i < servicios.length; i += chunkSize) {
      const chunkBatch = i === 0 ? batch : writeBatch(db);
      const slice = servicios.slice(i, i + chunkSize);

      slice.forEach((srv) => {
        const srvRef = doc(
          db,
          CUADRANTES_COLLECTION,
          cuadranteId,
          'servicios',
          srv.id
        );
        chunkBatch.set(srvRef, sanitizeForFirestore(srv));
      });

      await chunkBatch.commit();
    }
  } catch (err: any) {
    console.warn('Escritura Firestore diferida (guardado en memoria):', err.message || err);
  }

  saveLocalCache();

  // Durante mantenimiento no se crean ni reescriben cuentas o proyecciones.
  if (!MAINTENANCE_MODE) try {
    const pers = await getPersonas({ activoOnly: false });
    await asegurarCuentasParaPersonas(pers, false);
  } catch (e) {
    console.warn('Error sincronizando cuentas al confirmar cuadrante:', e);
  }

  // Registrar auditoría inmutable
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CONFIRMAR_CUADRANTE',
    cuadranteId,
    detalles: `Cuadrante "${cuadranteConfirmado.nombre}" confirmado y publicado para el periodo ${cuadranteConfirmado.fechaInicio} a ${cuadranteConfirmado.fechaFin} (${cuadranteConfirmado.totalDias} días, score de equilibrio: ${cuadranteConfirmado.metricasEquilibrio.scoreEquilibrio}/100).`,
  });

  return {
    success: true,
    cuadranteId,
    message: `Cuadrante "${cuadranteConfirmado.nombre}" confirmado exitosamente con ${servicios.length} días de servicio.`,
  };
};

/**
 * Elimina un cuadrante del sistema y limpia su subcolección de servicios.
 */
export const eliminarCuadrante = async (
  cuadranteId: string,
  adminInfo: { uid: string; nombre: string }
): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('eliminarCuadrante');
  let target = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  if (MAINTENANCE_MODE) {
    try {
      const ref = doc(db, CUADRANTES_COLLECTION, cuadranteId);
      target = await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(ref);
        if (!snap.exists()) throw Object.assign(new Error('Cuadrante inexistente.'), { code: 'cuadrante-inexistente' });
        transaction.update(ref, {
          eliminadoLogico: true, estado: 'ARCHIVADO',
          eliminadoEn: new Date().toISOString(), eliminadoPorUid: adminInfo.uid,
        });
        return normalizeCuadrante(snap.data());
      });
    } catch (err: any) {
      if (err?.code !== 'cuadrante-inexistente') reportDataAccessIssue('cuadrantes', err);
      return { success: false, message: 'No se ha podido confirmar la baja del cuadrante en el servidor.' };
    }
  }
  const nombre = target?.nombre || cuadranteId;

  // 1. Quitar de caché en memoria y mapa de servicios
  memoryCuadrantesCache = memoryCuadrantesCache.filter((c) => c.id !== cuadranteId);
  memoryServiciosCache.delete(cuadranteId);
  localStorage.setItem('cuadrantes_manually_cleared', 'true');
  saveLocalCache();

  // 2. En mantenimiento la baja ya se confirmó mediante transacción.
  if (!MAINTENANCE_MODE) try {
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    await setDoc(
      docRef,
      {
        eliminadoLogico: true,
        estado: 'ARCHIVADO',
        eliminadoEn: new Date().toISOString(),
        eliminadoPorUid: adminInfo.uid,
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn('Baja lógica Firestore diferida (usando memoria):', err.message || err);
  }

  // 3. Registrar en auditoría
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_CUADRANTE' as any,
    cuadranteId,
    detalles: `Se eliminó el cuadrante "${nombre}" (${target?.fechaInicio || ''} al ${target?.fechaFin || ''}) del sistema.`,
  });

  return {
    success: true,
    message: `Cuadrante "${nombre}" eliminado correctamente.`,
  };
};

/**
 * Elimina los cuadrantes del sistema (opcionalmente filtrado por unidad para no afectar a la otra).
 */
export const eliminarTodosCuadrantes = async (
  adminInfo: { uid: string; nombre: string },
  tipoServicio?: TipoServicio
): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('eliminarTodosCuadrantes');
  if (MAINTENANCE_MODE) {
    try {
      const snap = await getDocs(collection(db, CUADRANTES_COLLECTION));
      if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) {
        throw Object.assign(new Error('Listado sin confirmar.'), { code: 'unavailable' });
      }
      const docs = snap.docs.filter((d) => {
        const data = d.data();
        return !data.eliminadoLogico && (!tipoServicio || (data.tipoServicio || 'GUARDIA') === tipoServicio);
      });
      if (docs.length > 400) {
        return { success: false, message: 'La baja supera el límite seguro de 400 cuadrantes; no se ha aplicado ningún cambio.' };
      }
      if (docs.length) {
        await runTransaction(db, async (transaction) => {
          const current = await Promise.all(docs.map((d) => transaction.get(d.ref)));
          if (current.some((d) => !d.exists() || d.data()?.eliminadoLogico ||
            (tipoServicio && (d.data()?.tipoServicio || 'GUARDIA') !== tipoServicio))) {
            throw new Error('El listado ha cambiado. Vuelve a intentarlo.');
          }
          const now = new Date().toISOString();
          for (const d of docs) transaction.update(d.ref, {
            eliminadoLogico: true, estado: 'ARCHIVADO', eliminadoEn: now, eliminadoPorUid: adminInfo.uid,
          });
        });
      }
      const removed = new Set(docs.map((d) => d.id));
      memoryCuadrantesCache = memoryCuadrantesCache.filter((c) => !removed.has(c.id));
      removed.forEach((id) => memoryServiciosCache.delete(id));
      saveLocalCache();
      const unidad = tipoServicio === 'US' ? 'U.S.' : tipoServicio === 'GUARDIA' ? 'U.G.' : 'todas las unidades';
      await registrarAuditLog({
        adminUid: adminInfo.uid, adminNombre: adminInfo.nombre, accion: 'ELIMINAR_CUADRANTE' as any,
        detalles: `Se eliminaron los cuadrantes de ${unidad} (${docs.length} en total).`,
      });
      return { success: true, message: `Se han eliminado los cuadrantes de ${unidad}.` };
    } catch (err: any) {
      reportDataAccessIssue('cuadrantes', err);
      return { success: false, message: 'No se ha podido confirmar la baja de los cuadrantes en el servidor.' };
    }
  }
  let cuadrantesAEliminar: CuadranteMaestro[] = [];
  if (tipoServicio) {
    cuadrantesAEliminar = memoryCuadrantesCache.filter(
      (c) => (c.tipoServicio || 'GUARDIA') === tipoServicio
    );
    memoryCuadrantesCache = memoryCuadrantesCache.filter(
      (c) => (c.tipoServicio || 'GUARDIA') !== tipoServicio
    );
    cuadrantesAEliminar.forEach((c) => memoryServiciosCache.delete(c.id));
  } else {
    cuadrantesAEliminar = [...memoryCuadrantesCache];
    memoryCuadrantesCache = [];
    memoryServiciosCache.clear();
  }

  saveLocalCache();

  try {
    const colRef = collection(db, CUADRANTES_COLLECTION);
    const snap = await getDocs(colRef);
    const now = new Date().toISOString();
    for (const d of snap.docs) {
      const data = d.data() as CuadranteMaestro;
      const dataTipo = data.tipoServicio || 'GUARDIA';
      if (!tipoServicio || dataTipo === tipoServicio) {
        // NC-10: Baja lógica alineada con firestore.rules (allow delete: if false)
        await setDoc(
          d.ref,
          {
            eliminadoLogico: true,
            estado: 'ARCHIVADO',
            eliminadoEn: now,
            eliminadoPorUid: adminInfo.uid,
          },
          { merge: true }
        );
      }
    }
  } catch (err: any) {
    console.warn('Baja lógica masiva Firestore diferida:', err.message || err);
  }

  const nombreUnidad = tipoServicio === 'US' ? 'U.S.' : tipoServicio === 'GUARDIA' ? 'U.G.' : 'todas las unidades';
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_CUADRANTE' as any,
    detalles: `Se eliminaron los cuadrantes de ${nombreUnidad} (${cuadrantesAEliminar.length} en total).`,
  });

  return {
    success: true,
    message: `Se han eliminado los cuadrantes de ${nombreUnidad}.`,
  };
};

/**
 * Modifica manualmente la asignación de un titular o imaginaria en un día concreto.
 * Conserva personaIdOriginal y actualiza personaIdReal.
 * Valida que la modificación no rompa restricciones duras.
 */
async function confirmarEdicionUG(cuadranteId: string, original: ServicioDia, editado: ServicioDia, adminUid: string): Promise<ServicioDia> {
  const refs = (await getDocsFromServer(collection(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios'))).docs.map(x => x.ref);
  const personasRefs = (await getDocsFromServer(collection(db, 'personas'))).docs.map(x => x.ref);
  if (refs.length > 366 || personasRefs.length > 400) throw new Error('El cuadrante o la plantilla exceden el límite seguro.');
  const masterRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
  return runTransaction(db, async tx => {
    const master = await tx.get(masterRef);
    const snapServicios = await Promise.all(refs.map(ref => tx.get(ref)));
    const snapPersonas = await Promise.all(personasRefs.map(ref => tx.get(ref)));
    if (!master.exists() || master.data().eliminadoLogico || master.data().estado !== 'CONFIRMADO') throw new Error('El cuadrante no está confirmado. Recarga antes de editar.');
    const m = master.data();
    const servicios = snapServicios.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id } as ServicioDia));
    const dias = (Date.parse(`${m.fechaFin}T00:00:00Z`) - Date.parse(`${m.fechaInicio}T00:00:00Z`)) / 86400000 + 1;
    if (!Number.isInteger(dias) || dias < 1 || dias > 366 || servicios.length !== dias || new Set(servicios.map(s => s.fecha)).size !== dias ||
        servicios.some(s => s.fecha < m.fechaInicio || s.fecha > m.fechaFin)) throw new Error('El cuadrante está incompleto. Recarga antes de editar.');
    const idx = servicios.findIndex(s => s.id === original.id);
    if (idx < 0) throw new Error('El servicio no existe. Recarga antes de editar.');
    const confirmado = aplicarEdicionUGConfirmada(original, servicios[idx], editado) as ServicioDia;
    servicios[idx] = confirmado;
    const personas = snapPersonas.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id } as Persona))
      .filter(p => p.tipoServicio !== 'US' && p.grupo !== 'US_SEGURIDAD');
    const metricas = calcularMetricasCuadrante(servicios, personas);
    for (const persona of personas) if (metricas.detallePorPersona?.[persona.id]) {
      metricas.detallePorPersona[persona.id].nombre = getCuadranteDisplayAlias(persona, 'GUARDIA');
    }
    const srvRef = refs.find(ref => ref.id === confirmado.id)!;
    tx.update(srvRef, sanitizeForFirestore({ titulares: confirmado.titulares, imaginarias: confirmado.imaginarias,
      tieneModificacionesManuales: true, ultimaActualizacion: confirmado.ultimaActualizacion }));
    tx.update(masterRef, sanitizeForFirestore({ metricasEquilibrio: metricas, fechaModificacion: new Date().toISOString(), modificadoPorUid: adminUid }));
    return confirmado;
  });
}

export const modificarServicioManual = async (params: {
  cuadranteId: string;
  servicioId: string;
  slotTipo: SlotServicioTipo;
  nuevaPersonaId: string;
  motivo: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<{ success: boolean; message: string; servicioActualizado?: ServicioDia }> => {
  assertNotImpersonating('modificarServicioManual');
  const {
    cuadranteId,
    servicioId,
    slotTipo,
    nuevaPersonaId,
    motivo,
    personas,
    adminInfo,
  } = params;

  // 1. Verificación estricta de autorización de Administrador
  const esAdmin = Boolean(
    adminInfo &&
      (adminInfo.rol === 'ADMIN' ||
        adminInfo.uid?.startsWith('admin-') ||
        adminInfo.uid === 'admin-system')
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un administrador autorizado puede modificar asignaciones de servicio.',
    };
  }

  // 2. Obtener los servicios del cuadrante
  const servicios = await getServiciosByCuadranteId(cuadranteId);
  if (MAINTENANCE_MODE && getServiciosLoadState(cuadranteId).status !== 'success') {
    return { success: false, message: 'No se han podido verificar los servicios en el servidor.' };
  }
  const srvIndex = servicios.findIndex((s) => s.id === servicioId);
  if (srvIndex === -1) {
    return { success: false, message: `No se encontró el servicio con ID "${servicioId}".` };
  }

  // No mutar objetos anidados compartidos con la memoria hasta confirmar escritura.
  const srvActual = structuredClone(servicios[srvIndex]);
  const hoyStr = new Date().toISOString().split('T')[0];
  const esServicioPasado = srvActual.fecha < hoyStr;

  const nuevaPersona = personas.find((p) => p.id === nuevaPersonaId);
  if (!nuevaPersona) {
    return { success: false, message: 'La persona seleccionada no existe en el sistema.' };
  }

  let personaIdAnterior = '';
  let puestoNombre = '';

  // Clonar y actualizar el slot específico
  if (slotTipo === 'rol1_1') {
    puestoNombre = 'ROL 1 Titular 1';
    personaIdAnterior = srvActual.titulares.rol1[0].personaIdReal;
    srvActual.titulares.rol1[0] = {
      ...srvActual.titulares.rol1[0],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'rol1_2') {
    puestoNombre = 'ROL 1 Titular 2';
    personaIdAnterior = srvActual.titulares.rol1[1].personaIdReal;
    srvActual.titulares.rol1[1] = {
      ...srvActual.titulares.rol1[1],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'rol2_1') {
    puestoNombre = 'ROL 2 Titular 1';
    personaIdAnterior = srvActual.titulares.rol2[0].personaIdReal;
    srvActual.titulares.rol2[0] = {
      ...srvActual.titulares.rol2[0],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'rol2_2') {
    puestoNombre = 'ROL 2 Titular 2';
    personaIdAnterior = srvActual.titulares.rol2[1].personaIdReal;
    srvActual.titulares.rol2[1] = {
      ...srvActual.titulares.rol2[1],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'imaginaria_rol1' || slotTipo === 'rol1_imag') {
    if (nuevaPersona.empleo !== 'ROL 1') {
      return { success: false, message: 'La persona seleccionada debe pertenecer a ROL 1.' };
    }
    puestoNombre = 'Imaginaria ROL 1';
    personaIdAnterior = srvActual.imaginarias.rol1?.personaIdReal || '';
    srvActual.imaginarias.rol1 = {
      ...srvActual.imaginarias.rol1!,
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'imaginaria_rol2' || slotTipo === 'rol2_imag') {
    if (nuevaPersona.empleo !== 'ROL 2') {
      return { success: false, message: 'La persona seleccionada debe pertenecer a ROL 2.' };
    }
    puestoNombre = 'Imaginaria ROL 2';
    personaIdAnterior = srvActual.imaginarias.rol2?.personaIdReal || '';
    srvActual.imaginarias.rol2 = {
      ...srvActual.imaginarias.rol2!,
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  }

  srvActual.tieneModificacionesManuales = true;
  srvActual.ultimaActualizacion = new Date().toISOString();

  // 3. Validar restricciones:
  // En servicios históricos/pasados, el administrador registra incidencias o relevos reales ya acontecidos.
  // Se validan estrictamente duplicidades del mismo día (RD-07), rol correcto (RD-08) y existencia (RD-10).
  const copiaServicios = [...servicios];
  copiaServicios[srvIndex] = srvActual;

  // 3. Validar restricciones:
  // Si la operación es realizada por un Administrador, NO se aplican las restricciones de viabilidad
  // (descanso mínimo, libre anterior/posterior, continuidad) que limitan a los usuarios comunes.
  // El Administrador tiene plena potestad operativa para reasignar cualquier servicio directamente.
  const esAdminOperativo = !adminInfo.rol || adminInfo.rol === 'ADMIN' || adminInfo.rol === 'SUPER_ADMIN' || esAdmin;

  if (!esAdminOperativo) {
    const validacion = validarCuadrante(copiaServicios, personas);
    if (!validacion.valido) {
      let erroresFiltrados = validacion.items.filter((v) => v.severidad === 'ERROR');

      if (esServicioPasado) {
        // Para servicios del pasado, permitimos el registro fáctico por administración excluyendo
        // bloqueos de descansos posteriores (RD-05/RD-06), pero manteniendo inviolables
        // la coherencia del día: RD-01, RD-02, RD-07, RD-08, RD-10.
        erroresFiltrados = erroresFiltrados.filter(
          (v) =>
            v.codigo === 'RD-01' ||
            v.codigo === 'RD-02' ||
            v.codigo === 'RD-07' ||
            v.codigo === 'RD-08' ||
            v.codigo === 'RD-10'
        );
      }

      if (erroresFiltrados.length > 0) {
        const erroresDesc = erroresFiltrados
          .map((v) => `• ${v.descripcion}`)
          .join('\n');

        return {
          success: false,
          message: `El cambio solicitado genera violaciones de restricciones obligatorias:\n${erroresDesc}`,
        };
      }
    }
  }

  // 4. Recalcular métricas
  try {
    const confirmado = await confirmarEdicionUG(cuadranteId, servicios[srvIndex], srvActual, adminInfo.uid);
    servicios[srvIndex] = confirmado;
    memoryServiciosCache.set(cuadranteId, servicios);
    saveLocalCache();
  } catch (err: any) {
    return { success: false, message: /recarga|cambiado|incompleto|límite/i.test(String(err?.message))
      ? err.message : 'No se pudo confirmar el cambio. Comprueba el servicio antes de reintentar.' };
  }

  const personaAnteriorObj = personas.find((p) => p.id === personaIdAnterior);

  // 6. Registrar en AuditLogs con trazabilidad completa y diferenciada
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: esAdmin ? 'REASIGNACION_ADMINISTRATIVA' : 'MODIFICAR_SERVICIO_MANUAL',
    cuadranteId,
    fechaAfectada: srvActual.fecha,
    personaIdOriginal: personaIdAnterior,
    personaIdReal: nuevaPersonaId,
    personaNombre: nuevaPersona.nombre,
    motivo,
    detalles: esAdmin
      ? `REASIGNACIÓN ADMINISTRATIVA directa realizada por el Administrador ${adminInfo.nombre} (${adminInfo.uid}) en fecha ${srvActual.fecha}, puesto "${puestoNombre}". Titular anterior: ${personaAnteriorObj?.nombre || personaIdAnterior} -> Reasignado a: ${nuevaPersona.nombre}. Motivo: ${motivo || 'Reasignación operativa por administración'}. Operación autorizada directamente sin restricciones de viabilidad de usuarios.`
      : `Modificación manual administrativa ${esServicioPasado ? '[SERVICIO HISTÓRICO/PASADO]' : '[SERVICIO PRESENTE/FUTURO]'} en fecha ${srvActual.fecha}, puesto "${puestoNombre}". Titular sustituido: ${personaAnteriorObj?.nombre || personaIdAnterior} -> ${nuevaPersona.nombre}. Motivo: ${motivo}. Registrado por: ${adminInfo.nombre}.`,
    cambios: [
      {
        campo: `${slotTipo}.personaIdReal`,
        anterior: personaIdAnterior,
        nuevo: nuevaPersonaId,
      },
    ],
  });

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cuadrante_updated'));
  }

  return {
    success: true,
    message: `Puesto "${puestoNombre}" actualizado con éxito para el día ${srvActual.fecha}${esServicioPasado ? ' (Servicio histórico)' : ''}.`,
    servicioActualizado: servicios[srvIndex],
  };
};

/**
 * Permuta directa administrativa entre un usuario (ROL 1 o ROL 2) que está de SERVICIO
 * y un usuario del mismo empleo que está de IMAGINARIA en una misma fecha concreta.
 * - Valida exclusivamente rol ADMIN, pertenencia de ambos al mismo empleo (ROL 1 o ROL 2),
 *   asignación respectiva en esa fecha a Servicio e Imaginaria y ausencia de asignaciones imposibles o duplicadas.
 * - Actualiza de forma puntual y atómica el servicio en caché, LocalStorage y Firestore,
 *   registrando la trazabilidad completa en auditoría.
 */
export const permutarServicioImaginariaAdmin = async (params: {
  cuadranteId: string;
  servicioId?: string;
  fecha: string;
  usuarioServicioId: string;
  usuarioImaginariaId: string;
  motivo?: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<{
  success: boolean;
  message: string;
  servicioActualizado?: ServicioDia;
}> => {
  assertNotImpersonating('permutarServicioImaginariaAdmin');
  const {
    cuadranteId,
    servicioId,
    fecha,
    usuarioServicioId,
    usuarioImaginariaId,
    motivo,
    personas,
    adminInfo,
  } = params;

  // 1. Verificación estricta de autorización de Administrador
  const esAdmin = Boolean(
    adminInfo &&
      (adminInfo.rol === 'ADMIN' ||
        adminInfo.rol === 'SUPER_ADMIN' ||
        adminInfo.uid?.startsWith('admin-') ||
        adminInfo.uid === 'admin-system')
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un usuario con rol ADMIN puede ejecutar la permuta directa Servicio ↔ Imaginaria.',
    };
  }

  if (!usuarioServicioId || !usuarioImaginariaId) {
    return {
      success: false,
      message: 'Debe seleccionar tanto el usuario en Servicio como el usuario en Imaginaria.',
    };
  }

  if (usuarioServicioId === usuarioImaginariaId) {
    return {
      success: false,
      message: 'Operación inválida: no se puede permutar un usuario consigo mismo.',
    };
  }

  // 2. Validar que ambos usuarios existen y pertenecen al mismo empleo (ROL 1 o ROL 2)
  const personaServicio = personas.find((p) => p.id === usuarioServicioId);
  const personaImaginaria = personas.find((p) => p.id === usuarioImaginariaId);

  if (!personaServicio || !personaImaginaria) {
    return {
      success: false,
      message: 'Uno o ambos usuarios seleccionados no existen en la plantilla.',
    };
  }

  if (personaServicio.empleo !== personaImaginaria.empleo) {
    return {
      success: false,
      message: `Validación denegada: Ambos usuarios deben pertenecer al mismo empleo (${personaServicio.empleo} vs ${personaImaginaria.empleo}).`,
    };
  }

  const empleo = personaServicio.empleo;
  if (empleo !== 'ROL 1' && empleo !== 'ROL 2') {
    return {
      success: false,
      message: 'Validación denegada: La permuta Servicio ↔ Imaginaria solo aplica a usuarios de ROL 1 o ROL 2.',
    };
  }

  const motivoFinal = motivo?.trim() || `Permuta directa administrativa Servicio ↔ Imaginaria (${empleo})`;

  // 3. Localizar el servicio de la fecha indicada
  const servicios = await getServiciosByCuadranteId(cuadranteId);
  if (MAINTENANCE_MODE && getServiciosLoadState(cuadranteId).status !== 'success') {
    return { success: false, message: 'No se han podido verificar los servicios en el servidor.' };
  }
  const srvIndex = servicios.findIndex(
    (s) => (servicioId && s.id === servicioId) || s.fecha === fecha
  );

  if (srvIndex === -1) {
    return {
      success: false,
      message: `No se encontró el servicio correspondiente a la fecha ${fecha}.`,
    };
  }

  const srvActual: ServicioDia = JSON.parse(JSON.stringify(servicios[srvIndex]));

  // 4. Validar que en esa fecha están asignados respectivamente a SERVICIO e IMAGINARIA según el rol
  let puestoServicioNombre = '';
  let slotTitularIndex = -1;

  if (empleo === 'ROL 1') {
    const titRol1 = srvActual.titulares?.rol1 || [];
    slotTitularIndex = titRol1.findIndex((t) => t?.personaIdReal === usuarioServicioId);

    if (slotTitularIndex === -1) {
      return {
        success: false,
        message: `El usuario ${personaServicio.nombre} no figura asignado de SERVICIO (ROL 1) en la fecha ${srvActual.fecha}.`,
      };
    }

    const slotImaginariaRol1 = srvActual.imaginarias?.rol1;
    if (!slotImaginariaRol1 || slotImaginariaRol1.personaIdReal !== usuarioImaginariaId) {
      return {
        success: false,
        message: `El usuario ${personaImaginaria.nombre} no figura asignado de IMAGINARIA (ROL 1) en la fecha ${srvActual.fecha}.`,
      };
    }

    puestoServicioNombre = slotTitularIndex === 0 ? 'ROL 1 Titular 1' : 'ROL 1 Titular 2';
  } else {
    const titRol2 = srvActual.titulares?.rol2 || [];
    slotTitularIndex = titRol2.findIndex((t) => t?.personaIdReal === usuarioServicioId);

    if (slotTitularIndex === -1) {
      return {
        success: false,
        message: `El usuario ${personaServicio.nombre} no figura asignado de SERVICIO (ROL 2) en la fecha ${srvActual.fecha}.`,
      };
    }

    const slotImaginariaRol2 = srvActual.imaginarias?.rol2;
    if (!slotImaginariaRol2 || slotImaginariaRol2.personaIdReal !== usuarioImaginariaId) {
      return {
        success: false,
        message: `El usuario ${personaImaginaria.nombre} no figura asignado de IMAGINARIA (ROL 2) en la fecha ${srvActual.fecha}.`,
      };
    }

    puestoServicioNombre = slotTitularIndex === 0 ? 'ROL 2 Titular 1' : 'ROL 2 Titular 2';
  }

  const nowIso = new Date().toISOString();

  // 5. Ejecutar el intercambio:
  // - El usuario que estaba de SERVICIO pasa a IMAGINARIA
  // - El usuario que estaba de IMAGINARIA pasa a SERVICIO
  const estadoAnterior = {
    servicioSlot: puestoServicioNombre,
    usuarioEnServicioId: usuarioServicioId,
    usuarioEnServicioNombre: personaServicio.nombre,
    usuarioEnImaginariaId: usuarioImaginariaId,
    usuarioEnImaginariaNombre: personaImaginaria.nombre,
  };

  if (empleo === 'ROL 1') {
    srvActual.titulares.rol1[slotTitularIndex] = {
      ...srvActual.titulares.rol1[slotTitularIndex],
      personaIdOriginal: usuarioImaginariaId,
      personaIdReal: usuarioImaginariaId,
      empleoRequerido: 'ROL 1',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };

    srvActual.imaginarias.rol1 = {
      ...srvActual.imaginarias.rol1,
      personaIdOriginal: usuarioServicioId,
      personaIdReal: usuarioServicioId,
      empleoRequerido: 'ROL 1',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };
  } else {
    srvActual.titulares.rol2[slotTitularIndex] = {
      ...srvActual.titulares.rol2[slotTitularIndex],
      personaIdOriginal: usuarioImaginariaId,
      personaIdReal: usuarioImaginariaId,
      empleoRequerido: 'ROL 2',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };

    srvActual.imaginarias.rol2 = {
      ...srvActual.imaginarias.rol2,
      personaIdOriginal: usuarioServicioId,
      personaIdReal: usuarioServicioId,
      empleoRequerido: 'ROL 2',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };
  }

  // 6. Validar que la operación no genera una asignación imposible o duplicada en el día
  const idsAsignadosEnDia = [
    srvActual.titulares?.rol1?.[0]?.personaIdReal,
    srvActual.titulares?.rol1?.[1]?.personaIdReal,
    srvActual.titulares?.rol2?.[0]?.personaIdReal,
    srvActual.titulares?.rol2?.[1]?.personaIdReal,
    srvActual.imaginarias?.rol1?.personaIdReal,
    srvActual.imaginarias?.rol2?.personaIdReal,
  ].filter(Boolean);

  if (idsAsignadosEnDia.length !== new Set(idsAsignadosEnDia).size) {
    return {
      success: false,
      message: `La operación generaría una asignación duplicada en la fecha ${srvActual.fecha}.`,
    };
  }

  srvActual.tieneModificacionesManuales = true;
  srvActual.ultimaActualizacion = nowIso;

  // 7. Actualizar métricas del cuadrante y persistir de forma consistente sin regenerar ningún motor
  const copiaServicios = [...servicios];
  copiaServicios[srvIndex] = srvActual;
  try {
    const confirmado = await confirmarEdicionUG(cuadranteId, servicios[srvIndex], srvActual, adminInfo.uid);
    servicios[srvIndex] = confirmado;
    memoryServiciosCache.set(cuadranteId, servicios);
    saveLocalCache();
  } catch (err: any) {
    return { success: false, message: /recarga|cambiado|incompleto|límite/i.test(String(err?.message))
      ? err.message : 'No se pudo confirmar la permuta. Comprueba el servicio antes de reintentar.' };
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cuadrante_updated'));
  }

  // 8. Registrar la operación en auditoría indicando administrador, fecha, usuarios afectados y estado anterior/posterior
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'REASIGNACION_ADMINISTRATIVA',
    cuadranteId,
    fechaAfectada: srvActual.fecha,
    personaIdOriginal: usuarioServicioId,
    personaIdReal: usuarioImaginariaId,
    personaNombre: `${personaServicio.nombre} ↔ ${personaImaginaria.nombre}`,
    motivo: motivoFinal,
    detalles: `PERMUTA DIRECTA ADMIN (SERVICIO ↔ IMAGINARIA ${empleo}) ejecutada por ${adminInfo.nombre} (${adminInfo.uid}) en fecha ${srvActual.fecha}. Usuarios afectados: ${estadoAnterior.usuarioEnServicioNombre} (${empleo}) y ${estadoAnterior.usuarioEnImaginariaNombre} (${empleo}). Estado anterior: [${estadoAnterior.usuarioEnServicioNombre}: SERVICIO (${estadoAnterior.servicioSlot}) | ${estadoAnterior.usuarioEnImaginariaNombre}: IMAGINARIA (${empleo})] -> Estado posterior: [${estadoAnterior.usuarioEnServicioNombre}: IMAGINARIA (${empleo}) | ${estadoAnterior.usuarioEnImaginariaNombre}: SERVICIO (${estadoAnterior.servicioSlot})]. Motivo: ${motivoFinal}.`,
    cambios: [
      {
        campo: `${empleo === 'ROL 1' ? 'titulares.rol1' : 'titulares.rol2'}[${slotTitularIndex}] (${puestoServicioNombre})`,
        anterior: `${personaServicio.nombre} (SERVICIO)`,
        nuevo: `${personaImaginaria.nombre} (SERVICIO)`,
      },
      {
        campo: `${empleo === 'ROL 1' ? 'imaginarias.rol1 (ROL 1 Imaginaria)' : 'imaginarias.rol2 (ROL 2 Imaginaria)'}`,
        anterior: `${personaImaginaria.nombre} (IMAGINARIA)`,
        nuevo: `${personaServicio.nombre} (IMAGINARIA)`,
      },
    ],
  });

  return {
    success: true,
    message: `Permuta Servicio ↔ Imaginaria (${empleo}) ejecutada con éxito para el día ${srvActual.fecha}: ${personaServicio.nombre} pasa a Imaginaria y ${personaImaginaria.nombre} pasa a Servicio.`,
    servicioActualizado: servicios[srvIndex],
  };
};

/** Alias retrocompatible para permutas exclusivas o históricas */
export const permutarServicioImaginariaRol2Admin = permutarServicioImaginariaAdmin;

/**
 * Guarda y propaga una modificación manual sobre un servicio diario de U.S..
 * Actualiza el servicio, recalcula métricas de equilibrio US, sincroniza la caché local y persiste en Firestore.
 */
async function confirmarEdicionUS(cuadranteId: string, original: any, editado: any, adminUid: string): Promise<any> {
  const refs = (await getDocsFromServer(collection(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios'))).docs.map(x => x.ref);
  const personasRefs = (await getDocsFromServer(collection(db, 'personas'))).docs.map(x => x.ref);
  if (refs.length > 366 || personasRefs.length > 400) throw new Error('El cuadrante o la plantilla exceden el límite seguro.');
  const masterRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
  return runTransaction(db, async tx => {
    const master = await tx.get(masterRef);
    const snapServicios = await Promise.all(refs.map(ref => tx.get(ref)));
    const snapPersonas = await Promise.all(personasRefs.map(ref => tx.get(ref)));
    if (!master.exists() || master.data().eliminadoLogico || master.data().estado !== 'CONFIRMADO') throw new Error('El cuadrante no está confirmado. Recarga antes de editar.');
    const m = master.data();
    const servicios = snapServicios.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id } as any));
    const dias = (Date.parse(`${m.fechaFin}T00:00:00Z`) - Date.parse(`${m.fechaInicio}T00:00:00Z`)) / 86400000 + 1;
    if (!Number.isInteger(dias) || dias < 1 || dias > 366 || servicios.length !== dias || new Set(servicios.map(s => s.fecha)).size !== dias ||
        servicios.some(s => s.fecha < m.fechaInicio || s.fecha > m.fechaFin)) throw new Error('El cuadrante está incompleto. Recarga antes de editar.');
    const idx = servicios.findIndex(s => s.id === original.id);
    if (idx < 0) throw new Error('El servicio no existe. Recarga antes de editar.');
    const confirmado = aplicarEdicionUSConfirmada(original, servicios[idx], editado);
    servicios[idx] = confirmado;
    const personas = snapPersonas.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id } as Persona))
      .filter(p => p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD');
    const metricas = calcularMetricasCuadranteUS(servicios, personas, m.configuracionUS?.ajusteHoras);
    for (const persona of personas) if (metricas.detallePorPersona?.[persona.id]) {
      metricas.detallePorPersona[persona.id].nombre = getCuadranteDisplayAlias(persona, 'US');
    }
    tx.update(refs.find(ref => ref.id === confirmado.id)!, sanitizeForFirestore(confirmado));
    tx.update(masterRef, sanitizeForFirestore({ metricasEquilibrioUS: metricas, metricasEquilibrio: metricas, metricasUS: metricas,
      fechaModificacion: new Date().toISOString(), modificadoPorUid: adminUid }));
    return confirmado;
  });
}

export const modificarServicioUSManual = async (params: {
  cuadranteId: string;
  servicioActualizado: any;
  servicioOriginal?: any;
  motivo?: string;
  personasUS: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<{
  success: boolean;
  message: string;
  servicioActualizado: any;
}> => {
  assertNotImpersonating('modificarServicioUSManual');
  const { cuadranteId, motivo = 'Modificación manual U.S.', personasUS, adminInfo, servicioOriginal } = params;
  let { servicioActualizado } = params;
  if (!servicioOriginal) {
    return { success: false, message: 'Recarga el servicio antes de editarlo.', servicioActualizado: null };
  }

  // 1. Verificación de autorización de Administrador
  const esAdmin = MAINTENANCE_MODE ? adminInfo?.rol === 'ADMIN' : Boolean(
    !adminInfo ||
      adminInfo.rol === 'ADMIN' ||
      adminInfo.uid?.startsWith('admin-') ||
      adminInfo.uid === 'admin-system' ||
      Boolean(adminInfo.uid) ||
      Boolean(adminInfo.nombre)
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un administrador autorizado puede modificar asignaciones de servicio de la U.S.',
      servicioActualizado: null,
    };
  }

  let servicios = MAINTENANCE_MODE
    ? await getServiciosByCuadranteId(cuadranteId)
    : memoryServiciosCache.get(cuadranteId);
  if (!servicios || (!MAINTENANCE_MODE && servicios.length === 0)) {
    servicios = await getServiciosByCuadranteId(cuadranteId);
  }
  if (MAINTENANCE_MODE && getServiciosLoadState(cuadranteId).status !== 'success') {
    return { success: false, message: 'No se han podido verificar los servicios en el servidor.', servicioActualizado: null };
  }

  const srvIndex = servicios.findIndex((s) => s.id === servicioActualizado.id || s.fecha === servicioActualizado.fecha);
  if (MAINTENANCE_MODE && srvIndex === -1) {
    return { success: false, message: 'El servicio no existe en el servidor; no se ha modificado nada.', servicioActualizado: null };
  }
  const serviciosActualizados = [...servicios];
  if (srvIndex !== -1) serviciosActualizados[srvIndex] = servicioActualizado;
  else serviciosActualizados.push(servicioActualizado);

  if (srvIndex === -1) return { success: false, message: 'El servicio no existe. Recarga antes de editar.', servicioActualizado: null };
  try {
    servicioActualizado = await confirmarEdicionUS(cuadranteId, servicioOriginal, servicioActualizado, adminInfo.uid);
    serviciosActualizados[srvIndex] = servicioActualizado;
    memoryServiciosCache.set(cuadranteId, serviciosActualizados);
    saveLocalCache();
  } catch (err: any) {
    return { success: false, message: /recarga|cambiado|incompleto|límite/i.test(String(err?.message))
      ? err.message : 'No se pudo confirmar el cambio. Comprueba el servicio antes de reintentar.', servicioActualizado: null };
  }

  try {
    await registrarAuditLog({
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      accion: 'MODIFICAR_SERVICIO_MANUAL',
      cuadranteId,
      fechaAfectada: servicioActualizado.fecha,
      personaIdOriginal: '',
      personaIdReal: '',
      personaNombre: 'U.S.',
      motivo,
      detalles: `Modificación manual del servicio U.S. en fecha ${servicioActualizado.fecha}. ${motivo}`,
      cambios: [],
    });
  } catch (e) {
    console.warn('Audit log diferido:', e);
  }

  // Notificación por correo a Personal con Excel del cambio (sellado criptográfico SHA-256 — R-05)
  try {
    const { computeDocumentContentHash, generateSecureRandomHex } = await import('../utils/cryptoHelper');
    const { sealDocumentoViaServer, getAuthSessionToken } = await import('./authClientService');
    const nonce = generateSecureRandomHex(6).toUpperCase();
    const documentoId = `doc-mod-us-${Date.now()}-${nonce.slice(0, 6)}`;
    const nowIso = new Date().toISOString();

    let docModUS: DocumentoCambioFirmado = {
      id: documentoId,
      solicitudId: `mod-us-${servicioActualizado.fecha}`,
      codigoVerificacion: '',
      tipoCambio: 'SERVICIO',
      tipoServicio: 'US',
      slotTipoA: 'diurno_1',
      cuadranteId,
      fechaEmision: nowIso,
      fechaServicioA: servicioActualizado.fecha,
      personaA: {
        id: 'US_ADMIN',
        nombre: 'Administración U.S.',
        empleo: 'ROL 1' as any,
        grupo: 'US_SEGURIDAD',
        firma: 'MODIFICACION_ADMIN_REGISTRADA',
        fechaFirma: nowIso,
      },
      personaB: {
        id: 'US_PERSONAL',
        nombre: 'Personal U.S. Afectado',
        empleo: 'ROL 2' as any,
        grupo: 'US_SEGURIDAD',
        firma: 'NOTIFICACION_EMITIDA',
        fechaFirma: nowIso,
      },
      autorizacionAdmin: {
        adminUid: adminInfo.uid,
        adminNombre: adminInfo.nombre,
        firma: `AUTORIZACION_ADMIN_${adminInfo.uid}_${nowIso}`,
        fechaAutorizacion: nowIso,
        resolucion: 'AUTORIZADO',
      },
      detalles: `Modificación del cuadrante U.S. en fecha ${servicioActualizado.fecha}. ${motivo || 'Ajuste operativo autorizado por administración.'}`,
      motivo: motivo || 'Modificación del servicio U.S.',
      versionDocumento: 2,
      nivelFirmaLegal: 'ACEPTACION_ELECTRONICA_INTERNA_NO_CUALIFICADA_EIDAS',
    };

    const sha256Mod = await computeDocumentContentHash({
      ...docModUS,
      personaA: { ...docModUS.personaA, firma: docModUS.personaA.firma || '' },
      personaB: { ...docModUS.personaB, firma: docModUS.personaB.firma || '' },
      autorizacionAdmin: { ...docModUS.autorizacionAdmin, firma: docModUS.autorizacionAdmin.firma || '' },
      motivo: docModUS.motivo || '',
    });

    let sealed = false;
    if (getAuthSessionToken()) {
      const serverSeal = await sealDocumentoViaServer(docModUS, 'US-CSV');
      if (serverSeal.success && serverSeal.documento) {
        docModUS = serverSeal.documento;
        sealed = true;
      }
    }
    if (!sealed) {
      docModUS.sha256Contenido = sha256Mod;
      docModUS.algoritmoIntegridad = 'SHA256-CANONICAL-v2';
      docModUS.selladoEnServidor = false;
      docModUS.codigoVerificacion = `US-CSV-${sha256Mod.slice(0, 12).toUpperCase()}-${nonce}`;
    }

    await registrarDocumentoFirmadoDirecto(docModUS);
  } catch (errEmail) {
    console.warn('[CuadranteUS] Error registrando diligencia de modificación U.S.:', errEmail);
  }

  return {
    success: true,
    message: `Servicio de U.S. del día ${servicioActualizado.fecha} guardado correctamente.`,
    servicioActualizado,
  };
};

/**
 * Aplica atómicamente un cambio de servicio (permuta o cesión autorizada) al cuadrante.
 * Actualiza el servicio principal y, si existe servicio de devolución acordado, también este último.
 */
export const aplicarCambioServiciosAutorizado = async (params: {
  cuadranteId: string;
  solicitud: any;
  codigoVerificacion: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string };
  serviciosActuales?: ServicioDia[];
}): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('aplicarCambioServiciosAutorizado');
  const { cuadranteId, solicitud, codigoVerificacion, personas, adminInfo, serviciosActuales } = params;

  let servicios = serviciosActuales || memoryServiciosCache.get(cuadranteId);
  if (!servicios || servicios.length === 0) {
    servicios = await getServiciosByCuadranteId(cuadranteId);
  }

  const copiaServicios: ServicioDia[] = servicios ? JSON.parse(JSON.stringify(servicios)) : [];
  // No sustituir una plaza por índice o por titular histórico cuando ya está
  // ocupada por otra persona. Este control no reemplaza una transacción.
  const puestos = validarPuestosCambio(solicitud, copiaServicios);
  if (!puestos.valido) return { success: false, message: puestos.motivo || 'No se pudieron verificar los puestos acordados.' };

  // 1. Aplicar cambio en el servicio principal
  let srvIndex = copiaServicios.findIndex((s) => s.id === solicitud.servicioId || s.fecha === solicitud.fechaServicio);
  if (srvIndex === -1) {
    const unidadUS =
      solicitud.tipoServicio === 'US' ||
      Boolean(solicitud.destinatarioGrupo?.includes('US') || solicitud.solicitanteGrupo?.includes('US')) ||
      cuadranteId.includes('-us-');
    const cList = await getCuadrantes({ tipoServicio: unidadUS ? 'US' : 'GUARDIA' });
    const cMatch =
      cList.find((c) => c.id === cuadranteId && c.fechaInicio <= solicitud.fechaServicio && c.fechaFin >= solicitud.fechaServicio) ||
      cList.find((c) => c.fechaInicio <= solicitud.fechaServicio && c.fechaFin >= solicitud.fechaServicio && c.estado === 'CONFIRMADO') ||
      cList.find((c) => c.fechaInicio <= solicitud.fechaServicio && c.fechaFin >= solicitud.fechaServicio);
    if (cMatch) {
      const srvsExtra = await getServiciosByCuadranteId(cMatch.id);
      copiaServicios.push(...JSON.parse(JSON.stringify(srvsExtra)));
      srvIndex = copiaServicios.findIndex(
        (s) => s.id === solicitud.servicioId || s.fecha === solicitud.fechaServicio
      );
    }
  }

  if (srvIndex === -1) {
    return { success: false, message: `No se localizó el servicio de fecha ${solicitud.fechaServicio}.` };
  }

  const srvActual = { ...copiaServicios[srvIndex] } as any;
  const motivoPrincipal = `PERMUTA AUTORIZADA (${codigoVerificacion}): ${solicitud.solicitanteNombre} cede a ${solicitud.destinatarioNombre}. Motivo: ${solicitud.motivo || 'Acuerdo mutuo'}`;

  const isUS = srvActual.diurno !== undefined || (srvActual.titulares === undefined && (cuadranteId.includes('-us-') || solicitud.tipoServicio === 'US'));

  // Buscar dónde está asignado el solicitante en este servicio
  let slotPrincipalAsignado = false;

  if (isUS) {
    // Manejo de cuadrante US
    const dTit = srvActual.diurno?.titulares || [];
    const nTit = srvActual.nocturno?.titulares || [];

    if (dTit[0] && (dTit[0].personaIdReal === solicitud.solicitantePersonaId)) {
      dTit[0] = { ...dTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (dTit[1] && (dTit[1].personaIdReal === solicitud.solicitantePersonaId)) {
      dTit[1] = { ...dTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (nTit[0] && (nTit[0].personaIdReal === solicitud.solicitantePersonaId)) {
      nTit[0] = { ...nTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (nTit[1] && (nTit[1].personaIdReal === solicitud.solicitantePersonaId)) {
      nTit[1] = { ...nTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (srvActual.imaginaria && (srvActual.imaginaria.personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.imaginaria = { ...srvActual.imaginaria, personaIdReal: solicitud.destinatarioPersonaId };
      slotPrincipalAsignado = true;
    }

    if (!slotPrincipalAsignado && solicitud.slotTipo) {
      if (solicitud.slotTipo === 'diurno_1' && dTit[0]) {
        dTit[0] = { ...dTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'diurno_2' && dTit[1]) {
        dTit[1] = { ...dTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'nocturno_1' && nTit[0]) {
        nTit[0] = { ...nTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'nocturno_2' && nTit[1]) {
        nTit[1] = { ...nTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'imaginaria_us' && srvActual.imaginaria) {
        srvActual.imaginaria = { ...srvActual.imaginaria, personaIdReal: solicitud.destinatarioPersonaId };
      }
    }
  } else {
    // Manejo de cuadrante 24h tradicional
    if (srvActual.titulares?.rol1?.[0] && (srvActual.titulares.rol1[0].personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol1[0] = {
        ...srvActual.titulares.rol1[0],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.titulares?.rol1?.[1] && (srvActual.titulares.rol1[1].personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol1[1] = {
        ...srvActual.titulares.rol1[1],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.titulares?.rol2?.[0] && (srvActual.titulares.rol2[0].personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol2[0] = {
        ...srvActual.titulares.rol2[0],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.titulares?.rol2?.[1] && (srvActual.titulares.rol2[1].personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol2[1] = {
        ...srvActual.titulares.rol2[1],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.imaginarias?.rol1 && (srvActual.imaginarias.rol1.personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.imaginarias.rol1 = {
        ...srvActual.imaginarias.rol1,
        personaIdReal: solicitud.destinatarioPersonaId,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.imaginarias?.rol2 && (srvActual.imaginarias.rol2.personaIdReal === solicitud.solicitantePersonaId)) {
      srvActual.imaginarias.rol2 = {
        ...srvActual.imaginarias.rol2,
        personaIdReal: solicitud.destinatarioPersonaId,
      };
      slotPrincipalAsignado = true;
    }

    // Si no se encontró por ID exacto, aplicar según slotTipo o puesto solicitado
    if (!slotPrincipalAsignado) {
      const slotTipo: SlotServicioTipo = solicitud.slotTipo || (solicitud.puesto === 'ROL 1' ? 'rol1_1' : 'rol2_1');
      if ((slotTipo === 'rol1_1' || slotTipo === 'rol1_2') && srvActual.titulares?.rol1?.[0]) {
        const cIdx = slotTipo === 'rol1_2' && srvActual.titulares.rol1[1] ? 1 : 0;
        srvActual.titulares.rol1[cIdx] = {
          ...srvActual.titulares.rol1[cIdx],
          personaIdReal: solicitud.destinatarioPersonaId,
          tipoOrigen: 'MODIFICADO_MANUAL',
          motivoCambio: motivoPrincipal,
        };
      } else if ((slotTipo === 'rol2_1' || slotTipo === 'rol2_2') && srvActual.titulares?.rol2?.[0]) {
        const sIdx = slotTipo === 'rol2_2' && srvActual.titulares.rol2[1] ? 1 : 0;
        srvActual.titulares.rol2[sIdx] = {
          ...srvActual.titulares.rol2[sIdx],
          personaIdReal: solicitud.destinatarioPersonaId,
          tipoOrigen: 'MODIFICADO_MANUAL',
          motivoCambio: motivoPrincipal,
        };
      } else if (slotTipo === 'imaginaria_rol1' && srvActual.imaginarias?.rol1) {
        srvActual.imaginarias.rol1 = {
          ...srvActual.imaginarias.rol1,
          personaIdReal: solicitud.destinatarioPersonaId,
        };
      } else if (slotTipo === 'imaginaria_rol2' && srvActual.imaginarias?.rol2) {
        srvActual.imaginarias.rol2 = {
          ...srvActual.imaginarias.rol2,
          personaIdReal: solicitud.destinatarioPersonaId,
        };
      }
    }
  }
  copiaServicios[srvIndex] = srvActual;

  // 2. Si hay servicio de devolución pactado, aplicar la contraprestación
  let srvDevIndex = -1;
  let srvDevActual: any = null;
  if (solicitud.servicioDevolucionFecha) {
    srvDevIndex = copiaServicios.findIndex(
      (s) => (solicitud.servicioDevolucionId && s.id === solicitud.servicioDevolucionId) || s.fecha === solicitud.servicioDevolucionFecha
    );
    if (srvDevIndex === -1) {
      const cList = await getCuadrantes({ tipoServicio: isUS ? 'US' : 'GUARDIA' });
      const cMatchDev = cList.find(
        (c) =>
          c.fechaInicio <= solicitud.servicioDevolucionFecha &&
          c.fechaFin >= solicitud.servicioDevolucionFecha
      );
      if (cMatchDev) {
        const srvsDev = await getServiciosByCuadranteId(cMatchDev.id);
        copiaServicios.push(...JSON.parse(JSON.stringify(srvsDev)));
        srvDevIndex = copiaServicios.findIndex(
          (s) =>
            (solicitud.servicioDevolucionId && s.id === solicitud.servicioDevolucionId) ||
            s.fecha === solicitud.servicioDevolucionFecha
        );
      }
    }
    if (srvDevIndex !== -1) {
      // Si la devolución es el MISMO servicio (permuta U.S. Diurno ↔ Nocturno
      // del mismo día, o Servicio ↔ Imaginaria U.G. del mismo día), hay que
      // aplicar la contraprestación sobre el objeto ya modificado del servicio
      // principal; de lo contrario se parte de una copia previa y se revierte
      // el primer cambio al guardar.
      const srvDevEsElPrincipal = srvDevIndex === srvIndex;
      srvDevActual = srvDevEsElPrincipal
        ? srvActual
        : { ...copiaServicios[srvDevIndex] };
      const motivoDevolucion = `PERMUTA AUTORIZADA (${codigoVerificacion}): Devolución acordada de ${solicitud.destinatarioNombre} a ${solicitud.solicitanteNombre}`;

      let slotDevAsignado = false;

      if (srvDevEsElPrincipal) {
        // Permuta dentro del mismo servicio/día (U.S. Diurno ↔ Nocturno o
        // U.G. Servicio ↔ Imaginaria): la devolución se aplica por el slot
        // pactado, no buscando al destinatario, porque el servicio principal
        // ya fue reasignado en el objeto consolidado.
        const slotDevTipo: SlotServicioTipo | undefined = solicitud.servicioDevolucionSlot;
        if (isUS) {
          const dDevTit = srvDevActual.diurno?.titulares || [];
          const nDevTit = srvDevActual.nocturno?.titulares || [];
          if (slotDevTipo === 'diurno_1' && dDevTit[0]) {
            dDevTit[0] = { ...dDevTit[0], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
            slotDevAsignado = true;
          } else if (slotDevTipo === 'diurno_2' && dDevTit[1]) {
            dDevTit[1] = { ...dDevTit[1], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
            slotDevAsignado = true;
          } else if (slotDevTipo === 'nocturno_1' && nDevTit[0]) {
            nDevTit[0] = { ...nDevTit[0], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
            slotDevAsignado = true;
          } else if (slotDevTipo === 'nocturno_2' && nDevTit[1]) {
            nDevTit[1] = { ...nDevTit[1], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
            slotDevAsignado = true;
          } else if (slotDevTipo === 'imaginaria_us' && srvDevActual.imaginaria) {
            srvDevActual.imaginaria = { ...srvDevActual.imaginaria, personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
            slotDevAsignado = true;
          }
        } else {
          if ((slotDevTipo === 'rol1_1' || slotDevTipo === 'rol1_2') && srvDevActual.titulares?.rol1?.[0]) {
            const idx = slotDevTipo === 'rol1_2' && srvDevActual.titulares.rol1[1] ? 1 : 0;
            srvDevActual.titulares.rol1[idx] = {
              ...srvDevActual.titulares.rol1[idx],
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
            slotDevAsignado = true;
          } else if ((slotDevTipo === 'rol2_1' || slotDevTipo === 'rol2_2') && srvDevActual.titulares?.rol2?.[0]) {
            const idx = slotDevTipo === 'rol2_2' && srvDevActual.titulares.rol2[1] ? 1 : 0;
            srvDevActual.titulares.rol2[idx] = {
              ...srvDevActual.titulares.rol2[idx],
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
            slotDevAsignado = true;
          } else if ((slotDevTipo === 'imaginaria_rol1' || slotDevTipo === 'rol1_imag') && srvDevActual.imaginarias?.rol1) {
            srvDevActual.imaginarias.rol1 = {
              ...srvDevActual.imaginarias.rol1,
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
            slotDevAsignado = true;
          } else if ((slotDevTipo === 'imaginaria_rol2' || slotDevTipo === 'rol2_imag') && srvDevActual.imaginarias?.rol2) {
            srvDevActual.imaginarias.rol2 = {
              ...srvDevActual.imaginarias.rol2,
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
            slotDevAsignado = true;
          }
        }
      } else if (isUS) {
        const dDevTit = srvDevActual.diurno?.titulares || [];
        const nDevTit = srvDevActual.nocturno?.titulares || [];

        if (dDevTit[0] && (dDevTit[0].personaIdReal === solicitud.destinatarioPersonaId)) {
          dDevTit[0] = { ...dDevTit[0], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (dDevTit[1] && (dDevTit[1].personaIdReal === solicitud.destinatarioPersonaId)) {
          dDevTit[1] = { ...dDevTit[1], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (nDevTit[0] && (nDevTit[0].personaIdReal === solicitud.destinatarioPersonaId)) {
          nDevTit[0] = { ...nDevTit[0], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (nDevTit[1] && (nDevTit[1].personaIdReal === solicitud.destinatarioPersonaId)) {
          nDevTit[1] = { ...nDevTit[1], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (srvDevActual.imaginaria && (srvDevActual.imaginaria.personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.imaginaria = { ...srvDevActual.imaginaria, personaIdReal: solicitud.solicitantePersonaId };
          slotDevAsignado = true;
        }

        if (!slotDevAsignado && solicitud.servicioDevolucionSlot) {
          if (solicitud.servicioDevolucionSlot === 'imaginaria_us' && srvDevActual.imaginaria) {
            srvDevActual.imaginaria = { ...srvDevActual.imaginaria, personaIdReal: solicitud.solicitantePersonaId };
            slotDevAsignado = true;
          }
        }
      } else {
        if (srvDevActual.titulares?.rol1?.[0] && (srvDevActual.titulares.rol1[0].personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol1[0] = {
            ...srvDevActual.titulares.rol1[0],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.titulares?.rol1?.[1] && (srvDevActual.titulares.rol1[1].personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol1[1] = {
            ...srvDevActual.titulares.rol1[1],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.titulares?.rol2?.[0] && (srvDevActual.titulares.rol2[0].personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol2[0] = {
            ...srvDevActual.titulares.rol2[0],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.titulares?.rol2?.[1] && (srvDevActual.titulares.rol2[1].personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol2[1] = {
            ...srvDevActual.titulares.rol2[1],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.imaginarias?.rol1 && (srvDevActual.imaginarias.rol1.personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.imaginarias.rol1 = {
            ...srvDevActual.imaginarias.rol1,
            personaIdReal: solicitud.solicitantePersonaId,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.imaginarias?.rol2 && (srvDevActual.imaginarias.rol2.personaIdReal === solicitud.destinatarioPersonaId)) {
          srvDevActual.imaginarias.rol2 = {
            ...srvDevActual.imaginarias.rol2,
            personaIdReal: solicitud.solicitantePersonaId,
          };
          slotDevAsignado = true;
        }

        if (!slotDevAsignado) {
          const slotDevTipo: SlotServicioTipo =
            solicitud.servicioDevolucionSlot || (solicitud.destinatarioEmpleo === 'ROL 1' ? 'rol1_1' : 'rol2_1');
          if ((slotDevTipo === 'rol1_1' || slotDevTipo === 'rol1_2') && srvDevActual.titulares?.rol1?.[0]) {
            const cIdx = slotDevTipo === 'rol1_2' && srvDevActual.titulares.rol1[1] ? 1 : 0;
            srvDevActual.titulares.rol1[cIdx] = {
              ...srvDevActual.titulares.rol1[cIdx],
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
          } else if ((slotDevTipo === 'rol2_1' || slotDevTipo === 'rol2_2') && srvDevActual.titulares?.rol2?.[0]) {
            const sIdx = slotDevTipo === 'rol2_2' && srvDevActual.titulares.rol2[1] ? 1 : 0;
            srvDevActual.titulares.rol2[sIdx] = {
              ...srvDevActual.titulares.rol2[sIdx],
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
          } else if (slotDevTipo === 'imaginaria_rol1' && srvDevActual.imaginarias?.rol1) {
            srvDevActual.imaginarias.rol1 = {
              ...srvDevActual.imaginarias.rol1,
              personaIdReal: solicitud.solicitantePersonaId,
            };
          } else if (slotDevTipo === 'imaginaria_rol2' && srvDevActual.imaginarias?.rol2) {
            srvDevActual.imaginarias.rol2 = {
              ...srvDevActual.imaginarias.rol2,
              personaIdReal: solicitud.solicitantePersonaId,
            };
          }
        }
      }

      if (srvDevEsElPrincipal) {
        // Consolidar ambos lados de la permuta en el mismo día sobre el
        // servicio principal ya actualizado.
        Object.assign(srvActual, srvDevActual);
        copiaServicios[srvIndex] = srvActual;
      } else {
        copiaServicios[srvDevIndex] = srvDevActual;
      }
    }
  }

  // 3. Comprobar que en los días modificados no se duplica la misma persona
  const verificarDuplicadosDia = (srv: any) => {
    if (isUS) {
      const ids = [
        ...(srv.diurno?.titulares || []).map((t: any) => t?.personaIdReal),
        ...(srv.nocturno?.titulares || []).map((t: any) => t?.personaIdReal),
        srv.imaginaria?.personaIdReal,
      ].filter(Boolean);
      const setIds = new Set(ids);
      return ids.length === setIds.size;
    }
    const ids = [
      ...(srv.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srv.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
      srv.imaginarias?.rol1?.personaIdReal,
      srv.imaginarias?.rol2?.personaIdReal,
    ].filter(Boolean);
    const setIds = new Set(ids);
    return ids.length === setIds.size;
  };

  if (!verificarDuplicadosDia(srvActual)) {
    return {
      success: false,
      message: `El cambio solicitado generaría una duplicidad de puestos para el día ${srvActual.fecha}.`,
    };
  }
  if (srvDevActual && !verificarDuplicadosDia(srvDevActual)) {
    return {
      success: false,
      message: `La devolución pactada generaría una duplicidad de puestos para el día ${srvDevActual.fecha}.`,
    };
  }

  // Determinar los cuadrantes reales donde reside cada servicio modificado (estrictamente dentro de la misma unidad)
  const esCuadranteMismaUnidad = (c: CuadranteMaestro) => {
    const cEsUS = c.tipoServicio === 'US' || c.id?.includes('-us-') || Boolean(c.configuracionUS);
    return isUS ? cEsUS : !cEsUS;
  };

  const buscarCuadranteParaFecha = (fecha: string, idPreferido?: string | null) => {
    if (idPreferido) {
      const pref = memoryCuadrantesCache.find(
        (c) => c.id === idPreferido && esCuadranteMismaUnidad(c) && c.fechaInicio <= fecha && c.fechaFin >= fecha
      );
      if (pref) return pref;
    }
    return (
      memoryCuadrantesCache.find(
        (c) => esCuadranteMismaUnidad(c) && c.fechaInicio <= fecha && c.fechaFin >= fecha && c.estado === 'CONFIRMADO'
      ) ||
      memoryCuadrantesCache.find(
        (c) => esCuadranteMismaUnidad(c) && c.fechaInicio <= fecha && c.fechaFin >= fecha
      )
    );
  };

  let targetCidA = srvActual.cuadranteId || cuadranteId;
  const cMatchA = buscarCuadranteParaFecha(srvActual.fecha, targetCidA);
  if (cMatchA) {
    targetCidA = cMatchA.id;
  }
  srvActual.cuadranteId = targetCidA;

  let targetCidB = srvDevActual ? (srvDevActual.cuadranteId || targetCidA) : null;
  if (srvDevActual) {
    const cMatchB = buscarCuadranteParaFecha(srvDevActual.fecha, targetCidB);
    if (cMatchB) {
      targetCidB = cMatchB.id;
    }
    srvDevActual.cuadranteId = targetCidB!;
  }
  const srvDevComparteServicioPrincipal = Boolean(
    srvDevActual && srvDevIndex === srvIndex
  );
  if (srvDevComparteServicioPrincipal) {
    // Una única escritura del servicio consolidado evita pisar el cambio.
    targetCidB = targetCidA;
    srvDevActual.cuadranteId = targetCidA;
    Object.assign(srvActual, srvDevActual);
    copiaServicios[srvIndex] = srvActual;
  }

  // 4. Guardar en memoria y persistir localmente para cada cuadrante
  const filtrarPorUnidad = (lista: ServicioDia[]) =>
    lista.filter((s: any) => (isUS ? s?.diurno !== undefined : s?.titulares !== undefined));

  // Cuadrante A
  let srvsA = filtrarPorUnidad(memoryServiciosCache.get(targetCidA) || []);
  if (srvsA.length === 0) {
    srvsA = filtrarPorUnidad(
      copiaServicios.filter((s) => s.cuadranteId === targetCidA || (!s.cuadranteId && targetCidA === cuadranteId))
    );
  }
  const idxA = srvsA.findIndex((s) => s.id === srvActual.id || s.fecha === srvActual.fecha);
  if (idxA !== -1) {
    srvsA[idxA] = { ...srvActual };
  } else {
    srvsA.push({ ...srvActual });
  }
  memoryServiciosCache.set(targetCidA, srvsA);

  const cuadranteA = memoryCuadrantesCache.find((c) => c.id === targetCidA && esCuadranteMismaUnidad(c));
  if (cuadranteA) {
    if (isUS) {
      cuadranteA.metricasEquilibrioUS = calcularMetricasCuadranteUS(srvsA as any, personas);
    } else {
      cuadranteA.metricasEquilibrio = calcularMetricasCuadrante(srvsA, personas);
    }
    cuadranteA.fechaModificacion = new Date().toISOString();
    cuadranteA.modificadoPorUid = adminInfo.uid;
  }

  // Cuadrante B (si hay devolución)
  let cuadranteB: CuadranteMaestro | undefined;
  if (srvDevActual && targetCidB) {
    let srvsB = targetCidB === targetCidA ? srvsA : filtrarPorUnidad(memoryServiciosCache.get(targetCidB) || []);
    if (srvsB.length === 0) {
      srvsB = filtrarPorUnidad(copiaServicios.filter((s) => s.cuadranteId === targetCidB));
    }
    const idxB = srvsB.findIndex((s) => s.id === srvDevActual.id || s.fecha === srvDevActual.fecha);
    if (idxB !== -1) {
      srvsB[idxB] = { ...srvDevActual };
    } else {
      srvsB.push({ ...srvDevActual });
    }
    memoryServiciosCache.set(targetCidB, srvsB);

    if (targetCidB !== targetCidA) {
      cuadranteB = memoryCuadrantesCache.find((c) => c.id === targetCidB && esCuadranteMismaUnidad(c));
      if (cuadranteB) {
        if (isUS) {
          cuadranteB.metricasEquilibrioUS = calcularMetricasCuadranteUS(srvsB as any, personas);
        } else {
          cuadranteB.metricasEquilibrio = calcularMetricasCuadrante(srvsB, personas);
        }
        cuadranteB.fechaModificacion = new Date().toISOString();
        cuadranteB.modificadoPorUid = adminInfo.uid;
      }
    }
  }

  // También actualizar el cuadranteId original si era distinto de targetCidA y targetCidB
  if (cuadranteId !== targetCidA && cuadranteId !== targetCidB) {
    memoryServiciosCache.set(cuadranteId, copiaServicios);
  }

  if (serviciosActuales) {
    const curA = serviciosActuales.findIndex((s) => s.id === srvActual.id || s.fecha === srvActual.fecha);
    if (curA !== -1) Object.assign(serviciosActuales[curA], srvActual);
    if (srvDevActual) {
      const curB = serviciosActuales.findIndex((s) => s.id === srvDevActual.id || s.fecha === srvDevActual.fecha);
      if (curB !== -1) Object.assign(serviciosActuales[curB], srvDevActual);
    }
  }

  saveLocalCache();

  // 5. Persistir en Firestore de forma atómica
  try {
    const batch = writeBatch(db);
    const srvRef = doc(db, CUADRANTES_COLLECTION, targetCidA, 'servicios', srvActual.id);
    batch.update(srvRef, sanitizeForFirestore({ ...srvActual }));

    if (cuadranteA) {
      const cuadranteRefA = doc(db, CUADRANTES_COLLECTION, targetCidA);
      batch.update(cuadranteRefA, sanitizeForFirestore({
        ...(cuadranteA?.metricasEquilibrio ? { metricasEquilibrio: cuadranteA.metricasEquilibrio } : {}),
        ...(cuadranteA?.metricasEquilibrioUS ? { metricasEquilibrioUS: cuadranteA.metricasEquilibrioUS } : {}),
        fechaModificacion: new Date().toISOString(),
        modificadoPorUid: adminInfo.uid,
      }));
    }

    if (srvDevActual && targetCidB && !srvDevComparteServicioPrincipal) {
      const srvDevRef = doc(db, CUADRANTES_COLLECTION, targetCidB, 'servicios', srvDevActual.id);
      batch.update(srvDevRef, sanitizeForFirestore({ ...srvDevActual }));

      if (cuadranteB && targetCidB !== targetCidA) {
        const cuadranteRefB = doc(db, CUADRANTES_COLLECTION, targetCidB);
        batch.update(cuadranteRefB, sanitizeForFirestore({
          ...(cuadranteB?.metricasEquilibrio ? { metricasEquilibrio: cuadranteB.metricasEquilibrio } : {}),
          ...(cuadranteB?.metricasEquilibrioUS ? { metricasEquilibrioUS: cuadranteB.metricasEquilibrioUS } : {}),
          fechaModificacion: new Date().toISOString(),
          modificadoPorUid: adminInfo.uid,
        }));
      }
    }

    await batch.commit();
  } catch (err: any) {
    console.warn('Persistencia Firestore diferida:', err.message || err);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cuadrante_updated'));
  }

  return {
    success: true,
    message: 'Servicios del cuadrante actualizados y recalculados con éxito.',
  };
};

/**
 * Aplica la activación de cobertura de imaginaria por ausencia sobrevenida del titular.
 * - Preserva personaIdOriginal con el titular ausente.
 * - Establece personaIdReal con el imaginaria aceptante.
 * - Marca estadoAsignacion = 'CUBIERTO_POR_IMAGINARIA'.
 * - Actualiza caché en memoria, localStorage y Firestore.
 */
export const aplicarCoberturaBajaServicio = async (params: {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  titularPersonaId: string;
  imaginariaPersonaId: string;
  motivo: string;
}): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('aplicarCoberturaBajaServicio');
  const { cuadranteId, servicioId, fechaServicio, titularPersonaId, imaginariaPersonaId, motivo } = params;

  let servicios = memoryServiciosCache.get(cuadranteId);
  if (!servicios || servicios.length === 0) {
    servicios = await getServiciosByCuadranteId(cuadranteId);
  }

  if (!servicios || servicios.length === 0) {
    return { success: false, message: 'No se encontraron servicios para el cuadrante.' };
  }

  const copiaServicios: ServicioDia[] = JSON.parse(JSON.stringify(servicios));
  const srvIndex = copiaServicios.findIndex((s) => s.id === servicioId || s.fecha === fechaServicio);
  if (srvIndex === -1) {
    return { success: false, message: `No se localizó el servicio de fecha ${fechaServicio}.` };
  }

  const srv = { ...copiaServicios[srvIndex] };
  let slotModificado = false;

  // Buscar en titulares
  for (let i = 0; i < srv.titulares.rol1.length; i++) {
    const slot = srv.titulares.rol1[i];
    if (slot && (slot.personaIdReal === titularPersonaId || slot.personaIdOriginal === titularPersonaId)) {
      srv.titulares.rol1[i] = {
        ...slot,
        personaIdReal: imaginariaPersonaId,
        estadoAsignacion: 'CUBIERTO_POR_IMAGINARIA',
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivo,
        fechaModificacion: new Date().toISOString(),
      };
      slotModificado = true;
      break;
    }
  }

  if (!slotModificado) {
    for (let i = 0; i < srv.titulares.rol2.length; i++) {
      const slot = srv.titulares.rol2[i];
      if (slot && (slot.personaIdReal === titularPersonaId || slot.personaIdOriginal === titularPersonaId)) {
        srv.titulares.rol2[i] = {
          ...slot,
          personaIdReal: imaginariaPersonaId,
          estadoAsignacion: 'CUBIERTO_POR_IMAGINARIA',
          tipoOrigen: 'MODIFICADO_MANUAL',
          motivoCambio: motivo,
          fechaModificacion: new Date().toISOString(),
        };
        slotModificado = true;
        break;
      }
    }
  }

  srv.tieneModificacionesManuales = true;
  srv.ultimaActualizacion = new Date().toISOString();
  copiaServicios[srvIndex] = srv;

  memoryServiciosCache.set(cuadranteId, copiaServicios);
  saveLocalCache();

  try {
    const srvRef = doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', srv.id);
    await updateDoc(srvRef, { ...srv });
  } catch (err: any) {
    console.warn('Persistencia Firestore de cobertura diferida:', err.message || err);
  }

  return {
    success: true,
    message: 'Cobertura aplicada correctamente en el cuadrante general.',
  };
};

/**
 * Regenera un cuadrante maestro 100% limpio para la U.G.
 * - Elimina cualquier cambio residual, permuta o baja previa.
 * - Aplica la rotación 09:00 a 09:00 (24h) entre los 11 ROL 1 y 11 ROL 2.
 * - Establece todos los slots como programados y asignados automáticamente.
 */
export const regenerarCuadranteLimpioUG = async (
  personasNuevas: Persona[],
  adminInfo: { uid: string; nombre: string }
): Promise<{ success: boolean; cuadranteId?: string; message: string }> => {
  assertNotImpersonating('regenerarCuadranteLimpioUG');
  const personasGuardia = personasNuevas.filter(
    (p) => p.activo && p.tipoServicio !== 'US' && p.grupo !== 'US_SEGURIDAD'
  );

  const simGuardia = generarSimulacionCuadrante({
    nombre: 'Cuadrante Guardias Sep 2026 - Feb 2027',
    cicloId: 'ciclo-2026-2027',
    fechaInicio: '2026-09-01',
    fechaFin: '2027-02-28',
    personasActivas: personasGuardia,
    creadoPorUid: adminInfo.uid,
    creadoPorNombre: adminInfo.nombre,
  });

  const cuadranteGuardia: CuadranteMaestro = {
    ...simGuardia.cuadrante,
    id: `cuadrante-ug-${Date.now()}`,
    tipoServicio: 'GUARDIA',
    grupoId: 'GUARDIA',
    estado: 'CONFIRMADO',
    fechaCreacion: new Date().toISOString(),
    creadoPorUid: adminInfo.uid,
    creadoPorNombre: adminInfo.nombre,
  };

  // No anunciar ni publicar el cuadrante local antes de confirmar todos los
  // lotes. Una interrupción puede haber archivado o creado datos parciales.
  const afectados = [cuadranteGuardia.id];

  try {
    // NC-10: Archivar lógicamente cuadrantes U.G. anteriores para evitar duplicados sin borrado físico
    const colRef = collection(db, CUADRANTES_COLLECTION);
    const snap = await getDocsFromServer(colRef);
    const nowArch = new Date().toISOString();
    for (const d of snap.docs) {
      const data = d.data() as CuadranteMaestro;
      const dataTipo = data.tipoServicio || (data.id?.includes('-us-') || (data as any).configuracionUS ? 'US' : 'GUARDIA');
      if (dataTipo === 'GUARDIA' && d.id !== cuadranteGuardia.id) {
        afectados.push(d.id);
        await setDoc(
          d.ref,
          { eliminadoLogico: true, estado: 'ARCHIVADO', eliminadoEn: nowArch },
          { merge: true }
        );
      }
    }

    const batch = writeBatch(db);
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteGuardia.id);
    batch.set(docRef, sanitizeForFirestore(cuadranteGuardia));
    await batch.commit();

    const chunkSize = 400;
    for (let i = 0; i < simGuardia.servicios.length; i += chunkSize) {
      const chunkBatch = writeBatch(db);
      const chunk = simGuardia.servicios.slice(i, i + chunkSize);
      chunk.forEach((srv) => {
        const srvRef = doc(db, CUADRANTES_COLLECTION, cuadranteGuardia.id, 'servicios', srv.id);
        chunkBatch.set(srvRef, srv);
      });
      await chunkBatch.commit();
    }
  } catch (e) {
    console.warn('Error guardando nuevo cuadrante limpio en Firestore:', e);
    try { await invalidarCuadrantesTrasCambio(afectados); } catch { /* La confirmación sigue siendo incierta. */ }
    return { success: false, message: 'No se pudo completar la regeneración. Algunas escrituras pueden haberse aplicado; revisa los cuadrantes y el respaldo antes de reintentar.' };
  }
  try { await invalidarCuadrantesTrasCambio(afectados); }
  catch (e) { console.warn('Regeneración confirmada; recarga la vista del cuadrante.', e); }

  return {
    success: true,
    cuadranteId: cuadranteGuardia.id,
    message: 'Cuadrante limpio generado y confirmado correctamente para los 22 usuarios.',
  };
};

/**
 * Propaga la modificación del nombre o datos de un usuario a todos los cuadrantes y servicios en memoria y almacenamiento.
 */
export const propagarCambioPersonaEnCuadrantes = (
  personaId: string,
  nuevoNombre: string,
  nuevoEmpleo?: string
): void => {
  // 1. Actualizar métricas individuales en cuadrantes maestros
  memoryCuadrantesCache.forEach((cuadrante) => {
    if (cuadrante.metricasEquilibrio?.detallePorPersona) {
      const m = cuadrante.metricasEquilibrio.detallePorPersona[personaId];
      if (m) {
        m.nombre = nuevoNombre;
      }
    }
  });

  // 2. Actualizar en todos los servicios de todos los cuadrantes
  memoryServiciosCache.forEach((serviciosList) => {
    serviciosList.forEach((srv) => {
      // ROL 1 titulares
      srv.titulares?.rol1?.forEach((c) => {
        if (c.personaIdOriginal === personaId || c.personaIdReal === personaId) {
          c.tipoOrigen = 'MODIFICADO_MANUAL';
        }
      });
      // ROL 2 titulares
      srv.titulares?.rol2?.forEach((s) => {
        if (s.personaIdOriginal === personaId || s.personaIdReal === personaId) {
          s.tipoOrigen = 'MODIFICADO_MANUAL';
        }
      });
      // Imaginarias
      if (
        srv.imaginarias?.rol1?.personaIdOriginal === personaId ||
        srv.imaginarias?.rol1?.personaIdReal === personaId
      ) {
        srv.imaginarias.rol1.tipoOrigen = 'MODIFICADO_MANUAL';
      }
      if (
        srv.imaginarias?.rol2?.personaIdOriginal === personaId ||
        srv.imaginarias?.rol2?.personaIdReal === personaId
      ) {
        srv.imaginarias.rol2.tipoOrigen = 'MODIFICADO_MANUAL';
      }
    });
  });

  saveLocalCache();
};

/**
 * Elimina o desvincula un usuario de los cuadrantes y servicios en memoria y almacenamiento.
 */
export const eliminarPersonaDeCuadrantes = (personaId: string): void => {
  memoryCuadrantesCache.forEach((cuadrante) => {
    if (cuadrante.metricasEquilibrio?.detallePorPersona) {
      delete cuadrante.metricasEquilibrio.detallePorPersona[personaId];
    }
  });

  saveLocalCache();
};

export interface IncorporacionUsuarioUGParams {
  cuadranteId: string;
  nuevoUsuario: Persona;
  adminInfo: { uid: string; nombre: string };
  fechaDesde?: string;
}

export interface IncorporacionUsuarioUGResult {
  success: boolean;
  message: string;
  cuadranteActualizado?: CuadranteMaestro;
  serviciosModificadosTotal: number;
  serviciosTitularesAsignadosNuevoR2: number;
  serviciosImaginariasAsignadosNuevoR2: number;
  comparacionConservacion: ResumenComparacionConservacion;
}

/**
 * FASE 2: Incorporación adaptativa y quirúrgica de un nuevo usuario (ROL 2) en el cuadrante U.G. existente.
 *
 * Principios Fundamentales:
 * 1. CONSERVACIÓN ABSOLUTA DE ROL 1: R1_ANTES = R1_DESPUÉS (Día por día, puesto por puesto).
 * 2. AJUSTE MÍNIMO EN ROL 2: No se regenera el cuadrante. Se sustituyen de forma no destructiva
 *    únicamente los servicios necesarios para descargar a los usuarios de R2 con mayor exceso de guardias.
 * 3. DESCANSO ESTABLECIDO: Se respeta estrictamente la separación de 1 servicio + 4 días libres.
 * 4. PERSISTENCIA QUIRÚRGICA: Solo se graban en Firestore los días de servicio que sufren cambios reales.
 */
export const incorporarNuevoUsuarioEnCuadranteUG = async (
  params: IncorporacionUsuarioUGParams
): Promise<IncorporacionUsuarioUGResult> => {
  assertNotImpersonating('incorporarNuevoUsuarioEnCuadranteUG');
  const { cuadranteId, nuevoUsuario, adminInfo, fechaDesde } = params;

  // 1. Verificación preliminar de rol
  if (nuevoUsuario.empleo !== 'ROL 2') {
    throw new Error('La incorporación adaptativa de esta fase está exclusivamente destinada a usuarios de ROL 2.');
  }

  // 2. Obtener cuadrante actual y servicios
  const cuadrantes = await getCuadrantes({ tipoServicio: 'GUARDIA' });
  const cuadranteActual = cuadrantes.find((c) => c.id === cuadranteId);
  if (!cuadranteActual) {
    throw new Error(`No se encontró el cuadrante U.G. con ID: ${cuadranteId}`);
  }

  const serviciosActuales = await getServiciosByCuadranteId(cuadranteId);
  if (!serviciosActuales || serviciosActuales.length === 0) {
    throw new Error('El cuadrante no contiene servicios programados.');
  }

  // 3. FOTOGRAFÍA DE REFERENCIA INICIAL: R1_ANTES
  const r1Antes = extraerFotografiaRol1(serviciosActuales);

  // 4. Clonar servicios para preparar la propuesta
  const serviciosPropuestos: ServicioDia[] = JSON.parse(JSON.stringify(serviciosActuales));

  // Ordenar cronológicamente
  serviciosPropuestos.sort((a, b) => a.fecha.localeCompare(b.fecha));

  // Obtener personas completas de la unidad
  const personasActuales = await getPersonas({ activoOnly: false });
  const personasMap = new Map<string, Persona>();
  personasActuales.forEach((p) => personasMap.set(p.id, p));
  personasMap.set(nuevoUsuario.id, nuevoUsuario);
  const personasConNuevo = Array.from(personasMap.values());

  // 5. Cómputo de cargas actuales de ROL 2
  const conteoServiciosR2 = new Map<string, number>();
  const conteoImaginariasR2 = new Map<string, number>();
  const fechasServicioR2 = new Map<string, Set<string>>();
  const fechasImaginariaR2 = new Map<string, Set<string>>();

  personasConNuevo
    .filter((p) => p.empleo === 'ROL 2')
    .forEach((p) => {
      conteoServiciosR2.set(p.id, 0);
      conteoImaginariasR2.set(p.id, 0);
      fechasServicioR2.set(p.id, new Set());
      fechasImaginariaR2.set(p.id, new Set());
    });

  serviciosPropuestos.forEach((srv) => {
    srv.titulares?.rol2?.forEach((asig) => {
      const id = asig.personaIdReal;
      conteoServiciosR2.set(id, (conteoServiciosR2.get(id) || 0) + 1);
      if (!fechasServicioR2.has(id)) fechasServicioR2.set(id, new Set());
      fechasServicioR2.get(id)!.add(srv.fecha);
    });

    const imagId = srv.imaginarias?.rol2?.personaIdReal;
    if (imagId) {
      conteoImaginariasR2.set(imagId, (conteoImaginariasR2.get(imagId) || 0) + 1);
      if (!fechasImaginariaR2.has(imagId)) fechasImaginariaR2.set(imagId, new Set());
      fechasImaginariaR2.get(imagId)!.add(srv.fecha);
    }
  });

  // 6. Asignación quirúrgica y equilibrada de puestos titulares para el nuevo R2
  const fechasAsignadasNuevoR2 = new Set<string>();
  let titularesAsignados = 0;

  // Calculamos la cuota objetivo de servicios para el nuevo R2 (promedio con 12 usuarios)
  const totalDias = serviciosPropuestos.length;
  const puestosTotalesR2 = totalDias * 2;
  const totalUsuariosR2 = personasConNuevo.filter((p) => p.empleo === 'ROL 2' && p.activo).length;
  const cuotaObjetivoServicios = Math.floor(puestosTotalesR2 / totalUsuariosR2);

  const fechaLimiteDesde = fechaDesde || serviciosPropuestos[0].fecha;

  for (let i = 0; i < serviciosPropuestos.length; i++) {
    if (titularesAsignados >= cuotaObjetivoServicios) break;

    const srv = serviciosPropuestos[i];
    if (srv.fecha < fechaLimiteDesde) continue;

    const fechaActual = srv.fecha;
    const ayerStr = addDaysToDateStr(fechaActual, -1);
    const mananaStr = addDaysToDateStr(fechaActual, 1);

    // Comprobar si el nuevo R2 puede prestar servicio aquí
    // 1. No servicio en D-1, D, D+1
    if (fechasAsignadasNuevoR2.has(fechaActual) || fechasAsignadasNuevoR2.has(ayerStr) || fechasAsignadasNuevoR2.has(mananaStr)) {
      continue;
    }

    // 2. Separación mínima de 4 días libres respecto al último servicio del nuevo R2
    let descansoSuficiente = true;
    for (const fAsig of Array.from(fechasAsignadasNuevoR2)) {
      const diff = Math.abs(getDaysDiff(fAsig, fechaActual));
      if (diff < 5) {
        descansoSuficiente = false;
        break;
      }
    }
    if (!descansoSuficiente) continue;

    // 3. Evaluar los dos titulares de R2 del día: buscar al que tenga más servicios acumulados
    const titR2 = srv.titulares.rol2;
    const count0 = conteoServiciosR2.get(titR2[0].personaIdReal) || 0;
    const count1 = conteoServiciosR2.get(titR2[1].personaIdReal) || 0;

    let indexSustituir = -1;
    if (count0 >= count1 && count0 > cuotaObjetivoServicios) {
      indexSustituir = 0;
    } else if (count1 > count0 && count1 > cuotaObjetivoServicios) {
      indexSustituir = 1;
    } else if (count0 > cuotaObjetivoServicios) {
      indexSustituir = 0;
    }

    if (indexSustituir !== -1) {
      const salienteId = titR2[indexSustituir].personaIdReal;

      // Aplicar sustitución quirúrgica
      titR2[indexSustituir].personaIdReal = nuevoUsuario.id;
      titR2[indexSustituir].tipoOrigen = 'MODIFICADO_MANUAL';
      titR2[indexSustituir].motivoCambio = `Incorporación adaptativa nuevo usuario ROL 2 (${nuevoUsuario.nombre})`;
      titR2[indexSustituir].fechaModificacion = new Date().toISOString();

      srv.tieneModificacionesManuales = true;
      srv.ultimaActualizacion = new Date().toISOString();

      fechasAsignadasNuevoR2.add(fechaActual);
      conteoServiciosR2.set(salienteId, (conteoServiciosR2.get(salienteId) || 1) - 1);
      conteoServiciosR2.set(nuevoUsuario.id, (conteoServiciosR2.get(nuevoUsuario.id) || 0) + 1);

      fechasServicioR2.get(salienteId)?.delete(fechaActual);
      if (!fechasServicioR2.has(nuevoUsuario.id)) fechasServicioR2.set(nuevoUsuario.id, new Set());
      fechasServicioR2.get(nuevoUsuario.id)!.add(fechaActual);

      titularesAsignados++;
    }
  }

  // 7. Asignación quirúrgica de imaginarias para el nuevo R2
  const cuotaObjetivoImaginarias = Math.floor(totalDias / totalUsuariosR2);
  const fechasImaginariaNuevoR2 = new Set<string>();
  let imaginariasAsignadas = 0;

  for (let i = 0; i < serviciosPropuestos.length; i++) {
    if (imaginariasAsignadas >= cuotaObjetivoImaginarias) break;

    const srv = serviciosPropuestos[i];
    if (srv.fecha < fechaLimiteDesde) continue;

    const fechaActual = srv.fecha;
    const ayerStr = addDaysToDateStr(fechaActual, -1);
    const mananaStr = addDaysToDateStr(fechaActual, 1);

    // No puede ser imaginaria si tiene servicio en D-1, D, D+1 (RD-06)
    if (
      fechasAsignadasNuevoR2.has(fechaActual) ||
      fechasAsignadasNuevoR2.has(ayerStr) ||
      fechasAsignadasNuevoR2.has(mananaStr)
    ) {
      continue;
    }

    // No puede tener imaginarias consecutivas (RD-05B)
    if (fechasImaginariaNuevoR2.has(ayerStr) || fechasImaginariaNuevoR2.has(mananaStr)) {
      continue;
    }

    const imagActualId = srv.imaginarias.rol2.personaIdReal;
    const imagCount = conteoImaginariasR2.get(imagActualId) || 0;

    if (imagCount > cuotaObjetivoImaginarias) {
      srv.imaginarias.rol2.personaIdReal = nuevoUsuario.id;
      srv.imaginarias.rol2.tipoOrigen = 'MODIFICADO_MANUAL';
      srv.imaginarias.rol2.motivoCambio = `Rotación adaptativa imaginaria ROL 2 (${nuevoUsuario.nombre})`;
      srv.imaginarias.rol2.fechaModificacion = new Date().toISOString();

      srv.tieneModificacionesManuales = true;
      srv.ultimaActualizacion = new Date().toISOString();

      fechasImaginariaNuevoR2.add(fechaActual);
      conteoImaginariasR2.set(imagActualId, imagCount - 1);
      conteoImaginariasR2.set(nuevoUsuario.id, (conteoImaginariasR2.get(nuevoUsuario.id) || 0) + 1);

      fechasImaginariaR2.get(imagActualId)?.delete(fechaActual);
      if (!fechasImaginariaR2.has(nuevoUsuario.id)) fechasImaginariaR2.set(nuevoUsuario.id, new Set());
      fechasImaginariaR2.get(nuevoUsuario.id)!.add(fechaActual);

      imaginariasAsignadas++;
    }
  }

  // 8. FOTOGRAFÍA POSTERIOR: R1_DESPUÉS Y VERIFICACIÓN CRÍTICA DE INMUTABILIDAD
  const r1Despues = extraerFotografiaRol1(serviciosPropuestos);
  const comparacionR1 = compararFotografiasRol1(r1Antes, r1Despues);

  if (!comparacionR1.esIdentico) {
    console.error('VIOLACIÓN DE PROTECCIÓN ROL 1:', comparacionR1.cambios);
    throw new Error(
      `FALLO DE PROTECCIÓN DE ROL 1: Se detectaron ${comparacionR1.totalCambiosDetectados} modificaciones en ROL 1. ` +
      `La regla fundamental exige R1_ANTES = R1_DESPUÉS. Operación cancelada.`
    );
  }

  // 9. Validación formal completa del cuadrante (RD-01 a RD-10)
  const validacion = validarCuadrante(serviciosPropuestos, personasConNuevo);
  if (!validacion.valido) {
    const errorMsg = validacion.items
      .filter((i) => i.severidad === 'ERROR')
      .map((i) => `[${i.codigo}] ${i.descripcion}: ${i.detalleConflicto || ''}`)
      .join(' | ');
    throw new Error(`El cuadrante adaptado no supera las validaciones reglamentarias: ${errorMsg}`);
  }

  // 10. Resumen de conservación
  const comparacionConservacion = compararConservacionCuadrante(serviciosActuales, serviciosPropuestos);

  // 11. Recalcular métricas maestras con la nueva plantilla
  const nuevasMetricas = calcularMetricasCuadrante(serviciosPropuestos, personasConNuevo);

  let cuadranteActualizado: CuadranteMaestro = {
    ...cuadranteActual,
    totalPersonas: personasConNuevo.filter((p) => p.activo).length,
    totalRol2: personasConNuevo.filter((p) => p.empleo === 'ROL 2' && p.activo).length,
    metricasEquilibrio: nuevasMetricas,
    fechaModificacion: new Date().toISOString(),
    modificadoPorUid: adminInfo.uid,
  };

  // 12. PERSISTENCIA QUIRÚRGICA: Solo guardar en Firestore los días modificados
  const mapActuales = new Map<string, ServicioDia>();
  serviciosActuales.forEach((s) => mapActuales.set(s.fecha, s));

  const serviciosCambiados = serviciosPropuestos.filter((prop) => {
    const act = mapActuales.get(prop.fecha);
    if (!act) return true;
    const r2Tit1Cambio = act.titulares.rol2[0].personaIdReal !== prop.titulares.rol2[0].personaIdReal;
    const r2Tit2Cambio = act.titulares.rol2[1].personaIdReal !== prop.titulares.rol2[1].personaIdReal;
    const r2ImagCambio = act.imaginarias.rol2.personaIdReal !== prop.imaginarias.rol2.personaIdReal;
    return r2Tit1Cambio || r2Tit2Cambio || r2ImagCambio;
  });

  try {
    const personaRefs = (await getDocsFromServer(collection(db, 'personas'))).docs.map(x => x.ref);
    if (personaRefs.length > 400 || serviciosActuales.length > 366) throw new Error('El cuadrante o la plantilla exceden el límite seguro.');
    const cuadranteDocRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    const refs = serviciosActuales.map(s => doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', s.id));
    cuadranteActualizado = await runTransaction(db, async tx => {
      const master = await tx.get(cuadranteDocRef);
      const current = await Promise.all(refs.map(ref => tx.get(ref)));
      const personaSnaps = await Promise.all(personaRefs.map(ref => tx.get(ref)));
      if (!master.exists() || master.data().estado !== 'CONFIRMADO' || master.data().eliminadoLogico) throw new Error('El cuadrante ya no está confirmado.');
      const m = master.data();
      const dias = (Date.parse(`${m.fechaFin}T00:00:00Z`) - Date.parse(`${m.fechaInicio}T00:00:00Z`)) / 86400000 + 1;
      if (!Number.isInteger(dias) || dias < 1 || dias > 366 || current.length !== dias || current.some(x => !x.exists()) ||
          new Set(serviciosActuales.map(s => s.fecha)).size !== dias || serviciosActuales.some(s => s.fecha < m.fechaInicio || s.fecha > m.fechaFin)) {
        throw new Error('El cuadrante está incompleto. Recarga antes de incorporar.');
      }
      const fresh = current.map((snap, i) => ({ ...snap.data(), id: refs[i].id } as ServicioDia));
      // La propuesta depende del cuadrante completo: cualquier puesto cambiado
      // invalida el cálculo, incluso si no era uno de los días a modificar.
      const confirmados = fresh.map((s, i) => {
        const propuesto = serviciosPropuestos.find(x => x.id === s.id);
        if (!propuesto) throw new Error('El servicio ya no existe en la propuesta. Recarga.');
        return aplicarEdicionUGConfirmada(serviciosActuales[i], s, propuesto) as ServicioDia;
      });
      const personas = personaSnaps.filter(x => x.exists()).map(x => ({ ...x.data(), id: x.id } as Persona))
        .filter(p => p.tipoServicio !== 'US' && p.grupo !== 'US_SEGURIDAD');
      if (!personas.some(p => p.id === nuevoUsuario.id && p.activo && p.empleo === 'ROL 2')) throw new Error('La ficha activa del nuevo usuario no está confirmada en el servidor.');
      const metricas = calcularMetricasCuadrante(confirmados, personas);
      for (const persona of personas) if (metricas.detallePorPersona?.[persona.id]) metricas.detallePorPersona[persona.id].nombre = getCuadranteDisplayAlias(persona, 'GUARDIA');
      const changed = new Set(serviciosCambiados.map(s => s.id));
      confirmados.forEach((s, i) => {
        if (changed.has(s.id)) tx.update(refs[i], sanitizeForFirestore({ titulares: s.titulares, imaginarias: s.imaginarias,
          tieneModificacionesManuales: s.tieneModificacionesManuales, ultimaActualizacion: s.ultimaActualizacion }));
      });
      const cambiosMaestro = { totalPersonas: personas.filter(p => p.activo).length,
        totalRol2: personas.filter(p => p.activo && p.empleo === 'ROL 2').length,
        metricasEquilibrio: metricas, fechaModificacion: new Date().toISOString(), modificadoPorUid: adminInfo.uid };
      tx.update(cuadranteDocRef, sanitizeForFirestore(cambiosMaestro));
      return normalizeCuadrante({ ...m, id: cuadranteId, ...cambiosMaestro });
    });
  } catch (err: any) {
    throw new Error(/recarga|cambiado|incompleto|confirmad|límite/i.test(String(err?.message))
      ? err.message : 'No se pudo confirmar la incorporación. Comprueba el cuadrante antes de reintentar.');
  }

  // La propuesta previa no es la fotografía confirmada: puede omitir cambios
  // concurrentes en campos que esta incorporación no modifica.
  try { await invalidarCuadrantesTrasCambio([cuadranteId]); }
  catch (err) { console.warn('Incorporación confirmada; actualiza la vista del cuadrante.', err); }

  // 14. Registro de auditoría
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_SERVICIO_MANUAL',
    cuadranteId,
    personaId: nuevoUsuario.id,
    personaNombre: nuevoUsuario.nombre,
    motivo: 'Incorporación adaptativa FASE 2 nuevo ROL 2',
    detalles: `Incorporado nuevo ROL 2 (${nuevoUsuario.nombre}). Modificados ${serviciosCambiados.length} días. Titulares: +${titularesAsignados}, Imaginarias: +${imaginariasAsignadas}. ROL 1 100% protegido (R1_ANTES = R1_DESPUÉS).`,
  });

  return {
    success: true,
    message: `Usuario ROL 2 (${nuevoUsuario.nombre}) incorporado con éxito. Se modificaron quirúrgicamente ${serviciosCambiados.length} días. ROL 1 preservado al 100% (R1_ANTES = R1_DESPUÉS).`,
    cuadranteActualizado,
    serviciosModificadosTotal: serviciosCambiados.length,
    serviciosTitularesAsignadosNuevoR2: titularesAsignados,
    serviciosImaginariasAsignadosNuevoR2: imaginariasAsignadas,
    comparacionConservacion,
  };
};

/**
 * Sincroniza la eliminación o modificación de una ausencia/permiso US en todos los cuadrantes US existentes.
 * - Limpia o actualiza srv.ausencias.
 * - NO altera ninguna asignación de Diurno, Nocturno o Imaginaria de otros usuarios.
 * - Persiste en Firestore y caché en memoria.
 * - Dispara evento para actualizar la UI en vivo.
 */
export const sincronizarAusenciaEnCuadrantesUS = async (params: {
  tipoAccion: 'MODIFICAR' | 'ELIMINAR'; solicitudId: string; revisionPendiente?: string;
  solicitudAnterior?: any; solicitudNueva?: any;
}): Promise<void> => {
  assertNotImpersonating('sincronizarAusenciaEnCuadrantesUS');
  // No confiar en una caché que puede preceder a una permuta. Cada escritura
  // vuelve a leer el servicio y solo actualiza su campo ausencias.
  const masters = await getDocsFromServer(collection(db, CUADRANTES_COLLECTION));
  for (const master of masters.docs) {
    const c = master.data();
    if (!(c.tipoServicio === 'US' || c.grupo === 'US_SEGURIDAD' || c.configuracionUS || master.id.includes('-us-')) ||
        c.estado !== 'CONFIRMADO' || c.eliminadoLogico === true) continue;
    const servicios = await getDocsFromServer(collection(db, CUADRANTES_COLLECTION, master.id, 'servicios'));
    for (const entry of servicios.docs) {
      const fecha = entry.data().fecha;
      if (!params.solicitudAnterior?.fechasAfectadas?.includes(fecha) &&
          !params.solicitudNueva?.fechasAfectadas?.includes(fecha)) continue;
      const resultado = await runTransaction(db, async tx => {
        const fresh = await tx.get(entry.ref);
        const masterFresh = await tx.get(master.ref);
        const ausenciaSnap = await tx.get(doc(db, 'ausencias_us', params.solicitudId));
        const maestroActual = masterFresh.data();
        if (!masterFresh.exists() || !maestroActual || maestroActual.estado !== 'CONFIRMADO' || maestroActual.eliminadoLogico === true ||
            !(maestroActual.tipoServicio === 'US' || maestroActual.grupo === 'US_SEGURIDAD' || maestroActual.configuracionUS || master.id.includes('-us-'))) {
          throw new Error('El cuadrante cambió durante la sincronización.');
        }
        const ausencia = ausenciaSnap.data();
        const nueva = params.solicitudNueva;
        const coincide = params.tipoAccion === 'ELIMINAR'
          ? ausencia?.eliminadoLogico === true && ausencia?.estado === 'ANULADA'
          : !!ausencia && !ausencia.eliminadoLogico && ausencia.estado === nueva?.estado &&
            ausencia.personaId === nueva?.personaId && ausencia.fechaInicio === nueva?.fechaInicio &&
            ausencia.fechaFin === nueva?.fechaFin && ausencia.tipoAusencia === nueva?.tipoAusencia;
        if (!coincide || (params.revisionPendiente &&
            (ausencia?.sincronizacionCuadrantePendiente !== true || ausencia?.sincronizacionCuadranteUS?.revision !== params.revisionPendiente))) {
          throw new Error('La ausencia cambió durante la sincronización.');
        }
        if (!fresh.exists()) throw new Error('El servicio ya no existe.');
        const actual = fresh.data();
        if (actual.fecha !== fecha) throw new Error('La fecha del servicio cambió durante la sincronización.');
        const ausencias = actualizarAusenciasServicioUS(actual, params);
        if (ausencias) tx.update(entry.ref, { ausencias: sanitizeForFirestore(ausencias) });
        return { ...actual, id: entry.id, ...(ausencias ? { ausencias } : {}) } as ServicioDia;
      });
      const cached = memoryServiciosCache.get(master.id);
      const i = cached?.findIndex(x => x.id === entry.id) ?? -1;
      if (cached && i >= 0) cached[i] = resultado;
    }
  }
  saveLocalCache();
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cuadrante_updated'));
};
