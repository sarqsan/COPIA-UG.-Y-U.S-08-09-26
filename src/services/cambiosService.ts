import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  query,
  where,
  orderBy,
  limit,
  writeBatch,
  runTransaction,
  type Firestore,
  onSnapshot,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { MAINTENANCE_MODE } from '../constants/maintenance';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { personaAsignadaEnSlot } from '../utils/serviciosContraoferta';
import {
  getUnidadPersona, resolverUnidadPersonaConServicios, getOffsetDate, evaluarMotivosIncompatibilidadCambioUS,
  validarViabilidadCambio, validarViabilidadPermuta,
  type MotivoIncompatibilidad, type EvaluacionCandidatoUS, type ResultadoTransparenciaCandidatosUS,
} from '../utils/viabilidadCambio';
export {
  getOffsetDate, evaluarMotivosIncompatibilidadCambioUS, validarViabilidadCambio, validarViabilidadPermuta,
  type MotivoIncompatibilidad, type EvaluacionCandidatoUS, type ResultadoTransparenciaCandidatosUS,
  type ParametrosValidarPermuta,
} from '../utils/viabilidadCambio';
import {
  SolicitudCambio,
  ServicioDia,
  Persona,
  SlotServicioTipo,
  DocumentoCambioFirmado,
  TipoServicio,
} from '../types';
import { registrarAuditLog } from './auditService';
import { reportDataAccessIssue, clearDataAccessIssue } from './dataAccessDiagnostics';
import { recordFirestoreRead } from './firestoreReadUsage';
import { guardarSolicitudConNotificaciones, prepararNotificacion, registrarNotificacionLocal, type NuevaNotificacion } from './notificacionesService';
import { getServiciosByCuadranteId, invalidarCuadrantesTrasCambio } from './cuadranteService';
import { aprobarCambioViaServer } from './authClientService';
import { getPersonas } from './personasService';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { getApprovedAliasUS } from '../utils/aliasHelper';
import { getCuadranteDisplayAlias } from '../utils/cuadranteDisplayHelper';

const SOLICITUDES_COLLECTION = 'solicitudes_cambio';
const DOCUMENTOS_FIRMA_COLLECTION = 'documentos_cambios_firmados';
const DOCUMENTOS_FIRMA_LEGACY_COLLECTION = 'documentos_cambio_firmados';
const SOLICITUDES_STORAGE_KEY = 'solicitudes_cambio_store_v2';
const DOCS_STORAGE_KEY = 'documentos_cambios_firmados_store_v2';
const SOLICITUD_TTL_MS = 72 * 60 * 60 * 1000; // 72 horas de vigencia por defecto (R-06)

// Caché en memoria para entorno de desarrollo / fallback
let memorySolicitudesCache: SolicitudCambio[] = [];
let memoryDocumentosFirmadosCache: DocumentoCambioFirmado[] = [];

const notifyCambiosListeners = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cambios_updated'));
  }
};

const loadLocalCache = () => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const stored = localStorage.getItem(SOLICITUDES_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const map = new Map<string, SolicitudCambio>();
        memorySolicitudesCache.forEach((s) => {
          if (s && s.id) map.set(s.id, s);
        });
        parsed.forEach((s) => {
          if (s && s.id) {
            const existing = map.get(s.id);
            if (!existing) {
              map.set(s.id, s);
            } else {
              const getRank = (st: string) => {
                if (st === 'APROBADA_ADMIN' || st === 'RECHAZADA_ADMIN' || st === 'RECHAZADA_COMPAÑERO') return 3;
                if (st === 'PENDIENTE_ADMIN') return 2;
                if (st === 'CONTRAOFERTA_COMPAÑERO') return 1;
                return 0;
              };
              if (getRank(s.estado) >= getRank(existing.estado)) {
                map.set(s.id, { ...existing, ...s });
              }
            }
          }
        });
        memorySolicitudesCache = Array.from(map.values());
      }
    }
  } catch (e) {
    console.warn('Error reading solicitudes from localStorage:', e);
  }
  try {
    const storedDocs = localStorage.getItem(DOCS_STORAGE_KEY);
    if (storedDocs) {
      const parsedDocs = JSON.parse(storedDocs);
      if (Array.isArray(parsedDocs) && parsedDocs.length > 0) {
        memoryDocumentosFirmadosCache = parsedDocs;
      }
    }
  } catch (e) {
    console.warn('Error reading docs from localStorage:', e);
  }
};

const saveLocalCache = (notify: boolean = true) => {
  try {
    localStorage.setItem(SOLICITUDES_STORAGE_KEY, JSON.stringify(memorySolicitudesCache));
    localStorage.setItem(DOCS_STORAGE_KEY, JSON.stringify(memoryDocumentosFirmadosCache));
  } catch (e) {
    console.warn('Error saving solicitudes to localStorage:', e);
  }
  if (notify) {
    notifyCambiosListeners();
  }
};

loadLocalCache();

/**
 * Determina de forma fiable si una solicitud corresponde a U.S.
 * o a U.G., garantizando retrocompatibilidad con registros antiguos.
 */
export const getUnidadSolicitud = (s: SolicitudCambio): TipoServicio => {
  if (s.tipoServicio === 'US' || s.solicitanteGrupo === 'US_SEGURIDAD' || s.destinatarioGrupo === 'US_SEGURIDAD') {
    return 'US';
  }
  if (s.tipoServicio === 'GUARDIA' || s.solicitanteGrupo === 'U.G.' || s.destinatarioGrupo === 'U.G.') {
    return 'GUARDIA';
  }
  // Detección por slots o identificadores específicos de la U.S.
  const slotsUS = ['diurno_1', 'diurno_2', 'nocturno_1', 'nocturno_2', 'imaginaria_us'];
  if (
    (s.slotTipo && slotsUS.includes(s.slotTipo)) ||
    (s.servicioDevolucionSlot && slotsUS.includes(s.servicioDevolucionSlot))
  ) {
    return 'US';
  }
  return 'GUARDIA';
};

/**
 * Etiqueta admin (regla 2026-12): alias EXACTO aprobado; en su ausencia, el dato
 * disponible almacenado (nunca inventado). Requiere el directorio; si el registro
 * no está disponible se devuelve el texto almacenado (o 'Persona' como último recurso).
 */
const adminVisibleLabel = (
  directorio: ReadonlyArray<Persona> | undefined,
  personaId: string | undefined,
  almacenada: string | undefined,
  unidad: TipoServicio
): string => {
  const lista = directorio || [];
  const p = personaId ? lista.find((x) => x && x.id === personaId) : undefined;
  if (p) {
    return getCuadranteDisplayAlias(p, unidad, { isAdmin: true });
  }
  const t = typeof almacenada === 'string' ? almacenada.trim() : '';
  return t || 'Persona';
};

/**
 * Proporciona la descripción reglamentaria del turno/servicio afectado según la unidad (U.G. o U.S.)
 */
export const getDescripcionTurnoSolicitud = (s: SolicitudCambio, esDevolucion = false): string => {
  const unidad = getUnidadSolicitud(s);
  const slot = esDevolucion ? s.servicioDevolucionSlot : s.slotTipo;
  const tipo = esDevolucion ? s.servicioDevolucionTipo : s.tipoCambio;

  if (unidad === 'US') {
    if (tipo === 'IMAGINARIA' || (slot as string) === 'imaginaria_us') {
      return 'Imaginaria U.S. (Disponibilidad 24h)';
    }
    if (slot === 'diurno_1' || slot === 'diurno_2' || slot?.includes('diurno')) {
      return 'Turno Diurno (12h • 07:00 a 19:00)';
    }
    if (slot === 'nocturno_1' || slot === 'nocturno_2' || slot?.includes('nocturno')) {
      return 'Turno Nocturno (12h • 19:00 a 07:00)';
    }
    return 'Servicio U.S. (12h)';
  }

  // U.G.
  if (tipo === 'IMAGINARIA' || slot?.includes('imag')) {
    return 'Imaginaria Guardia U.G. (24h)';
  }
  return 'Guardia Ordinaria U.G. (24h)';
};

export interface CandidatoPermutaInfo {
  persona: Persona;
  serviciosViables: Array<{
    servicioId: string;
    fecha: string;
    slotTipo: SlotServicioTipo;
    label: string;
    tipoCambio: 'SERVICIO' | 'IMAGINARIA';
  }>;
}

export type CandidatoPermuta = CandidatoPermutaInfo;

/**
 * Obtiene los compañeros que disponen de al menos un servicio futuro
 * viable para realizar una PERMUTA SIMULTÁNEA con el servicio seleccionado.
 */
export const getCandidatosViablesPermuta = (
  solicitante: Persona,
  fechaServicioA: string,
  servicios: (ServicioDia | any)[],
  personas: Persona[],
  slotTipoA?: SlotServicioTipo,
  tipoCambioA: 'SERVICIO' | 'IMAGINARIA' = 'SERVICIO',
  hoyStr: string = new Date().toISOString().split('T')[0]
): CandidatoPermutaInfo[] => {
  const unidadSolicitante = resolverUnidadPersonaConServicios(solicitante, servicios);
  const isUS = unidadSolicitante === 'US';

  const companeros = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    // Aislamiento estricto: U.G. sólo ofrece U.G. y U.S. sólo ofrece U.S.
    if (getUnidadPersona(p) !== unidadSolicitante) return false;
    if (isUS) return true;
    return p.empleo === solicitante.empleo;
  });

  const resultado: CandidatoPermutaInfo[] = [];

  companeros.forEach((comp) => {
    const serviciosViables: CandidatoPermutaInfo['serviciosViables'] = [];

    (servicios || []).forEach((sRaw) => {
      const s = sRaw as any;
      if (!s || !s.fecha) return;
      if (s.fecha < hoyStr) return;
      const esMismoDia = s.fecha === fechaServicioA;

      if (isUS) {
        const dTit = s.diurno?.titulares || [];
        const nTit = s.nocturno?.titulares || [];

        // Turno DIURNO (se conserva el slot real: diurno_1 o diurno_2)
        const idxDiurno = dTit.findIndex((t: any) => t?.personaIdReal === comp.id);
        if (idxDiurno !== -1) {
          if (!esMismoDia || !slotTipoA?.includes('diurno')) {
            const slotDiurno: SlotServicioTipo = idxDiurno === 1 ? 'diurno_2' : 'diurno_1';
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: slotDiurno,
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: slotDiurno,
                label: `${s.fecha} — Turno DIURNO (12h • 07:00 a 19:00)${esMismoDia ? ' • Mismo Día' : ''}`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
        }

        // Turno NOCTURNO (se conserva el slot real: nocturno_1 o nocturno_2)
        const idxNocturno = nTit.findIndex((t: any) => t?.personaIdReal === comp.id);
        if (idxNocturno !== -1) {
          if (!esMismoDia || !slotTipoA?.includes('nocturno')) {
            const slotNocturno: SlotServicioTipo = idxNocturno === 1 ? 'nocturno_2' : 'nocturno_1';
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: slotNocturno,
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: slotNocturno,
                label: `${s.fecha} — Turno NOCTURNO (12h • 19:00 a 07:00)${esMismoDia ? ' • Mismo Día' : ''}`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
        }

        // U.S. Imaginaria
        if (s.imaginaria?.personaIdReal === comp.id) {
          const solEsImaginaria = (slotTipoA?.includes('imaginaria') ?? false) || tipoCambioA === 'IMAGINARIA';
          if (!esMismoDia || !solEsImaginaria) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'imaginaria_us' as SlotServicioTipo,
              tipoCambioA,
              tipoCambioB: 'IMAGINARIA',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'imaginaria_us' as SlotServicioTipo,
                label: `${s.fecha} — IMAGINARIA (Disponibilidad 24h)${esMismoDia ? ' • Mismo Día' : ''}`,
                tipoCambio: 'IMAGINARIA',
              });
            }
          }
        }
      } else {
        const tRol1 = s.titulares?.rol1 || [];
        const tRol2 = s.titulares?.rol2 || [];

        if (comp.empleo === 'ROL 1') {
          // Guardia ordinaria titular ROL 1
          if ((!esMismoDia || tipoCambioA === 'IMAGINARIA') && tRol1.some((c: any) => c?.personaIdReal === comp.id)) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'rol1_1',
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'rol1_1',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — ROL 1 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
          // Imaginaria ROL 1 asignada al compañero
          if ((!esMismoDia || tipoCambioA === 'SERVICIO') && s.imaginarias?.rol1?.personaIdReal === comp.id) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'imaginaria_rol1',
              tipoCambioA,
              tipoCambioB: 'IMAGINARIA',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'imaginaria_rol1',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — IMAGINARIA ROL 1 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'IMAGINARIA',
              });
            }
          }
        } else if (comp.empleo === 'ROL 2') {
          // Guardia ordinaria titular ROL 2
          if ((!esMismoDia || tipoCambioA === 'IMAGINARIA') && tRol2.some((so: any) => so?.personaIdReal === comp.id)) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'rol2_1',
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'rol2_1',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — ROL 2 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
          // Imaginaria ROL 2 asignada al compañero
          if ((!esMismoDia || tipoCambioA === 'SERVICIO') && s.imaginarias?.rol2?.personaIdReal === comp.id) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'imaginaria_rol2',
              tipoCambioA,
              tipoCambioB: 'IMAGINARIA',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'imaginaria_rol2',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — IMAGINARIA ROL 2 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'IMAGINARIA',
              });
            }
          }
        }
      }
    });

    if (serviciosViables.length > 0) {
      serviciosViables.sort((a, b) => a.fecha.localeCompare(b.fecha));
      resultado.push({
        persona: comp,
        serviciosViables,
      });
    }
  });

  return resultado.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
};

/**
 * Evalúa a todos los compañeros de la U.S. para un CAMBIO INDIVIDUAL unilateral,
 * clasificándolos en COMPATIBLES e INCOMPATIBLES con el desglose íntegro de motivos.
 */
export const evaluarCandidatosCambioIndividualUS = (params: {
  solicitante: Persona;
  fechaServicio: string;
  servicios: (ServicioDia | any)[];
  personas: Persona[];
  slotTipo?: SlotServicioTipo | string;
  tipoCambio?: 'SERVICIO' | 'IMAGINARIA';
  tipoTurnoUSParam?: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA';
}): ResultadoTransparenciaCandidatosUS => {
  const {
    solicitante,
    fechaServicio,
    servicios,
    personas,
    slotTipo,
    tipoCambio = 'SERVICIO',
    tipoTurnoUSParam,
  } = params;

  if (resolverUnidadPersonaConServicios(solicitante, servicios) !== 'US') {
    return { compatibles: [], sinReciprocidad: [], incompatibles: [], todos: [], totalEvaluados: 0 };
  }

  const companerosUS = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    return getUnidadPersona(p) === 'US';
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUS.forEach((comp) => {
    const motivos = evaluarMotivosIncompatibilidadCambioUS({
      solicitante,
      destinatario: comp,
      fechaServicio,
      servicios,
      tipoCambio,
      slotTipo,
      tipoTurnoUSParam,
    });

    if (motivos.length === 0) {
      const evaluacion: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'COMPATIBLE',
        motivos: [],
      };
      compatibles.push(evaluacion);
      todos.push(evaluacion);
    } else {
      const evaluacion: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'INCOMPATIBLE',
        motivos,
      };
      incompatibles.push(evaluacion);
      todos.push(evaluacion);
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad: [], // No aplica a cambio individual
    incompatibles,
    todos,
    totalEvaluados: companerosUS.length,
  };
};

/**
 * Evalúa a todos los compañeros de la U.S. para una PERMUTA SIMULTÁNEA,
 * clasificándolos de forma transparente en 3 apartados:
 * 1. COMPATIBLES: Disponen de servicio viable para el intercambio recíproco.
 * 2. SIN INTERCAMBIO RECÍPROCO: Podrían asumir el servicio solicitado pero no disponen de servicio para devolver.
 * 3. INCOMPATIBLES: Incumplen descansos obligatorios, solapamientos o permisos en la fecha solicitada.
 */
export const evaluarCandidatosPermutaUS = (params: {
  solicitante: Persona;
  fechaServicioA: string;
  servicios: (ServicioDia | any)[];
  personas: Persona[];
  slotTipoA?: SlotServicioTipo;
  tipoCambioA?: 'SERVICIO' | 'IMAGINARIA';
  hoyStr?: string;
}): ResultadoTransparenciaCandidatosUS => {
  const {
    solicitante,
    fechaServicioA,
    servicios,
    personas,
    slotTipoA,
    tipoCambioA = 'SERVICIO',
    hoyStr = new Date().toISOString().split('T')[0],
  } = params;

  if (resolverUnidadPersonaConServicios(solicitante, servicios) !== 'US') {
    return { compatibles: [], sinReciprocidad: [], incompatibles: [], todos: [], totalEvaluados: 0 };
  }

  const companerosUS = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    return getUnidadPersona(p) === 'US';
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const sinReciprocidad: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUS.forEach((comp) => {
    const serviciosViables: CandidatoPermutaInfo['serviciosViables'] = [];
    const intentosIncompatibles: Array<{
      fechaB: string;
      slotTipoB: string;
      labelB: string;
      motivo: string;
    }> = [];

    let tieneServiciosFuturos = false;

    (servicios || []).forEach((sRaw) => {
      const s = sRaw as any;
      if (!s || !s.fecha || s.fecha < hoyStr) return;
      const esMismoDia = s.fecha === fechaServicioA;

      const dTit = s.diurno?.titulares || [];
      const nTit = s.nocturno?.titulares || [];
      const esDiurno = dTit.some((t: any) => t?.personaIdReal === comp.id);
      const esNocturno = nTit.some((t: any) => t?.personaIdReal === comp.id);
      const esImag = s.imaginaria?.personaIdReal === comp.id;

      if (esDiurno || esNocturno || esImag) {
        tieneServiciosFuturos = true;
      }

      // Probar Turno Diurno (conservando el slot real)
      if (esDiurno) {
        if (!esMismoDia || !slotTipoA?.includes('diurno')) {
          const idxDiurno = dTit.findIndex((t: any) => t?.personaIdReal === comp.id);
          const slotDiurno: SlotServicioTipo = idxDiurno === 1 ? 'diurno_2' : 'diurno_1';
          const check = validarViabilidadPermuta({
            solicitante,
            destinatario: comp,
            fechaServicioA,
            fechaServicioB: s.fecha,
            servicios,
            slotTipoA,
            slotTipoB: slotDiurno,
            tipoCambioA,
            tipoCambioB: 'SERVICIO',
          });
          if (check.valido) {
            serviciosViables.push({
              servicioId: s.id,
              fecha: s.fecha,
              slotTipo: slotDiurno,
              label: `${s.fecha} — Turno DIURNO (12h • 07:00 a 19:00)${esMismoDia ? ' • Mismo Día' : ''}`,
              tipoCambio: 'SERVICIO',
            });
          } else {
            intentosIncompatibles.push({
              fechaB: s.fecha,
              slotTipoB: slotDiurno,
              labelB: `${s.fecha} — Turno DIURNO`,
              motivo: check.motivo || 'Restricción reglamentaria de descanso o solapamiento.',
            });
          }
        }
      }

      // Probar Turno Nocturno (conservando el slot real)
      if (esNocturno) {
        if (!esMismoDia || !slotTipoA?.includes('nocturno')) {
          const idxNocturno = nTit.findIndex((t: any) => t?.personaIdReal === comp.id);
          const slotNocturno: SlotServicioTipo = idxNocturno === 1 ? 'nocturno_2' : 'nocturno_1';
          const check = validarViabilidadPermuta({
            solicitante,
            destinatario: comp,
            fechaServicioA,
            fechaServicioB: s.fecha,
            servicios,
            slotTipoA,
            slotTipoB: slotNocturno,
            tipoCambioA,
            tipoCambioB: 'SERVICIO',
          });
          if (check.valido) {
            serviciosViables.push({
              servicioId: s.id,
              fecha: s.fecha,
              slotTipo: slotNocturno,
              label: `${s.fecha} — Turno NOCTURNO (12h • 19:00 a 07:00)${esMismoDia ? ' • Mismo Día' : ''}`,
              tipoCambio: 'SERVICIO',
            });
          } else {
            intentosIncompatibles.push({
              fechaB: s.fecha,
              slotTipoB: slotNocturno,
              labelB: `${s.fecha} — Turno NOCTURNO`,
              motivo: check.motivo || 'Restricción reglamentaria de descanso o solapamiento.',
            });
          }
        }
      }

      // Probar Imaginaria U.S.
      if (esImag) {
        const solEsImaginaria = (slotTipoA?.includes('imaginaria') ?? false) || tipoCambioA === 'IMAGINARIA';
        if (!esMismoDia || !solEsImaginaria) {
          const check = validarViabilidadPermuta({
            solicitante,
            destinatario: comp,
            fechaServicioA,
            fechaServicioB: s.fecha,
            servicios,
            slotTipoA,
            slotTipoB: 'imaginaria_us' as SlotServicioTipo,
            tipoCambioA,
            tipoCambioB: 'IMAGINARIA',
          });
          if (check.valido) {
            serviciosViables.push({
              servicioId: s.id,
              fecha: s.fecha,
              slotTipo: 'imaginaria_us' as SlotServicioTipo,
              label: `${s.fecha} — IMAGINARIA (Disponibilidad 24h)${esMismoDia ? ' • Mismo Día' : ''}`,
              tipoCambio: 'IMAGINARIA',
            });
          } else {
            intentosIncompatibles.push({
              fechaB: s.fecha,
              slotTipoB: 'imaginaria_us',
              labelB: `${s.fecha} — IMAGINARIA U.S.`,
              motivo: check.motivo || 'Restricción reglamentaria de descanso o solapamiento.',
            });
          }
        }
      }
    });

    if (serviciosViables.length > 0) {
      serviciosViables.sort((a, b) => a.fecha.localeCompare(b.fecha));
      const evaluacion: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'COMPATIBLE',
        motivos: [],
        serviciosViables,
      };
      compatibles.push(evaluacion);
      todos.push(evaluacion);
    } else {
      // Evaluar si el compañero podría asumir el servicio solicitado (fechaServicioA)
      const motivosAsuncionA = evaluarMotivosIncompatibilidadCambioUS({
        solicitante,
        destinatario: comp,
        fechaServicio: fechaServicioA,
        servicios,
        tipoCambio: tipoCambioA,
        slotTipo: slotTipoA,
      });

      if (motivosAsuncionA.length === 0) {
        // Podría asumir fechaServicioA, pero no dispone de servicio recíproco viable
        const motivosReciprocidad: MotivoIncompatibilidad[] = [
          {
            categoria: 'RECIPROCIDAD',
            descripcion:
              'Este compañero podría asumir el servicio seleccionado, pero actualmente no dispone de un servicio compatible para completar el intercambio recíproco.',
            fechaAfectada: fechaServicioA,
            codigoRegla: 'US-SIN-RECIPROCIDAD',
          },
        ];

        if (intentosIncompatibles.length > 0) {
          intentosIncompatibles.forEach((att) => {
            motivosReciprocidad.push({
              categoria: 'RECIPROCIDAD',
              descripcion: `Servicio del ${att.labelB}: No se puede permutar porque ${att.motivo}`,
              fechaAfectada: att.fechaB,
              servicioAsignado: att.labelB,
              codigoRegla: 'US-RECIPROCIDAD-DETALLE',
            });
          });
        } else if (!tieneServiciosFuturos) {
          motivosReciprocidad.push({
            categoria: 'RECIPROCIDAD',
            descripcion: `${comp.nombre} no tiene servicios futuros asignados en este ciclo para ofrecer a cambio.`,
            codigoRegla: 'US-SIN-TURNOS-FUTUROS',
          });
        }

        const evaluacion: EvaluacionCandidatoUS = {
          persona: comp,
          estado: 'SIN_RECIPROCIDAD',
          motivos: motivosReciprocidad,
          serviciosViables: [],
        };
        sinReciprocidad.push(evaluacion);
        todos.push(evaluacion);
      } else {
        // Incompatibilidad reglamentaria en fechaServicioA
        const motivosIncompatibilidad: MotivoIncompatibilidad[] = [...motivosAsuncionA];

        intentosIncompatibles.forEach((att) => {
          motivosIncompatibilidad.push({
            categoria: 'DESCANSO',
            descripcion: `Intercambio propuesto con ${att.labelB}: ${att.motivo}`,
            fechaAfectada: att.fechaB,
            servicioAsignado: att.labelB,
            codigoRegla: 'US-PERMUTA-INCOMPATIBLE',
          });
        });

        const evaluacion: EvaluacionCandidatoUS = {
          persona: comp,
          estado: 'INCOMPATIBLE',
          motivos: motivosIncompatibilidad,
          serviciosViables: [],
        };
        incompatibles.push(evaluacion);
        todos.push(evaluacion);
      }
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  sinReciprocidad.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad,
    incompatibles,
    todos,
    totalEvaluados: companerosUS.length,
  };
};

/**
 * Crea una nueva solicitud de cambio entre compañeros (servicio titular o imaginaria)
 */
export const crearSolicitudCambio = async (params: {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  puesto: Persona['empleo'];
  slotTipo: SlotServicioTipo;
  tipoCambio?: 'SERVICIO' | 'IMAGINARIA';
  solicitante: Persona;
  solicitanteUid?: string;
  destinatario: Persona;
  destinatarioUid?: string;
  servicioDevolucionId?: string;
  servicioDevolucionFecha?: string;
  servicioDevolucionSlot?: SlotServicioTipo;
  servicioDevolucionTipo?: 'SERVICIO' | 'IMAGINARIA';
  modalidad?: 'CAMBIO_INDIVIDUAL' | 'PERMUTA';
  firmaSolicitante?: string;
  motivo?: string;
  servicios: ServicioDia[];
}, persistirEnvio: (solicitud: SolicitudCambio, avisos: NuevaNotificacion[]) => Promise<void> = guardarSolicitudConNotificaciones): Promise<{ success: boolean; solicitud?: SolicitudCambio; message: string }> => {
  const {
    cuadranteId,
    servicioId,
    fechaServicio,
    puesto,
    slotTipo,
    tipoCambio = 'SERVICIO',
    solicitante,
    solicitanteUid,
    destinatario,
    destinatarioUid,
    servicioDevolucionId,
    servicioDevolucionFecha,
    servicioDevolucionSlot,
    servicioDevolucionTipo,
    modalidad,
    firmaSolicitante,
    motivo,
    servicios,
  } = params;

  // 1. Validar que la fecha no haya pasado (los usuarios no pueden tramitar permutas de servicios pasados)
  const hoyStr = new Date().toISOString().split('T')[0];
  if (fechaServicio < hoyStr) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Los usuarios no pueden solicitar cambios ni permutas de servicios de fechas pasadas.',
    };
  }
  if (servicioDevolucionFecha && servicioDevolucionFecha < hoyStr) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: El servicio de devolución propuesto corresponde a una fecha pasada.',
    };
  }

  // 2. Aislamiento estricto: solicitante y destinatario deben ser de la misma unidad.
  const unidadSolicitanteAlta = resolverUnidadPersonaConServicios(solicitante, servicios);
  const unidadDestinatarioAlta = getUnidadPersona(destinatario);
  if (unidadSolicitanteAlta !== unidadDestinatarioAlta) {
    return {
      success: false,
      message: `No se puede enviar la solicitud: ambos usuarios deben pertenecer a la misma unidad (${unidadSolicitanteAlta === 'US' ? 'U.S.' : 'U.G.'} ↔ ${unidadDestinatarioAlta === 'US' ? 'U.S.' : 'U.G.'}).`,
    };
  }

  // 3. Validar viabilidad:
  // Diferenciamos estrictamente entre PERMUTA SIMULTÁNEA (evalúa el resultado final del intercambio)
  // y CAMBIO INDIVIDUAL (cesión unilateral de servicio)
  const esPermuta = Boolean(servicioDevolucionFecha) || modalidad === 'PERMUTA';
  const tipoCambioDev: 'SERVICIO' | 'IMAGINARIA' =
    servicioDevolucionTipo ||
    (servicioDevolucionSlot?.includes('imag') ? 'IMAGINARIA' : 'SERVICIO');

  if (esPermuta && servicioDevolucionFecha) {
    const checkPermuta = validarViabilidadPermuta({
      solicitante,
      destinatario,
      fechaServicioA: fechaServicio,
      fechaServicioB: servicioDevolucionFecha,
      servicios,
      slotTipoA: slotTipo,
      slotTipoB: servicioDevolucionSlot,
      tipoCambioA: tipoCambio,
      tipoCambioB: tipoCambioDev,
    });
    if (!checkPermuta.valido) {
      return {
        success: false,
        message: checkPermuta.motivo || 'PERMUTA NO VÁLIDA: Incumple restricciones de descanso del cuadrante.',
      };
    }
  } else {
    // Cambio individual unilateral
    const check = validarViabilidadCambio(
      solicitante,
      destinatario,
      fechaServicio,
      servicios,
      tipoCambio,
      slotTipo
    );
    if (!check.valido) {
      return {
        success: false,
        message: check.motivo || 'CAMBIO NO VÁLIDO: Incumple restricciones del motor de guardias.',
      };
    }
  }

  const solicitudId = `cambio-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const nowIso = new Date().toISOString();
  const esSolicitudUS =
    solicitante.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    destinatario.tipoServicio === 'US' ||
    destinatario.grupo === 'US_SEGURIDAD';
  // Etiquetas visibles almacenadas en la solicitud: alias aprobado si existe;
  // si no, nombre enmascarado (usuario ordinario) — el ADMIN resuelve los datos
  // completos en el modal de aprobación a partir del directorio por personaId.
  const solicitanteVisible = esSolicitudUS
    ? getApprovedAliasUS(solicitante)
    : getCuadranteDisplayAlias(solicitante, 'GUARDIA');
  const destinatarioVisible = esSolicitudUS
    ? getApprovedAliasUS(destinatario)
    : getCuadranteDisplayAlias(destinatario, 'GUARDIA');

  const nuevaSolicitud: SolicitudCambio = {
    id: solicitudId,
    cuadranteId,
    tipoServicio: esSolicitudUS ? 'US' : 'GUARDIA',
    servicioId,
    fechaServicio,
    puesto,
    slotTipo,
    tipoCambio,
    modalidad: esPermuta ? 'PERMUTA' : 'CAMBIO_INDIVIDUAL',
    solicitantePersonaId: solicitante.id,
    solicitanteNombre: solicitanteVisible,
    solicitanteEmpleo: solicitante.empleo,
    solicitanteGrupo: solicitante.grupo,
    solicitanteUid,
    firmaSolicitante: firmaSolicitante || (solicitante.telefono ? 'FIRMA_REGISTRADA' : undefined),
    fechaFirmaSolicitante: nowIso,
    destinatarioPersonaId: destinatario.id,
    destinatarioNombre: destinatarioVisible,
    destinatarioEmpleo: destinatario.empleo,
    destinatarioGrupo: destinatario.grupo,
    destinatarioUid,
    servicioDevolucionId,
    servicioDevolucionFecha,
    servicioDevolucionSlot,
    servicioDevolucionTipo: tipoCambioDev,
    motivo: motivo?.trim() || '',
    fechaSolicitud: nowIso,
    fechaExpiracion: new Date(Date.now() + SOLICITUD_TTL_MS).toISOString(),
    estado: 'PENDIENTE_COMPAÑERO',
    esValido: true,
  };

  assertNotImpersonating('crearSolicitudCambio');

  const avisos: NuevaNotificacion[] = [{
    tipo: 'NUEVA_SOLICITUD_CAMBIO',
    tipoServicio: esSolicitudUS ? 'US' : 'GUARDIA',
    titulo: `Nueva Solicitud de Cambio de ${tipoCambio === 'IMAGINARIA' ? 'Imaginaria' : 'Servicio'}`,
    mensaje: `${solicitanteVisible} (${solicitante.empleo}) te ha propuesto un cambio para el ${fechaServicio}.${servicioDevolucionFecha ? ` A cambio ofrece realizar tu ${esSolicitudUS ? 'servicio' : 'guardia'} del ${servicioDevolucionFecha}.` : ''}`,
    destinatarioPersonaId: destinatario.id,
    destinatarioUid,
    linkTab: 'cambios',
    referenciaId: solicitudId,
    cuadranteId,
    servicioId,
  }, {
    tipo: 'NUEVA_SOLICITUD_CAMBIO',
    tipoServicio: esSolicitudUS ? 'US' : 'GUARDIA',
    titulo: 'Solicitud de Cambio Enviada',
    mensaje: `Has propuesto un cambio de servicio para el ${fechaServicio} a ${destinatarioVisible}.${servicioDevolucionFecha ? ` Fecha propuesta de devolución: ${servicioDevolucionFecha}.` : ''} Queda pendiente de su aceptación.`,
    destinatarioPersonaId: solicitante.id,
    linkTab: 'cambios',
    referenciaId: solicitudId,
    cuadranteId,
    servicioId,
  }];

  // Una confirmación solo es válida cuando Firestore acepta la solicitud y sus
  // dos avisos en el mismo lote. Un fallo no publica en caché ni anuncia envío.
  try {
    await persistirEnvio(nuevaSolicitud, avisos);
  } catch (err: any) {
    reportDataAccessIssue('solicitudes_cambio', err);
    return { success: false, message: 'No se ha podido confirmar la solicitud en el servidor. Comprueba su estado antes de volver a intentarlo.' };
  }
  memorySolicitudesCache.unshift(nuevaSolicitud);
  try {
    saveLocalCache();
  } catch (err) {
    // El servidor ya confirmó el lote: no presentar el fallo de caché como
    // fallo de envío ni fomentar una nueva solicitud duplicada.
    console.warn('No se pudo actualizar la caché local de solicitudes.', err);
  }

  return {
    success: true,
    solicitud: nuevaSolicitud,
    message: `Solicitud enviada a ${destinatarioVisible}. Queda pendiente de su aceptación previa.`,
  };
};

/**
 * Obtiene una solicitud de cambio individual por su ID único
 */
export const getSolicitudCambioById = async (
  solicitudId: string
): Promise<SolicitudCambio | null> => {
  loadLocalCache();
  try {
    const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const item = docSnap.data() as SolicitudCambio;
      const idx = memorySolicitudesCache.findIndex((s) => s.id === solicitudId);
      if (idx >= 0) {
        memorySolicitudesCache[idx] = item;
      } else {
        memorySolicitudesCache.unshift(item);
      }
      saveLocalCache();
      return item;
    }
  } catch (err: any) {
    console.warn('Lectura de solicitud por ID diferida:', err.message || err);
  }

  const cached = memorySolicitudesCache.find((s) => s.id === solicitudId);
  return cached || null;
};

const getStatusRank = (st: string) => {
  if (st === 'APROBADA_ADMIN' || st === 'RECHAZADA_ADMIN' || st === 'RECHAZADA_COMPAÑERO') return 3;
  if (st === 'PENDIENTE_ADMIN') return 2;
  if (st === 'CONTRAOFERTA_COMPAÑERO') return 1;
  return 0;
};

/**
 * Obtiene las solicitudes de cambio (filtradas opcionalmente por cuadrante o tipo de grupo)
 */
export const getSolicitudesCambio = async (
  cuadranteId?: string,
  tipoServicio?: TipoServicio,
  personaId?: string | null,
  options?: { onlyPendingAdmin?: boolean }
): Promise<SolicitudCambio[]> => {
  // El panel de mantenimiento necesita una lista confirmada, no una unión con
  // pendientes antiguos de localStorage ni un vacío falso ante un error.
  if (MAINTENANCE_MODE && options?.onlyPendingAdmin) {
    try {
      const snapshot = await getDocsFromServer(query(collection(db, SOLICITUDES_COLLECTION), where('estado', '==', 'PENDIENTE_ADMIN')));
      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites || snapshot.docs.some(d => d.metadata.hasPendingWrites)) {
        throw new Error('Solicitudes pendientes sin confirmación del servidor.');
      }
      recordFirestoreRead('solicitudes_cambio', 'getDocs', snapshot.size);
      clearDataAccessIssue('solicitudes_cambio');
      return snapshot.docs.map(d => ({ ...d.data(), id: d.data().id || d.id } as SolicitudCambio))
        .filter(s => (!cuadranteId || !s.cuadranteId || s.cuadranteId === cuadranteId) &&
          (!tipoServicio || (s.tipoServicio || (s.solicitanteGrupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === tipoServicio))
        .sort((a, b) => new Date(b.fechaSolicitud || 0).getTime() - new Date(a.fechaSolicitud || 0).getTime());
    } catch (err) {
      reportDataAccessIssue('solicitudes_cambio', err);
      throw err;
    }
  }
  loadLocalCache();

  try {
    const colRef = collection(db, SOLICITUDES_COLLECTION);
    const byId = new Map<string, SolicitudCambio>();

    if (options?.onlyPendingAdmin) {
      const q = query(colRef, where('estado', '==', 'PENDIENTE_ADMIN'));
      const snapshot = await getDocs(q);
      recordFirestoreRead('solicitudes_cambio', 'getDocs', snapshot.size);
      snapshot.forEach((docSnap) => {
        const d = docSnap.data() as SolicitudCambio;
        const id = d.id || docSnap.id;
        byId.set(id, { ...d, id });
      });
    } else if (tipoServicio || personaId) {
      // C-02: Consultas filtradas compatibles con firestore.rules ("Rules are not filters")
      // sin orderBy en Firestore para evitar requerir índices compuestos; se ordena en memoria.
      const queries = [];
      if (tipoServicio) {
        queries.push(query(colRef, where('tipoServicio', '==', tipoServicio)));
        queries.push(
          query(
            colRef,
            where('solicitanteGrupo', '==', tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.')
          )
        );
      }
      if (personaId) {
        queries.push(query(colRef, where('solicitantePersonaId', '==', personaId)));
        queries.push(query(colRef, where('destinatarioPersonaId', '==', personaId)));
      }

      const settled = await Promise.allSettled(queries.map((qItem) => getDocs(qItem)));
      for (const res of settled) {
        if (res.status === 'fulfilled') recordFirestoreRead('solicitudes_cambio', 'getDocs', res.value.size);
      }
      let anySuccess = false;
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          anySuccess = true;
          res.value.forEach((docSnap) => {
            const d = docSnap.data() as SolicitudCambio;
            const id = d.id || docSnap.id;
            byId.set(id, { ...d, id });
          });
        }
      }
      if (!anySuccess) {
        const firstErr = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
        throw firstErr?.reason || new Error('Error consultando solicitudes filtradas.');
      }
    } else {
      const q = query(
        colRef,
        orderBy('fechaSolicitud', 'desc'),
        limit(500)
      );
      const snapshot = await getDocs(q);
      recordFirestoreRead('solicitudes_cambio', 'getDocs', snapshot.size);
      snapshot.forEach((docSnap) => {
        const d = docSnap.data() as SolicitudCambio;
        const id = d.id || docSnap.id;
        byId.set(id, { ...d, id });
      });
    }

    clearDataAccessIssue('solicitudes_cambio');

    const firestoreItems: SolicitudCambio[] = Array.from(byId.values());
    
    const mergedMap = new Map<string, SolicitudCambio>();
    memorySolicitudesCache.forEach((s) => {
      if (s && s.id) mergedMap.set(s.id, s);
    });

    firestoreItems.forEach((f) => {
      if (f && f.id) {
        const local = mergedMap.get(f.id);
        if (!local) {
          mergedMap.set(f.id, f);
        } else {
          if (getStatusRank(local.estado) > getStatusRank(f.estado)) {
            mergedMap.set(f.id, local);
            // No resincronizar desde caché durante una lectura: un estado local
            // antiguo no es prueba de que deba sobrescribirse el servidor.
          } else {
            mergedMap.set(f.id, f);
          }
        }
      }
    });

    memorySolicitudesCache = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.fechaSolicitud || 0).getTime() - new Date(a.fechaSolicitud || 0).getTime()
    );
    saveLocalCache(false);
  } catch (err: any) {
    reportDataAccessIssue('solicitudes_cambio', err);
    console.warn('Lectura de solicitudes de Firestore diferida:', err.message || err);
  }

  return memorySolicitudesCache
    .filter((s) => {
      if (cuadranteId && s.cuadranteId && s.cuadranteId !== cuadranteId) return false;
      const sTipo = s.tipoServicio || (s.solicitanteGrupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
      if (tipoServicio && sTipo !== tipoServicio) return false;
      if (options?.onlyPendingAdmin && s.estado !== 'PENDIENTE_ADMIN') return false;
      return true;
    })
    .sort((a, b) => new Date(b.fechaSolicitud).getTime() - new Date(a.fechaSolicitud).getTime());
};

/**
 * Suscripción en tiempo real a las solicitudes de cambio (para sincronización multi-dispositivo)
 */
export const subscribeSolicitudesCambio = (
  callback: (solicitudes: SolicitudCambio[]) => void,
  cuadranteId?: string,
  tipoServicio?: TipoServicio,
  personaId?: string | null,
  options?: { onlyPendingAdmin?: boolean }
): (() => void) => {
  const emitCached = () => {
    loadLocalCache();
    const resultado = memorySolicitudesCache
      .filter((s) => {
        if (cuadranteId && s.cuadranteId && s.cuadranteId !== cuadranteId) return false;
        const sTipo = s.tipoServicio || (s.solicitanteGrupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
        if (tipoServicio && sTipo !== tipoServicio) return false;
        if (options?.onlyPendingAdmin && s.estado !== 'PENDIENTE_ADMIN') return false;
        return true;
      })
      .sort((a, b) => new Date(b.fechaSolicitud).getTime() - new Date(a.fechaSolicitud).getTime());
    callback(resultado);
  };

  if (MAINTENANCE_MODE && options?.onlyPendingAdmin) {
    // Una suscripción pendiente solo publica instantáneas confirmadas. Si la
    // conexión cae se retira lo mostrado y se informa al panel.
    const q = query(collection(db, SOLICITUDES_COLLECTION), where('estado', '==', 'PENDIENTE_ADMIN'));
    return onSnapshot(q, { includeMetadataChanges: true }, snapshot => {
      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites || snapshot.docs.some(d => d.metadata.hasPendingWrites)) {
        reportDataAccessIssue('solicitudes_cambio', new Error('Solicitudes sin confirmación del servidor.'));
        callback([]);
        return;
      }
      recordFirestoreRead('solicitudes_cambio', 'onSnapshot', snapshot.size);
      clearDataAccessIssue('solicitudes_cambio');
      const items = snapshot.docs.map(d => ({ ...d.data(), id: d.data().id || d.id } as SolicitudCambio));
      callback(items.filter(s => (!cuadranteId || !s.cuadranteId || s.cuadranteId === cuadranteId) &&
        (!tipoServicio || (s.tipoServicio || (s.solicitanteGrupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === tipoServicio))
        .sort((a, b) => new Date(b.fechaSolicitud || 0).getTime() - new Date(a.fechaSolicitud || 0).getTime()));
    }, err => {
      reportDataAccessIssue('solicitudes_cambio', err);
      callback([]);
    });
  }

  // Emitir inmediatamente el estado local / en memoria
  emitCached();

  const handleCustomEvent = () => {
    emitCached();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('cambios_updated', handleCustomEvent);
  }

  try {
    const colRef = collection(db, SOLICITUDES_COLLECTION);

    // C-02: Suscripciones filtradas compatibles con firestore.rules (sin orderBy compuesto)
    const targetQueries =
      options?.onlyPendingAdmin
        ? [query(colRef, where('estado', '==', 'PENDIENTE_ADMIN'))]
        : tipoServicio || personaId
        ? [
            ...(tipoServicio
              ? [
                  query(colRef, where('tipoServicio', '==', tipoServicio)),
                  query(
                    colRef,
                    where(
                      'solicitanteGrupo',
                      '==',
                      tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'
                    )
                  ),
                ]
              : []),
            ...(personaId
              ? [
                  query(colRef, where('solicitantePersonaId', '==', personaId)),
                  query(colRef, where('destinatarioPersonaId', '==', personaId)),
                ]
              : []),
          ]
        : [query(colRef, orderBy('fechaSolicitud', 'desc'), limit(500))];

    const mergeAndEmitSnapshot = (firestoreItems: SolicitudCambio[]) => {
      const mergedMap = new Map<string, SolicitudCambio>();
      if (options?.onlyPendingAdmin) {
        // La consulta de pendientes es autoritativa: lo que ya no está en el
        // snapshot ha sido aprobado/rechazado y no debe seguir en el panel.
        memorySolicitudesCache.forEach((s) => {
          if (s && s.id && s.estado !== 'PENDIENTE_ADMIN') mergedMap.set(s.id, s);
        });
      } else {
        memorySolicitudesCache.forEach((s) => {
          if (s && s.id) mergedMap.set(s.id, s);
        });
      }
      firestoreItems.forEach((f) => {
        if (f && f.id) {
          const local = mergedMap.get(f.id);
          if (!local) {
            mergedMap.set(f.id, f);
          } else {
            const rankLocal = getStatusRank(local.estado);
            const rankRemote = getStatusRank(f.estado);
            if (rankLocal > rankRemote) {
              mergedMap.set(f.id, local);
            } else {
              mergedMap.set(f.id, f);
            }
          }
        }
      });

      memorySolicitudesCache = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.fechaSolicitud || 0).getTime() - new Date(a.fechaSolicitud || 0).getTime()
      );
      saveLocalCache(false);

      emitCached();
    };

    const unsubscribers = targetQueries.map((qItem) =>
      onSnapshot(
        qItem,
        (snapshot) => {
          recordFirestoreRead('solicitudes_cambio', 'onSnapshot', snapshot.size);
          const firestoreItems: SolicitudCambio[] = [];
          snapshot.forEach((docSnap) => {
            const d = docSnap.data() as SolicitudCambio;
            firestoreItems.push({ ...d, id: d.id || docSnap.id });
          });
          mergeAndEmitSnapshot(firestoreItems);
        },
        (err) => {
          console.warn('Listener de solicitudes en tiempo real diferido:', err.message || err);
        }
      )
    );

    return () => {
      unsubscribers.forEach((u) => u());
      if (typeof window !== 'undefined') {
        window.removeEventListener('cambios_updated', handleCustomEvent);
      }
    };
  } catch (err: any) {
    console.warn('Error configurando listener de solicitudes:', err.message || err);
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('cambios_updated', handleCustomEvent);
      }
    };
  }
};

/** Plan calculado sobre el documento leído dentro de la transacción. */
type PlanTransicion = {
  cambios: Partial<SolicitudCambio>; avisos: NuevaNotificacion[]; message: string;
  servicioDevolucion?: { cuadranteId: string; servicioId: string; fecha: string; slot: SlotServicioTipo; personaId: string };
};
type MotorTransicion = (id: string, planificar: (actual: SolicitudCambio) => PlanTransicion) => Promise<{ solicitud: SolicitudCambio; message: string }>;

class TransicionSolicitudError extends Error {}

/** La lectura, comprobación de estado, escritura y avisos forman una transacción. */
export const crearMotorTransicionFirestore = (firestore: Firestore): MotorTransicion => async (id, planificar) => {
  const ref = doc(firestore, SOLICITUDES_COLLECTION, id);
  const resultado = await runTransaction(firestore, async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists()) throw new TransicionSolicitudError('Solicitud no encontrada.');
    const actual = { ...snapshot.data(), id: snapshot.id } as SolicitudCambio;
    const plan = planificar(actual);
    if (plan.servicioDevolucion) {
      const dev = plan.servicioDevolucion;
      const servicio = await tx.get(doc(firestore, 'cuadrantes', dev.cuadranteId, 'servicios', dev.servicioId));
      const data = servicio.data();
      if (!servicio.exists() || data?.fecha !== dev.fecha ||
          (data?.cuadranteId && data.cuadranteId !== dev.cuadranteId) ||
          personaAsignadaEnSlot(data, dev.slot) !== dev.personaId) {
        throw new TransicionSolicitudError('El servicio de devolución ya no está asignado a quien propone la contraoferta. Recarga los cuadrantes.');
      }
    }
    const avisos = plan.avisos.map(prepararNotificacion);
    tx.update(ref, sanitizeForFirestore(plan.cambios));
    for (const aviso of avisos) tx.set(doc(firestore, 'notificaciones', aviso.id), sanitizeForFirestore(aviso));
    return { solicitud: { ...actual, ...plan.cambios }, avisos, message: plan.message };
  });
  // La transacción ya fue confirmada: el fallo de caché no debe inducir un reintento.
  try { resultado.avisos.forEach(registrarNotificacionLocal); }
  catch (err) { console.warn('No se pudo actualizar la caché de avisos.', err); }
  return { solicitud: resultado.solicitud, message: resultado.message };
};

const transicionarEnFirestore = crearMotorTransicionFirestore(db);

const ejecutarTransicion = async (
  id: string, plan: (actual: SolicitudCambio) => PlanTransicion,
  motor: MotorTransicion,
): Promise<{ success: boolean; message: string; solicitud?: SolicitudCambio }> => {
  try {
    const resultado = await motor(id, plan);
    loadLocalCache();
    const index = memorySolicitudesCache.findIndex((item) => item.id === id);
    if (index >= 0) memorySolicitudesCache[index] = resultado.solicitud;
    else memorySolicitudesCache.unshift(resultado.solicitud);
    try { saveLocalCache(); } catch (err) { console.warn('No se pudo actualizar la caché de solicitudes.', err); }
    return { success: true, message: resultado.message, solicitud: resultado.solicitud };
  } catch (err: any) {
    if (err instanceof TransicionSolicitudError) return { success: false, message: err.message };
    reportDataAccessIssue('solicitudes_cambio', err);
    return { success: false, message: 'No se ha podido confirmar la operación en el servidor. Comprueba el estado de la solicitud antes de reintentar.' };
  }
};

const exigirSolicitudVigente = (sol: SolicitudCambio) => {
  if (sol.fechaExpiracion && (!Number.isFinite(new Date(sol.fechaExpiracion).getTime()) || Date.now() >= new Date(sol.fechaExpiracion).getTime())) {
    throw new TransicionSolicitudError('Esta solicitud ha expirado (TTL de 72h superado). Crea una nueva propuesta si sigue siendo necesaria.');
  }
};

/** Compara fechas civiles ISO, rechazando también fechas imposibles. */
const esFechaVigente = (fecha: unknown): fecha is string => {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const instante = Date.parse(`${fecha}T00:00:00Z`);
  return Number.isFinite(instante) && new Date(instante).toISOString().slice(0, 10) === fecha &&
    fecha >= new Date().toISOString().slice(0, 10);
};

/** Respuesta del compañero: validación y modificación sobre el estado confirmado. */
export const responderSolicitudCompanero = async (params: {
  solicitudId: string;
  accion?: 'ACEPTAR' | 'RECHAZAR' | 'CONTRAOFERTA';
  aceptada?: boolean;
  motivoRechazo?: string;
  contraofertaServicioId?: string;
  contraofertaCuadranteId?: string;
  contraofertaFecha?: string;
  contraofertaSlot?: SlotServicioTipo;
  propuestaContraoferta?: string;
  firmaDestinatario?: string;
  personaInfo: { id: string; nombre: string; empleo?: string };
  servicios?: ServicioDia[];
  personas?: Persona[];
}, motor: MotorTransicion = transicionarEnFirestore): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('responderSolicitudCompanero');
  const accion = params.accion || (params.aceptada === false ? 'RECHAZAR' : 'ACEPTAR');
  const personas = params.personas || [];
  const servicios = params.servicios || [];
  const now = new Date().toISOString();
  return ejecutarTransicion(params.solicitudId, (sol) => {
    if (sol.destinatarioPersonaId !== params.personaInfo.id) throw new TransicionSolicitudError('Acción no autorizada: únicamente el compañero destinatario puede responder a esta solicitud.');
    if (sol.estado !== 'PENDIENTE_COMPAÑERO') throw new TransicionSolicitudError(`La solicitud ya no está pendiente de respuesta del compañero (estado actual: ${sol.estado}).`);
    exigirSolicitudVigente(sol);
    const tipoServicio = getUnidadSolicitud(sol);
    const visibleResponder = getCuadranteDisplayAlias(params.personaInfo, tipoServicio);
    const base = { tipoServicio, referenciaId: sol.id, cuadranteId: sol.cuadranteId, servicioId: sol.servicioId };
    if (accion === 'ACEPTAR') {
      if (!params.firmaDestinatario?.trim()) throw new TransicionSolicitudError('Debes confirmar tu aceptación electrónica antes de responder.');
      return {
        cambios: { estado: 'PENDIENTE_ADMIN', fechaRespuestaCompanero: now, firmaDestinatario: params.firmaDestinatario, fechaFirmaDestinatario: now },
        avisos: [
          { ...base, tipo: 'SOLICITUD_ACEPTADA_COMPANERO', titulo: 'Solicitud Aceptada por Compañero', mensaje: `${visibleResponder} ha aceptado tu solicitud de cambio del ${sol.fechaServicio}. Ha pasado a autorización del administrador.`, destinatarioPersonaId: sol.solicitantePersonaId, linkTab: 'mis-servicios' },
          { ...base, tipo: 'SOLICITUD_ACEPTADA_COMPANERO', titulo: 'Has Aceptado el Cambio de Servicio', mensaje: `Has aceptado el cambio propuesto por ${sol.solicitanteNombre} para el ${sol.fechaServicio}. El trámite ha sido remitido a Administración para autorización.`, destinatarioPersonaId: sol.destinatarioPersonaId, linkTab: 'mis-servicios' },
          { ...base, tipo: 'SOLICITUD_PENDIENTE_ADMIN', titulo: 'Nueva Solicitud de Cambio Acordada (Pendiente de Autorización)', mensaje: `Cambio acordado entre ${adminVisibleLabel(personas, sol.solicitantePersonaId, sol.solicitanteNombre, tipoServicio)} y ${adminVisibleLabel(personas, sol.destinatarioPersonaId, sol.destinatarioNombre, tipoServicio)} (${sol.fechaServicio}). Pendiente de autorización y firma.`, esParaAdmin: true, linkTab: 'cuadrantes' },
        ],
        message: 'Has aceptado la solicitud. Ha sido remitida al administrador para su autorización definitiva.',
      };
    }
    if (accion === 'CONTRAOFERTA') {
      if (!params.firmaDestinatario?.trim()) throw new TransicionSolicitudError('Debes confirmar tu propuesta con la firma electrónica.');
      if (!esFechaVigente(params.contraofertaFecha)) throw new TransicionSolicitudError('Debes indicar una fecha vigente para la contraoferta.');
      if (!params.contraofertaServicioId || !params.contraofertaCuadranteId || !params.contraofertaSlot || params.contraofertaServicioId.includes('/') || params.contraofertaCuadranteId.includes('/')) throw new TransicionSolicitudError('Selecciona un servicio y puesto de devolución identificados.');
      const solicitante = personas.find((p) => p.id === sol.solicitantePersonaId);
      const destinatario = personas.find((p) => p.id === sol.destinatarioPersonaId);
      const tipoDev = params.contraofertaSlot?.includes('imag') ? 'IMAGINARIA' : 'SERVICIO';
      if (solicitante && destinatario && servicios.length > 0) {
        const check = validarViabilidadPermuta({ solicitante, destinatario, fechaServicioA: sol.fechaServicio,
          fechaServicioB: params.contraofertaFecha, servicios, slotTipoA: sol.slotTipo,
          slotTipoB: params.contraofertaSlot, tipoCambioA: sol.tipoCambio, tipoCambioB: tipoDev });
        if (!check.valido) throw new TransicionSolicitudError(`La permuta propuesta (${sol.fechaServicio} ↔ ${params.contraofertaFecha}) no es viable: ${check.motivo}`);
      }
      const historial = [...(sol.historialContraofertas || []), { fecha: now, autorId: params.personaInfo.id,
        autorNombre: visibleResponder, propuesta: params.propuestaContraoferta?.trim() || `Contraoferta: realizar guardia del ${params.contraofertaFecha}`,
        servicioDevolucionId: params.contraofertaServicioId, servicioDevolucionFecha: params.contraofertaFecha }];
      return {
        cambios: { estado: 'CONTRAOFERTA_COMPAÑERO', esContraoferta: true,
          servicioDevolucionId: params.contraofertaServicioId, servicioDevolucionCuadranteId: params.contraofertaCuadranteId,
          servicioDevolucionFecha: params.contraofertaFecha, servicioDevolucionSlot: params.contraofertaSlot, servicioDevolucionTipo: tipoDev,
          firmaDestinatario: params.firmaDestinatario, fechaFirmaDestinatario: now, historialContraofertas: historial },
        servicioDevolucion: { cuadranteId: params.contraofertaCuadranteId, servicioId: params.contraofertaServicioId,
          fecha: params.contraofertaFecha, slot: params.contraofertaSlot, personaId: sol.destinatarioPersonaId },
        /* el servidor conserva el tipo de devolución sin inventar una firma */
        avisos: [{ ...base, tipo: 'NUEVA_SOLICITUD_CAMBIO', titulo: 'Contraoferta de Cambio de Servicio',
          mensaje: `${visibleResponder} te ha enviado una contraoferta para el cambio: propone que cubras su ${tipoServicio === 'US' ? 'servicio' : 'guardia'} del ${params.contraofertaFecha}.`, destinatarioPersonaId: sol.solicitantePersonaId, linkTab: 'cambios' }],
        message: `Has enviado la contraoferta para la fecha ${params.contraofertaFecha}. ${sol.solicitanteNombre} debe aceptar la propuesta.`,
      };
    }
    const motivo = params.motivoRechazo?.trim() || 'Rechazada por el compañero';
    return { cambios: { estado: 'RECHAZADA_COMPAÑERO', fechaRespuestaCompanero: now, motivoRechazoCompanero: motivo },
      avisos: [{ ...base, tipo: 'SOLICITUD_RECHAZADA_COMPANERO', titulo: 'Solicitud de Cambio Rechazada', mensaje: `${visibleResponder} ha rechazado tu propuesta de cambio para el ${sol.fechaServicio}. Motivo: ${motivo}`, destinatarioPersonaId: sol.solicitantePersonaId, linkTab: 'cambios' }],
      message: 'Has rechazado la solicitud de cambio.' };
  }, motor);
};

export const responderContraofertaCompanero = async (params: {
  solicitudId: string; propuestaContraoferta?: string; servicioDevolucionId?: string; servicioDevolucionCuadranteId?: string;
  servicioDevolucionFecha?: string; servicioDevolucionSlot?: SlotServicioTipo; firmaDestinatario?: string;
  personaInfo: { id: string; nombre: string; empleo?: string }; servicios?: ServicioDia[]; personas?: Persona[];
}): Promise<{ success: boolean; message: string }> => responderSolicitudCompanero({
  solicitudId: params.solicitudId, accion: 'CONTRAOFERTA', contraofertaServicioId: params.servicioDevolucionId, contraofertaCuadranteId: params.servicioDevolucionCuadranteId,
  contraofertaFecha: params.servicioDevolucionFecha, contraofertaSlot: params.servicioDevolucionSlot, propuestaContraoferta: params.propuestaContraoferta,
  firmaDestinatario: params.firmaDestinatario, personaInfo: params.personaInfo, servicios: params.servicios, personas: params.personas,
});

export const aceptarContraofertaSolicitante = async (params: {
  solicitudId: string; firmaSolicitante?: string; personaInfo: { id: string; nombre: string };
}, motor: MotorTransicion = transicionarEnFirestore): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('aceptarContraofertaSolicitante');
  const now = new Date().toISOString();
  return ejecutarTransicion(params.solicitudId, (sol) => {
    if (sol.solicitantePersonaId !== params.personaInfo.id) throw new TransicionSolicitudError('Acción no autorizada: solo el solicitante original puede aceptar la contraoferta.');
    if (sol.estado !== 'CONTRAOFERTA_COMPAÑERO') throw new TransicionSolicitudError(`No hay una contraoferta activa que aceptar (estado actual: ${sol.estado}).`);
    exigirSolicitudVigente(sol);
    if (!params.firmaSolicitante?.trim()) throw new TransicionSolicitudError('Debes confirmar tu aceptación electrónica antes de responder.');
    if (!sol.servicioDevolucionCuadranteId || !sol.servicioDevolucionId || !sol.servicioDevolucionFecha || !sol.servicioDevolucionSlot ||
        !esFechaVigente(sol.servicioDevolucionFecha) || sol.servicioDevolucionCuadranteId.includes('/') || sol.servicioDevolucionId.includes('/')) {
      throw new TransicionSolicitudError('La contraoferta no identifica un servicio de devolución vigente. Solicita una nueva propuesta.');
    }
    return { cambios: { estado: 'PENDIENTE_ADMIN', firmaSolicitante: params.firmaSolicitante, fechaFirmaSolicitante: now },
      servicioDevolucion: { cuadranteId: sol.servicioDevolucionCuadranteId, servicioId: sol.servicioDevolucionId,
        fecha: sol.servicioDevolucionFecha, slot: sol.servicioDevolucionSlot, personaId: sol.destinatarioPersonaId },
      avisos: [{ tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: getUnidadSolicitud(sol), titulo: 'Cambio Acordado por Contraoferta (Pendiente Admin)',
        mensaje: `Contraoferta acordada entre ${sol.solicitanteNombre} y ${sol.destinatarioNombre} (${sol.fechaServicio} ↔ ${sol.servicioDevolucionFecha}). Pendiente de autorización y firma.`,
        esParaAdmin: true, linkTab: 'cuadrantes', referenciaId: sol.id, cuadranteId: sol.cuadranteId, servicioId: sol.servicioId }],
      message: 'Has aceptado la contraoferta. El cambio acordado ha pasado a la revisión y autorización del administrador.' };
  }, motor);
};

export const cancelarSolicitudCambio = async (params: {
  solicitudId: string; personaInfo: { id: string; nombre: string }; motivo?: string;
}, motor: MotorTransicion = transicionarEnFirestore): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('cancelarSolicitudCambio');
  const now = new Date().toISOString();
  const result = await ejecutarTransicion(params.solicitudId, (sol) => {
    if (sol.solicitantePersonaId !== params.personaInfo.id) throw new TransicionSolicitudError('Solo el solicitante original puede cancelar su propia solicitud.');
    if (!['PENDIENTE_COMPAÑERO', 'CONTRAOFERTA_COMPAÑERO'].includes(sol.estado)) throw new TransicionSolicitudError(`No se puede cancelar una solicitud en estado ${sol.estado}.`);
    return { cambios: { estado: 'CANCELADA', motivoCancelacion: params.motivo?.trim() || 'Cancelada por el solicitante antes de su autorización.', fechaRespuestaCompanero: now },
      avisos: [], message: 'Solicitud cancelada correctamente.' };
  }, motor);
  if (result.success && result.solicitud) {
    const sol = result.solicitud;
    await registrarAuditLog({ adminUid: params.personaInfo.id, adminNombre: params.personaInfo.nombre,
      accion: 'CANCELAR_CAMBIO', cuadranteId: sol.cuadranteId, fechaAfectada: sol.fechaServicio,
      personaId: params.personaInfo.id, personaNombre: params.personaInfo.nombre,
      detalles: `Solicitud ${params.solicitudId} cancelada por el solicitante (${sol.motivoCancelacion}).` }).catch(() => {});
  }
  return { success: result.success, message: result.message };
};

/**
 * Rechazo o aprobación del cambio acordado mediante operaciones confirmadas.
 */
export const resolverSolicitudAdmin = async (params: {
  solicitudId: string;
  aprobada: boolean;
  motivoRechazo?: string;
  firmaAdmin?: string;
  adminInfo: { uid: string; nombre: string };
  personas: Persona[];
  servicios?: ServicioDia[];
}, motor: MotorTransicion = transicionarEnFirestore, motorAprobacion: typeof aprobarCambioViaServer = aprobarCambioViaServer): Promise<{ success: boolean; message: string; documentoId?: string }> => {
  assertNotImpersonating('resolverSolicitudAdmin');
  const { solicitudId, aprobada, motivoRechazo, adminInfo, personas } = params;
  if (!aprobada) {
    const now = new Date().toISOString();
    const motivo = motivoRechazo?.trim() || 'Rechazada por administración';
    const resultado = await ejecutarTransicion(solicitudId, (actual) => {
      if (actual.estado !== 'PENDIENTE_ADMIN') throw new TransicionSolicitudError(`La solicitud ya no está pendiente de autorización (estado actual: ${actual.estado}).`);
      const base = { tipo: 'SOLICITUD_RECHAZADA_ADMIN' as const, tipoServicio: getUnidadSolicitud(actual),
        titulo: 'Cambio de Servicio Denegado por Administración', linkTab: 'mis-servicios', referenciaId: solicitudId,
        cuadranteId: actual.cuadranteId, servicioId: actual.servicioId };
      return { cambios: { estado: 'RECHAZADA_ADMIN', fechaResolucionAdmin: now, adminResolucionUid: adminInfo.uid,
        adminResolucionNombre: adminInfo.nombre, motivoRechazoAdmin: motivo },
        avisos: [
          { ...base, mensaje: `Tu solicitud de cambio para el ${actual.fechaServicio} fue rechazada por Administración. Motivo: ${motivo}`, destinatarioPersonaId: actual.solicitantePersonaId },
          { ...base, mensaje: `La solicitud de cambio para el ${actual.fechaServicio} fue rechazada por Administración.`, destinatarioPersonaId: actual.destinatarioPersonaId },
        ], message: 'La solicitud ha sido rechazada. El cuadrante se mantiene sin alteraciones.' };
    }, motor);
    if (resultado.success && resultado.solicitud) {
      const actual = resultado.solicitud;
      const unidad = getUnidadSolicitud(actual);
      const nombre = adminVisibleLabel(personas, actual.solicitantePersonaId, actual.solicitanteNombre, unidad);
      await registrarAuditLog({ adminUid: adminInfo.uid, adminNombre: adminInfo.nombre, accion: 'RECHAZAR_CAMBIO_ADMIN',
        cuadranteId: actual.cuadranteId, fechaAfectada: actual.fechaServicio, personaId: actual.solicitantePersonaId,
        personaNombre: nombre, detalles: `El administrador ${adminInfo.nombre} denegó la solicitud ${solicitudId}. Motivo: ${motivo}` }).catch(() => {});
    }
    return { success: resultado.success, message: resultado.message };
  }
  let resultado: Awaited<ReturnType<typeof aprobarCambioViaServer>>;
  try { resultado = await motorAprobacion(solicitudId); }
  catch (err: any) { return { success: false, message: err?.message || 'No se pudo confirmar la aprobación. Comprueba su estado antes de reintentar.' }; }
  // Una respuesta incompleta nunca debe anunciar éxito ni modificar la caché.
  if (resultado.solicitud?.id !== solicitudId || resultado.solicitud.estado !== 'APROBADA_ADMIN' ||
      !resultado.documentoId || resultado.solicitud.documentoFirmadoId !== resultado.documentoId ||
      !Array.isArray(resultado.cuadrantesAfectados) || resultado.cuadrantesAfectados.length === 0) {
    return { success: false, message: 'Respuesta de aprobación no verificable. Comprueba el estado antes de reintentar.' };
  }
  try {
    const idx = memorySolicitudesCache.findIndex(s => s.id === solicitudId);
    if (idx >= 0) memorySolicitudesCache[idx] = resultado.solicitud; else memorySolicitudesCache.unshift(resultado.solicitud);
    saveLocalCache();
  } catch (err) { console.warn('Aprobación confirmada; no se pudo actualizar la vista de solicitudes.', err); }
  try { await invalidarCuadrantesTrasCambio(resultado.cuadrantesAfectados); }
  catch (err) { console.warn('Aprobación confirmada; actualiza la vista para ver el cuadrante.', err); }
  return { success: true, message: 'Solicitud autorizada y aplicada al cuadrante.', documentoId: resultado.documentoId };
};

/**
 * Obtiene un documento firmado por su ID
 */
export const getDocumentoFirmado = async (
  documentoId: string
): Promise<DocumentoCambioFirmado | null> => {
  try {
    const docSnap = await getDoc(doc(db, DOCUMENTOS_FIRMA_COLLECTION, documentoId));
    if (docSnap.exists()) {
      const data = docSnap.data() as DocumentoCambioFirmado;
      memoryDocumentosFirmadosCache.unshift(data);
      saveLocalCache();
      return data;
    }
  } catch (err: any) {
    console.warn('Lectura de documento firmado en Firestore diferida:', err.message || err);
  }

  const cached = memoryDocumentosFirmadosCache.find((d) => d.id === documentoId);
  return cached || null;
};

/**
 * Obtiene la lista completa de documentos de cambio firmados
 */
export const getDocumentosFirmados = async (): Promise<DocumentoCambioFirmado[]> => {
  loadLocalCache();
  try {
    const q = query(
      collection(db, DOCUMENTOS_FIRMA_COLLECTION),
      orderBy('fechaEmision', 'desc'),
      limit(250)
    );
    const snapshot = await getDocs(q);
    const byId = new Map<string, DocumentoCambioFirmado>();
    snapshot.forEach((d) => {
      const data = d.data() as DocumentoCambioFirmado;
      byId.set(data.id || d.id, { ...data, id: data.id || d.id });
    });

    // Preservación histórica (R-16): leer también la colección legada singular en solo lectura
    try {
      const legacySnap = await getDocs(
        query(collection(db, DOCUMENTOS_FIRMA_LEGACY_COLLECTION), limit(250))
      );
      legacySnap.forEach((d) => {
        const data = d.data() as DocumentoCambioFirmado;
        const id = data.id || d.id;
        if (!byId.has(id)) {
          byId.set(id, {
            ...data,
            id,
            versionDocumento: data.versionDocumento || 1,
            origenColeccionLegada: DOCUMENTOS_FIRMA_LEGACY_COLLECTION,
          });
        }
      });
    } catch {
      // Sin documentos legados o acceso restringido
    }

    if (byId.size > 0) {
      memoryDocumentosFirmadosCache = Array.from(byId.values());
      saveLocalCache();
    }
  } catch (err: any) {
    console.warn('Lectura de documentos firmados en Firestore diferida:', err.message || err);
  }

  return [...memoryDocumentosFirmadosCache].sort(
    (a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime()
  );
};

/**
 * C-02: Obtiene los documentos firmados donde interviene una persona concreta
 * utilizando consultas filtradas por personaA.id y personaB.id compatibles con firestore.rules
 * (isInvolvedInSignedDoc), incluyendo la colección histórica legada v1.
 */
export const getDocumentosFirmadosByPersonaId = async (
  personaId: string
): Promise<DocumentoCambioFirmado[]> => {
  loadLocalCache();
  if (!personaId) return [];

  const byId = new Map<string, DocumentoCambioFirmado>();
  memoryDocumentosFirmadosCache
    .filter((d) => d.personaA?.id === personaId || d.personaB?.id === personaId)
    .forEach((d) => byId.set(d.id, d));

  try {
    const colCanonical = collection(db, DOCUMENTOS_FIRMA_COLLECTION);
    const colLegacy = collection(db, DOCUMENTOS_FIRMA_LEGACY_COLLECTION);

    const [canA, canB, legA, legB] = await Promise.allSettled([
      getDocs(query(colCanonical, where('personaA.id', '==', personaId))),
      getDocs(query(colCanonical, where('personaB.id', '==', personaId))),
      getDocs(query(colLegacy, where('personaA.id', '==', personaId))),
      getDocs(query(colLegacy, where('personaB.id', '==', personaId))),
    ]);

    for (const res of [canA, canB]) {
      if (res.status === 'fulfilled') {
        res.value.forEach((d) => {
          const data = d.data() as DocumentoCambioFirmado;
          const id = data.id || d.id;
          byId.set(id, { ...data, id });
        });
      }
    }

    for (const res of [legA, legB]) {
      if (res.status === 'fulfilled') {
        res.value.forEach((d) => {
          const data = d.data() as DocumentoCambioFirmado;
          const id = data.id || d.id;
          if (!byId.has(id)) {
            byId.set(id, {
              ...data,
              id,
              versionDocumento: data.versionDocumento || 1,
              origenColeccionLegada: DOCUMENTOS_FIRMA_LEGACY_COLLECTION,
            });
          }
        });
      }
    }

    if (byId.size > 0) {
      const mergedCache = new Map<string, DocumentoCambioFirmado>();
      memoryDocumentosFirmadosCache.forEach((d) => mergedCache.set(d.id, d));
      byId.forEach((d, id) => mergedCache.set(id, d));
      memoryDocumentosFirmadosCache = Array.from(mergedCache.values());
      saveLocalCache();
    }
  } catch (err: any) {
    console.warn('Lectura filtrada de documentos firmados diferida:', err?.message || err);
  }

  return Array.from(byId.values())
    .filter((d) => d.personaA?.id === personaId || d.personaB?.id === personaId)
    .sort((a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime());
};

export const aprobarSolicitudAdmin = async (params: {
  solicitud: SolicitudCambio;
  adminInfo: { uid: string; nombre: string };
  cuadranteId: string;
  firmaAdmin?: string;
  servicios?: ServicioDia[];
  personas?: Persona[];
}): Promise<{ success: boolean; message: string; documentoId?: string }> => {
  return resolverSolicitudAdmin({
    solicitudId: params.solicitud.id,
    aprobada: true,
    firmaAdmin: params.firmaAdmin,
    adminInfo: params.adminInfo,
    personas: params.personas || [],
    servicios: params.servicios,
  });
};

export const rechazarSolicitudAdmin = async (params: {
  solicitud: SolicitudCambio;
  adminInfo: { uid: string; nombre: string };
  motivoRechazo?: string;
  personas?: Persona[];
}, motor: MotorTransicion = transicionarEnFirestore): Promise<{ success: boolean; message: string }> => {
  const personasList = params.personas || (await getPersonas());
  return resolverSolicitudAdmin({
    solicitudId: params.solicitud.id,
    aprobada: false,
    motivoRechazo: params.motivoRechazo,
    adminInfo: params.adminInfo,
    personas: personasList,
  }, motor);
};

/**
 * PRESERVACIÓN TOTAL DE DATOS HISTÓRICOS (R-05 / R-16 / Condición Prioritaria):
 * Ya NO elimina documentos firmados ni el historial de solicitudes en Firestore.
 * Únicamente refresca la vista local manteniendo intacta toda la trazabilidad histórica.
 */
export const limpiarTodosCambiosUG = async () => {
  console.info(
    '[Preservación Histórica] Los documentos firmados y solicitudes históricas de U.G. son inmutables y se preservan íntegros en Firestore.'
  );
};

/**
 * Registra directamente un documento firmado (ej. tras una modificación administrativa manual de la U.S.)
 */
export const registrarDocumentoFirmadoDirecto = async (docFirmado: DocumentoCambioFirmado): Promise<void> => {
  loadLocalCache();
  memoryDocumentosFirmadosCache.unshift(docFirmado);
  saveLocalCache();
  try {
    await setDoc(doc(db, DOCUMENTOS_FIRMA_COLLECTION, docFirmado.id), sanitizeForFirestore(docFirmado));
  } catch (err: any) {
    console.warn('Persistencia diferida de documento firmado:', err?.message || err);
  }
};

/**
 * Funciones de soporte para tests unitarios aislados
 */
export const setMemorySolicitudesTest = (items: SolicitudCambio[]) => {
  memorySolicitudesCache = [...items];
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(SOLICITUDES_STORAGE_KEY, JSON.stringify(items));
  }
  notifyCambiosListeners();
};

export const clearMemorySolicitudesTest = () => {
  memorySolicitudesCache = [];
  memoryDocumentosFirmadosCache = [];
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(SOLICITUDES_STORAGE_KEY);
    localStorage.removeItem(DOCS_STORAGE_KEY);
  }
  notifyCambiosListeners();
};

