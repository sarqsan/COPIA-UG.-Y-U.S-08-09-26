import { fechaValida } from './planAprobacionCambio.js';
import { getOffsetDate } from '../src/utils/viabilidadCambio.js';

export interface ServicioCoberturaPendiente {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  puesto: string;
  fechaAusencia: string;
}

/**
 * Identifica asignaciones que necesitan revisión si se registra una ausencia.
 * No impide comunicarla, no la aprueba y no asigna cobertura automáticamente.
 * El llamador debe pasar únicamente servicios actuales confirmados de la unidad,
 * leídos junto con la ausencia en la misma transacción; una lista parcial no
 * permite afirmar que no hay servicios afectados.
 */
export function planCoberturaAusencia(params: {
  unidad: 'GUARDIA' | 'US'; personaId: string; fechaInicio: string; fechaFin: string;
  servicios: readonly any[];
}): ServicioCoberturaPendiente[] {
  const { unidad, personaId, fechaInicio, fechaFin, servicios } = params;
  if ((unidad !== 'GUARDIA' && unidad !== 'US') || typeof personaId !== 'string' || !personaId.trim() ||
      !fechaValida(fechaInicio) || !fechaValida(fechaFin) || fechaInicio > fechaFin || !Array.isArray(servicios)) {
    throw new Error('No se puede comprobar el impacto de la ausencia con datos incompletos.');
  }
  const result: ServicioCoberturaPendiente[] = [];
  const ids = new Set<string>();
  for (const service of servicios) {
    if (!service || typeof service.id !== 'string' || !service.id || typeof service.cuadranteId !== 'string' ||
        !service.cuadranteId || !fechaValida(service.fecha)) {
      throw new Error('Hay servicios sin identidad o fecha verificable.');
    }
    const key = JSON.stringify([service.cuadranteId, service.id]);
    if (ids.has(key)) throw new Error('Hay servicios duplicados al comprobar la ausencia.');
    ids.add(key);
    const fecha = service.fecha as string;
    const sameDay = fecha >= fechaInicio && fecha <= fechaFin;
    const next = getOffsetDate(fecha, 1);
    const nextDay = next >= fechaInicio && next <= fechaFin;
    if (!sameDay && !nextDay) continue;
    const slots: Array<{ puesto: string; value: any; overnight: boolean }> = [];
    if (unidad === 'US') {
      if (!Array.isArray(service.diurno?.titulares) || !Array.isArray(service.nocturno?.titulares) || !Array.isArray(service.presentes)) {
        throw new Error('Hay servicios U.S. incompletos al comprobar la ausencia.');
      }
      service.diurno.titulares.forEach((value: any, index: number) => slots.push({ puesto: `diurno_${index + 1}`, value, overnight: false }));
      service.nocturno.titulares.forEach((value: any, index: number) => slots.push({ puesto: `nocturno_${index + 1}`, value, overnight: true }));
      if (service.imaginaria) slots.push({ puesto: 'imaginaria_us', value: service.imaginaria, overnight: true });
      if (Array.isArray(service.presentes)) service.presentes.forEach((value: any, index: number) => slots.push({ puesto: `presente_${index + 1}`, value, overnight: false }));
    } else {
      if (!Array.isArray(service.titulares?.rol1) || !Array.isArray(service.titulares?.rol2) || !service.imaginarias) {
        throw new Error('Hay servicios U.G. incompletos al comprobar la ausencia.');
      }
      for (const rol of ['rol1', 'rol2'] as const) {
        service.titulares[rol].forEach((value: any, index: number) => slots.push({ puesto: `${rol}_${index + 1}`, value, overnight: true }));
        if (service.imaginarias[rol]) slots.push({ puesto: `imaginaria_${rol}`, value: service.imaginarias[rol], overnight: true });
      }
    }
    for (const slot of slots) {
      if (!slot.value || typeof slot.value.personaIdReal !== 'string') throw new Error('Hay puestos sin titular real verificable.');
      if (slot.value.personaIdReal !== personaId) continue;
      const fechaAusencia = sameDay ? fecha : slot.overnight && nextDay ? next : null;
      if (fechaAusencia) result.push({ cuadranteId: service.cuadranteId, servicioId: service.id,
        fechaServicio: fecha, puesto: slot.puesto, fechaAusencia });
    }
  }
  return result.sort((a, b) => a.fechaServicio.localeCompare(b.fechaServicio) || a.cuadranteId.localeCompare(b.cuadranteId) ||
    a.servicioId.localeCompare(b.servicioId) || a.puesto.localeCompare(b.puesto));
}
