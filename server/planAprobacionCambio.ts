import type { Persona, SlotServicioTipo, SolicitudCambio, TipoServicio } from '../src/types/index.js';
import { validarPuestosCambio } from '../src/utils/validarPuestosCambio.js';
import { getOffsetDate, validarViabilidadCambio, validarViabilidadPermuta } from '../src/utils/viabilidadCambio.js';
import { personaAsignadaEnSlot } from '../src/utils/serviciosContraoferta.js';

export class AprobacionCambioError extends Error {
  readonly code = 'APROBACION_CAMBIO_RECHAZADA';
}
const fail = (message: string): never => { throw new AprobacionCambioError(message); };
const slotsUG = ['rol1_1', 'rol1_2', 'rol2_1', 'rol2_2', 'rol1_imag', 'rol2_imag', 'imaginaria_rol1', 'imaginaria_rol2'];
const slotsUS = ['diurno_1', 'diurno_2', 'nocturno_1', 'nocturno_2', 'imaginaria_us'];
export function fechaValida(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const time = Date.parse(`${s}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === s;
}
export function fechasNecesarias(sol: SolicitudCambio): string[] {
  if (!fechaValida(sol.fechaServicio)) fail('La fecha principal no es válida.');
  if (sol.servicioDevolucionFecha && !fechaValida(sol.servicioDevolucionFecha)) fail('La fecha de devolución no es válida.');
  const fechas = [sol.fechaServicio, ...(sol.servicioDevolucionFecha ? [sol.servicioDevolucionFecha] : [])];
  return [...new Set(fechas.flatMap(d => [getOffsetDate(d, -1), d, getOffsetDate(d, 1)]))];
}
function unit(p: Persona): TipoServicio | null {
  if (p.tipoServicio === 'US' && p.grupo !== 'U.G.') return 'US';
  if (p.tipoServicio === 'GUARDIA' && p.grupo !== 'US_SEGURIDAD') return 'GUARDIA';
  if (!p.tipoServicio && p.grupo === 'US_SEGURIDAD') return 'US';
  if (!p.tipoServicio && p.grupo === 'U.G.') return 'GUARDIA';
  return null;
}
function isImag(slot: string): boolean { return slot.includes('imag'); }
function slotObject(s: any, slot: SlotServicioTipo): any {
  switch (slot) {
    case 'rol1_1': return s.titulares?.rol1?.[0]; case 'rol1_2': return s.titulares?.rol1?.[1];
    case 'rol2_1': return s.titulares?.rol2?.[0]; case 'rol2_2': return s.titulares?.rol2?.[1];
    case 'rol1_imag': case 'imaginaria_rol1': return s.imaginarias?.rol1;
    case 'rol2_imag': case 'imaginaria_rol2': return s.imaginarias?.rol2;
    case 'diurno_1': return s.diurno?.titulares?.[0]; case 'diurno_2': return s.diurno?.titulares?.[1];
    case 'nocturno_1': return s.nocturno?.titulares?.[0]; case 'nocturno_2': return s.nocturno?.titulares?.[1];
    case 'imaginaria_us': return s.imaginaria;
  }
}
function cambiarSlot(servicio: any, slot: SlotServicioTipo, esperado: string, nuevo: string, actor: string, now: string, codigo: string): void {
  const asignacion = slotObject(servicio, slot);
  if (!asignacion || asignacion.personaIdReal !== esperado) fail('El puesto acordado ya no pertenece a la persona correspondiente.');
  asignacion.personaIdReal = nuevo;
  asignacion.tipoOrigen = 'MODIFICADO_MANUAL';
  asignacion.modificadoPorUid = actor;
  asignacion.fechaModificacion = now;
  asignacion.motivoCambio = `Cambio autorizado (${codigo})`;
  servicio.tieneModificacionesManuales = true;
  servicio.ultimaActualizacion = now;
}
function allIds(servicio: any, unidad: TipoServicio): string[] {
  const slots = unidad === 'US' ? slotsUS : ['rol1_1','rol1_2','rol2_1','rol2_2','imaginaria_rol1','imaginaria_rol2'];
  return slots.map(s => personaAsignadaEnSlot(servicio, s as SlotServicioTipo)).filter((x): x is string => Boolean(x));
}
export interface DatosPlanAprobacion {
  solicitud: SolicitudCambio;
  personas: Persona[];
  servicios: any[];
  ausenciasUS: any[];
  incidenciasUG: any[];
  ahora: string;
  actorUid: string;
  codigo: string;
}
export function planificarAprobacionCambio(p: DatosPlanAprobacion): { unidad: TipoServicio; serviciosActualizados: any[]; solicitante: Persona; destinatario: Persona } {
  const s = p.solicitud;
  if (s.estado !== 'PENDIENTE_ADMIN') fail('La solicitud ya no está pendiente de autorización.');
  if (!s.firmaSolicitante?.trim() || !s.firmaDestinatario?.trim() || !s.fechaFirmaSolicitante || !s.fechaFirmaDestinatario) fail('Faltan las aceptaciones de ambas personas.');
  if (![s.fechaFirmaSolicitante, s.fechaFirmaDestinatario].every(value => value && Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.parse(p.ahora))) fail('Las fechas de aceptación no son válidas.');
  // Una contraoferta requiere una aceptación del solicitante posterior a la
  // propuesta del destinatario, no la firma de su propuesta inicial.
  if (s.esContraoferta === true && Date.parse(s.fechaFirmaSolicitante!) < Date.parse(s.fechaFirmaDestinatario!)) fail('La contraoferta no acredita la aceptación posterior del solicitante.');
  if (!s.fechaExpiracion || !Number.isFinite(Date.parse(s.fechaExpiracion)) || Date.parse(s.fechaExpiracion) <= Date.parse(p.ahora)) fail('La solicitud ha caducado o no tiene un plazo válido.');
  if (!s.cuadranteId || !s.servicioId || !s.solicitantePersonaId || !s.destinatarioPersonaId || s.solicitantePersonaId === s.destinatarioPersonaId) fail('La solicitud no identifica inequívocamente los participantes y el servicio.');
  const a = p.personas.find(x => x.id === s.solicitantePersonaId);
  const b = p.personas.find(x => x.id === s.destinatarioPersonaId);
  if (!a || !b || a.activo !== true || b.activo !== true) fail('Falta alguna ficha activa de las personas participantes.');
  const unidad = unit(a!);
  if (!unidad || unidad !== unit(b!) || (s.tipoServicio && s.tipoServicio !== unidad)) fail('Las personas y la solicitud no pertenecen a la misma unidad.');
  if (!(unidad === 'US' ? slotsUS : slotsUG).includes(s.slotTipo)) fail('El puesto principal no corresponde a la unidad.');
  if (s.modalidad != null && s.modalidad !== 'CAMBIO_INDIVIDUAL' && s.modalidad !== 'PERMUTA') fail('La modalidad de la solicitud no es válida.');
  if (s.tipoCambio != null && s.tipoCambio !== 'SERVICIO' && s.tipoCambio !== 'IMAGINARIA') fail('El tipo de cambio no es válido.');
  if (s.servicioDevolucionTipo != null && s.servicioDevolucionTipo !== 'SERVICIO' && s.servicioDevolucionTipo !== 'IMAGINARIA') fail('El tipo de devolución no es válido.');
  if (s.tipoCambio && (s.tipoCambio === 'IMAGINARIA') !== isImag(s.slotTipo)) fail('El tipo y el puesto principal no coinciden.');
  if (s.modalidad === 'PERMUTA' && !s.servicioDevolucionFecha) fail('La permuta no identifica la devolución.');
  // El alta histórica puede incluir un tipo de devolución por defecto incluso
  // en cambios individuales. Pero un identificador o puesto sin fecha no
  // permite saber si se acordó una devolución: no tratarla como unilateral.
  if (!s.servicioDevolucionFecha && (s.servicioDevolucionId || s.servicioDevolucionCuadranteId || s.servicioDevolucionSlot)) fail('La devolución está incompleta; es necesaria una revisión.');
  if (s.servicioDevolucionFecha) {
    if (!s.servicioDevolucionId || !s.servicioDevolucionSlot || !(unidad === 'US' ? slotsUS : slotsUG).includes(s.servicioDevolucionSlot)) fail('La devolución no identifica un servicio y puesto válidos.');
    if (s.servicioDevolucionTipo && (s.servicioDevolucionTipo === 'IMAGINARIA') !== isImag(s.servicioDevolucionSlot)) fail('El tipo y el puesto de devolución no coinciden.');
  }
  const dias = fechasNecesarias(s);
  if (s.fechaServicio < p.ahora.slice(0,10) || (s.servicioDevolucionFecha && s.servicioDevolucionFecha < p.ahora.slice(0,10))) fail('Alguno de los servicios ya ha pasado.');
  for (const fecha of dias) {
    const matches = p.servicios.filter(x => x.fecha === fecha);
    if (matches.length !== 1) fail(`No se puede acreditar un único servicio confirmado para ${fecha}.`);
    if (unidad === 'US' ? !matches[0].diurno || !matches[0].nocturno : !matches[0].titulares || !matches[0].imaginarias) fail(`Servicio incompleto para ${fecha}.`);
  }
  const puestos = validarPuestosCambio(s, p.servicios);
  if (!puestos.valido) fail(puestos.motivo || 'No se pueden verificar los puestos.');
  // Una guardia U.G. dura hasta el día siguiente. En U.S. el turno
  // nocturno y la imaginaria también atraviesan medianoche; comprobar solo
  // la fecha inicial permitiría asignar a una persona ausente al día siguiente.
  const fechasOcupadas = (fecha: string, slot: SlotServicioTipo): string[] =>
    unidad === 'GUARDIA' || slot.startsWith('nocturno_') || slot === 'imaginaria_us'
      ? [fecha, getOffsetDate(fecha, 1)] : [fecha];
  const afectados = [
    { persona: b!.id, fechas: fechasOcupadas(s.fechaServicio, s.slotTipo) },
    ...(s.servicioDevolucionFecha ? [{ persona: a!.id, fechas: fechasOcupadas(s.servicioDevolucionFecha, s.servicioDevolucionSlot!) }] : []),
  ];
  if (unidad === 'US') {
    for (const ausencia of p.ausenciasUS.filter(x => x && afectados.some(y => y.persona === x.personaId))) {
      if (ausencia.eliminadoLogico === true || ausencia.estado === 'RECHAZADA' || ausencia.estado === 'CANCELADA') continue;
      if (!fechaValida(ausencia.fechaInicio) || !fechaValida(ausencia.fechaFin) || ausencia.fechaInicio > ausencia.fechaFin) fail('Hay una ausencia U.S. con fechas incompletas; es necesaria una revisión.');
      if (afectados.some(x => x.persona === ausencia.personaId && x.fechas.some(fecha => fecha >= ausencia.fechaInicio && fecha <= ausencia.fechaFin))) fail('Hay una ausencia o permiso que coincide con el servicio.');
    }
  } else {
    for (const incidencia of p.incidenciasUG.filter(x => x && afectados.some(y => y.persona === x.titularPersonaId))) {
      if (incidencia.eliminadoLogico === true || incidencia.estado === 'RESUELTA_RECHAZADA' || incidencia.estado === 'CANCELADA') continue;
      if (!fechaValida(incidencia.fechaServicio)) fail('Hay una incidencia U.G. con fecha incompleta; es necesaria una revisión.');
      if (afectados.some(x => x.persona === incidencia.titularPersonaId && x.fechas.some(fecha => fecha === incidencia.fechaServicio || (Array.isArray(incidencia.serviciosAfectadosFechas) && incidencia.serviciosAfectadosFechas.includes(fecha))))) fail('Hay una incidencia de ausencia que coincide con el servicio.');
    }
  }
  const tipoA = isImag(s.slotTipo) ? 'IMAGINARIA' : 'SERVICIO';
  const tipoB = s.servicioDevolucionSlot && isImag(s.servicioDevolucionSlot) ? 'IMAGINARIA' : 'SERVICIO';
  const viable = s.servicioDevolucionFecha
    ? validarViabilidadPermuta({ solicitante: a!, destinatario: b!, fechaServicioA: s.fechaServicio, fechaServicioB: s.servicioDevolucionFecha, servicios: p.servicios, slotTipoA: s.slotTipo, slotTipoB: s.servicioDevolucionSlot, tipoCambioA: tipoA, tipoCambioB: tipoB })
    : validarViabilidadCambio(a!, b!, s.fechaServicio, p.servicios, tipoA, s.slotTipo);
  if (!viable.valido) fail(viable.motivo || 'El cambio no respeta las restricciones operativas.');
  const principal = structuredClone(p.servicios.find(x => x.fecha === s.fechaServicio));
  const dev = s.servicioDevolucionFecha === s.fechaServicio ? principal : s.servicioDevolucionFecha ? structuredClone(p.servicios.find(x => x.fecha === s.servicioDevolucionFecha)) : null;
  // En un mismo día verificar ambos puestos antes de modificar cualquiera.
  if (dev && personaAsignadaEnSlot(dev, s.servicioDevolucionSlot!) !== b!.id) fail('El puesto de devolución ha cambiado.');
  cambiarSlot(principal, s.slotTipo, a!.id, b!.id, p.actorUid, p.ahora, p.codigo);
  if (dev) cambiarSlot(dev, s.servicioDevolucionSlot!, b!.id, a!.id, p.actorUid, p.ahora, p.codigo);
  const result = dev && dev !== principal ? [principal, dev] : [principal];
  for (const dia of result) {
    const ids = allIds(dia, unidad);
    if (new Set(ids).size !== ids.length) fail(`El cambio genera puestos duplicados en ${dia.fecha}.`);
  }
  return { unidad, serviciosActualizados: result, solicitante: a!, destinatario: b! };
}
