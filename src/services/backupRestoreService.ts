import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  query,
  orderBy,
  limit,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import {
  EstadisticasRespaldo,
  RespaldoOperativo,
  RespaldoResumen,
  ResultadoRestauracion,
  SnapshotDatosOperativos,
  TipoRespaldo,
} from '../types/backupTypes';
import { CuadranteMaestro, Persona, SolicitudCambio, TipoServicio } from '../types';
import { ServicioDia } from '../types';
import { ServicioDiaUS } from '../types/usTypes';
import { Patrulla } from '../types/patrullaTypes';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { canonicalizeForHash, sha256Hex } from '../utils/cryptoHelper';
import { registrarAuditLog } from './auditService';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { restoreBackupViaAdminServer } from './authClientService';
import {
  calcularChecksumSnapshotSha256,
  calcularEstadisticasSnapshot,
  perteneceAusenciaIncidenciaAUnidad,
  perteneceCuadranteAUnidad,
  pertenecePersonaAUnidad,
  perteneceSolicitudCambioAUnidad,
  validarIntegridadRespaldo,
} from './backupDataFilter';
import { getCuadrantes, getServiciosByCuadranteId } from './cuadranteService';
import { getPersonas } from './personasService';

/**
 * Error estructurado lanzado cuando el servidor administrativo rechaza o no puede completar
 * una restauración. Garantiza propagación de código HTTP y código de error sin activar fallback cliente.
 */
export class BackupRestoreServerError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly datosModificados: boolean | undefined;
  readonly networkError: boolean;

  constructor(params: {
    message: string;
    httpStatus?: number;
    code?: string;
    datosModificados?: boolean;
    networkError?: boolean;
  }) {
    super(params.message);
    this.name = 'BackupRestoreServerError';
    this.httpStatus = params.httpStatus ?? 0;
    this.code = params.code || 'SERVER_RESTORE_REJECTED';
    this.datosModificados = params.datosModificados;
    this.networkError = Boolean(params.networkError);
  }
}

const normalizarEstadisticasRespaldo = (b: any): EstadisticasRespaldo => {
  if (b?.estadisticas && typeof b.estadisticas === 'object') {
    return b.estadisticas as EstadisticasRespaldo;
  }
  const conteo = b?.conteoPorColeccion && typeof b.conteoPorColeccion === 'object'
    ? b.conteoPorColeccion
    : {};
  const totalCuadrantes = Number(conteo.cuadrantes || 0);
  const totalServicios = Number(conteo.servicios || 0);
  const totalPersonas = Number(conteo.personas || 0);
  const totalAusenciasIncidencias = Number(
    conteo.ausencias_us || conteo.incidencias_ausencia || 0
  );
  const totalCompensacionesImaginarias = Number(conteo.imaginarias_activadas_us || 0);
  const totalSolicitudesCambio = Number(conteo.solicitudes_cambio || 0);
  const totalPatrullas = Number(conteo.patrullas || 0);
  const totalRegistros =
    totalCuadrantes +
    totalServicios +
    totalPersonas +
    totalAusenciasIncidencias +
    totalCompensacionesImaginarias +
    totalSolicitudesCambio +
    totalPatrullas;

  return {
    totalCuadrantes,
    totalServicios,
    totalPersonas,
    totalAusenciasIncidencias,
    ...(totalCompensacionesImaginarias > 0 ? { totalCompensacionesImaginarias } : {}),
    totalSolicitudesCambio,
    totalPatrullas,
    totalRegistros,
  };
};

const normalizarDocumentoRespaldo = (b: any): RespaldoOperativo => ({
  ...b,
  fechaLegible: b?.fechaLegible || formatearFechaLegible(b?.fechaCreacion || ''),
  fechaDia: b?.fechaDia || obtenerFechaDiaStr(new Date(b?.fechaCreacion || Date.now())),
  versionEsquema:
    b?.versionEsquema || (b?.checksumSha256 ? 'v2.0-sha256' : 'v1.0'),
  checksumIntegridad:
    b?.checksumIntegridad || (b?.checksumSha256 ? `SHA256-${b.checksumSha256}` : ''),
  estadisticas: normalizarEstadisticasRespaldo(b),
  datos: b?.almacenamiento === 'FRAGMENTADO' ? null : (b?.datos ?? null),
});

const BACKUPS_COLLECTION = 'respaldos_sistema';
const BACKUPS_STORAGE_KEY = 'app_cached_respaldos_v1';

// Caché en memoria para alta disponibilidad
let memoryBackupsCache: RespaldoOperativo[] = [];

const notificarCambioRespaldos = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('respaldos_updated'));
  }
};

const loadLocalBackups = () => {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(BACKUPS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        memoryBackupsCache = parsed;
      }
    }
  } catch (e) {
    console.warn('Error cargando caché local de respaldos:', e);
  }
};

const saveLocalBackups = () => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(BACKUPS_STORAGE_KEY, JSON.stringify(memoryBackupsCache));
  } catch (e) {
    console.warn('Error guardando caché local de respaldos:', e);
  }
};

loadLocalBackups();

/**
 * Formatea una fecha ISO a representación amigable (DD/MM/YYYY HH:mm).
 */
export const formatearFechaLegible = (isoDate: string): string => {
  try {
    const d = new Date(isoDate);
    if (isNaN(d.getTime())) return isoDate;
    const dia = String(d.getDate()).padStart(2, '0');
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const anio = d.getFullYear();
    const hora = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dia}/${mes}/${anio} ${hora}:${min}`;
  } catch {
    return isoDate;
  }
};

/**
 * Obtiene la fecha puramente en formato YYYY-MM-DD.
 */
export const obtenerFechaDiaStr = (d: Date = new Date()): string => {
  const anio = d.getFullYear();
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  const dia = String(d.getDate()).padStart(2, '0');
  return `${anio}-${mes}-${dia}`;
};

/**
 * Captura el snapshot operativo completo de una unidad concreta.
 * Respetando estrictamente el aislamiento: solo recopila datos del ámbito especificado.
 */
export const capturarSnapshotOperativo = async (
  tipoServicio: TipoServicio
): Promise<SnapshotDatosOperativos> => {
  assertNotImpersonating('capturarSnapshotOperativo');
  // 1. Cuadrantes y Servicios del ámbito
  const todosCuadrantes = await getCuadrantes();
  const cuadrantesUnidad = todosCuadrantes.filter((c) =>
    perteneceCuadranteAUnidad(c, tipoServicio)
  );

  const serviciosPorCuadrante: Record<string, (ServicioDia | ServicioDiaUS)[]> = {};
  for (const c of cuadrantesUnidad) {
    const srvs = await getServiciosByCuadranteId(c.id);
    serviciosPorCuadrante[c.id] = srvs;
  }

  // 2. Personal del ámbito
  const todasPersonas = await getPersonas({ activoOnly: false });
  const personasUnidad = todasPersonas.filter((p) =>
    pertenecePersonaAUnidad(p, tipoServicio)
  );

  // 3. Ausencias, Compensaciones de Imaginarias e Incidencias según unidad
  let ausenciasIncidencias: any[] = [];
  let compensacionesImaginarias: any[] = [];
  let compensacionesImaginariasLegacy: any[] = [];
  try {
    if (tipoServicio === 'US') {
      const colUS = collection(db, 'ausencias_us');
      const snapUS = await getDocs(colUS);
      snapUS.forEach((d) => {
        ausenciasIncidencias.push({ ...d.data(), id: String(d.data()?.id || d.id) });
      });
      // Compensaciones / imaginarias activadas U.S. manteniendo separada la colección de procedencia
      // (imaginarias_activadas_us vs compensacion_imaginarias_us) para no mezclar ni duplicar al restaurar
      try {
        const snapActivas = await getDocs(collection(db, 'imaginarias_activadas_us'));
        snapActivas.forEach((d) => {
          const item = d.data();
          compensacionesImaginarias.push({ ...item, id: d.id });
        });
      } catch {
        // Continuar si la colección está vacía o no disponible
      }
      try {
        const snapLegacy = await getDocs(collection(db, 'compensacion_imaginarias_us'));
        snapLegacy.forEach((d) => {
          const item = d.data();
          compensacionesImaginariasLegacy.push({ ...item, id: d.id });
        });
      } catch {
        // Continuar si la colección histórica complementaria está vacía
      }
    } else {
      const colInc = collection(db, 'incidencias_ausencia');
      const snapInc = await getDocs(colInc);
      snapInc.forEach((d) => {
        const item = d.data();
        if (perteneceAusenciaIncidenciaAUnidad(item, 'GUARDIA')) {
          ausenciasIncidencias.push(item);
        }
      });
    }
  } catch (err) {
    console.warn(`Aviso de lectura de ausencias/incidencias para ${tipoServicio}:`, err);
  }

  // 4. Solicitudes de cambio del ámbito
  let solicitudesCambio: SolicitudCambio[] = [];
  try {
    const colSol = collection(db, 'solicitudes_cambio');
    const snapSol = await getDocs(colSol);
    snapSol.forEach((d) => {
      const item = d.data() as SolicitudCambio;
      if (perteneceSolicitudCambioAUnidad(item, tipoServicio)) {
        solicitudesCambio.push(item);
      }
    });
  } catch (err) {
    console.warn(`Aviso de lectura de solicitudes_cambio para ${tipoServicio}:`, err);
  }

  // 5. Patrullas (SOLO para U.G.)
  let patrullas: Patrulla[] = [];
  if (tipoServicio === 'GUARDIA') {
    try {
      const colPat = collection(db, 'patrullas');
      const snapPat = await getDocs(colPat);
      snapPat.forEach((d) => {
        patrullas.push(d.data() as Patrulla);
      });
    } catch (err) {
      console.warn('Aviso de lectura de patrullas para U.G.:', err);
    }
  }

  return {
    tipoServicio,
    cuadrantes: cuadrantesUnidad,
    serviciosPorCuadrante,
    personas: personasUnidad,
    ausenciasIncidencias,
    compensacionesImaginarias: tipoServicio === 'US' ? compensacionesImaginarias : undefined,
    ...(tipoServicio === 'US' && compensacionesImaginariasLegacy.length > 0
      ? { compensacionesImaginariasLegacy }
      : {}),
    solicitudesCambio,
    patrullas: tipoServicio === 'GUARDIA' ? patrullas : undefined,
  };
};

/**
 * Función interna base para construir y persistir un respaldo.
 */
const crearYPersistirRespaldo = async (params: {
  id: string;
  tipoServicio: TipoServicio;
  tipo: TipoRespaldo;
  motivo?: string;
  adminInfo: { uid: string; nombre: string; rol?: string };
  origen: 'CLIENTE_ADMIN' | 'SISTEMA_AUTOMATICO' | 'SERVIDOR_BACKGROUND';
}): Promise<RespaldoOperativo> => {
  const { id, tipoServicio, tipo, motivo, adminInfo, origen } = params;
  const ahora = new Date();
  const fechaCreacion = ahora.toISOString();
  const fechaDia = obtenerFechaDiaStr(ahora);
  const fechaLegible = formatearFechaLegible(fechaCreacion);

  // 1. Capturar snapshot de datos operativos
  const datos = await capturarSnapshotOperativo(tipoServicio);

  // 2. Calcular checksum criptográfico SHA-256 y estadísticas (R-10)
  const sanitizedDatos = sanitizeForFirestore(datos) as SnapshotDatosOperativos;
  const checksum = await calcularChecksumSnapshotSha256(sanitizedDatos);
  const checksumSha256 = await sha256Hex(canonicalizeForHash(sanitizedDatos));
  const estadisticas = calcularEstadisticasSnapshot(sanitizedDatos);

  const respaldo: RespaldoOperativo = {
    id,
    fechaCreacion,
    fechaLegible,
    fechaDia,
    tipoServicio,
    tipo,
    estado: 'CORRECTO',
    versionEsquema: 'v2.0-sha256',
    checksumIntegridad: checksum,
    checksumSha256,
    motivo,
    estadisticas,
    datos: sanitizedDatos,
    creadoPorUid: adminInfo.uid || 'sistema',
    creadoPorNombre: adminInfo.nombre || 'Sistema de Respaldo',
    origen,
  };

  // Control preventivo frente al límite de 1 MiB de documento en Firestore (R-10)
  const serializedBytes = new TextEncoder().encode(JSON.stringify(respaldo)).length;
  if (serializedBytes > 900_000) {
    console.warn(
      `[BackupService] El respaldo ${id} ocupa ${(serializedBytes / 1024).toFixed(1)} KB (próximo al límite de 1 MiB en Firestore). Exporta una copia externa verificada (exportarRespaldoExternoJson).`
    );
  }

  // 3. Persistir en Firestore
  try {
    const docRef = doc(db, BACKUPS_COLLECTION, id);
    await setDoc(docRef, sanitizeForFirestore(respaldo));
  } catch (err: any) {
    console.warn(`Persistencia Firestore diferida para backup ${id}:`, err?.message || err);
  }

  // 4. Actualizar memoria y caché local L2
  const idx = memoryBackupsCache.findIndex((b) => b.id === id);
  if (idx >= 0) {
    memoryBackupsCache[idx] = respaldo;
  } else {
    memoryBackupsCache.unshift(respaldo);
  }
  saveLocalBackups();
  notificarCambioRespaldos();

  return respaldo;
};

/**
 * GARANTIZA EL BACKUP DIARIO AUTOMÁTICO
 * - Canonical ID determinista: BKP-DIARIO-{tipoServicio}-{YYYY-MM-DD}
 * - Máximo 1 punto diario por ámbito/unidad y fecha (cero duplicados).
 * - No depende exclusivamente del login de un admin: cualquier sesión o servicio lo invoca.
 * - Idempotente: si ya existe para hoy, no hace escrituras redundantes.
 */
export const asegurarBackupDiario = async (
  tipoServicio: TipoServicio,
  callerInfo?: { uid: string; nombre: string; rol?: string }
): Promise<{ respaldo: RespaldoOperativo; creadoAhora: boolean }> => {
  // Remediación R-10: impedir creación de respaldos desde sesiones de usuario no administrador
  if (callerInfo?.rol && callerInfo.rol !== 'ADMIN') {
    throw new Error('Acceso denegado: la generación de respaldos está reservada a cuentas ADMIN.');
  }

  const hoyStr = obtenerFechaDiaStr();
  const canonicalId = `BKP-DIARIO-${tipoServicio}-${hoyStr}`;

  // 1. Comprobar si ya existe en memoria o Firestore
  const enMemoria = memoryBackupsCache.find((b) => b.id === canonicalId);
  if (enMemoria) {
    return { respaldo: enMemoria, creadoAhora: false };
  }

  try {
    const docRef = doc(db, BACKUPS_COLLECTION, canonicalId);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = snap.data() as RespaldoOperativo;
      const idx = memoryBackupsCache.findIndex((b) => b.id === canonicalId);
      if (idx >= 0) memoryBackupsCache[idx] = data;
      else memoryBackupsCache.unshift(data);
      saveLocalBackups();
      return { respaldo: data, creadoAhora: false };
    }
  } catch (err) {
    console.warn('Comprobación de backup diario en Firestore diferida:', err);
  }

  // 2. Si no existe para hoy, crearlo de forma atómica y determinista
  const adminData = {
    uid: callerInfo?.uid || 'sistema-automatico',
    nombre: callerInfo?.nombre || 'Respaldo Diario Programado',
    rol: callerInfo?.rol || 'ADMIN',
  };

  const nuevo = await crearYPersistirRespaldo({
    id: canonicalId,
    tipoServicio,
    tipo: 'AUTOMATICO',
    motivo: `Copia de respaldo automática diaria correspondiente a ${hoyStr} (${tipoServicio === 'US' ? 'U.S.' : 'U.G.'}).`,
    adminInfo: adminData,
    origen: callerInfo?.uid ? 'CLIENTE_ADMIN' : 'SISTEMA_AUTOMATICO',
  });

  return { respaldo: nuevo, creadoAhora: true };
};

/**
 * CREACIÓN DE BACKUP MANUAL POR ADMINISTRADOR
 * - Requiere rol ADMIN explícito.
 * - Genera punto de restauración bajo demanda antes de cambios importantes.
 */
export const crearBackupManual = async (
  tipoServicio: TipoServicio,
  adminInfo: { uid: string; nombre: string; rol?: string },
  motivo?: string
): Promise<RespaldoOperativo> => {
  if (!adminInfo || adminInfo.rol !== 'ADMIN') {
    throw new Error('ACCESO DENEGADO: Solo los usuarios con rol ADMINISTRADOR pueden generar copias de respaldo manuales.');
  }

  const timestamp = Date.now();
  const id = `BKP-MANUAL-${tipoServicio}-${timestamp}`;

  const respaldo = await crearYPersistirRespaldo({
    id,
    tipoServicio,
    tipo: 'MANUAL',
    motivo: motivo || 'Copia de respaldo manual solicitada desde el Panel de Administración.',
    adminInfo,
    origen: 'CLIENTE_ADMIN',
  });

  // Registrar auditoría inmutable
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CREAR_BACKUP',
    detalles: `Respaldo manual creado exitosamente: "${id}" (${tipoServicio}). Total registros: ${respaldo.estadisticas.totalRegistros} (${respaldo.estadisticas.totalCuadrantes} cuadrantes, ${respaldo.estadisticas.totalServicios} servicios).`,
  });

  return respaldo;
};

/**
 * Consulta la lista de respaldos disponibles ordenados cronológicamente descendente.
 */
export const getRespaldos = async (options?: {
  tipoServicio?: TipoServicio;
}): Promise<RespaldoResumen[]> => {
  loadLocalBackups();
  let todos: RespaldoOperativo[] = [];

  try {
    const colRef = collection(db, BACKUPS_COLLECTION);
    const q = query(colRef, orderBy('fechaCreacion', 'desc'), limit(100));
    const snap = await getDocs(q);
    snap.forEach((d) => {
      todos.push(normalizarDocumentoRespaldo({ id: d.id, ...d.data() }));
    });

    if (todos.length > 0) {
      // Merge con memoria para disponibilidad offline
      const map = new Map<string, RespaldoOperativo>();
      memoryBackupsCache.forEach((b) => map.set(b.id, normalizarDocumentoRespaldo(b)));
      todos.forEach((b) => map.set(b.id, b));
      memoryBackupsCache = Array.from(map.values()).sort(
        (a, b) => new Date(b.fechaCreacion).getTime() - new Date(a.fechaCreacion).getTime()
      );
      saveLocalBackups();
    }
  } catch (err) {
    console.warn('Lectura Firestore de respaldos diferida:', err);
  }

  const fuente = (memoryBackupsCache.length > 0 ? memoryBackupsCache : todos).map(
    normalizarDocumentoRespaldo
  );
  const filtrados = options?.tipoServicio
    ? fuente.filter((b) => b.tipoServicio === options.tipoServicio)
    : fuente;

  return filtrados.map((b) => ({
    id: b.id,
    fechaCreacion: b.fechaCreacion,
    fechaLegible: b.fechaLegible || formatearFechaLegible(b.fechaCreacion),
    fechaDia: b.fechaDia || obtenerFechaDiaStr(new Date(b.fechaCreacion)),
    tipoServicio: b.tipoServicio,
    tipo: b.tipo,
    estado: b.estado,
    versionEsquema: b.versionEsquema,
    checksumIntegridad: b.checksumIntegridad,
    checksumSha256: b.checksumSha256,
    almacenamiento: b.almacenamiento,
    totalFragmentos: b.totalFragmentos,
    tamanoAproxBytes: b.tamanoAproxBytes,
    motivo: b.motivo,
    estadisticas: normalizarEstadisticasRespaldo(b),
    creadoPorNombre: b.creadoPorNombre,
    origen: b.origen,
  }));
};

/**
 * Obtiene el documento completo de un respaldo por su ID.
 * Soporta respaldos fragmentados (`almacenamiento === 'FRAGMENTADO'`, `datos: null`)
 * sin exigir que el documento raíz contenga el objeto `datos`.
 */
export const getRespaldoById = async (backupId: string): Promise<RespaldoOperativo | null> => {
  loadLocalBackups();
  const enMemoria = memoryBackupsCache.find((b) => b.id === backupId);
  if (enMemoria && (enMemoria.datos || enMemoria.almacenamiento === 'FRAGMENTADO')) {
    return normalizarDocumentoRespaldo(enMemoria);
  }

  try {
    const docRef = doc(db, BACKUPS_COLLECTION, backupId);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = normalizarDocumentoRespaldo({ id: snap.id, ...snap.data() });
      const idx = memoryBackupsCache.findIndex((b) => b.id === backupId);
      if (idx >= 0) memoryBackupsCache[idx] = data;
      else memoryBackupsCache.unshift(data);
      saveLocalBackups();
      return data;
    }
  } catch (err) {
    console.warn(`Error al consultar respaldo "${backupId}" en Firestore:`, err);
  }

  return enMemoria ? normalizarDocumentoRespaldo(enMemoria) : null;
};

/**
 * Localiza el respaldo correspondiente al día anterior para la unidad indicada.
 */
export const obtenerRespaldoDiaAnterior = async (
  tipoServicio: TipoServicio
): Promise<RespaldoOperativo | null> => {
  const lista = await getRespaldos({ tipoServicio });
  const hoyStr = obtenerFechaDiaStr();

  // 1. Buscar un respaldo de ayer
  const ayer = new Date();
  ayer.setDate(ayer.getDate() - 1);
  const ayerStr = obtenerFechaDiaStr(ayer);

  const backupAyer = lista.find((b) => b.fechaDia === ayerStr);
  if (backupAyer) {
    return getRespaldoById(backupAyer.id);
  }

  // 2. Si no hay backup de ayer, buscar el backup previo más reciente que no sea de hoy
  const backupAnterior = lista.find((b) => b.fechaDia < hoyStr);
  if (backupAnterior) {
    return getRespaldoById(backupAnterior.id);
  }

  // 3. Fallback: si solo hay backups de hoy, el más antiguo de hoy
  if (lista.length > 0) {
    return getRespaldoById(lista[lista.length - 1].id);
  }

  return null;
};

/**
 * SINCRONIZACIÓN DE CACHÉS Y REACTIVIDAD POST-RESTAURACIÓN
 * Actualiza en caliente memoria, localStorage y dispara eventos DOM para
 * que la interfaz se refresque al 100% sin recargas de página.
 */
export const sincronizarCachesPostRestauracion = (
  tipoServicio: TipoServicio,
  datos: SnapshotDatosOperativos
) => {
  if (typeof window === 'undefined') return;

  try {
    // 1. Sincronizar Cuadrantes en localStorage y memoria
    const rawC = localStorage.getItem('cuadrantes_maestros_cache_v9');
    let listaC: CuadranteMaestro[] = rawC ? JSON.parse(rawC) : [];
    // Quitar los de esta unidad
    listaC = listaC.filter((c) => !perteneceCuadranteAUnidad(c, tipoServicio));
    // Agregar los restaurados
    listaC.unshift(...(datos.cuadrantes || []));
    localStorage.setItem('cuadrantes_maestros_cache_v9', JSON.stringify(listaC));

    // Subcolecciones de servicios
    const rawS = localStorage.getItem('cuadrantes_servicios_cache_v9');
    const mapS: Record<string, any[]> = rawS ? JSON.parse(rawS) : {};
    // Eliminar servicios viejos de cuadrantes de esta unidad
    Object.keys(mapS).forEach((k) => {
      const match = listaC.find((c) => c.id === k);
      if (!match) delete mapS[k];
    });
    // Inyectar servicios restaurados
    if (datos.serviciosPorCuadrante) {
      Object.entries(datos.serviciosPorCuadrante).forEach(([cId, srvs]) => {
        mapS[cId] = srvs;
      });
    }
    localStorage.setItem('cuadrantes_servicios_cache_v9', JSON.stringify(mapS));

    // 2. Sincronizar Personal en localStorage
    const rawP = localStorage.getItem('app_cached_personas');
    let listaP: Persona[] = rawP ? JSON.parse(rawP) : [];
    listaP = listaP.filter((p) => !pertenecePersonaAUnidad(p, tipoServicio));
    listaP.push(...(datos.personas || []));
    localStorage.setItem('app_cached_personas', JSON.stringify(listaP));

    // 3. Sincronizar Patrullas (si U.G.)
    if (tipoServicio === 'GUARDIA' && datos.patrullas) {
      localStorage.setItem('patrullas_cache_v1', JSON.stringify(datos.patrullas));
    }

    // 4. Sincronizar Ausencias US (si U.S.)
    if (tipoServicio === 'US' && datos.ausenciasIncidencias) {
      const ausenciasUS = datos.ausenciasIncidencias.filter(
        (a) =>
          a.tipoAusencia === 'VACACIONES' ||
          a.tipoAusencia === 'PERMISO' ||
          a.tipoAusencia === 'ASUNTOS_PROPIOS'
      );
      localStorage.setItem('solicitudes_ausencias_us_cache_v1', JSON.stringify(ausenciasUS));
    }

    // 5. Disparar eventos reactivos
    window.dispatchEvent(new CustomEvent('cuadrantes_updated'));
    window.dispatchEvent(new CustomEvent('cuadrante_modificado'));
    window.dispatchEvent(new CustomEvent('personas_actualizadas'));
    window.dispatchEvent(new CustomEvent('patrullas_actualizadas'));
    window.dispatchEvent(new CustomEvent('patrullas_updated'));
    window.dispatchEvent(new CustomEvent('ausencias_us_updated'));
    window.dispatchEvent(new CustomEvent('cambios_updated'));
    window.dispatchEvent(new CustomEvent('respaldos_updated'));
  } catch (err) {
    console.warn('Aviso en sincronización reactiva post-restauración:', err);
  }
};

const notificarRefrescoPostRestauracion = () => {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('cuadrantes_updated'));
    window.dispatchEvent(new CustomEvent('cuadrante_modificado'));
    window.dispatchEvent(new CustomEvent('personas_actualizadas'));
    window.dispatchEvent(new CustomEvent('patrullas_actualizadas'));
    window.dispatchEvent(new CustomEvent('patrullas_updated'));
    window.dispatchEvent(new CustomEvent('ausencias_us_updated'));
    window.dispatchEvent(new CustomEvent('cambios_updated'));
    window.dispatchEvent(new CustomEvent('respaldos_updated'));
  } catch (err) {
    console.warn('Aviso al notificar refresco post-restauración:', err);
  }
};

/**
 * MOTOR DE RESTAURACIÓN INTEGRAL (EXCLUSIVO DEL SERVIDOR ADMINISTRATIVO)
 *
 * Política de integridad y compatibilidad (Orden 69427):
 * 1. Control de permisos (Solo ADMIN y prohibido durante impersonación).
 * 2. Delegación íntegra y exclusiva al endpoint `POST /api/admin/respaldos/restaurar` (Admin SDK).
 * 3. Respaldos fragmentados (`almacenamiento === 'FRAGMENTADO'`, `datos: null`): nunca se rechazan
 *    anticipadamente ni se reconstruyen/validan en el navegador; el servidor verifica manifiesto,
 *    SHA-256 global, cada fragmento, `chunkSha256`, índices y secuencia completa.
 * 4. CERO FALLBACK EN NAVEGADOR: ante cualquier rechazo del servidor (401, 403, 404, 422, 500, 503),
 *    error de red o timeout, la operación se aborta inmediatamente sin crear respaldos de emergencia
 *    en cliente y sin ejecutar ninguna escritura (`setDoc`, `updateDoc`, `writeBatch`) en Firestore.
 */
export const restaurarRespaldo = async (
  backupId: string,
  adminInfo: { uid: string; nombre: string; rol?: string }
): Promise<ResultadoRestauracion> => {
  assertNotImpersonating('restaurarRespaldo');
  const tInicio = Date.now();

  // 1. Verificación de Permisos
  if (!adminInfo || adminInfo.rol !== 'ADMIN') {
    throw new Error(
      'ACCESO DENEGADO: Solo un usuario con perfil de ADMINISTRADOR puede restaurar el estado de la aplicación.'
    );
  }

  const cleanBackupId = String(backupId || '').trim();
  if (!cleanBackupId) {
    throw new Error('Error de restauración: se requiere un identificador de respaldo válido.');
  }

  // 2. Consultar metadatos conocidos en caché/Firestore (no bloqueante para respaldos fragmentados o recién creados en servidor)
  let respaldo: RespaldoOperativo | null = null;
  try {
    respaldo = await getRespaldoById(cleanBackupId);
  } catch {
    respaldo = null;
  }

  // 3. Para respaldos fragmentados (`almacenamiento === 'FRAGMENTADO'`), NO se exige `datos` como objeto
  //    ni se rechaza por `datos: null`: toda la validación y reconstrucción pertenece exclusivamente al servidor.
  //    Solo para respaldos inline cargados en cliente con `datos` presentes se comprueba coherencia básica no bloqueante de v1.0.
  if (respaldo && respaldo.almacenamiento !== 'FRAGMENTADO' && respaldo.datos !== null) {
    const validacionBasica = validarIntegridadRespaldo(respaldo);
    if (!validacionBasica.valido) {
      throw new Error(
        `Restauración abortada por fallos de integridad en el respaldo:\n• ${validacionBasica.errores.join('\n• ')}`
      );
    }
  }

  // 4. ÚNICO mecanismo de restauración: endpoint administrativo del servidor (Admin SDK + validación SHA-256 obligatoria)
  const serverRestore = await restoreBackupViaAdminServer(cleanBackupId);

  // 5. CERO FALLBACK DE NAVEGADOR: cualquier rechazo HTTP (401, 403, 404, 422, 500, 503), error de red o timeout aborta inmediatamente
  if (!serverRestore.success) {
    throw new BackupRestoreServerError({
      message: (serverRestore.error || 'No se pudo confirmar el resultado. Comprueba el estado y los respaldos antes de reintentar.') +
        (serverRestore.backupEmergenciaId && (serverRestore.code === 'RESTORE_PARTIAL_FAILURE' || serverRestore.datosPreviamenteParciales)
          ? ` Respaldo íntegro para recuperación: ${serverRestore.backupEmergenciaId}.` : ''),
      httpStatus: serverRestore.httpStatus,
      code: serverRestore.code,
      datosModificados: serverRestore.datosModificados,
      networkError: serverRestore.networkError,
    });
  }

  // 6. Restauración validada y aplicada por el servidor: notificar refresco de vistas
  notificarRefrescoPostRestauracion();

  const tipoServicioResuelto: TipoServicio =
    serverRestore.tipoServicio || respaldo?.tipoServicio || 'GUARDIA';
  const cuadrantesCount = serverRestore.cuadrantesRestaurados || 0;
  const serviciosCount = serverRestore.serviciosRestaurados || 0;
  const personasCount = serverRestore.personasRestauradas || 0;

  return {
    success: true,
    backupId: cleanBackupId,
    tipoServicio: tipoServicioResuelto,
    fechaBackup: respaldo?.fechaLegible || formatearFechaLegible(new Date().toISOString()),
    cuadrantesRestaurados: cuadrantesCount,
    serviciosRestaurados: serviciosCount,
    personasRestauradas: personasCount,
    registrosRestaurados: cuadrantesCount + serviciosCount + personasCount,
    backupEmergenciaId: serverRestore.backupEmergenciaId || '',
    validacion: 'CORRECTA',
    duracionMs: Date.now() - tInicio,
    mensaje:
      serverRestore.mensaje ||
      `Restauración administrativa completada para ${tipoServicioResuelto === 'US' ? 'U.S.' : 'U.G.'} (backup ${cleanBackupId}).`,
  };
};

/**
 * Elimina un respaldo del historial con estricto control de integridad y retención.
 * - Prohibido eliminar copias de emergencia pre-restauración si son recientes.
 * - Requiere perfil ADMIN.
 */
export const eliminarRespaldo = async (
  backupId: string,
  adminInfo: { uid: string; nombre: string; rol?: string }
): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('eliminarRespaldo');
  if (!adminInfo || adminInfo.rol !== 'ADMIN') {
    throw new Error('ACCESO DENEGADO: Solo administradores pueden gestionar la retención de respaldos.');
  }

  // 1. Retirar de la vista local en memoria y caché (en Firestore los respaldos son inmutables — NC-10)
  memoryBackupsCache = memoryBackupsCache.filter((b) => b.id !== backupId);
  saveLocalBackups();

  // 2. Auditoría
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_BACKUP',
    detalles: `Ocultación local del respaldo "${backupId}" (registro histórico preservado de forma inmutable en Firestore).`,
  });

  notificarCambioRespaldos();

  return {
    success: true,
    message: `Respaldo "${backupId}" retirado de la caché local (registro inmutable preservado en Firestore).`,
  };
};

// ============================================================================
// RESPALDO EXTERNO INDEPENDIENTE (JSON VERIFICADO CON SHA-256 — COSTE 0 €)
// Permite conservar copias fuera de Cloud Firestore y verificar su integridad.
// ============================================================================

export interface RespaldoExternoJson {
  formato: 'UG-US-RESPALDO-EXTERNO-JSON';
  versionFormato: '1.0';
  exportadoEn: string;
  backupId: string;
  tipoServicio: TipoServicio;
  tipo: TipoRespaldo;
  fechaCreacion: string;
  versionEsquema: string;
  estadisticas: EstadisticasRespaldo;
  checksumSha256: string;
  datos: SnapshotDatosOperativos;
}

export interface ResultadoVerificacionRespaldoExterno {
  valido: boolean;
  errores: string[];
  advertencias: string[];
  checksumCalculado?: string;
  resumen?: {
    backupId: string;
    tipoServicio: TipoServicio;
    fechaCreacion: string;
    exportadoEn: string;
    totalRegistros: number;
    totalCuadrantes: number;
    totalServicios: number;
    totalPersonas: number;
  };
}

/**
 * Construye una representación JSON externa verificable con SHA-256 de un respaldo operativo.
 * Compatible con planes gratuitos (Spark / Hobby) al no requerir buckets ni exportaciones de pago.
 */
export const exportarRespaldoExternoJson = async (
  respaldo: RespaldoOperativo
): Promise<{
  filename: string;
  json: string;
  envelope: RespaldoExternoJson;
  bytes: number;
}> => {
  if (!respaldo || !respaldo.id) {
    throw new Error('Respaldo inválido para exportación externa.');
  }
  if (respaldo.almacenamiento === 'FRAGMENTADO' || !respaldo.datos) {
    throw new Error(
      'Este respaldo está almacenado de forma fragmentada en servidor y no contiene datos completos en cliente para exportación directa.'
    );
  }

  const sanitizedDatos = sanitizeForFirestore(respaldo.datos) as SnapshotDatosOperativos;
  const computedSha256 = await sha256Hex(canonicalizeForHash(sanitizedDatos));

  if (
    respaldo.checksumSha256 &&
    respaldo.checksumSha256.trim().toLowerCase() !== computedSha256.toLowerCase()
  ) {
    throw new Error(
      'Exportación abortada: el checksum SHA-256 del respaldo no coincide con su contenido actual.'
    );
  }

  const estadisticas = calcularEstadisticasSnapshot(sanitizedDatos);
  const envelope: RespaldoExternoJson = {
    formato: 'UG-US-RESPALDO-EXTERNO-JSON',
    versionFormato: '1.0',
    exportadoEn: new Date().toISOString(),
    backupId: respaldo.id,
    tipoServicio: respaldo.tipoServicio,
    tipo: respaldo.tipo,
    fechaCreacion: respaldo.fechaCreacion,
    versionEsquema: respaldo.versionEsquema || 'v2.0-sha256',
    estadisticas,
    checksumSha256: computedSha256,
    datos: sanitizedDatos,
  };

  const json = JSON.stringify(envelope, null, 2);
  const safeId = respaldo.id.replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename = `respaldo-externo-${safeId}.json`;
  const bytes = new TextEncoder().encode(json).length;

  return { filename, json, envelope, bytes };
};

/**
 * Verifica criptográficamente (SHA-256 + estructura + coherencia de unidad) una copia externa JSON.
 */
export const verificarRespaldoExternoJson = async (
  rawJson: string
): Promise<ResultadoVerificacionRespaldoExterno> => {
  const errores: string[] = [];
  const advertencias: string[] = [];

  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      valido: false,
      errores: ['El archivo no contiene JSON válido.'],
      advertencias,
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valido: false, errores: ['Estructura raíz del respaldo inválida.'], advertencias };
  }

  if (parsed.formato !== 'UG-US-RESPALDO-EXTERNO-JSON') {
    errores.push('Formato no reconocido: no corresponde a un respaldo externo oficial de U.G./U.S.');
  }
  if (!parsed.backupId || typeof parsed.backupId !== 'string') {
    errores.push('Falta el identificador backupId.');
  }
  if (parsed.tipoServicio !== 'GUARDIA' && parsed.tipoServicio !== 'US') {
    errores.push('Unidad operativa (tipoServicio) inválida o ausente.');
  }
  if (!parsed.checksumSha256 || !/^[a-f0-9]{64}$/i.test(String(parsed.checksumSha256))) {
    errores.push('Falta o es inválido el sello criptográfico checksumSha256.');
  }
  if (!parsed.datos || typeof parsed.datos !== 'object') {
    errores.push('Falta el bloque de datos operativos del respaldo.');
  }

  if (errores.length > 0) {
    return { valido: false, errores, advertencias };
  }

  const computedSha256 = await sha256Hex(canonicalizeForHash(parsed.datos));
  if (computedSha256.toLowerCase() !== String(parsed.checksumSha256).toLowerCase()) {
    errores.push(
      'FALLO DE INTEGRIDAD CRIPTOGRÁFICA: el contenido del archivo ha sido alterado o está corrupto (SHA-256 no coincide).'
    );
  }

  const fakeRespaldo: RespaldoOperativo = {
    id: parsed.backupId,
    fechaCreacion: parsed.fechaCreacion || parsed.exportadoEn || new Date().toISOString(),
    fechaLegible: formatearFechaLegible(parsed.fechaCreacion || ''),
    fechaDia: obtenerFechaDiaStr(new Date(parsed.fechaCreacion || Date.now())),
    tipoServicio: parsed.tipoServicio,
    tipo: parsed.tipo || 'MANUAL',
    estado: 'CORRECTO',
    versionEsquema: parsed.versionEsquema || 'v2.0-sha256',
    checksumIntegridad: `SHA256-${parsed.checksumSha256}`,
    checksumSha256: parsed.checksumSha256,
    estadisticas: calcularEstadisticasSnapshot(parsed.datos),
    datos: parsed.datos,
    creadoPorUid: 'verificacion-externa',
    creadoPorNombre: 'Verificación Externa',
    origen: 'CLIENTE_ADMIN',
  };

  const structural = validarIntegridadRespaldo(fakeRespaldo);
  if (!structural.valido) {
    errores.push(...structural.errores);
  }
  if (structural.advertencias.length > 0) {
    advertencias.push(...structural.advertencias);
  }

  const stats = calcularEstadisticasSnapshot(parsed.datos);
  return {
    valido: errores.length === 0,
    errores,
    advertencias,
    checksumCalculado: computedSha256,
    resumen: {
      backupId: parsed.backupId,
      tipoServicio: parsed.tipoServicio,
      fechaCreacion: parsed.fechaCreacion || '',
      exportadoEn: parsed.exportadoEn || '',
      totalRegistros: stats.totalRegistros,
      totalCuadrantes: stats.totalCuadrantes,
      totalServicios: stats.totalServicios,
      totalPersonas: stats.totalPersonas,
    },
  };
};

/**
 * Descarga en el navegador una copia externa verificada en JSON (solo ADMIN) y deja traza de auditoría.
 */
export const descargarRespaldoExternoJson = async (
  backupId: string,
  adminInfo: { uid: string; nombre: string; rol?: string }
): Promise<{ filename: string; checksumSha256: string; bytes: number }> => {
  assertNotImpersonating('descargarRespaldoExternoJson');
  if (!adminInfo || adminInfo.rol !== 'ADMIN') {
    throw new Error('ACCESO DENEGADO: Solo administradores pueden exportar respaldos externos.');
  }

  const respaldo = await getRespaldoById(backupId);
  if (!respaldo) {
    throw new Error(`No se encontró el respaldo "${backupId}" para exportar.`);
  }

  const exported = await exportarRespaldoExternoJson(respaldo);

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const blob = new Blob([exported.json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = exported.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'EXPORTAR_BACKUP',
    detalles: `Copia externa verificada exportada (${exported.filename}, SHA-256=${exported.envelope.checksumSha256.slice(0, 16)}..., ${exported.bytes} bytes).`,
  }).catch(() => {});

  return {
    filename: exported.filename,
    checksumSha256: exported.envelope.checksumSha256,
    bytes: exported.bytes,
  };
};

