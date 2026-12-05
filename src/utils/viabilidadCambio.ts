// Motor puro reutilizable; la aprobación transaccional en servidor sigue pendiente.
import type { Persona, ServicioDia, SlotServicioTipo, TipoServicio } from '../types/index.js';
import { getApprovedAliasUS } from './aliasHelper.js';

/**
 * Unidad operativa declarada por una persona. Ante datos incompletos se
 * mantiene el criterio histórico (U.G.) para no mezclar plantillas.
 */
export const getUnidadPersona = (
  persona?: Pick<Persona, 'tipoServicio' | 'grupo'> | null
): TipoServicio => {
  if (persona?.tipoServicio === 'US' || persona?.grupo === 'US_SEGURIDAD') return 'US';
  return 'GUARDIA';
};

/**
 * Resuelve la unidad del solicitante usando su ficha y, sólo si ésta no
 * declara unidad, la forma del cuadrante cargado.
 */
export const resolverUnidadPersonaConServicios = (
  persona: Pick<Persona, 'tipoServicio' | 'grupo'> | null | undefined,
  servicios: ReadonlyArray<ServicioDia | any>
): TipoServicio => {
  if (persona?.tipoServicio === 'US' || persona?.grupo === 'US_SEGURIDAD') return 'US';
  if (persona?.tipoServicio === 'GUARDIA' || persona?.grupo === 'U.G.') return 'GUARDIA';
  return servicios.some((s) => s && (s as any).diurno !== undefined) ? 'US' : 'GUARDIA';
};

/**
 * Helper determinista de cálculo de fechas (UTC, inmune a zona horaria y DST)
 */
export const getOffsetDate = (baseDateStr: string, offsetDays: number): string => {
  const [y, m, d] = baseDateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return date.toISOString().split('T')[0];
};

export interface MotivoIncompatibilidad {
  categoria: 'DESCANSO' | 'DISPONIBILIDAD' | 'SOLAPAMIENTO' | 'RECIPROCIDAD' | 'OTRO';
  descripcion: string;
  fechaAfectada?: string;
  servicioAsignado?: string;
  servicioPretendido?: string;
  codigoRegla?: string;
}

export interface EvaluacionCandidatoUS {
  persona: Persona;
  estado: 'COMPATIBLE' | 'INCOMPATIBLE' | 'SIN_RECIPROCIDAD';
  motivos: MotivoIncompatibilidad[];
  serviciosViables?: Array<{
    servicioId: string;
    fecha: string;
    slotTipo: SlotServicioTipo;
    label: string;
    tipoCambio: 'SERVICIO' | 'IMAGINARIA';
  }>;
}

export interface ResultadoTransparenciaCandidatosUS {
  compatibles: EvaluacionCandidatoUS[];
  sinReciprocidad: EvaluacionCandidatoUS[]; // Exclusivo de permutas
  incompatibles: EvaluacionCandidatoUS[];
  todos: EvaluacionCandidatoUS[];
  totalEvaluados: number;
}

/**
 * Evalúa de forma exhaustiva TODOS los motivos de incompatibilidad de un candidato
 * para un cambio o asunción de servicio/imaginaria en U.S..
 * A diferencia de las validaciones de corte rápido, no se detiene en el primer fallo,
 * sino que recopila la totalidad de causas con fechas, turnos y reglas afectadas.
 */
export const evaluarMotivosIncompatibilidadCambioUS = (params: {
  solicitante: Persona;
  destinatario: Persona;
  fechaServicio: string;
  servicios: (ServicioDia | any)[];
  tipoCambio?: 'SERVICIO' | 'IMAGINARIA';
  slotTipo?: SlotServicioTipo | string;
  tipoTurnoUSParam?: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA';
}): MotivoIncompatibilidad[] => {
  const {
    solicitante,
    destinatario,
    fechaServicio,
    servicios,
    tipoCambio = 'SERVICIO',
    slotTipo,
    tipoTurnoUSParam,
  } = params;

  const motivos: MotivoIncompatibilidad[] = [];
  const destLabel = getApprovedAliasUS(destinatario);

  if (!destinatario.activo) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: `El compañero ${destLabel} no se encuentra en estado ACTIVO.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'US-ESTADO-INACTIVO',
    });
    return motivos;
  }

  if (solicitante.id === destinatario.id) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: 'No puedes solicitar un cambio de servicio o imaginaria a ti mismo.',
      fechaAfectada: fechaServicio,
      codigoRegla: 'US-MISMO-USUARIO',
    });
    return motivos;
  }

  const srvDia = servicios.find((s) => s.fecha === fechaServicio);
  if (!srvDia) {
    motivos.push({
      categoria: 'OTRO',
      descripcion: `No se encontró el servicio para la fecha ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'US-FECHA-INEXISTENTE',
    });
    return motivos;
  }

  const strAnt = getOffsetDate(fechaServicio, -1);
  const strSig = getOffsetDate(fechaServicio, 1);

  const getEstadoUS = (fechaStr: string, personaId: string) => {
    const s = servicios.find((item) => item.fecha === fechaStr);
    if (!s) return { diurno: false, nocturno: false, imaginaria: false, ausencia: false, presente: false };

    const dTit = s.diurno?.titulares || [];
    const nTit = s.nocturno?.titulares || [];
    const diurno = dTit.some((t: any) => t?.personaIdReal === personaId);
    const nocturno = nTit.some((t: any) => t?.personaIdReal === personaId);
    const imaginaria = s.imaginaria?.personaIdReal === personaId;
    const ausencia = (s.ausencias || []).some((a: any) => a?.personaId === personaId);
    const presente = (s.presentes || []).some((pr: any) => pr?.personaIdReal === personaId);

    return { diurno, nocturno, imaginaria, ausencia, presente, srv: s };
  };

  let tipoTurnoUS: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA' = tipoTurnoUSParam || 'DIURNO';
  if (tipoCambio === 'IMAGINARIA' || slotTipo === 'imaginaria_us' || slotTipo?.includes('imaginaria')) {
    tipoTurnoUS = 'IMAGINARIA';
  } else if (slotTipo === 'diurno_1' || slotTipo === 'diurno_2' || slotTipo === 'rol1_1' || slotTipo === 'rol1_2') {
    tipoTurnoUS = 'DIURNO';
  } else if (slotTipo === 'nocturno_1' || slotTipo === 'nocturno_2' || slotTipo === 'rol2_1' || slotTipo === 'rol2_2') {
    tipoTurnoUS = 'NOCTURNO';
  } else {
    const estSol = getEstadoUS(fechaServicio, solicitante.id);
    if (estSol.diurno) tipoTurnoUS = 'DIURNO';
    else if (estSol.nocturno) tipoTurnoUS = 'NOCTURNO';
    else if (estSol.imaginaria) tipoTurnoUS = 'IMAGINARIA';
    else tipoTurnoUS = 'DIURNO';
  }

  const nombreTurnoPretendido =
    tipoTurnoUS === 'DIURNO'
      ? 'Turno Diurno (07:00 a 19:00)'
      : tipoTurnoUS === 'NOCTURNO'
      ? 'Turno Nocturno (19:00 a 07:00)'
      : 'Imaginaria U.S. (Disponibilidad 24h)';

  const estHoy = getEstadoUS(fechaServicio, destinatario.id);
  const estAnt = getEstadoUS(strAnt, destinatario.id);
  const estSig = getEstadoUS(strSig, destinatario.id);

  // 1. Ausencias o permisos concedidos en día D
  if (estHoy.ausencia) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: `${destLabel} tiene vacaciones o permiso concedido el día ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      servicioAsignado: 'Vacaciones / Permiso autorizado',
      servicioPretendido: nombreTurnoPretendido,
      codigoRegla: 'US-AUSENCIA',
    });
  }

  // 2. Evaluaciones específicas por turno
  if (tipoTurnoUS === 'DIURNO') {
    if (estHoy.diurno) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destLabel} ya tiene asignado el turno Diurno el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Diurno (07:00 a 19:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-SOLAPAMIENTO',
      });
    }
    if (estHoy.nocturno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} ya realiza turno Nocturno el día ${fechaServicio}. Realizar turno Diurno y Nocturno el mismo día generaría 24 horas consecutivas (prohibido en la U.S.).`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Nocturno (19:00 a 07:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estHoy.imaginaria) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destLabel} está de Imaginaria el día ${fechaServicio}. No puede realizar servicio e imaginaria simultáneamente.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

    // Día Anterior (D-1): Nocturno prohibido (empalme 24h); Imaginaria prohibida (07:00 D-1 a 07:00 D empalma con Diurno 07:00 D)
    if (estAnt.nocturno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} realiza turno Nocturno el día anterior (${strAnt}) finalizando a las 07:00 h. Entrar de Diurno el ${fechaServicio} (07:00 h) supondría trabajar 24 horas continuas, lo cual está prohibido en la U.S.`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Turno Nocturno (19:00 a 07:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estAnt.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} tiene asignada Imaginaria el día anterior (${strAnt}), finalizando a las 07:00 h del ${fechaServicio}. Entrar de Diurno el ${fechaServicio} (07:00 h) empalmaría con la imaginaria (riesgo de 24-36 horas continuas).`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

    // Día Siguiente (D+1): Imaginaria D+1 SÍ está permitida tras Diurno D (Diurno termina 19:00 D e Imaginaria empieza 07:00 D+1 = 12h descanso)

  } else if (tipoTurnoUS === 'NOCTURNO') {
    if (estHoy.nocturno) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destLabel} ya tiene asignado el turno Nocturno el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Nocturno (19:00 a 07:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-SOLAPAMIENTO',
      });
    }
    if (estHoy.diurno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} ya realiza turno Diurno el día ${fechaServicio}. Realizar Diurno y Nocturno seguidos generaría 24 horas continuas (prohibido en la U.S.).`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Diurno (07:00 a 19:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estHoy.imaginaria) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destLabel} está de Imaginaria el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

    // Día Anterior (D-1): Nocturno previo SÍ está permitido (descanso 12h: salida 07:00 / entrada 19:00)
    // Imaginaria D-1 SÍ está permitida antes de Nocturno D (Imaginaria termina 07:00 D y Nocturno empieza 19:00 D = 12h descanso)

    // Día Siguiente (D+1): Diurno prohibido (empalme 24h: salida nocturno 07:00 / entrada diurno 07:00); Imaginaria prohibida (empalme 07:00 D+1)
    if (estSig.diurno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} tiene turno Diurno el día posterior (${strSig}). El turno Nocturno del ${fechaServicio} finaliza a las 07:00 h de ${strSig} y entraría directamente a Diurno (07:00 h), sumando 24 horas continuas de servicio (prohibido en la U.S.).`,
        fechaAfectada: strSig,
        servicioAsignado: 'Turno Diurno (07:00 a 19:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estSig.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} tiene asignada Imaginaria el día posterior (${strSig}), iniciando a las 07:00 h de ${strSig}. El turno Nocturno del ${fechaServicio} finaliza a las 07:00 h de ${strSig} y empalmaría con la imaginaria.`,
        fechaAfectada: strSig,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

  } else {
    // IMAGINARIA EN U.S. (24 horas: 07:00 D a 07:00 D+1)
    if (estHoy.diurno || estHoy.nocturno || estHoy.imaginaria) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destLabel} ya tiene servicio o imaginaria asignada el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: estHoy.diurno ? 'Turno Diurno' : estHoy.nocturno ? 'Turno Nocturno' : 'Imaginaria',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-SOLAPAMIENTO',
      });
    }
    // Día Anterior (D-1): Diurno D-1 (termina 19:00 D-1) SÍ permite Imaginaria D (empieza 07:00 D -> 12h descanso).
    // Nocturno D-1 (termina 07:00 D) e Imaginaria D-1 (termina 07:00 D) SÍ empalman y permanecen PROHIBIDOS.
    if (estAnt.nocturno || estAnt.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} tiene ${estAnt.nocturno ? 'turno Nocturno' : 'Imaginaria'} el día anterior (${strAnt}), finalizando a las 07:00 h del ${fechaServicio}. Empalmaría con la Imaginaria del ${fechaServicio} a las 07:00 h.`,
        fechaAfectada: strAnt,
        servicioAsignado: estAnt.nocturno ? 'Turno Nocturno' : 'Imaginaria',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }
    // Día Siguiente (D+1): Nocturno D+1 (empieza 19:00 D+1) SÍ permite Imaginaria D (termina 07:00 D+1 -> 12h descanso).
    // Diurno D+1 (empieza 07:00 D+1) e Imaginaria D+1 (empieza 07:00 D+1) SÍ empalman y permanecen PROHIBIDOS.
    if (estSig.diurno || estSig.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destLabel} tiene ${estSig.diurno ? 'turno Diurno' : 'Imaginaria'} el día siguiente (${strSig}), iniciando a las 07:00 h de ${strSig}. Empalmaría con el fin de la Imaginaria del ${fechaServicio} a las 07:00 h.`,
        fechaAfectada: strSig,
        servicioAsignado: estSig.diurno ? 'Turno Diurno' : 'Imaginaria',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }
  }

  return motivos;
};

export const validarViabilidadCambio = (
  solicitante: Persona,
  destinatario: Persona,
  fechaServicio: string,
  servicios: (ServicioDia | any)[],
  tipoCambio: 'SERVICIO' | 'IMAGINARIA' = 'SERVICIO',
  slotTipo?: SlotServicioTipo | string,
  tipoTurnoUSParam?: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA'
): { valido: boolean; motivo?: string } => {
  // 1. Validaciones básicas comunes
  if (!destinatario.activo) {
    return {
      valido: false,
      motivo: `El compañero ${destinatario.nombre} no se encuentra en estado ACTIVO.`,
    };
  }

  if (solicitante.id === destinatario.id) {
    return {
      valido: false,
      motivo: 'No puedes solicitar un cambio de servicio o imaginaria a ti mismo.',
    };
  }

  // Aislamiento estricto de plantillas: nunca tramitar cambios entre U.G. y U.S.
  const unidadSolicitanteCambio = resolverUnidadPersonaConServicios(solicitante, servicios);
  const unidadDestinatarioCambio = getUnidadPersona(destinatario);
  if (unidadSolicitanteCambio !== unidadDestinatarioCambio) {
    return {
      valido: false,
      motivo: `No se pueden solicitar cambios entre unidades distintas (${unidadSolicitanteCambio === 'US' ? 'U.S.' : 'U.G.'} ↔ ${unidadDestinatarioCambio === 'US' ? 'U.S.' : 'U.G.'}).`,
    };
  }

  // Detectar si el cuadrante o el personal pertenece a U.S.
  const isUS =
    unidadSolicitanteCambio === 'US' ||
    solicitante.tipoServicio === 'US' ||
    destinatario.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    destinatario.grupo === 'US_SEGURIDAD' ||
    (servicios.length > 0 && servicios[0]?.diurno !== undefined);

  // =========================================================================
  // RAMA A: U.S. (SERVICIOS DE 12 HORAS)
  // =========================================================================
  if (isUS) {
    const motivos = evaluarMotivosIncompatibilidadCambioUS({
      solicitante,
      destinatario,
      fechaServicio,
      servicios,
      tipoCambio,
      slotTipo,
      tipoTurnoUSParam,
    });

    if (motivos.length > 0) {
      return { valido: false, motivo: motivos[0].descripcion };
    }
    return { valido: true };
  }

  // =========================================================================
  // RAMA B: CUADRANTE DE 24 HORAS (U.G. / GUARDIAS 24H)
  // =========================================================================
  const strAnt = getOffsetDate(fechaServicio, -1);
  const strSig = getOffsetDate(fechaServicio, 1);

  // 1. Mismo empleo
  if (solicitante.empleo !== destinatario.empleo) {
    return {
      valido: false,
      motivo: `Incompatibilidad de empleo: Un puesto de ${solicitante.empleo} solo puede ser cubierto por otro ${solicitante.empleo}.`,
    };
  }

  const srvDia = servicios.find((s) => s.fecha === fechaServicio);
  if (!srvDia) {
    return { valido: false, motivo: `No se encontró el servicio para la fecha ${fechaServicio}.` };
  }

  // Comprobar ausencias/permisos el día D
  const ausenciasDia = (srvDia.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasDia.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} tiene vacaciones, permiso o baja registrada en la fecha ${fechaServicio}.`,
    };
  }

  // ¿El compañero ya tiene servicio titular ese día D?
  const todosTitularesDia = [
    ...(srvDia.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
    ...(srvDia.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
  ];
  if (todosTitularesDia.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} ya tiene asignado un servicio titular de 24 horas el día ${fechaServicio}.`,
    };
  }

  // ¿El compañero ya es imaginaria ese día D?
  const imaginariasDia = [
    srvDia.imaginarias?.rol1?.personaIdReal,
    srvDia.imaginarias?.rol2?.personaIdReal,
  ];
  if (imaginariasDia.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} ya está asignado como IMAGINARIA de 24 horas el día ${fechaServicio}.`,
    };
  }

  // Comprobar día anterior (D-1): prohibido servicio titular e imaginaria (riesgo 48h continuas)
  const srvAnt = servicios.find((s) => s.fecha === strAnt);
  if (srvAnt) {
    const titularesAnt = [
      ...(srvAnt.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srvAnt.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
    ];
    const imagAnt = [
      srvAnt.imaginarias?.rol1?.personaIdReal,
      srvAnt.imaginarias?.rol2?.personaIdReal,
    ];

    if (titularesAnt.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene servicio de guardia de 24h el día anterior (${strAnt}). En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }
    if (imagAnt.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene asignada imaginaria de 24h el día anterior (${strAnt}). Está terminantemente prohibido solapar con una imaginaria previa porque si se activase supondría realizar 48 horas continuas.`,
      };
    }
  }

  // Comprobar día siguiente (D+1): prohibido servicio titular e imaginaria (riesgo 48h continuas)
  const srvSig = servicios.find((s) => s.fecha === strSig);
  if (srvSig) {
    const titularesSig = [
      ...(srvSig.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srvSig.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
    ];
    const imagSig = [
      srvSig.imaginarias?.rol1?.personaIdReal,
      srvSig.imaginarias?.rol2?.personaIdReal,
    ];

    if (titularesSig.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene servicio de guardia de 24h el día siguiente (${strSig}). En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }
    if (imagSig.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene asignada imaginaria de 24h el día siguiente (${strSig}). Está terminantemente prohibido solapar con una imaginaria posterior porque si se activase supondría realizar 48 horas continuas.`,
      };
    }
  }

  return { valido: true };
};

export interface ParametrosValidarPermuta {
  solicitante: Persona;
  destinatario: Persona;
  fechaServicioA: string; // Fecha del servicio del solicitante (ej: día 9)
  fechaServicioB: string; // Fecha del servicio del destinatario (ej: día 10)
  servicios: (ServicioDia | any)[];
  slotTipoA?: SlotServicioTipo | string;
  slotTipoB?: SlotServicioTipo | string;
  tipoCambioA?: 'SERVICIO' | 'IMAGINARIA';
  tipoCambioB?: 'SERVICIO' | 'IMAGINARIA';
}

/**
 * Valida la viabilidad de una PERMUTA SIMULTÁNEA entre dos usuarios evaluando
 * exclusivamente el RESULTADO FINAL del intercambio en el cuadrante.
 *
 * No evalúa estados intermedios ficticios.
 * En el cuadrante resultante:
 * - El solicitante asume el servicio del destinatario (fechaServicioB) y queda libre en fechaServicioA.
 * - El destinatario asume el servicio del solicitante (fechaServicioA) y queda libre en fechaServicioB.
 * - Ambos deben cumplir el descanso reglamentario (un día libre antes y después de su nuevo servicio).
 */
export const validarViabilidadPermuta = (
  params: ParametrosValidarPermuta
): { valido: boolean; motivo?: string } => {
  const {
    solicitante,
    destinatario,
    fechaServicioA,
    fechaServicioB,
    servicios,
    slotTipoA,
    slotTipoB,
    tipoCambioA = 'SERVICIO',
    tipoCambioB = 'SERVICIO',
  } = params;

  // 1. Validaciones básicas comunes
  if (!solicitante.activo) {
    return {
      valido: false,
      motivo: `El solicitante ${solicitante.nombre} no se encuentra en estado ACTIVO.`,
    };
  }

  if (!destinatario.activo) {
    return {
      valido: false,
      motivo: `El compañero ${destinatario.nombre} no se encuentra en estado ACTIVO.`,
    };
  }

  if (solicitante.id === destinatario.id) {
    return {
      valido: false,
      motivo: 'No puedes realizar una permuta contigo mismo.',
    };
  }

  // Aislamiento estricto de plantillas: nunca permutar entre U.G. y U.S.
  const unidadSolicitantePermuta = resolverUnidadPersonaConServicios(solicitante, servicios);
  const unidadDestinatarioPermuta = getUnidadPersona(destinatario);
  if (unidadSolicitantePermuta !== unidadDestinatarioPermuta) {
    return {
      valido: false,
      motivo: `No se pueden realizar permutas entre unidades distintas (${unidadSolicitantePermuta === 'US' ? 'U.S.' : 'U.G.'} ↔ ${unidadDestinatarioPermuta === 'US' ? 'U.S.' : 'U.G.'}).`,
    };
  }

  // Detectar si el cuadrante o el personal pertenece a U.S.
  const isUS =
    unidadSolicitantePermuta === 'US' ||
    solicitante.tipoServicio === 'US' ||
    destinatario.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    destinatario.grupo === 'US_SEGURIDAD' ||
    (servicios.length > 0 && servicios[0]?.diurno !== undefined);

  const esPermutaMismoDiaServicioImaginaria =
    fechaServicioA === fechaServicioB &&
    ((tipoCambioA === 'SERVICIO' && tipoCambioB === 'IMAGINARIA') ||
      (tipoCambioA === 'IMAGINARIA' && tipoCambioB === 'SERVICIO'));

  const getCategoriaTurnoUS = (slot?: SlotServicioTipo | string, tipo?: 'SERVICIO' | 'IMAGINARIA') => {
    if (slot?.includes('diurno')) return 'DIURNO';
    if (slot?.includes('nocturno')) return 'NOCTURNO';
    if (slot?.includes('imaginaria') || tipo === 'IMAGINARIA') return 'IMAGINARIA';
    return 'DESCONOCIDO';
  };

  if (!isUS && fechaServicioA === fechaServicioB && !esPermutaMismoDiaServicioImaginaria) {
    return {
      valido: false,
      motivo: 'Las fechas de los servicios a intercambiar deben ser distintas (salvo permuta Guardia ↔ Imaginaria el mismo día).',
    };
  }

  if (isUS && fechaServicioA === fechaServicioB) {
    const catA = getCategoriaTurnoUS(slotTipoA, tipoCambioA);
    const catB = getCategoriaTurnoUS(slotTipoB, tipoCambioB);
    if (catA === 'DESCONOCIDO' || catB === 'DESCONOCIDO' || catA === catB) {
      return {
        valido: false,
        motivo: 'En U.S. no se puede permutar el mismo tipo de turno en la misma fecha.',
      };
    }
  }

  const srvA = servicios.find((s) => s.fecha === fechaServicioA);
  const srvB = servicios.find((s) => s.fecha === fechaServicioB);

  if (!srvA) {
    return { valido: false, motivo: `No se encontró el servicio para la fecha ${fechaServicioA}.` };
  }
  if (!srvB) {
    return { valido: false, motivo: `No se encontró el servicio para la fecha ${fechaServicioB}.` };
  }

  // 2. Comprobación de ausencias, permisos o bajas
  const ausenciasA = (srvA.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasA.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} tiene vacaciones, permiso o baja registrada en la fecha ${fechaServicioA}.`,
    };
  }

  const ausenciasB = (srvB.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasB.includes(solicitante.id)) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} tiene vacaciones, permiso o baja registrada en la fecha ${fechaServicioB}.`,
    };
  }

  // =========================================================================
  // RAMA B: CUADRANTE DE 24 HORAS (U.G.)
  // =========================================================================
  if (!isUS) {
    // 1. Compatibilidad de empleo en U.G.
    if (solicitante.empleo !== destinatario.empleo) {
      return {
        valido: false,
        motivo: `Incompatibilidad de empleo: Un puesto de ${solicitante.empleo} solo puede ser permutado con otro ${solicitante.empleo}.`,
      };
    }

    // Función que evalúa la asignación de una persona en cualquier fecha en el ESTADO RESULTANTE tras la permuta
    const asignacionEnFechaResultante = (personaId: string, fechaStr: string) => {
      if (fechaServicioA === fechaServicioB && esPermutaMismoDiaServicioImaginaria) {
        if (fechaStr === fechaServicioA) {
          if (personaId === solicitante.id) {
            return {
              titular: tipoCambioB === 'SERVICIO',
              imaginaria: tipoCambioB === 'IMAGINARIA',
            };
          }
          if (personaId === destinatario.id) {
            return {
              titular: tipoCambioA === 'SERVICIO',
              imaginaria: tipoCambioA === 'IMAGINARIA',
            };
          }
        }
      } else if (fechaStr === fechaServicioA) {
        if (personaId === solicitante.id) {
          // El solicitante ha permutado este servicio: queda LIBRE en fechaServicioA
          return { titular: false, imaginaria: false };
        }
        if (personaId === destinatario.id) {
          // El destinatario asume el servicio en fechaServicioA
          const esImag = tipoCambioA === 'IMAGINARIA';
          return { titular: !esImag, imaginaria: esImag };
        }
      } else if (fechaStr === fechaServicioB) {
        if (personaId === destinatario.id) {
          // El destinatario ha permutado este servicio: queda LIBRE en fechaServicioB
          return { titular: false, imaginaria: false };
        }
        if (personaId === solicitante.id) {
          // El solicitante asume el servicio en fechaServicioB
          const esImag = tipoCambioB === 'IMAGINARIA';
          return { titular: !esImag, imaginaria: esImag };
        }
      }

      // Para cualquier otra fecha, consultar la asignación actual en el cuadrante
      const s = servicios.find((item) => item.fecha === fechaStr);
      if (!s) return { titular: false, imaginaria: false };

      const titulares = [
        ...(s.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
        ...(s.titulares?.rol2 || []).map((so: any) => so.personaIdReal),
      ];
      const imaginarias = [
        s.imaginarias?.rol1?.personaIdReal,
        s.imaginarias?.rol2?.personaIdReal,
      ];

      return {
        titular: titulares.includes(personaId),
        imaginaria: imaginarias.includes(personaId),
      };
    };

    // 2. Comprobar que no haya duplicidades en el mismo día (que el usuario no ocupe otro puesto adicional ese día)
    if (!esPermutaMismoDiaServicioImaginaria) {
      // En srvA: verificar si destinatario ya tenía OTRO puesto distinto al que se intercambia
      const titularesA = [
        ...(srvA.titulares?.rol1 || []),
        ...(srvA.titulares?.rol2 || []),
      ];
      const otrosTitularesA = titularesA.filter((t: any) => t.personaIdReal !== solicitante.id);
      if (otrosTitularesA.some((t: any) => t.personaIdReal === destinatario.id)) {
        return {
          valido: false,
          motivo: `${destinatario.nombre} ya tiene asignado otro puesto titular el día ${fechaServicioA}.`,
        };
      }
      const imagA = [
        srvA.imaginarias?.rol1?.personaIdReal,
        srvA.imaginarias?.rol2?.personaIdReal,
      ].filter(Boolean);
      if (tipoCambioA !== 'IMAGINARIA' && imagA.includes(destinatario.id)) {
        return {
          valido: false,
          motivo: `${destinatario.nombre} ya está asignado como imaginaria el día ${fechaServicioA}.`,
        };
      } else if (tipoCambioA === 'IMAGINARIA') {
        const otrasImagA = imagA.filter((id) => id !== solicitante.id);
        if (otrasImagA.includes(destinatario.id)) {
          return {
            valido: false,
            motivo: `${destinatario.nombre} ya tiene asignada otra imaginaria el día ${fechaServicioA}.`,
          };
        }
      }

      // En srvB: verificar si solicitante ya tenía OTRO puesto distinto al que se intercambia
      const titularesB = [
        ...(srvB.titulares?.rol1 || []),
        ...(srvB.titulares?.rol2 || []),
      ];
      const otrosTitularesB = titularesB.filter((t: any) => t.personaIdReal !== destinatario.id);
      if (otrosTitularesB.some((t: any) => t.personaIdReal === solicitante.id)) {
        return {
          valido: false,
          motivo: `${solicitante.nombre} ya tiene asignado otro puesto titular el día ${fechaServicioB}.`,
        };
      }
      const imagB = [
        srvB.imaginarias?.rol1?.personaIdReal,
        srvB.imaginarias?.rol2?.personaIdReal,
      ].filter(Boolean);
      if (tipoCambioB !== 'IMAGINARIA' && imagB.includes(solicitante.id)) {
        return {
          valido: false,
          motivo: `${solicitante.nombre} ya está asignado como imaginaria el día ${fechaServicioB}.`,
        };
      } else if (tipoCambioB === 'IMAGINARIA') {
        const otrasImagB = imagB.filter((id) => id !== destinatario.id);
        if (otrasImagB.includes(solicitante.id)) {
          return {
            valido: false,
            motivo: `${solicitante.nombre} ya tiene asignada otra imaginaria el día ${fechaServicioB}.`,
          };
        }
      }
    }

    // 3. Reglas de descanso para el SOLICITANTE en torno a su nuevo servicio (fechaServicioB)
    const antB = getOffsetDate(fechaServicioB, -1);
    const asigAntB = asignacionEnFechaResultante(solicitante.id, antB);
    if (asigAntB.titular || asigAntB.imaginaria) {
      return {
        valido: false,
        motivo: `${solicitante.nombre} no tendría el descanso obligatorio el día anterior (${antB}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    const sigB = getOffsetDate(fechaServicioB, 1);
    const asigSigB = asignacionEnFechaResultante(solicitante.id, sigB);
    if (asigSigB.titular || asigSigB.imaginaria) {
      return {
        valido: false,
        motivo: `${solicitante.nombre} no tendría el descanso obligatorio el día posterior (${sigB}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    // 4. Reglas de descanso para el DESTINATARIO en torno a su nuevo servicio (fechaServicioA)
    const antA = getOffsetDate(fechaServicioA, -1);
    const asigAntA = asignacionEnFechaResultante(destinatario.id, antA);
    if (asigAntA.titular || asigAntA.imaginaria) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} no tendría el descanso obligatorio el día anterior (${antA}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    const sigA = getOffsetDate(fechaServicioA, 1);
    const asigSigA = asignacionEnFechaResultante(destinatario.id, sigA);
    if (asigSigA.titular || asigSigA.imaginaria) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} no tendría el descanso obligatorio el día posterior (${sigA}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    return { valido: true };
  }

  // =========================================================================
  // RAMA A: U.S. (U.S. - 12 HORAS)
  // =========================================================================
  const parseSlotUS = (slot?: SlotServicioTipo | string, tipoCambio?: 'SERVICIO' | 'IMAGINARIA') => {
    const isNocturno = slot?.includes('nocturno') ?? false;
    const isImaginaria = (slot?.includes('imaginaria') ?? false) || tipoCambio === 'IMAGINARIA';
    const isDiurno = (slot?.includes('diurno') ?? false) || (!isNocturno && !isImaginaria && tipoCambio === 'SERVICIO');
    return { diurno: isDiurno, nocturno: isNocturno, imaginaria: isImaginaria };
  };

  const getEstadoUSResultante = (fechaStr: string, personaId: string) => {
    const esMismoDia = fechaServicioA === fechaServicioB;

    if (esMismoDia && fechaStr === fechaServicioA) {
      if (personaId === solicitante.id) {
        return parseSlotUS(slotTipoB, tipoCambioB);
      }
      if (personaId === destinatario.id) {
        return parseSlotUS(slotTipoA, tipoCambioA);
      }
    } else if (fechaStr === fechaServicioA) {
      if (personaId === solicitante.id) {
        return { diurno: false, nocturno: false, imaginaria: false };
      }
      if (personaId === destinatario.id) {
        return parseSlotUS(slotTipoA, tipoCambioA);
      }
    } else if (fechaStr === fechaServicioB) {
      if (personaId === destinatario.id) {
        return { diurno: false, nocturno: false, imaginaria: false };
      }
      if (personaId === solicitante.id) {
        return parseSlotUS(slotTipoB, tipoCambioB);
      }
    }

    const s = servicios.find((item) => item.fecha === fechaStr);
    if (!s) return { diurno: false, nocturno: false, imaginaria: false };
    const dTit = s.diurno?.titulares || [];
    const nTit = s.nocturno?.titulares || [];
    return {
      diurno: dTit.some((t: any) => t?.personaIdReal === personaId),
      nocturno: nTit.some((t: any) => t?.personaIdReal === personaId),
      imaginaria: s.imaginaria?.personaIdReal === personaId,
    };
  };

  if (fechaServicioA !== fechaServicioB) {
    const srvBCuadrante = servicios.find((item) => item.fecha === fechaServicioB);
    const solTeniaEnB = srvBCuadrante ? (
      (srvBCuadrante.diurno?.titulares || []).some((t: any) => t?.personaIdReal === solicitante.id) ||
      (srvBCuadrante.nocturno?.titulares || []).some((t: any) => t?.personaIdReal === solicitante.id) ||
      srvBCuadrante.imaginaria?.personaIdReal === solicitante.id
    ) : false;
    if (solTeniaEnB) {
      return {
        valido: false,
        motivo: `${solicitante.nombre} ya tiene un turno asignado el día ${fechaServicioB}.`,
      };
    }

    const srvACuadrante = servicios.find((item) => item.fecha === fechaServicioA);
    const destTeniaEnA = srvACuadrante ? (
      (srvACuadrante.diurno?.titulares || []).some((t: any) => t?.personaIdReal === destinatario.id) ||
      (srvACuadrante.nocturno?.titulares || []).some((t: any) => t?.personaIdReal === destinatario.id) ||
      srvACuadrante.imaginaria?.personaIdReal === destinatario.id
    ) : false;
    if (destTeniaEnA) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} ya tiene un turno asignado el día ${fechaServicioA}.`,
      };
    }
  }

  const estSolEnB = getEstadoUSResultante(fechaServicioB, solicitante.id);
  const antB = getOffsetDate(fechaServicioB, -1);
  const sigB = getOffsetDate(fechaServicioB, 1);
  const estSolAntB = getEstadoUSResultante(antB, solicitante.id);
  const estSolSigB = getEstadoUSResultante(sigB, solicitante.id);

  if (estSolEnB.diurno && estSolAntB.nocturno) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría un turno nocturno a las 07:00 del ${fechaServicioB} e ingresaría de diurno (24h seguidas no permitidas en U.S.).`,
    };
  }
  if (estSolEnB.nocturno && estSolSigB.diurno) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría el turno nocturno de ${fechaServicioB} e ingresaría de diurno el ${sigB} (24h seguidas no permitidas en U.S.).`,
    };
  }
  // En U.S. con Imaginaria (07:00 D a 07:00 D+1):
  // - Permitido: Diurno (D-1) -> Imaginaria (D) [12h descanso] e Imaginaria (D) -> Nocturno (D+1) [12h descanso]
  // - Prohibido (empalme 07:00): Nocturno (D-1) -> Imaginaria (D), Imaginaria (D) -> Diurno (D+1) e Imaginarias consecutivas
  if (estSolEnB.imaginaria && (estSolAntB.nocturno || estSolAntB.imaginaria)) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría ${estSolAntB.nocturno ? 'turno nocturno' : 'imaginaria'} a las 07:00 del ${fechaServicioB} y empalmaría con la imaginaria del ${fechaServicioB}.`,
    };
  }
  if (estSolEnB.imaginaria && (estSolSigB.diurno || estSolSigB.imaginaria)) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría la imaginaria del ${fechaServicioB} a las 07:00 del ${sigB} y empalmaría con ${estSolSigB.diurno ? 'el turno diurno' : 'otra imaginaria'} del ${sigB}.`,
    };
  }
  if (estSolEnB.diurno && estSolAntB.imaginaria) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} tiene imaginaria el día anterior (${antB}) finalizando a las 07:00 del ${fechaServicioB}, por lo que empalmaría con el turno diurno del ${fechaServicioB}.`,
    };
  }
  if (estSolEnB.nocturno && estSolSigB.imaginaria) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría el turno nocturno del ${fechaServicioB} a las 07:00 del ${sigB} y empalmaría con la imaginaria del ${sigB}.`,
    };
  }

  const estDestEnA = getEstadoUSResultante(fechaServicioA, destinatario.id);
  const antA = getOffsetDate(fechaServicioA, -1);
  const sigA = getOffsetDate(fechaServicioA, 1);
  const estDestAntA = getEstadoUSResultante(antA, destinatario.id);
  const estDestSigA = getEstadoUSResultante(sigA, destinatario.id);

  if (estDestEnA.diurno && estDestAntA.nocturno) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría un turno nocturno a las 07:00 del ${fechaServicioA} e ingresaría de diurno (24h seguidas no permitidas en U.S.).`,
    };
  }
  if (estDestEnA.nocturno && estDestSigA.diurno) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría el turno nocturno de ${fechaServicioA} e ingresaría de diurno el ${sigA} (24h seguidas no permitidas en U.S.).`,
    };
  }
  if (estDestEnA.imaginaria && (estDestAntA.nocturno || estDestAntA.imaginaria)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría ${estDestAntA.nocturno ? 'turno nocturno' : 'imaginaria'} a las 07:00 del ${fechaServicioA} y empalmaría con la imaginaria del ${fechaServicioA}.`,
    };
  }
  if (estDestEnA.imaginaria && (estDestSigA.diurno || estDestSigA.imaginaria)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría la imaginaria del ${fechaServicioA} a las 07:00 del ${sigA} y empalmaría con ${estDestSigA.diurno ? 'el turno diurno' : 'otra imaginaria'} del ${sigA}.`,
    };
  }
  if (estDestEnA.diurno && estDestAntA.imaginaria) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} tiene imaginaria el día anterior (${antA}) finalizando a las 07:00 del ${fechaServicioA}, por lo que empalmaría con el turno diurno del ${fechaServicioA}.`,
    };
  }
  if (estDestEnA.nocturno && estDestSigA.imaginaria) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría el turno nocturno del ${fechaServicioA} a las 07:00 del ${sigA} y empalmaría con la imaginaria del ${sigA}.`,
    };
  }

  return { valido: true };
};
