import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  getDocFromServer,
  limit,
  updateDoc,
  writeBatch,
  runTransaction,
  query,
  orderBy,
  startAfter,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import { db, auth } from '../firebase/config';
import {
  IncidenciaAusencia,
  TipoAusencia,
  ServicioDia,
  Persona,
} from '../types';
import { registrarAuditLog } from './auditService';
import { crearNotificacion, guardarAusenciaConNotificaciones, prepararNotificacion, registrarNotificacionLocal, type NuevaNotificacion } from './notificacionesService';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { planificarConfirmacionCoberturaUG, planificarRatificacionCoberturaUG } from '../utils/confirmacionCoberturaUG';
import { calcularMetricasCuadrante } from './cuadranteMetricsService';
import { getCuadranteDisplayAlias } from '../utils/cuadranteDisplayHelper';
import { modificarServicioManual } from './cuadranteService';
import { assertNotImpersonating } from '../utils/impersonationGuard';
import { recordFirestoreRead } from './firestoreReadUsage';
import { getRolUG, getApellidoUG } from '../utils/ugNomenclatura';
import {
  CATEGORIA_AUSENCIA_SOBREVENIDA,
  ETIQUETA_AUSENCIA_SOBREVENIDA,
  validarPayloadAusenciaSobrevenida,
} from '../utils/ausenciaSobrevenidaValidator';
import { maskDisplayName } from '../utils/nameMask';
import { readAllPages } from '../utils/readAllPages';

const INCIDENCIAS_COLLECTION = 'incidencias_ausencia';
const INCIDENCIAS_STORAGE_KEY = 'incidencias_ausencia_cache_v2';

// Caché en memoria para entorno de desarrollo / fallback
let memoryIncidenciasCache: IncidenciaAusencia[] = [];
// Lecturas simultáneas de incidencias comparten una sola descarga.
let inFlightIncidenciasRead: Promise<void> | null = null;
// Tamaño de página, no límite del historial completo.
const INCIDENCIAS_PAGE_SIZE = 500;

const loadIncidenciasLocalCache = () => {
  try {
    if (typeof localStorage === 'undefined') return;
    const rawI = localStorage.getItem(INCIDENCIAS_STORAGE_KEY);
    if (rawI) {
      const parsed = JSON.parse(rawI);
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryIncidenciasCache = parsed;
      }
    }
  } catch (e) {
    console.warn('Error cargando incidencias de localStorage:', e);
  }
};

const saveIncidenciasLocalCache = () => {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(INCIDENCIAS_STORAGE_KEY, JSON.stringify(memoryIncidenciasCache));
  } catch (e) {
    console.warn('Error guardando incidencias en localStorage:', e);
  }
};

loadIncidenciasLocalCache();

/**
 * Comunica una ausencia sobrevenida por parte de un titular.
 * - Única categoría admitida: AUSENCIA_SOBREVENIDA (sin motivos ni datos médicos).
 * - Registra la hora exacta de comunicación.
 * - Alerta ÚNICAMENTE al ROL 1/ROL 2 de imaginaria (mismo rol) de ese día y a los administradores.
 * - Registra la acción en AuditLogs.
 */
export const comunicarAusencia = async (params: {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  titular: Persona;
  slotTipo: 'rol1_1' | 'rol1_2' | 'rol2_1' | 'rol2_2';
  tipoAusencia?: TipoAusencia;
  servicioDia: ServicioDia;
  personas: Persona[];
  todosLosServicios?: ServicioDia[];
}, persistir: (coleccion: 'incidencias_ausencia', ausencia: Record<string, any>, avisos: NuevaNotificacion[]) => Promise<void> = guardarAusenciaConNotificaciones): Promise<{
  success: boolean;
  incidencia?: IncidenciaAusencia;
  message: string;
  alertaMasDeDosServicios?: boolean;
}> => {
  assertNotImpersonating('comunicarAusencia');

  const payloadValidacion: Record<string, unknown> = {
    ...(params as unknown as Record<string, unknown>),
    tipoAusencia: params.tipoAusencia ?? CATEGORIA_AUSENCIA_SOBREVENIDA,
  };
  const validacion = validarPayloadAusenciaSobrevenida(payloadValidacion);
  if (!validacion.valid) {
    return {
      success: false,
      message:
        validacion.error ||
        'Solo se admite la categoría operativa neutra AUSENCIA_SOBREVENIDA sin datos médicos.',
    };
  }

  const {
    cuadranteId,
    servicioId,
    fechaServicio,
    titular,
    slotTipo,
    servicioDia,
    personas,
    todosLosServicios = [],
  } = params;
  const tipoAusencia: TipoAusencia = CATEGORIA_AUSENCIA_SOBREVENIDA;

  const now = new Date();
  const nowIso = now.toISOString();
  const horaExacta = now.toLocaleTimeString('es-ES', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  // Determinar momento temporal respecto al servicio (09:00 a 09:00)
  const hoyStr = now.toISOString().split('T')[0];
  let estadoMomento: IncidenciaAusencia['estadoMomentoServicio'] = 'ANTES_DE_INICIAR';
  if (fechaServicio < hoyStr) {
    estadoMomento = 'DIA_SIGUIENTE';
  } else if (fechaServicio === hoyStr) {
    const horaActual = now.getHours();
    estadoMomento = horaActual >= 9 ? 'EN_CURSO' : 'MISMO_DIA';
  }

  // Determinar la imaginaria correspondiente según el rol del titular
  const imagRol1Id = servicioDia.imaginarias.rol1?.personaIdReal;
  const imagRol2Id = servicioDia.imaginarias.rol2?.personaIdReal;

  const imagPersonaRol1 = personas.find((p) => p.id === imagRol1Id);
  const imagPersonaRol2 = personas.find((p) => p.id === imagRol2Id);

  // Imaginaria específica asignada al empleo/rol del titular
  const imagAsignada = titular.empleo === 'ROL 1' ? imagPersonaRol1 : imagPersonaRol2;
  const imagAsignadaId = titular.empleo === 'ROL 1' ? imagRol1Id : imagRol2Id;
  const imagAsignadaNombre = imagAsignada
    ? getApellidoUG(imagAsignada)
    : titular.empleo === 'ROL 1'
    ? 'Imaginaria ROL 1'
    : 'Imaginaria ROL 2';

  const titularApellido = getApellidoUG(titular);
  const titularRol = getRolUG(titular.empleo);

  // Calcular servicios futuros afectados por la ausencia sobrevenida
  const serviciosAfectados = todosLosServicios.filter((s) => {
    if (s.fecha < fechaServicio) return false;
    const esTitular =
      s.titulares.rol1.some((c) => c.personaIdReal === titular.id) ||
      s.titulares.rol2.some((so) => so.personaIdReal === titular.id);
    return esTitular;
  });

  const totalAfectados = Math.max(1, serviciosAfectados.length);
  const fechasAfectadas =
    serviciosAfectados.length > 0
      ? serviciosAfectados.map((s) => s.fecha)
      : [fechaServicio];
  const alertaMasDeDos = totalAfectados > 2;

  const incidenciaId = `inc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const nuevaIncidencia: IncidenciaAusencia = {
    id: incidenciaId,
    cuadranteId,
    servicioId,
    fechaServicio,
    horaInicio: '09:00',
    horaFin: '09:00',
    puesto: titular.empleo,
    slotTipo,
    titularPersonaId: titular.id,
    titularNombre: titularApellido,
    titularEmpleo: titular.empleo,
    titularGrupo: titular.grupo,
    tipoAusencia,
    fechaComunicacion: nowIso,
    horaExactaComunicacion: horaExacta,
    estadoMomentoServicio: estadoMomento,
    imaginariaNotificadaPersonaId: imagAsignadaId,
    imaginariaNotificadaNombre: imagAsignadaNombre,
    imaginariaRol1PersonaId: titular.empleo === 'ROL 1' ? imagAsignadaId : undefined,
    imaginariaRol1Nombre: titular.empleo === 'ROL 1' ? imagAsignadaNombre : undefined,
    imaginariaRol2PersonaId: titular.empleo === 'ROL 2' ? imagAsignadaId : undefined,
    imaginariaRol2Nombre: titular.empleo === 'ROL 2' ? imagAsignadaNombre : undefined,
    confirmacionImaginaria: {
      confirmada: false,
      personaId: imagAsignadaId,
      nombre: imagAsignadaNombre,
      empleo: titular.empleo,
      titularSustituidoNombre: titularApellido,
      servicioFecha: fechaServicio,
    },
    estado: 'COMUNICADA_PENDIENTE_COBERTURA',
    serviciosAfectadosCount: totalAfectados,
    serviciosAfectadosFechas: fechasAfectadas,
    alertaMasDeDosServicios: alertaMasDeDos,
  };

  const avisos: NuevaNotificacion[] = [];
  if (imagAsignada && imagAsignada.empleo === titular.empleo) {
    avisos.push({
      tipo: 'SOLICITUD_COBERTURA', tipoServicio: 'GUARDIA',
      titulo: `AVISO DE COBERTURA: Guardia del ${fechaServicio} asignada por ausencia sobrevenida del titular.`,
      mensaje: `Debes presentarte para cubrir la guardia de 24h de ${maskDisplayName(titularApellido)} (${titularRol}) el día ${fechaServicio}. Confirma la recepción en la aplicación. Recuerda: la notificación en la app no sustituye la llamada telefónica reglamentaria.`,
      destinatarioPersonaId: imagAsignada.id, linkTab: 'imaginarias', referenciaId: incidenciaId, cuadranteId, servicioId,
    });
  } else {
    avisos.push({
      tipo: 'AVISO_IMPORTANTE', tipoServicio: 'GUARDIA',
      titulo: `⚠️ SIN IMAGINARIA DE ${titRol(titular.empleo)} PARA ${fechaServicio}`,
      mensaje: `No se encontró imaginaria de ${titularRol} asignada para cubrir la ausencia sobrevenida de ${titularApellido}. Requiere asignación manual por administración.`,
      esParaAdmin: true, linkTab: 'cuadrantes', referenciaId: incidenciaId, cuadranteId, servicioId,
    });
  }
  let mensajeAdmin = `${ETIQUETA_AUSENCIA_SOBREVENIDA} comunicada para el servicio del ${fechaServicio} (${horaExacta}) por ${titularApellido} (${titularRol}). Revisa la asignación actual y coordina la cobertura; imaginaria indicada: ${imagAsignadaNombre}.`;
  if (alertaMasDeDos) mensajeAdmin += ` [ALERTA: se han indicado ${totalAfectados} servicios afectados; revisa todos los puestos.]`;
  avisos.push({
    tipo: 'NUEVA_INCIDENCIA_AUSENCIA', tipoServicio: 'GUARDIA',
    titulo: `ALERTA DE COBERTURA: Ausencia sobrevenida de ${titularApellido} (${titularRol})${alertaMasDeDos ? ' (> 2 servicios)' : ''}`,
    mensaje: mensajeAdmin, esParaAdmin: true, linkTab: 'cuadrantes', referenciaId: incidenciaId, cuadranteId, servicioId,
  });
  try { await persistir('incidencias_ausencia', nuevaIncidencia, avisos); }
  catch {
    return { success: false, message: 'No se ha podido confirmar la ausencia y el aviso. Comprueba su estado antes de reintentar.' };
  }
  memoryIncidenciasCache.unshift(nuevaIncidencia);
  saveIncidenciasLocalCache();

  // 3. Registrar en AuditLogs
  try { await registrarAuditLog({
    adminUid: titular.id,
    adminNombre: titularApellido,
    accion: 'COMUNICAR_AUSENCIA',
    cuadranteId,
    fechaAfectada: fechaServicio,
    personaId: titular.id,
    personaNombre: titularApellido,
    motivo: ETIQUETA_AUSENCIA_SOBREVENIDA,
    detalles: `Ausencia sobrevenida comunicada por ${titularApellido} para guardia del ${fechaServicio} a las ${horaExacta}. ${alertaMasDeDos ? `Afecta a ${totalAfectados} servicios continuados.` : ''} Alertada imaginaria: ${imagAsignadaNombre}.`,
  }); } catch (err) { console.warn('Ausencia confirmada; no se pudo registrar la auditoría adicional.', err); }

  return {
    success: true,
    incidencia: nuevaIncidencia,
    alertaMasDeDosServicios: alertaMasDeDos,
    message: `La ausencia y el aviso a Administración se han registrado. Imaginaria indicada: ${imagAsignadaNombre} (${titularRol}); Administración debe revisar la cobertura. El aviso no sustituye la comunicación telefónica.`,
  };
};

function titRol(empleo: string) {
  return getRolUG(empleo as any);
}

/** Confirma la recepción sin afirmar que el cuadrante haya sido modificado.
 * La reasignación queda pendiente de la revisión y ratificación de Administración.
 */
export const confirmarRecepcionAvisoImaginaria = async (params: {
  incidenciaId: string;
  imaginariaPersona: Persona;
}): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('confirmarRecepcionAvisoImaginaria');
  const { incidenciaId, imaginariaPersona } = params;
  const now = new Date().toISOString();
  const notifications = [
    prepararNotificacion({ tipo: 'COBERTURA_ACEPTADA', tipoServicio: 'GUARDIA',
      titulo: 'Recepción del aviso confirmada', mensaje: 'La imaginaria ha confirmado la recepción. Administración debe ratificar la cobertura.',
      esParaAdmin: true, linkTab: 'cuadrantes', referenciaId: incidenciaId }),
  ];
  let resultado: IncidenciaAusencia;
  try {
    resultado = await runTransaction(db, async tx => {
      const ref = doc(db, INCIDENCIAS_COLLECTION, incidenciaId);
      const snapshot = await tx.get(ref);
      if (!snapshot.exists()) throw new Error('Incidencia no encontrada.');
      const incidencia = { ...snapshot.data(), id: snapshot.id } as IncidenciaAusencia;
      const cambios = planificarConfirmacionCoberturaUG(incidencia, imaginariaPersona, now);
      const avisoTitular = prepararNotificacion({ tipo: 'COBERTURA_ACEPTADA', tipoServicio: 'GUARDIA',
        titulo: 'Recepción del aviso confirmada', mensaje: 'La imaginaria ha confirmado la recepción. Administración debe ratificar la cobertura.',
        destinatarioPersonaId: incidencia.titularPersonaId, linkTab: 'mis-servicios', referenciaId: incidenciaId });
      // Identificador estable entre reintentos de la transacción.
      avisoTitular.id = `${notifications[0].id}-titular`;
      tx.update(ref, sanitizeForFirestore(cambios));
      for (const aviso of [...notifications, avisoTitular]) tx.set(doc(db, 'notificaciones', aviso.id), sanitizeForFirestore(aviso));
      return { ...incidencia, ...cambios };
    });
  } catch (err: any) {
    return { success: false, message: err?.message?.includes('pendiente de confirmación') || err?.message?.includes('imaginaria')
      ? err.message : 'No se ha podido confirmar la recepción. Comprueba el estado de la incidencia antes de reintentar.' };
  }
  const index = memoryIncidenciasCache.findIndex(x => x.id === incidenciaId);
  if (index >= 0) memoryIncidenciasCache[index] = resultado;
  else memoryIncidenciasCache.unshift(resultado);
  saveIncidenciasLocalCache();
  try { notifications.forEach(registrarNotificacionLocal); } catch { /* El commit ya está confirmado. */ }
  return { success: true, message: 'Recepción confirmada. La cobertura está pendiente de ratificación por Administración; el cuadrante todavía no se ha modificado.' };
};

/**
 * Obtiene las incidencias de ausencia
 */
export const getIncidenciasAusencia = async (cuadranteId?: string): Promise<IncidenciaAusencia[]> => {
  loadIncidenciasLocalCache();

  const descargar = async (): Promise<void> => {
    try {
      const colRef = collection(db, INCIDENCIAS_COLLECTION);
      // El histórico de 6c17fe0 no truncaba a 500 entradas. Consultar páginas
      // completas conserva ese comportamiento sin una única respuesta enorme.
      // Si alguna falla, no sustituir la caché por un historial incompleto.
      const docs = await readAllPages<QueryDocumentSnapshot<DocumentData>>(async (cursor) => {
        const q = cursor
          ? query(colRef, orderBy('fechaComunicacion', 'desc'), startAfter(cursor), limit(INCIDENCIAS_PAGE_SIZE))
          : query(colRef, orderBy('fechaComunicacion', 'desc'), limit(INCIDENCIAS_PAGE_SIZE));
        const snapshot = await getDocs(q);
        recordFirestoreRead('incidencias_ausencia', 'getDocs', snapshot.size);
        return snapshot.docs;
      }, INCIDENCIAS_PAGE_SIZE);
      const items: IncidenciaAusencia[] = [];
      docs.forEach((docSnap) => {
        const d = docSnap.data() as IncidenciaAusencia & { eliminadoLogico?: boolean };
        if (!d.eliminadoLogico) items.push(d);
      });
      memoryIncidenciasCache = items;
      saveIncidenciasLocalCache();
    } catch (err: any) {
      console.warn('Lectura de incidencias de Firestore diferida:', err.message || err);
    }
  };

  if (!inFlightIncidenciasRead) {
    inFlightIncidenciasRead = descargar().finally(() => {
      inFlightIncidenciasRead = null;
    });
  }
  await inFlightIncidenciasRead;

  return memoryIncidenciasCache
    .filter((i) => !cuadranteId || i.cuadranteId === cuadranteId)
    .sort((a, b) => new Date(b.fechaComunicacion).getTime() - new Date(a.fechaComunicacion).getTime());
};

/**
 * El Imaginaria acepta cubrir la guardia
 */
export const aceptarCoberturaImaginaria = async (params: {
  incidenciaId: string;
  imaginariaPersona: Persona;
}): Promise<{ success: boolean; message: string }> => {
  return confirmarRecepcionAvisoImaginaria(params);
};

/**
 * El Administrador resuelve y ratifica la cobertura de imaginaria.
 */
export const resolverIncidenciaAdmin = async (params: {
  incidenciaId: string;
  aprobada: boolean;
  motivoRechazo?: string;
  adminInfo: { uid: string; nombre: string };
  personas: Persona[];
}): Promise<{ success: boolean; message: string }> => {
  assertNotImpersonating('resolverIncidenciaAdmin');
  const { incidenciaId, aprobada, motivoRechazo, adminInfo } = params;
  const now = new Date().toISOString();
  const incRef = doc(db, INCIDENCIAS_COLLECTION, incidenciaId);
  let resultado: IncidenciaAusencia;
  const avisos = [prepararNotificacion({ tipo: aprobada ? 'COBERTURA_APROBADA' : 'AVISO_IMPORTANTE', tipoServicio: 'GUARDIA',
    titulo: aprobada ? 'Cobertura ratificada' : 'Cobertura no ratificada',
    mensaje: aprobada ? 'Administración ha ratificado la cobertura en el cuadrante.' : 'Administración no ha ratificado la cobertura; es necesaria una revisión.',
    esParaAdmin: true, linkTab: 'cuadrantes', referenciaId: incidenciaId })];
  try {
    // La consulta inicial descubre referencias, no decide el contenido: este se
    // vuelve a leer dentro de la transacción junto con la incidencia.
    const previa = await getDocFromServer(incRef);
    if (!previa.exists()) throw new Error('Incidencia no encontrada.');
    const inicial = previa.data() as IncidenciaAusencia;
    const masterRef = doc(db, 'cuadrantes', inicial.cuadranteId);
    const refs = aprobada ? (await getDocsFromServer(collection(db, 'cuadrantes', inicial.cuadranteId, 'servicios'))).docs.map(x => x.ref) : [];
    const personasRefs = aprobada ? (await getDocsFromServer(collection(db, 'personas'))).docs.map(x => x.ref) : [];
    if (personasRefs.length > 400) throw new Error('La plantilla excede el límite de revisión segura.');
    if (refs.length > 366) throw new Error('El cuadrante excede el límite de revisión segura.');
    resultado = await runTransaction(db, async tx => {
      const incSnap = await tx.get(incRef);
      if (!incSnap.exists()) throw new Error('Incidencia no encontrada.');
      const inc = { ...incSnap.data(), id: incSnap.id } as IncidenciaAusencia;
      if (inc.cuadranteId !== inicial.cuadranteId) throw new Error('La incidencia cambió; vuelve a consultarla.');
      if (!['COBERTURA_ACEPTADA_PENDIENTE_ADMIN', 'IMAGINARIA_ACTIVADA_COBERTURA'].includes(inc.estado)) throw new Error('La cobertura ya no está pendiente de ratificación.');
      let srvRef: typeof refs[number] | undefined;
      let servicioActualizado: ServicioDia | undefined;
      let metricas: ReturnType<typeof calcularMetricasCuadrante> | undefined;
      if (aprobada) {
        const master = await tx.get(masterRef);
        if (!master.exists()) throw new Error('No existe el cuadrante.');
        const m = master.data();
        const snaps = await Promise.all(refs.map(ref => tx.get(ref)));
        const servicios = snaps.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id } as ServicioDia));
        const dias = (Date.parse(`${m.fechaFin}T00:00:00Z`) - Date.parse(`${m.fechaInicio}T00:00:00Z`)) / 86400000 + 1;
        if (m.estado !== 'CONFIRMADO' || !Number.isInteger(dias) || dias < 1 || dias > 366 || servicios.length !== dias || new Set(servicios.map(s => s.fecha)).size !== dias) {
          throw new Error('El cuadrante está incompleto y debe revisarse antes de ratificar.');
        }
        const current = servicios.find(s => s.id === inc.servicioId);
        srvRef = refs.find(r => r.id === inc.servicioId);
        if (!current || !srvRef) throw new Error('No se encontró el servicio de la incidencia.');
        if (servicios.some(s => s.fecha < m.fechaInicio || s.fecha > m.fechaFin)) throw new Error('El cuadrante contiene fechas fuera de su periodo.');
        const personaSnaps = await Promise.all(personasRefs.map(ref => tx.get(ref)));
        const personasVerificadas = personaSnaps.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id } as Persona))
          .filter(p => p.tipoServicio !== 'US' && p.grupo !== 'US_SEGURIDAD');
        servicioActualizado = planificarRatificacionCoberturaUG(inc, current, personasVerificadas, now, adminInfo.uid);
        const actualizados = servicios.map(s => s.id === servicioActualizado!.id ? servicioActualizado! : s);
        metricas = calcularMetricasCuadrante(actualizados, personasVerificadas);
        for (const persona of personasVerificadas) {
          const detalle = metricas.detallePorPersona?.[persona.id];
          if (detalle) detalle.nombre = getCuadranteDisplayAlias(persona, 'GUARDIA');
        }
      }
      const cambios = { estado: aprobada ? 'RESUELTA_APROBADA' : 'RECHAZADA_ADMIN', fechaResolucionAdmin: now,
        adminResolucionUid: adminInfo.uid, adminResolucionNombre: adminInfo.nombre,
        ...(!aprobada ? { motivoRechazoAdmin: motivoRechazo?.trim() || 'Cobertura desestimada por administración' } : {}) };
      const destinatarios = [inc.titularPersonaId, inc.imaginariaAceptantePersonaId].filter((x): x is string => !!x);
      const avisosPersonas = destinatarios.map((personaId, i) => {
        const aviso = prepararNotificacion({ tipo: aprobada ? 'COBERTURA_APROBADA' : 'AVISO_IMPORTANTE', tipoServicio: 'GUARDIA',
          titulo: aprobada ? 'Cobertura ratificada' : 'Cobertura no ratificada',
          mensaje: aprobada ? 'Administración ha ratificado la cobertura en el cuadrante.' : 'Administración debe revisar la cobertura.',
          destinatarioPersonaId: personaId, referenciaId: incidenciaId });
        aviso.id = `${avisos[0].id}-persona-${i}`; return aviso;
      });
      tx.update(incRef, cambios);
      if (servicioActualizado && srvRef && metricas) {
        tx.update(srvRef, sanitizeForFirestore(servicioActualizado) as any);
        tx.update(masterRef, sanitizeForFirestore({ metricasEquilibrio: metricas, fechaModificacion: now, modificadoPorUid: adminInfo.uid }));
      }
      for (const aviso of [...avisos, ...avisosPersonas]) tx.set(doc(db, 'notificaciones', aviso.id), sanitizeForFirestore(aviso));
      return { ...inc, ...cambios } as IncidenciaAusencia;
    });
  } catch (err: any) {
    const msg = String(err?.message || '');
    return { success: false, message: /titular real|imaginaria|cuadrante|pendiente|servicio|incidencia/i.test(msg)
      ? msg : 'No se pudo confirmar la ratificación. Comprueba el estado antes de reintentar.' };
  }
  const index = memoryIncidenciasCache.findIndex(i => i.id === incidenciaId);
  if (index >= 0) memoryIncidenciasCache[index] = resultado; else memoryIncidenciasCache.unshift(resultado);
  saveIncidenciasLocalCache();
  try { avisos.forEach(registrarNotificacionLocal); } catch { /* Ya confirmado. */ }
  try { await registrarAuditLog({ adminUid: adminInfo.uid, adminNombre: adminInfo.nombre,
    accion: aprobada ? 'APROBAR_COBERTURA' : 'RECHAZAR_COBERTURA', cuadranteId: resultado.cuadranteId,
    fechaAfectada: resultado.fechaServicio, personaId: resultado.titularPersonaId, personaNombre: resultado.titularNombre,
    detalles: `Cobertura ${aprobada ? 'ratificada' : 'no ratificada'} para ${resultado.fechaServicio}.` }); } catch { /* Ya confirmado. */ }
  return { success: true, message: aprobada ? 'Cobertura ratificada y servicio actualizado.' : 'Cobertura no ratificada; revisa la asignación.' };

};

/**
 * Sustitución directa por administración (ADMIN ONLY)
 */
export const sustituirTitularAdmin = async (params: {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  slotTipo: 'rol1_1' | 'rol1_2' | 'rol2_1' | 'rol2_2';
  personaOriginal: Persona;
  personaSustituta: Persona;
  motivoSustitucion: string;
  adminInfo: { uid: string; nombre: string };
  personas: Persona[];
}): Promise<{ success: boolean; message: string }> => {
  const {
    cuadranteId,
    servicioId,
    fechaServicio,
    slotTipo,
    personaOriginal,
    personaSustituta,
    motivoSustitucion,
    adminInfo,
    personas,
  } = params;

  if (personaOriginal.empleo !== personaSustituta.empleo) {
    return {
      success: false,
      message: `El sustituto debe tener el mismo rol (${getRolUG(personaOriginal.empleo)}) que el titular original.`,
    };
  }

  const modRes = await modificarServicioManual({
    cuadranteId,
    servicioId,
    slotTipo,
    nuevaPersonaId: personaSustituta.id,
    motivo: `SUSTITUCIÓN ADMINISTRATIVA: ${motivoSustitucion}. Titular original: ${getApellidoUG(personaOriginal)} -> Sustituto asignado: ${getApellidoUG(personaSustituta)}`,
    personas,
    adminInfo,
  });

  if (!modRes.success) {
    return { success: false, message: modRes.message };
  }

  const origAp = getApellidoUG(personaOriginal);
  const sustAp = getApellidoUG(personaSustituta);
  const rol = getRolUG(personaOriginal.empleo);

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CAMBIAR_TITULAR',
    cuadranteId,
    fechaAfectada: fechaServicio,
    personaIdOriginal: personaOriginal.id,
    personaIdReal: personaSustituta.id,
    personaNombre: sustAp,
    motivo: motivoSustitucion,
    detalles: `Sustitución ordenada por ${adminInfo.nombre}. Servicio del ${fechaServicio}. Titular original ${origAp} (${rol}) relevado por ${sustAp} (${rol}).`,
  });

  await crearNotificacion({
    tipo: 'AVISO_IMPORTANTE',
    titulo: 'Asignación de Sustitución',
    mensaje: `Has sido asignado por administración para cubrir la guardia del ${fechaServicio} en sustitución de ${origAp}.`,
    destinatarioPersonaId: personaSustituta.id,
    cuadranteId,
    servicioId,
  });

  return {
    success: true,
    message: `Sustitución completada. ${sustAp} asignado como titular real para el ${fechaServicio}.`,
  };
};

export const ratificarCoberturaAdmin = async (params: {
  incidencia: IncidenciaAusencia;
  adminInfo: { uid: string; nombre: string };
  cuadranteId: string;
  servicios?: ServicioDia[];
  personas?: Persona[];
}): Promise<{ success: boolean; message: string }> => {
  // Las fichas para la ratificación se leen de nuevo dentro de la transacción.
  return resolverIncidenciaAdmin({
    incidenciaId: params.incidencia.id,
    aprobada: true,
    adminInfo: params.adminInfo,
    personas: params.personas || [],
  });
};

/**
 * Limpia todas las incidencias y alertas de ausencias sobrevenidas de U.G.
 * Utilizado al cargar una nueva plantilla de personal en limpio.
 */
export const limpiarTodasAusenciasUG = async () => {
  assertNotImpersonating('limpiarTodasAusenciasUG');
  loadIncidenciasLocalCache();
  memoryIncidenciasCache = memoryIncidenciasCache.filter(
    (inc) => (inc.tipoServicio || 'GUARDIA') === 'US'
  );
  saveIncidenciasLocalCache();

  try {
    const snap = await getDocs(collection(db, INCIDENCIAS_COLLECTION));
    if (!snap.empty) {
      const now = new Date().toISOString();
      const batch = writeBatch(db);
      snap.forEach((d) => {
        const data = d.data() as IncidenciaAusencia;
        if ((data.tipoServicio || 'GUARDIA') !== 'US') {
          // NC-10: Baja lógica alineada con firestore.rules (allow delete: if false)
          batch.set(
            d.ref,
            { eliminadoLogico: true, estado: 'ANULADA', eliminadoEn: now },
            { merge: true }
          );
        }
      });
      await batch.commit();
    }
  } catch (e) {
    console.warn('Error limpiando incidencias de ausencias en Firestore:', e);
  }
};

