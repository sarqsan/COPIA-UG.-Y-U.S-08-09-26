import { prepararPendienteSincronizacionUS, mismaRevisionPendienteUS, procesarPendienteSincronizacionUS } from '../utils/colaSincronizacionUS';
import { maskPersonalLabel } from '../utils/personalDisplayPrivacy';
import { validarAusenciasUSParaGeneracion, mapaAusenciasUSDesdeSolicitudes } from '../utils/ausenciasUSGeneracion';
import { getMaintenanceUSBulkResetBlock, MAINTENANCE_MODE } from '../constants/maintenance';
import { SolicitudAusenciaUS, AusenciaDiaUS, TipoAusenciaUS } from '../types/usTypes';
import { Persona } from '../types';
import { registrarAuditLog } from './auditService';
import { crearNotificacion, guardarAusenciaConNotificaciones, prepararNotificacion, registrarNotificacionLocal, type NuevaNotificacion } from './notificacionesService';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { desglosarPeriodoPermisoUS, expandirRangoFechas } from './festivosUSService';
import { validarDisponibilidadDias } from './bolsaDiasService';
import {
  sincronizarAusenciaEnCuadrantesUS,
  getCuadrantes,
  getServiciosByCuadranteId,
} from './cuadranteService';
import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  getDocFromServer,
  limit,
  setDoc,
  updateDoc,
  onSnapshot,
  query,
  where,
  orderBy,
  writeBatch,
  runTransaction,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { getApprovedAliasUS } from '../utils/aliasHelper';
import { recordFirestoreRead } from './firestoreReadUsage';
import {
  fetchOperationalAusenciasUSViaServer,
} from './authClientService';

export { expandirRangoFechas };

const AUSENCIAS_US_STORAGE_KEY = 'solicitudes_ausencias_us_cache_v1';
const AUSENCIAS_US_COLLECTION = 'ausencias_us';

let memoryAusenciasUS: SolicitudAusenciaUS[] = [];

// Guardas anti-realimentación de la reconstrucción U.S. La recuperación se
// ejecuta como máximo una vez por sesión para una misma fuente/firma y nunca
// vuelve a emitir eventos ni reescribir documentos si no hay datos nuevos.
const AUSENCIAS_US_RECON_SESSION_PREFIX = 'ausencias-us:recon:';
let lastReconstructionSignature: string | null = null;
let lastReconstructionResult: SolicitudAusenciaUS[] = [];
let auditReconstructionAttempted = false;
let reconstructionInFlight: Promise<SolicitudAusenciaUS[]> | null = null;

const hasSessionFlag = (key: string): boolean => {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
};

const setSessionFlag = (key: string): void => {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, '1');
  } catch {
    // Almacenamiento no disponible: la deduplicación en memoria sigue activa.
  }
};

const buildReconstructionSignature = (items: SolicitudAusenciaUS[]): string =>
  items
    .map((s) => s.id)
    .sort()
    .join('|');

/** Solo para pruebas: reinicia las guardas de reconstrucción de la sesión. */
export function resetAusenciasUSReconstructionGuardsForTests(): void {
  lastReconstructionSignature = null;
  lastReconstructionResult = [];
  auditReconstructionAttempted = false;
  try {
    if (typeof sessionStorage !== 'undefined') {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith(AUSENCIAS_US_RECON_SESSION_PREFIX)) {
          sessionStorage.removeItem(key);
        }
      }
    }
  } catch {
    // Ignorado.
  }
}

export const notifyAusenciasUSListeners = () => {
  // Un aviso de interfaz nunca debe convertir una escritura ya confirmada
  // en un aparente fallo que invite a repetirla.
  try {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('ausencias_us_updated'));
  } catch (error) {
    console.warn('Ausencia confirmada; no se pudo actualizar la vista.', error);
  }
};

// Cargar caché local
const loadAusenciasCache = (): SolicitudAusenciaUS[] => {
  if (typeof localStorage === 'undefined') return memoryAusenciasUS;
  try {
    const raw = localStorage.getItem(AUSENCIAS_US_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryAusenciasUS = parsed;
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Error loading ausencias US from cache:', e);
  }
  return memoryAusenciasUS;
};

const saveAusenciasCache = () => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(AUSENCIAS_US_STORAGE_KEY, JSON.stringify(memoryAusenciasUS));
  } catch (e) {
    console.warn('Error saving ausencias US to cache:', e);
  }
};

loadAusenciasCache();

/**
 * Nombres de los meses en español.
 */
const MESES_ES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

/**
 * Formatea una fecha YYYY-MM-DD a DD/MM/YYYY.
 */
export const formatearFechaVisual = (fechaIso: string): string => {
  if (!fechaIso) return '';
  const partes = fechaIso.split('-');
  if (partes.length !== 3) return fechaIso;
  return `${partes[2]}/${partes[1]}/${partes[0]}`;
};

/**
 * Calcula el día límite para solicitudes del mes (día 10 del MES ANTERIOR o último día laborable anterior).
 * Regla reglamentaria: La fecha tope para solicitar permisos/vacaciones/AP de un mes M es antes de que
 * la app saque el cuadrante de ese mes, es decir, el día 10 del mes M-1 (Agosto para Septiembre).
 */
export const calcularFechaLimiteSolicitud = (
  anio: number,
  mes: number
): {
  fechaLimite: string;
  fechaLimiteFormateada: string;
  esValidaHoy: boolean;
  mesSolicitadoNombre: string;
  mesLimiteNombre: string;
  mensajeExplicativo: string;
} => {
  // mes: 1-12 (mes de la ausencia solicitada)
  let anioLimite = anio;
  let mesLimite = mes - 1;
  if (mesLimite === 0) {
    mesLimite = 12;
    anioLimite = anio - 1;
  }

  // Día 10 del mes anterior
  const d10 = new Date(anioLimite, mesLimite - 1, 10);
  const diaSemana = d10.getDay(); // 0 = Domingo, 6 = Sábado
  
  let diaLimite = 10;
  if (diaSemana === 0) {
    // Domingo -> Viernes 8
    diaLimite = 8;
  } else if (diaSemana === 6) {
    // Sábado -> Viernes 9
    diaLimite = 9;
  }

  const mm = String(mesLimite).padStart(2, '0');
  const dd = String(diaLimite).padStart(2, '0');
  const fechaLimiteStr = `${anioLimite}-${mm}-${dd}`;
  const fechaLimiteFormateada = `${dd}/${mm}/${anioLimite}`;

  const hoy = new Date();
  const hoyStr = hoy.toISOString().split('T')[0];
  const esValidaHoy = hoyStr <= fechaLimiteStr;

  const mesSolicitadoNombre = MESES_ES[mes - 1] || `Mes ${mes}`;
  const mesLimiteNombre = MESES_ES[mesLimite - 1] || `Mes ${mesLimite}`;

  const mensajeExplicativo = esValidaHoy
    ? `Plazo abierto para ${mesSolicitadoNombre}. La fecha límite de solicitud finaliza el ${fechaLimiteFormateada} (${diaLimite} de ${mesLimiteNombre}), antes de confeccionar el cuadrante.`
    : `Plazo finalizado para ${mesSolicitadoNombre}. La fecha tope fue el ${fechaLimiteFormateada} (${diaLimite} de ${mesLimiteNombre}), antes de la publicación del cuadrante. Si necesitas un día de A.P. o Permiso, contacta con el Administrador para que pueda cambiártelo por un día de presente.`;

  return {
    fechaLimite: fechaLimiteStr,
    fechaLimiteFormateada,
    esValidaHoy,
    mesSolicitadoNombre,
    mesLimiteNombre,
    mensajeExplicativo,
  };
};

/**
 * Calcula el cupo máximo diario de ausencias (V, P, AP) simultáneas para la U.S.
 * Regla: Para 16 personas en el cuadrante el cupo es 4. Si son más de 16, el cupo es (N - 12).
 */
export const calcularCupoMaximoAusenciasUS = (totalMiembrosUS: number = 16): number => {
  const n = totalMiembrosUS > 0 ? totalMiembrosUS : 16;
  if (n > 16) {
    return Math.max(1, n - 12);
  }
  return 4;
};

/**
 * Reconstruye y recupera de forma exhaustiva las solicitudes de ausencia U.S.
 * a partir de las fuentes autenticadas (sin incluir registros nominales embebidos en el bundle público):
 * 1. Todos los servicios diarios de los cuadrantes U.S. confirmados (srv.ausencias).
 * 2. El registro inmutable de auditoría (auditLogs) para rescates de concesiones directas.
 * 3. Respaldos guardados en respaldos_sistema o en caché local de la sesión.
 *
 * Restaura el historial, recalcula días computables y no computables,
 * actualiza la memoria, el almacenamiento local y persiste en Firestore.
 */
const reconstruirAusenciasUSDesdeCuadrantesInternal = async (options?: {
  isAdmin?: boolean;
}): Promise<SolicitudAusenciaUS[]> => {
  const recuperadasMap = new Map<string, SolicitudAusenciaUS>();

  // 1. Escanear Cuadrantes U.S. (C-02: filtrado explícito por tipoServicio='US')
  try {
    const cuadrantes = await getCuadrantes({ tipoServicio: 'US' });
    const cuadrantesUS = cuadrantes.filter(
      (c) => c.tipoServicio === 'US' || c.id?.includes('-us-') || (c as any).configuracionUS
    );

    // Inspeccionar caché local de servicios en caso de estar offline
    const serviciosDeCacheLocal: Record<string, any[]> = {};
    if (typeof localStorage !== 'undefined') {
      try {
        const rawSrv = localStorage.getItem('cuadrantes_servicios_cache_v9');
        if (rawSrv) {
          const parsed = JSON.parse(rawSrv);
          Object.assign(serviciosDeCacheLocal, parsed);
        }
      } catch (e) {
        // Ignorar
      }
    }

    // Para cada cuadrante U.S.
    for (const c of cuadrantesUS) {
      let srvList: any[] = [];
      try {
        srvList = await getServiciosByCuadranteId(c.id);
      } catch {
        // Fallback
      }
      if (!srvList || srvList.length === 0) {
        srvList = serviciosDeCacheLocal[c.id] || [];
      }

      // Agrupar ausencias encontradas por persona y tipo / solicitudId
      const gruposPorPersonaYTipo = new Map<string, {
        personaId: string;
        personaNombre: string;
        tipo: TipoAusenciaUS;
        fechas: Set<string>;
        motivos: string[];
        solicitudIdOriginal?: string;
      }>();

      for (const srv of srvList) {
        if (!srv || !srv.fecha || !srv.ausencias || !Array.isArray(srv.ausencias)) continue;

        for (const aus of srv.ausencias) {
          if (!aus || !aus.personaId) continue;

          const tipoAusencia: TipoAusenciaUS =
            aus.tipo === 'V' || (aus.tipo as any) === 'VACACIONES'
              ? 'VACACIONES'
              : aus.tipo === 'PER' || aus.tipo === 'P' || (aus.tipo as any) === 'PERMISO'
              ? 'PERMISO'
              : 'ASUNTOS_PROPIOS';

          const key = aus.solicitudId
            ? `sol_${aus.solicitudId}`
            : `${aus.personaId}_${tipoAusencia}_${c.id}`;

          if (!gruposPorPersonaYTipo.has(key)) {
            gruposPorPersonaYTipo.set(key, {
              personaId: aus.personaId,
              personaNombre: aus.personaNombre || 'Usuario U.S.',
              tipo: tipoAusencia,
              fechas: new Set<string>(),
              motivos: [],
              solicitudIdOriginal: aus.solicitudId,
            });
          }

          const g = gruposPorPersonaYTipo.get(key)!;
          g.fechas.add(srv.fecha);
          if (aus.personaNombre && (!g.personaNombre || g.personaNombre === 'Usuario U.S.')) {
            g.personaNombre = aus.personaNombre;
          }
          if (aus.motivo && !g.motivos.includes(aus.motivo)) {
            g.motivos.push(aus.motivo);
          }
        }
      }

      // Generar SolicitudAusenciaUS para cada grupo detectado
      for (const [, g] of gruposPorPersonaYTipo.entries()) {
        const fechasOrdenadas = Array.from(g.fechas).sort();
        if (fechasOrdenadas.length === 0) continue;

        const fechaInicio = fechasOrdenadas[0];
        const fechaFin = fechasOrdenadas[fechasOrdenadas.length - 1];
        const desglose = desglosarPeriodoPermisoUS(fechasOrdenadas, g.tipo);

        const solId = g.solicitudIdOriginal || `sol-recuperada-${g.personaId}-${g.tipo.substring(0, 3)}-${fechaInicio}`;
        const motivoTxt = g.motivos.length > 0 ? g.motivos.join('; ') : 'Recuperado de cuadrante';

        const solRecuperada: SolicitudAusenciaUS = {
          id: solId,
          personaId: g.personaId,
          personaNombre: g.personaNombre,
          tipoAusencia: g.tipo,
          fechaInicio,
          fechaFin,
          fechasAfectadas: fechasOrdenadas,
          diasConsumibles: desglose.totalDiasConsumibles,
          diasTotales: desglose.totalDiasSolicitados,
          diasNoConsumibles: desglose.totalDiasNoConsumibles,
          festivosExcluidos: desglose.fechasFestivas,
          finesSemanaExcluidos: desglose.fechasFinesSemana,
          motivo: motivoTxt,
          estado: 'APROBADA',
          fechaSolicitud: `${fechaInicio}T08:00:00.000Z`,
          fechaResolucion: `${fechaInicio}T09:00:00.000Z`,
          adminResolucionNombre: 'Administración (Recuperado)',
          documentoJustificativoEntregado: true,
        };

        recuperadasMap.set(solRecuperada.id, solRecuperada);
      }
    }
  } catch (errCuadrantes) {
    console.warn('Aviso recuperando ausencias desde cuadrantes:', errCuadrantes);
  }

  // 3. M-05 / 3.F: Escanear registros de auditoría inmutables (auditLogs) solo en sesiones ADMIN explícitas
  //    (auditLogs es estrictamente solo-ADMIN en firestore.rules; evita lecturas denegadas a usuarios ordinarios).
  // Auditoría: únicamente cuando los cuadrantes no aportan nada nuevo y la
    // memoria sigue por debajo del umbral mínimo. Evita descargar auditLogs
    // completa en cada reconstrucción de cada panel administrativo.
  const memoryHasMinimum = memoryAusenciasUS.filter(
    (s) => s.personaNombre && !s.personaNombre.startsWith('Guardia US') && !s.personaId?.startsWith('test-')
  ).length;
  if (options?.isAdmin === true) {
    const shouldScanAudit =
      recuperadasMap.size === 0 &&
      memoryHasMinimum < 5 &&
      !auditReconstructionAttempted &&
      !hasSessionFlag(`${AUSENCIAS_US_RECON_SESSION_PREFIX}audit`);
    if (shouldScanAudit) {
      auditReconstructionAttempted = true;
      setSessionFlag(`${AUSENCIAS_US_RECON_SESSION_PREFIX}audit`);
    }
    try {
      if (!shouldScanAudit) {
        throw new Error('AUDIT_SCAN_SKIPPED');
      }
      const auditSnap = await getDocs(collection(db, 'auditLogs'));
      const logs = auditSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
      logs.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));

      for (const l of logs) {
        const det = l.detalles || '';
        const acc = l.accion || '';

        // Ignorar mocks sintéticos de pruebas
        if (
          (l.personaNombre && l.personaNombre.startsWith('Guardia US')) ||
          (l.personaId && l.personaId.startsWith('test-'))
        ) {
          continue;
        }

        // Anulaciones / cancelaciones
        if (acc === 'ELIMINAR_BLOQUEO' || det.includes('Eliminación/anulación de permiso')) {
          const matchElim = det.match(/\(([A-Z_]+)\s+(\d{4}-\d{2}-\d{2})\s+a\s+(\d{4}-\d{2}-\d{2})\)/);
          if (matchElim) {
            const [, , inicio, fin] = matchElim;
            for (const [k, s] of recuperadasMap.entries()) {
              if (
                s.personaNombre === l.personaNombre &&
                s.fechaInicio === inicio &&
                s.fechaFin === fin
              ) {
                recuperadasMap.delete(k);
              }
            }
          }
          continue;
        }

        // Asignaciones o autorizaciones de solicitudes
        const matchAsig = det.match(
          /(?:Asignación manual.*?de|Autorización de solicitud.*?de)\s+([A-Z_]+)\s+\((\d{4}-\d{2}-\d{2})\s+a\s+(\d{4}-\d{2}-\d{2})\)/
        );
        if (matchAsig) {
          const [, tipoRaw, fechaInicio, fechaFin] = matchAsig;
          const tipo: TipoAusenciaUS =
            tipoRaw === 'VACACIONES'
              ? 'VACACIONES'
              : tipoRaw === 'PERMISO'
              ? 'PERMISO'
              : 'ASUNTOS_PROPIOS';

          const personaNombre = l.personaNombre || 'Usuario U.S.';
          const personaId = l.personaId || `us-persona-${personaNombre.toLowerCase()}`;

          const matchId = det.match(/\[ID:\s*([a-zA-Z0-9_-]+)\]/);
          const solId = matchId ? matchId[1] : `sol-audit-${l.id || Date.now()}`;

          const fechas = expandirRangoFechas(fechaInicio, fechaFin);
          const desglose = desglosarPeriodoPermisoUS(fechas, tipo);

          const solAudit: SolicitudAusenciaUS = {
            id: solId,
            personaId,
            personaNombre,
            tipoAusencia: tipo,
            fechaInicio,
            fechaFin,
            fechasAfectadas: fechas,
            diasConsumibles: desglose.totalDiasConsumibles,
            diasTotales: desglose.totalDiasSolicitados,
            diasNoConsumibles: desglose.totalDiasNoConsumibles,
            festivosExcluidos: desglose.fechasFestivas,
            finesSemanaExcluidos: desglose.fechasFinesSemana,
            motivo: l.motivo || 'Asignación registrada en auditoría',
            estado: 'APROBADA',
            fechaSolicitud: l.timestamp || new Date().toISOString(),
            fechaResolucion: l.timestamp || new Date().toISOString(),
            adminResolucionNombre: l.adminNombre || 'Administrador',
            documentoJustificativoEntregado: true,
          };

          recuperadasMap.set(solAudit.id, solAudit);
        }
      }
    } catch {
      // Si no hay acceso a auditLogs, el paso 1 y 2 ya garantizan la reconstrucción
    }
  }

  // 4. Escanear respaldos en localStorage ('app_cached_respaldos_v1')
  if (typeof localStorage !== 'undefined') {
    try {
      const rawRespaldos = localStorage.getItem('app_cached_respaldos_v1');
      if (rawRespaldos) {
        const respaldos = JSON.parse(rawRespaldos);
        if (Array.isArray(respaldos)) {
          for (const r of respaldos) {
            const items = r.datos?.ausenciasIncidencias || r.datos?.solicitudesAusenciasUS;
            if (Array.isArray(items)) {
              for (const it of items) {
                if (it && it.id && it.personaId && it.tipoAusencia && !recuperadasMap.has(it.id)) {
                  recuperadasMap.set(it.id, it as SolicitudAusenciaUS);
                }
              }
            }
          }
        }
      }
    } catch (e) {
      // Ignorar
    }
  }

  const resultadoFinal = Array.from(recuperadasMap.values()).sort((a, b) =>
    b.fechaInicio.localeCompare(a.fechaInicio)
  );

  if (resultadoFinal.length > 0) {
    const signature = buildReconstructionSignature(resultadoFinal);
    const existingIds = new Set(memoryAusenciasUS.map((s) => s.id));
    const hasNewRecords = resultadoFinal.some((s) => !existingIds.has(s.id));

    // Mergear con lo que hubiera en memoria sin pisar
    const mergedMap = new Map<string, SolicitudAusenciaUS>();
    memoryAusenciasUS.forEach((s) => mergedMap.set(s.id, s));
    resultadoFinal.forEach((s) => mergedMap.set(s.id, s));
    memoryAusenciasUS = Array.from(mergedMap.values()).sort((a, b) =>
      b.fechaInicio.localeCompare(a.fechaInicio)
    );
    saveAusenciasCache();

    if (hasNewRecords) {
      invalidateSolicitudesAusenciaUSCache();
      notifyAusenciasUSListeners();
    }

    // Una lectura/reconstrucción nunca puede sobrescribir documentos activos
    // ni resucitar bajas lógicas con una fotografía histórica de cuadrantes.
    // La recuperación se conserva para visualización, sin escribir Firestore.

    lastReconstructionSignature = signature;
    lastReconstructionResult = resultadoFinal;
    return resultadoFinal;
  }

  // Un barrido sin hallazgos devuelve vacío. No se resucita la última foto:
  // las fuentes actuales (cuadrantes/servicios) son la verdad tras una baja.
  return resultadoFinal;
};

/**
 * Reconstrucción deduplicada: llamadas concurrentes comparten una sola
 * exploración de cuadrantes/servicios/auditoría.
 */
export const reconstruirAusenciasUSDesdeCuadrantes = async (options?: {
  isAdmin?: boolean;
}): Promise<SolicitudAusenciaUS[]> => {
  if (reconstructionInFlight) return reconstructionInFlight;
  const run = reconstruirAusenciasUSDesdeCuadrantesInternal(options).finally(() => {
    if (reconstructionInFlight === run) reconstructionInFlight = null;
  });
  reconstructionInFlight = run;
  return run;
};

/**
 * Obtiene las solicitudes de ausencia de la U.S.
 * C-02: Para usuarios ordinarios U.S., utiliza el resumen operativo proyectado del servidor
 * (para cálculo de cupo diario sin exponer motivos ni nombres históricos ajenos) complementado
 * con la consulta filtrada `where('personaId', '==', personaId)` compatible con firestore.rules.
 */
const AUSENCIAS_US_READ_CACHE_TTL_MS = 15_000;
let ausenciasUsReadInFlight: Promise<SolicitudAusenciaUS[]> | null = null;
let ausenciasUsReadCache: { at: number; items: SolicitudAusenciaUS[] } | null = null;

/** Invalida la caché de lectura compartida tras una mutación de ausencias. */
export const invalidateSolicitudesAusenciaUSCache = (): void => {
  ausenciasUsReadCache = null;
};

export const getSolicitudesAusenciaUS = async (options?: {
  personaId?: string | null;
  isAdmin?: boolean;
  /** Fuerza lectura fresca; por defecto se reutiliza una lectura reciente. */
  force?: boolean;
}): Promise<SolicitudAusenciaUS[]> => {
  const isOrdinaryUserScope = options?.isAdmin === false;
  // El ámbito ADMIN completo es el costoso. Se comparte durante unos segundos
  // entre el panel, la suscripción y los modales; las mutaciones invalidan.
  const canShareAdminRead = !isOrdinaryUserScope && !options?.personaId;
  if (canShareAdminRead && !options?.force) {
    if (
      ausenciasUsReadCache &&
      Date.now() - ausenciasUsReadCache.at < AUSENCIAS_US_READ_CACHE_TTL_MS
    ) {
      return ausenciasUsReadCache.items;
    }
    if (ausenciasUsReadInFlight) return ausenciasUsReadInFlight;
  }

  const run = (async (): Promise<SolicitudAusenciaUS[]> => {
  let firestoreItems: SolicitudAusenciaUS[] = [];

  if (isOrdinaryUserScope) {
    // 1. Resumen operativo proyectado vía servidor (propias completas + cupo mínimo de terceros)
    try {
      const serverRes = await fetchOperationalAusenciasUSViaServer();
      if (serverRes.success && Array.isArray(serverRes.solicitudes)) {
        for (const it of serverRes.solicitudes as Array<SolicitudAusenciaUS & { eliminadoLogico?: boolean }>) {
          if (
            it &&
            !it.eliminadoLogico &&
            it.personaNombre &&
            !it.personaNombre.startsWith('Guardia US') &&
            !it.personaId?.startsWith('test-')
          ) {
            firestoreItems.push(it);
          }
        }
      }
    } catch {
      // Fallback a consulta filtrada propia + cuadrantes
    }

    // 2. Consulta directa acotada en Firestore únicamente de sus propias solicitudes
    if (options?.personaId) {
      try {
        const colRef = collection(db, AUSENCIAS_US_COLLECTION);
        const qOwn = query(colRef, where('personaId', '==', options.personaId));
        const snap = await getDocs(qOwn);
        const byId = new Map<string, SolicitudAusenciaUS>();
        firestoreItems.forEach((it) => byId.set(it.id, it));
        snap.forEach((d) => {
          const it = d.data() as SolicitudAusenciaUS & { eliminadoLogico?: boolean };
          if (
            it &&
            !it.eliminadoLogico &&
            it.personaNombre &&
            !it.personaNombre.startsWith('Guardia US') &&
            !it.personaId?.startsWith('test-')
          ) {
            byId.set(it.id || d.id, { ...it, id: it.id || d.id });
          }
        });
        firestoreItems = Array.from(byId.values());
      } catch (e: any) {
        console.warn('Aviso de lectura filtrada Firestore ausencias_us:', e?.message || e);
      }
    }
  } else {
    try {
      const colRef = collection(db, AUSENCIAS_US_COLLECTION);
      const snap = await getDocs(colRef);
      snap.forEach((d) => {
        const it = d.data() as SolicitudAusenciaUS & { eliminadoLogico?: boolean };
        if (
          it &&
          !it.eliminadoLogico &&
          it.personaNombre &&
          !it.personaNombre.startsWith('Guardia US') &&
          !it.personaId?.startsWith('test-')
        ) {
          firestoreItems.push(it);
        }
      });
    } catch (e: any) {
      console.warn('Aviso de lectura Firestore ausencias_us:', e?.message || e);
    }
  }

  const cached = loadAusenciasCache().filter(
    (s) => s.personaNombre && !s.personaNombre.startsWith('Guardia US') && !s.personaId?.startsWith('test-')
  );

  // Si Firestore o la caché contienen menos de 5 registros, asegurar la
  // sincronización integral. Si la última reconstrucción ya está representada
  // íntegramente en memoria/caché no se repite el barrido de cuadrantes,
  // servicios y auditoría (evita el ciclo reconstrucción → evento → recarga).
  const knownIds = new Set<string>();
  firestoreItems.forEach((s) => knownIds.add(s.id));
  cached.forEach((s) => knownIds.add(s.id));
  const lastRecoveryAlreadyRepresented =
    lastReconstructionResult.length > 0 &&
    lastReconstructionResult.every((s) => knownIds.has(s.id));
  let baseRecuperadas: SolicitudAusenciaUS[] = [];
  if ((firestoreItems.length < 5 || cached.length < 5) && !lastRecoveryAlreadyRepresented) {
    baseRecuperadas = await reconstruirAusenciasUSDesdeCuadrantes({
      isAdmin: !isOrdinaryUserScope,
    });
  }

  const mergedMap = new Map<string, SolicitudAusenciaUS>();
  baseRecuperadas.forEach((s) => mergedMap.set(s.id, s));
  cached.forEach((s) => mergedMap.set(s.id, s));
  firestoreItems.forEach((s) => mergedMap.set(s.id, s));

  memoryAusenciasUS = Array.from(mergedMap.values()).sort((a, b) =>
    b.fechaInicio.localeCompare(a.fechaInicio)
  );
  saveAusenciasCache();
  if (canShareAdminRead) {
    ausenciasUsReadCache = { at: Date.now(), items: memoryAusenciasUS };
  }
  return memoryAusenciasUS;
  })();

  if (!canShareAdminRead) return run;
  ausenciasUsReadInFlight = run;
  try {
    return await run;
  } finally {
    if (ausenciasUsReadInFlight === run) ausenciasUsReadInFlight = null;
  }
};

/**
 * Cuenta cuántas personas tienen ausencia (V, P, AP) autorizada o solicitada pendiente en una fecha concreta.
 */
export const contarAusenciasEnFecha = (
  fecha: string,
  solicitudes: SolicitudAusenciaUS[],
  excluirSolicitudId?: string
): {
  total: number;
  personasNombres: string[];
  detalles: { personaNombre: string; tipo: string; id: string; estado: string }[];
} => {
  const activas = solicitudes.filter(
    (s) =>
      s.estado !== 'RECHAZADA' &&
      (!excluirSolicitudId || s.id !== excluirSolicitudId) &&
      s.fechasAfectadas.includes(fecha)
  );

  return {
    total: activas.length,
    personasNombres: activas.map((s) => s.personaNombre),
    detalles: activas.map((s) => ({
      personaNombre: s.personaNombre,
      tipo: s.tipoAusencia === 'VACACIONES' ? 'V' : s.tipoAusencia === 'PERMISO' ? 'PER' : 'AP',
      id: s.id,
      estado: s.estado,
    })),
  };
};

/**
 * Solicita Vacaciones, Permiso o Asuntos Propios (A.P.) desde el portal de usuario o perfil.
 * Aplica validaciones estrictas:
 * 1. Límite de cupo (4 personas para plantilla de 16, o N-12 si son más) tanto solicitadas como aprobadas.
 * 2. Plazo antes del día 10 del mes (o último laborable anterior).
 * 3. Disponibilidad de saldo basada estrictamente en diasConsumibles (NUNCA en diasTotales).
 */
export const solicitarAusenciaUS = async (params: {
  persona: Persona;
  tipoAusencia: 'VACACIONES' | 'PERMISO' | 'ASUNTOS_PROPIOS';
  fechaInicio: string;
  fechaFin: string;
  motivo?: string;
  totalMiembrosUS?: number;
  forzarPorAdmin?: boolean;
  adminInfo?: { uid: string; nombre: string };
}, persistir: (coleccion: 'ausencias_us', ausencia: Record<string, any>, avisos: NuevaNotificacion[]) => Promise<void> = guardarAusenciaConNotificaciones,
  leerSolicitudes: typeof getSolicitudesAusenciaUS = getSolicitudesAusenciaUS): Promise<{ success: boolean; message: string; solicitud?: SolicitudAusenciaUS }> => {
  assertNotImpersonating('solicitarAusenciaUS');
  const { persona, tipoAusencia, fechaInicio, fechaFin, motivo, totalMiembrosUS = 16, forzarPorAdmin, adminInfo } = params;

  const fechas = expandirRangoFechas(fechaInicio, fechaFin);
  if (fechas.length === 0) {
    return { success: false, message: 'El rango de fechas seleccionado no es válido.' };
  }

  // 1. Validar plazo mensual (a menos que sea asignado por el administrador)
  if (!forzarPorAdmin) {
    // Regla obligatoria: Del 15 de diciembre al 15 de enero nadie puede solicitar permisos, AP ni vacaciones.
    // Solo los administradores pueden asignarlos en caso necesario (forzarPorAdmin: true).
    const fechaEnPeriodoNavidad = fechas.find((f) => {
      const partes = f.split('-');
      if (partes.length !== 3) return false;
      const m = parseInt(partes[1], 10);
      const d = parseInt(partes[2], 10);
      return (m === 12 && d >= 15) || (m === 1 && d <= 15);
    });

    if (fechaEnPeriodoNavidad) {
      return {
        success: false,
        message: 'PERIODO RESTRINGIDO: Del 15 de diciembre al 15 de enero no está permitido solicitar días de permiso, asuntos propios ni vacaciones. Solo los administradores pueden asignarlos en caso necesario.',
      };
    }

    // Comprobar cada mes afectado por las fechas
    const mesesAfectados = new Set<string>();
    fechas.forEach((f) => {
      const [y, m] = f.split('-');
      mesesAfectados.add(`${y}-${m}`);
    });

    for (const anioMes of mesesAfectados) {
      const [anioStr, mesStr] = anioMes.split('-');
      const anioNum = parseInt(anioStr, 10);
      const mesNum = parseInt(mesStr, 10);
      const { fechaLimiteFormateada, esValidaHoy, mesSolicitadoNombre, mesLimiteNombre } = calcularFechaLimiteSolicitud(anioNum, mesNum);

      if (!esValidaHoy) {
        return {
          success: false,
          message: `El plazo para solicitar permisos/vacaciones para ${mesSolicitadoNombre} finalizó el ${fechaLimiteFormateada} (antes de confeccionar el cuadrante mensual). Si necesitas un día de A.P. o Permiso, contacta con el Administrador para solicitar un cambio por un día de presente.`,
        };
      }
    }
  }

  const todas = await leerSolicitudes({
    personaId: persona.id,
    isAdmin: Boolean(forzarPorAdmin),
  });

  // 2. Validar cupo máximo de personas por día para usuarios comunes (4 para plantilla 16, o N - 12 si son más)
  // REGLA: El Administrador NO tiene este límite al asignar o gestionar ausencias
  if (!forzarPorAdmin) {
    const cupoMaximo = calcularCupoMaximoAusenciasUS(totalMiembrosUS);

    for (const f of fechas) {
      const conteo = contarAusenciasEnFecha(f, todas);
      if (conteo.total >= cupoMaximo) {
        return {
          success: false,
          message: `El cupo para el día ${f} está lleno. Ya hay ${conteo.total} personas que han solicitado o tienen aprobado este día (${conteo.personasNombres.map(maskPersonalLabel).join(', ')}). El cupo máximo permitido es de ${cupoMaximo} usuarios.`,
        };
      }
    }
  }

  if (forzarPorAdmin) {
    if (!adminInfo || !adminInfo.nombre || !adminInfo.nombre.trim() || !adminInfo.uid) {
      return {
        success: false,
        message: 'Se requiere la identidad del administrador autenticado para asignar un permiso directo.',
      };
    }
  }

  // 3. Desglose exhaustivo del periodo según calendario U.S.
  const desglose = desglosarPeriodoPermisoUS(fechas, tipoAusencia);

  // 4. Validar disponibilidad de saldo (si no es asignado forzosamente por Administrador)
  // REGLA ÚNICA: El saldo exigido es SIEMPRE diasConsumibles, NUNCA diasTotales
  if (!forzarPorAdmin) {
    const validacion = validarDisponibilidadDias({
      persona,
      tipoAusencia,
      fechasSolicitadas: fechas,
      diasConsumibles: desglose.totalDiasConsumibles,
      diasTotales: desglose.totalDiasSolicitados,
      solicitudes: todas,
    });

    if (!validacion.suficiente) {
      return {
        success: false,
        message:
          validacion.mensajeAdvertencia ||
          `Saldo insuficiente: dispones de ${validacion.diasDisponibles} día(s) pendientes asignados, pero este periodo requiere ${desglose.totalDiasConsumibles} día(s) computables de saldo.`,
      };
    }
  }

  // 5. Crear solicitud con desglose inequívoco de días consumibles y días no computables excluidos
  const id = `sol-aus-us-${Date.now()}-${persona.id.substring(0, 5)}`;
  const now = new Date().toISOString();

  const personaVisible = getApprovedAliasUS(persona);
  const nuevaSolicitud: SolicitudAusenciaUS = {
    id,
    personaId: persona.id,
    personaNombre: personaVisible,
    tipoAusencia,
    fechaInicio,
    fechaFin,
    fechasAfectadas: fechas,
    diasConsumibles: desglose.totalDiasConsumibles,
    diasTotales: desglose.totalDiasSolicitados,
    diasNoConsumibles: desglose.totalDiasNoConsumibles,
    festivosExcluidos: desglose.fechasFestivas,
    finesSemanaExcluidos: desglose.fechasFinesSemana,
    motivo: motivo || '',
    estado: forzarPorAdmin ? 'APROBADA' : 'PENDIENTE_ADMIN',
    fechaSolicitud: now,
    fechaResolucion: forzarPorAdmin ? now : undefined,
    adminResolucionNombre: forzarPorAdmin ? adminInfo?.nombre.trim() : undefined,
    documentoJustificativoEntregado: forzarPorAdmin ? true : false,
  };

  const detalleExcluidosTxt = desglose.totalDiasNoConsumibles > 0
    ? ` (${desglose.totalDiasConsumibles} días consumibles, ${desglose.totalDiasNoConsumibles} no computables excluidos)`
    : ` (${fechas.length} días consumibles)`;
  const tipoLabel = tipoAusencia === 'VACACIONES' ? 'Vacaciones' : tipoAusencia === 'PERMISO' ? 'Permiso' : 'Asuntos Propios (A.P.)';
  const avisos: NuevaNotificacion[] = [{
    tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: 'US', esParaAdmin: true,
    titulo: `Revisar cobertura U.S. - ${personaVisible}`,
    mensaje: `${personaVisible}: ${tipoLabel} del ${fechaInicio} al ${fechaFin}${detalleExcluidosTxt}. Revisa los servicios asignados y gestiona la cobertura si corresponde.`,
    linkTab: 'cuadrantes', referenciaId: id,
  }];
  // No publicar en memoria ni declarar éxito antes de confirmar ausencia y
  // aviso. Un resultado incierto requiere consultar antes de volver a enviar.
  try { await persistir('ausencias_us', nuevaSolicitud, avisos); }
  catch {
    return { success: false, message: 'No se ha podido confirmar la ausencia y el aviso. Comprueba su estado antes de reintentar.' };
  }
  memoryAusenciasUS.unshift(nuevaSolicitud);
  saveAusenciasCache();
  invalidateSolicitudesAusenciaUSCache();
  notifyAusenciasUSListeners();

  if (forzarPorAdmin && adminInfo) {
    try {
      await registrarAuditLog({
        adminUid: adminInfo.uid, adminNombre: adminInfo.nombre, accion: 'COMUNICAR_AUSENCIA',
        personaId: persona.id, personaNombre: persona.nombre,
        detalles: `Asignación manual por Administrador de ${tipoAusencia} (${fechaInicio} a ${fechaFin})${detalleExcluidosTxt} para ${persona.nombre}. (Exento de límite de cupo).`,
      });
    } catch (e) { console.warn('Ausencia confirmada; no se pudo registrar la auditoría adicional.', e); }
  }

  const mensajeExito = forzarPorAdmin
    ? `${tipoLabel} asignadas y aprobadas correctamente para ${personaVisible}${detalleExcluidosTxt}.`
    : desglose.totalDiasNoConsumibles > 0
    ? `Solicitud de ${tipoLabel} registrada exitosamente (${desglose.totalDiasConsumibles} días computables a descontar, ${desglose.totalDiasNoConsumibles} días no computables). Recuerda entregar el documento justificativo en mano a la Administración.`
    : `Solicitud de ${tipoLabel} registrada exitosamente (${fechas.length} días). Recuerda que debes entregar el documento justificativo en mano a la Administración.`;

  return {
    success: true,
    message: mensajeExito,
    solicitud: nuevaSolicitud,
  };
};

/**
 * Resolver (Aprobar / Rechazar) solicitud de ausencia por parte del administrador.
 */
export const resolverSolicitudAusenciaUS = async (params: {
  solicitudId: string;
  aprobada: boolean;
  motivoRechazo?: string;
  totalMiembrosUS?: number;
  adminInfo: { uid: string; nombre: string };
}, persistir: typeof actualizarAusenciaUSConAviso = actualizarAusenciaUSConAviso,
  leerSolicitudes: typeof getSolicitudesAusenciaUS = getSolicitudesAusenciaUS): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('resolverSolicitudAusenciaUS');
  const { solicitudId, aprobada, motivoRechazo, totalMiembrosUS = 16, adminInfo } = params;

  if (!adminInfo || !adminInfo.nombre || !adminInfo.nombre.trim() || !adminInfo.uid) {
    return {
      success: false,
      message: 'Operación no permitida: Se requiere la identidad del administrador autenticado que ejecuta la acción.',
    };
  }

  const todas = await leerSolicitudes({ force: true });
  const solIndex = todas.findIndex((s) => s.id === solicitudId);
  if (solIndex === -1) {
    return { success: false, message: 'No se encontró la solicitud de ausencia.' };
  }

  const original = todas[solIndex];
  if (original.estado !== 'PENDIENTE_ADMIN') {
    return { success: false, message: `La solicitud ya se encuentra resuelta (${original.estado}). Solo se pueden resolver solicitudes en estado PENDIENTE_ADMIN.` };
  }
  const now = new Date().toISOString();
  const nombreAdminLimpio = adminInfo.nombre.trim();
  const sol: SolicitudAusenciaUS = { ...original, estado: aprobada ? 'APROBADA' : 'RECHAZADA', fechaResolucion: now,
    adminResolucionNombre: nombreAdminLimpio, motivoRechazo: aprobada ? undefined : (motivoRechazo || 'Denegado por necesidades del servicio') };
  try {
    await persistir(original, { estado: sol.estado, fechaResolucion: now,
      adminResolucionNombre: nombreAdminLimpio, motivoRechazo: sol.motivoRechazo ?? null,
      // No aceptar marcadores históricos que hayan podido inyectarse en altas
      // antes de endurecer las reglas de creación del usuario ordinario.
      sincronizacionCuadrantePendiente: false, sincronizacionCuadranteUS: null }, [
      { tipo: aprobada ? 'SOLICITUD_APROBADA_ADMIN' : 'SOLICITUD_RECHAZADA_ADMIN', tipoServicio: 'US',
        titulo: aprobada ? 'Permiso U.S. autorizado' : 'Permiso U.S. denegado',
        mensaje: `Tu solicitud del ${sol.fechaInicio} al ${sol.fechaFin} ha sido ${aprobada ? 'autorizada' : 'denegada'} por Administración.`,
        destinatarioPersonaId: sol.personaId, referenciaId: sol.id },
      { tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: 'US', esParaAdmin: true,
        titulo: 'Revisar cobertura tras resolución de ausencia U.S.',
        mensaje: `Se ha ${aprobada ? 'autorizado' : 'denegado'} una ausencia del ${sol.fechaInicio} al ${sol.fechaFin}. Revisa los servicios y la cobertura.`,
        linkTab: 'cuadrantes', referenciaId: sol.id },
    ]);
  } catch {
    return { success: false, message: 'No se ha podido confirmar la resolución y los avisos. Comprueba el estado antes de reintentar.' };
  }
  const i = memoryAusenciasUS.findIndex(s => s.id === solicitudId);
  if (i >= 0) memoryAusenciasUS[i] = sol; else memoryAusenciasUS.push(sol);
  saveAusenciasCache();
  invalidateSolicitudesAusenciaUSCache();
  notifyAusenciasUSListeners();

  const desglose = desglosarPeriodoPermisoUS(sol.fechasAfectadas, sol.tipoAusencia);
  const diasConsumiblesFinales =
    typeof sol.diasConsumibles === 'number' ? sol.diasConsumibles : desglose.totalDiasConsumibles;
  const diasNoConsumiblesFinales =
    typeof sol.diasNoConsumibles === 'number' ? sol.diasNoConsumibles : desglose.totalDiasNoConsumibles;

  const infoCómputo = aprobada
    ? ` [${diasConsumiblesFinales} días computables de saldo${diasNoConsumiblesFinales > 0 ? `, ${diasNoConsumiblesFinales} no computable(s) excluido(s)` : ''}]`
    : '';

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: nombreAdminLimpio,
    accion: aprobada ? 'APROBAR_COBERTURA' : 'RECHAZAR_COBERTURA',
    personaId: sol.personaId,
    personaNombre: sol.personaNombre,
    detalles: `${aprobada ? 'Autorización' : 'Denegación'} de solicitud [ID: ${sol.id}] de ${sol.tipoAusencia} (${sol.fechaInicio} a ${sol.fechaFin}) para ${sol.personaNombre} por ${nombreAdminLimpio} (UID: ${adminInfo.uid}).${!aprobada && sol.motivoRechazo ? ` Motivo: ${sol.motivoRechazo}.` : ''}${infoCómputo}`,
  });

  return {
    success: true,
    message: `Solicitud ${aprobada ? 'autorizada' : 'denegada'} correctamente por ${nombreAdminLimpio}.`,
  };
};

/** Compara los términos operativos que se han mostrado antes de sobrescribirlos. */
const mismaAusenciaOperativa = (a: any, b: SolicitudAusenciaUS): boolean =>
  !!a && !a.eliminadoLogico && a.personaId === b.personaId && a.estado === b.estado &&
  a.fechaInicio === b.fechaInicio && a.fechaFin === b.fechaFin && a.tipoAusencia === b.tipoAusencia &&
  (a.motivo ?? null) === (b.motivo ?? null);

async function actualizarAusenciaUSConAviso(original: SolicitudAusenciaUS, cambios: Record<string, any>, aviso: NuevaNotificacion | NuevaNotificacion[], fechasSincronizacion?: string[]): Promise<void> {
  const revision = fechasSincronizacion ? doc(collection(db, AUSENCIAS_US_COLLECTION)).id : null;
  const notificaciones = (Array.isArray(aviso) ? aviso : [aviso]).map(prepararNotificacion);
  await runTransaction(db, async tx => {
    const ref = doc(db, AUSENCIAS_US_COLLECTION, original.id);
    const actual = await tx.get(ref);
    if (!actual.exists() || !mismaAusenciaOperativa(actual.data(), original)) {
      throw new Error('La ausencia cambió; vuelve a consultarla antes de continuar.');
    }
    const pendiente = revision ? prepararPendienteSincronizacionUS(actual.data(), fechasSincronizacion || [], revision) : null;
    tx.update(ref, sanitizeForFirestore({ ...cambios, ...(pendiente ? { sincronizacionCuadrantePendiente: true, sincronizacionCuadranteUS: pendiente } : {}) }));
    for (const notificacion of notificaciones) tx.set(doc(db, 'notificaciones', notificacion.id), sanitizeForFirestore(notificacion));
  });
  try { notificaciones.forEach(registrarNotificacionLocal); } catch { /* Ya confirmado. */ }
}

/** Reintento idempotente de una sincronización ya registrada junto a la ausencia. */
export async function reintentarSincronizacionAusenciaUS(solicitudId: string): Promise<'completada' | 'cambiada' | 'sin-pendiente'> {
  assertNotImpersonating('reintentarSincronizacionAusenciaUS');
  const ref = doc(db, AUSENCIAS_US_COLLECTION, solicitudId);
  return procesarPendienteSincronizacionUS(
    async () => {
      const snap = await getDocFromServer(ref);
      if (!snap.exists()) throw new Error('La ausencia ya no existe; requiere revisión.');
      if (snap.data().sincronizacionCuadrantePendiente !== true) return null;
      const actual = { ...snap.data(), id: solicitudId } as any;
      const pendiente = actual.sincronizacionCuadranteUS;
      if (!pendiente || typeof pendiente.revision !== 'string' || !pendiente.revision ||
          pendiente.personaId !== actual.personaId || !Array.isArray(pendiente.fechas) ||
          pendiente.fechas.length === 0 || pendiente.fechas.length > 3000 ||
          pendiente.fechas.some((fecha: unknown) => typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) ||
          (!actual.eliminadoLogico && actual.estado !== 'APROBADA') ||
          (actual.eliminadoLogico && actual.estado !== 'ANULADA')) {
        throw new Error('La sincronización pendiente requiere revisión manual.');
      }
      return actual;
    },
    async actual => {
      const pendiente = actual.sincronizacionCuadranteUS;
      await sincronizarAusenciaEnCuadrantesUS({
        tipoAccion: actual.eliminadoLogico ? 'ELIMINAR' : 'MODIFICAR',
        solicitudId, revisionPendiente: pendiente.revision,
        solicitudAnterior: { personaId: pendiente.personaId, fechasAfectadas: pendiente.fechas },
        ...(actual.eliminadoLogico ? {} : { solicitudNueva: actual }),
      });
    },
    async actual => runTransaction(db, async tx => {
      const fresh = await tx.get(ref);
      if (!fresh.exists() || !mismaRevisionPendienteUS(fresh.data(), actual.sincronizacionCuadranteUS.revision)) return false;
      tx.update(ref, { sincronizacionCuadrantePendiente: false, sincronizacionCuadranteUS: null });
      return true;
    })
  );
}

/** Operación explícita de administración; una lectura normal no escribe. */
export async function reintentarSincronizacionesPendientesUS(): Promise<{ completadas: number; pendientes: number }> {
  assertNotImpersonating('reintentarSincronizacionesPendientesUS');
  const snap = await getDocsFromServer(query(collection(db, AUSENCIAS_US_COLLECTION), where('sincronizacionCuadrantePendiente', '==', true), limit(25)));
  let completadas = 0;
  let pendientes = 0;
  for (const item of snap.docs) {
    try {
      const resultado = await reintentarSincronizacionAusenciaUS(item.id);
      if (resultado === 'completada' || resultado === 'sin-pendiente') completadas++; else pendientes++;
    } catch (error) { pendientes++; console.warn('Sincronización de ausencia pendiente; se puede reintentar.', error); }
  }
  // Un lote lleno puede no representar toda la cola: no afirmar que está vacía.
  if (snap.size === 25) pendientes++;
  return { completadas, pendientes };
}

/**
 * Modifica los datos de una solicitud o permiso US (restringido a administradores).
 * - Permite corregir fechas, tipo de ausencia y motivo.
 * - Recalcula días computables, días no computables y festivos excluidos.
 * - Sincroniza automáticamente los cuadrantes publicados existentes.
 * - Actualiza bolsas y saldos del usuario de forma inmediata.
 */
export const modificarSolicitudAusenciaUS = async (params: {
  solicitudId: string;
  adminInfo: { uid: string; nombre: string; rol?: string };
  fechaInicio: string; // YYYY-MM-DD
  fechaFin: string; // YYYY-MM-DD
  tipoAusencia: TipoAusenciaUS;
  motivo?: string;
}, persistir: typeof actualizarAusenciaUSConAviso = actualizarAusenciaUSConAviso,
leerSolicitudes: typeof getSolicitudesAusenciaUS = getSolicitudesAusenciaUS,
sincronizar: typeof reintentarSincronizacionAusenciaUS = reintentarSincronizacionAusenciaUS): Promise<{
  success: boolean;
  message: string;
  solicitud?: SolicitudAusenciaUS;
}> => {
  assertNotImpersonating('modificarSolicitudAusenciaUS');
  const { solicitudId, adminInfo, fechaInicio, fechaFin, tipoAusencia, motivo } = params;

  // 1. Verificación estricta de autorización de administrador
  const esAdmin = Boolean(
    adminInfo &&
      adminInfo.rol !== 'USUARIO' &&
      (adminInfo.rol === 'ADMIN' ||
        adminInfo.uid?.startsWith('admin-') ||
        adminInfo.uid === 'admin-system')
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un administrador autorizado puede modificar permisos concedidos.',
    };
  }

  if (fechaInicio > fechaFin) {
    return {
      success: false,
      message: 'La fecha de inicio no puede ser posterior a la fecha de fin.',
    };
  }

  const todas = await leerSolicitudes({ force: true });
  const solOriginal = todas.find((s) => s.id === solicitudId);

  if (!solOriginal) {
    return {
      success: false,
      message: 'No se encontró la solicitud de ausencia especificada.',
    };
  }

  // 2. Re-calcular desglose reglamentario con festivos y fines de semana excluidos
  const fechasAfectadas = expandirRangoFechas(fechaInicio, fechaFin);
  const desglose = desglosarPeriodoPermisoUS(fechasAfectadas, tipoAusencia);

  const solActualizada: SolicitudAusenciaUS = {
    ...solOriginal,
    tipoAusencia,
    fechaInicio,
    fechaFin,
    fechasAfectadas,
    diasConsumibles: desglose.totalDiasConsumibles,
    diasTotales: desglose.totalDiasSolicitados,
    diasNoConsumibles: desglose.totalDiasNoConsumibles,
    festivosExcluidos: desglose.fechasFestivas,
    finesSemanaExcluidos: desglose.fechasFinesSemana,
    motivo: motivo !== undefined ? motivo : solOriginal.motivo,
  };

  try {
    await persistir(solOriginal, {
      tipoAusencia, fechaInicio, fechaFin, fechasAfectadas,
      diasConsumibles: desglose.totalDiasConsumibles, diasTotales: desglose.totalDiasSolicitados,
      diasNoConsumibles: desglose.totalDiasNoConsumibles, festivosExcluidos: desglose.fechasFestivas,
      finesSemanaExcluidos: desglose.fechasFinesSemana, motivo: solActualizada.motivo ?? null,
    }, { tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: 'US', esParaAdmin: true,
      titulo: 'Revisar cobertura por modificación de ausencia U.S.',
      mensaje: `Se ha modificado una ausencia: ${solOriginal.fechaInicio}–${solOriginal.fechaFin} a ${fechaInicio}–${fechaFin}. Revisa los servicios y gestiona la cobertura si procede.`,
      linkTab: 'cuadrantes', referenciaId: solicitudId }, solOriginal.estado === 'APROBADA' ? fechasAfectadas : undefined);
  } catch {
    return { success: false, message: 'No se ha podido confirmar la modificación y el aviso. Comprueba el estado de la ausencia antes de reintentar.' };
  }
  const idx = memoryAusenciasUS.findIndex((s) => s.id === solicitudId);
  if (idx !== -1) memoryAusenciasUS[idx] = solActualizada;
  else memoryAusenciasUS.push(solActualizada);
  saveAusenciasCache();
  invalidateSolicitudesAusenciaUSCache();
  notifyAusenciasUSListeners();
  let sincronizacionPendiente = false;
  if (solOriginal.estado === 'APROBADA') {
    try {
      const resultado = await sincronizar(solicitudId);
      sincronizacionPendiente = resultado !== 'completada' && resultado !== 'sin-pendiente';
    } catch (err) {
      sincronizacionPendiente = true;
      console.warn('Ausencia modificada, sincronización de cuadrantes pendiente.', err);
    }
  }

  // 6. Registrar en AuditLog
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'GESTION_AUSENCIAS_US',
    personaId: solOriginal.personaId,
    personaNombre: solOriginal.personaNombre,
    detalles: `Modificación de permiso (${solOriginal.tipoAusencia} ${solOriginal.fechaInicio}..${solOriginal.fechaFin} -> ${tipoAusencia} ${fechaInicio}..${fechaFin}, ${desglose.totalDiasConsumibles} días consumibles) de ${solOriginal.personaNombre}.`,
  });

  return {
    success: true,
    message: sincronizacionPendiente ? `Permiso de ${solOriginal.personaNombre} modificado y avisado, pero falta revisar la sincronización de los cuadrantes.` : `Permiso de ${solOriginal.personaNombre} modificado correctamente.`,
    solicitud: solActualizada,
  };
};

/**
 * Elimina o anula una solicitud/ausencia U.S. concedida o pendiente.
 * - Solo administradores autorizados.
 * - Descuenta inmediatamente la ausencia de la situación de permisos del usuario.
 * - Retira la ausencia del cuadrante publicado sin alterar servicios ni asignaciones no correspondientes.
 * - Registra la acción en AuditLog.
 */
export const eliminarSolicitudAusenciaUS = async (params: {
  solicitudId: string;
  adminInfo?: { uid: string; nombre: string; rol?: string };
  motivo?: string;
}, persistir: typeof actualizarAusenciaUSConAviso = actualizarAusenciaUSConAviso,
leerSolicitudes: typeof getSolicitudesAusenciaUS = getSolicitudesAusenciaUS,
sincronizar: typeof reintentarSincronizacionAusenciaUS = reintentarSincronizacionAusenciaUS): Promise<{ success: boolean; message: string }> => {
  const { solicitudId, adminInfo, motivo } = params;

  if (adminInfo) {
    const esAdmin = Boolean(
      adminInfo &&
        adminInfo.rol !== 'USUARIO' &&
        (adminInfo.rol === 'ADMIN' ||
          adminInfo.uid?.startsWith('admin-') ||
          adminInfo.uid === 'admin-system')
    );
    if (!esAdmin) {
      return {
        success: false,
        message: 'AUTORIZACIÓN DENEGADA: Solo un administrador autorizado puede anular o eliminar permisos.',
      };
    }
  }

  assertNotImpersonating('eliminarAusenciaUS');
  const todas = await leerSolicitudes({ force: true });
  const sol = todas.find((s) => s.id === solicitudId);

  if (!sol) return { success: false, message: 'No se encontró la ausencia.' };
  try {
    await persistir(sol, { eliminadoLogico: true, estado: 'ANULADA',
      eliminadoEn: new Date().toISOString(), eliminadoPorUid: adminInfo?.uid || null },
      { tipo: 'AVISO_IMPORTANTE', tipoServicio: 'US', esParaAdmin: true,
        titulo: 'Ausencia U.S. anulada', mensaje: 'Se ha anulado una ausencia. Revisa las asignaciones y la cobertura si procede.',
        linkTab: 'cuadrantes', referenciaId: solicitudId }, sol.estado === 'APROBADA' ? [] : undefined);
  } catch {
    return { success: false, message: 'No se ha podido confirmar la anulación y el aviso. Comprueba el estado antes de reintentar.' };
  }
  memoryAusenciasUS = memoryAusenciasUS.filter((s) => s.id !== solicitudId);
  saveAusenciasCache();
  invalidateSolicitudesAusenciaUSCache();
  notifyAusenciasUSListeners();
  let sincronizacionPendiente = false;
  if (sol.estado === 'APROBADA') {
    try { const resultado = await sincronizar(solicitudId); sincronizacionPendiente = resultado !== 'completada' && resultado !== 'sin-pendiente'; }
    catch (err) { sincronizacionPendiente = true; console.warn('Ausencia anulada, sincronización de cuadrantes pendiente.', err); }
  }

  if (adminInfo && sol) {
    await registrarAuditLog({
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      accion: 'ELIMINAR_BLOQUEO',
      personaId: sol.personaId,
      personaNombre: sol.personaNombre,
      detalles: `Eliminación/anulación de permiso (${sol.tipoAusencia} ${sol.fechaInicio} a ${sol.fechaFin}) de ${sol.personaNombre}. ${motivo ? `Motivo: ${motivo}` : ''}`,
    });
  }

  return {
    success: true,
    message: sincronizacionPendiente ? 'Ausencia anulada y avisada, pero falta revisar la sincronización de los cuadrantes.' : 'Ausencia o permiso anulado y eliminado correctamente.',
  };
};

/**
 * Suscripción en tiempo real a las solicitudes de ausencia U.S.
 * C-02: Para usuarios ordinarios U.S. suscribe únicamente `where('personaId', '==', personaId)`
 * compatible con firestore.rules, preservando los cupos proyectados en memoria.
 */
export const subscribeSolicitudesAusenciaUS = (
  callback: (solicitudes: SolicitudAusenciaUS[]) => void,
  options?: { personaId?: string | null; isAdmin?: boolean }
): (() => void) => {
  const isOrdinaryUserScope = options?.isAdmin === false;
  try {
    const colRef = collection(db, AUSENCIAS_US_COLLECTION);
    if (isOrdinaryUserScope && !options?.personaId) {
      loadAusenciasCache();
      callback([...memoryAusenciasUS]);
      return () => {};
    }
    const q =
      isOrdinaryUserScope && options?.personaId
        ? query(colRef, where('personaId', '==', options.personaId))
        : query(colRef, orderBy('fechaSolicitud', 'desc'));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        recordFirestoreRead('ausencias_us', 'onSnapshot', snapshot.size);
        const validFirestoreItems: SolicitudAusenciaUS[] = [];
        snapshot.forEach((docSnap) => {
          const it = docSnap.data() as SolicitudAusenciaUS & { eliminadoLogico?: boolean };
          if (
            it &&
            !it.eliminadoLogico &&
            it.personaNombre &&
            !it.personaNombre.startsWith('Guardia US') &&
            !it.personaId?.startsWith('test-')
          ) {
            validFirestoreItems.push({ ...it, id: it.id || docSnap.id });
          }
        });

        const cached = loadAusenciasCache().filter(
          (s) => s.personaNombre && !s.personaNombre.startsWith('Guardia US') && !s.personaId?.startsWith('test-')
        );

        const mergedMap = new Map<string, SolicitudAusenciaUS>();
        memoryAusenciasUS.forEach((s) => mergedMap.set(s.id, s));
        cached.forEach((s) => mergedMap.set(s.id, s));
        validFirestoreItems.forEach((s) => mergedMap.set(s.id, s));

        const lastRecoveryAlreadyRepresented =
          lastReconstructionResult.length > 0 &&
          lastReconstructionResult.every((s) => mergedMap.has(s.id));
        if (mergedMap.size < 5 && !lastRecoveryAlreadyRepresented) {
          reconstruirAusenciasUSDesdeCuadrantes({ isAdmin: !isOrdinaryUserScope })
            .then((recuperadas) => {
              recuperadas.forEach((s) => mergedMap.set(s.id, s));
              memoryAusenciasUS = Array.from(mergedMap.values()).sort((a, b) =>
                b.fechaInicio.localeCompare(a.fechaInicio)
              );
              saveAusenciasCache();
              callback([...memoryAusenciasUS]);
            })
            .catch(() => {
              memoryAusenciasUS = Array.from(mergedMap.values()).sort((a, b) =>
                b.fechaInicio.localeCompare(a.fechaInicio)
              );
              callback([...memoryAusenciasUS]);
            });
        } else {
          memoryAusenciasUS = Array.from(mergedMap.values()).sort((a, b) =>
            b.fechaInicio.localeCompare(a.fechaInicio)
          );
          saveAusenciasCache();
          callback([...memoryAusenciasUS]);
        }
      },
      (error) => {
        console.warn('onSnapshot ausencias_us error, usando caché local:', error);
        loadAusenciasCache();
        callback([...memoryAusenciasUS]);
      }
    );

    // Llamada inicial con la memoria actual mientras conecta el snapshot
    loadAusenciasCache();
    callback([...memoryAusenciasUS]);

    const handleCustomUpdate = () => {
      callback([...memoryAusenciasUS]);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('ausencias_us_updated', handleCustomUpdate);
    }

    return () => {
      unsubscribe();
      if (typeof window !== 'undefined') {
        window.removeEventListener('ausencias_us_updated', handleCustomUpdate);
      }
    };
  } catch (err) {
    console.warn('Error iniciando suscripción ausencias_us:', err);
    callback([...memoryAusenciasUS]);
    return () => {};
  }
};

/**
 * Limpia todas las solicitudes de ausencia U.S. existentes y sus estados asociados
 * para reiniciar las pruebas desde cero.
 */
export const limpiarTodasSolicitudesAusenciaUS = async (adminInfo?: { uid: string; nombre: string }): Promise<{
  success: boolean;
  message: string;
  eliminadas: number;
}> => {
  const maintenanceBlock = getMaintenanceUSBulkResetBlock();
  if (maintenanceBlock) return { success: false, message: maintenanceBlock, eliminadas: 0 };
  assertNotImpersonating('limpiarTodasSolicitudesAusenciaUS');
  try {
    const colRef = collection(db, AUSENCIAS_US_COLLECTION);
    const snap = await getDocs(colRef);
    const batch = writeBatch(db);
    let count = 0;
    const now = new Date().toISOString();

    snap.forEach((docSnap) => {
      // NC-10: Baja lógica alineada con firestore.rules (allow delete: if false)
      batch.set(
        docSnap.ref,
        { eliminadoLogico: true, estado: 'ANULADA', eliminadoEn: now },
        { merge: true }
      );
      count++;
    });

    if (count > 0) {
      await batch.commit();
    }

    memoryAusenciasUS = [];
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(AUSENCIAS_US_STORAGE_KEY);
    }
    invalidateSolicitudesAusenciaUSCache();
    notifyAusenciasUSListeners();

    if (adminInfo) {
      await registrarAuditLog({
        adminUid: adminInfo.uid,
        adminNombre: adminInfo.nombre,
        accion: 'SISTEMA_RESETEO',
        detalles: `Reinicio del circuito de permisos U.S.: Eliminadas ${count} solicitudes existentes.`,
      });
    }

    return {
      success: true,
      message: `Circuito de permisos U.S. reiniciado correctamente (${count} solicitudes eliminadas).`,
      eliminadas: count,
    };
  } catch (e: any) {
    console.error('Error limpiando solicitudes U.S.:', e);
    memoryAusenciasUS = [];
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(AUSENCIAS_US_STORAGE_KEY);
    }
    invalidateSolicitudesAusenciaUSCache();
    notifyAusenciasUSListeners();
    return {
      success: false,
      message: e.message || 'Error al reiniciar solicitudes U.S.',
      eliminadas: 0,
    };
  }
};

/**
 * Alias para compatibilidad con páginas y componentes
 */
export const subscribeAusenciasUS = subscribeSolicitudesAusenciaUS;

/**
 * Obtiene el mapa de ausencias aprobadas por día para el generador de cuadrantes.
 */
export const getMapaAusenciasAprobadasUS = async (fechaInicio: string, fechaFin: string): Promise<Record<string, AusenciaDiaUS[]>> => {
  let aprobadas: SolicitudAusenciaUS[];
  if (MAINTENANCE_MODE) {
    // No sustituir fallo ni vacío confirmado por datos cacheados. Las
    // reconstrucciones históricas solo sirven como indicio para exigir una
    // revisión, nunca para crear ni alterar registros automáticamente.
    const snapshot = await getDocsFromServer(collection(db, AUSENCIAS_US_COLLECTION));
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites || snapshot.docs.some(d => d.metadata.hasPendingWrites)) {
      throw new Error('No se pueden verificar las ausencias U.S. en el servidor.');
    }
    const confirmadas = snapshot.docs.map(d => ({ ...d.data(), id: d.id } as SolicitudAusenciaUS & { eliminadoLogico?: boolean }));
    const indicios = await getSolicitudesAusenciaUS({ force: true, isAdmin: true });
    aprobadas = validarAusenciasUSParaGeneracion(confirmadas, indicios, fechaInicio, fechaFin);
  } else {
    const todas = await getSolicitudesAusenciaUS();
    aprobadas = todas.filter((s) => s.estado === 'APROBADA');
  }

  return mapaAusenciasUSDesdeSolicitudes(aprobadas, fechaInicio, fechaFin);
};
