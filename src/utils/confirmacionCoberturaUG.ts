import type { IncidenciaAusencia, Persona } from '../types';
import { getApellidoUG, getRolUG } from './ugNomenclatura';

/** Confirmar recepción no significa que el servicio se haya reasignado. */
export function planificarConfirmacionCoberturaUG(inc: IncidenciaAusencia, imaginaria: Persona, now: string) {
  if (inc.estado !== 'COMUNICADA_PENDIENTE_COBERTURA') throw new Error('La incidencia ya no está pendiente de confirmación.');
  if (!imaginaria.id || imaginaria.id === inc.titularPersonaId || imaginaria.id !== inc.imaginariaNotificadaPersonaId) {
    throw new Error('Solo la imaginaria notificada puede confirmar esta cobertura.');
  }
  if (imaginaria.empleo !== inc.puesto) throw new Error(`Solo una imaginaria de ${getRolUG(inc.puesto)} puede confirmar esta cobertura.`);
  const nombre = getApellidoUG(imaginaria);
  return {
    confirmacionImaginaria: { confirmada: true, fechaHoraConfirmacion: now, personaId: imaginaria.id,
      nombre, empleo: imaginaria.empleo, titularSustituidoNombre: inc.titularNombre, servicioFecha: inc.fechaServicio },
    imaginariaAceptantePersonaId: imaginaria.id, imaginariaAceptanteNombre: nombre,
    imaginariaAceptanteEmpleo: imaginaria.empleo, fechaAceptacionImaginaria: now,
    estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN' as const,
  };
}

/** Reasigna únicamente el puesto cuyo titular real sigue siendo la persona ausente. */
export function planificarRatificacionCoberturaUG(inc: IncidenciaAusencia, servicio: any, personas: Persona[], now: string, adminUid: string) {
  if (!['COBERTURA_ACEPTADA_PENDIENTE_ADMIN', 'IMAGINARIA_ACTIVADA_COBERTURA'].includes(inc.estado)) throw new Error('La cobertura ya no está pendiente de ratificación.');
  if (!inc.imaginariaAceptantePersonaId || inc.imaginariaAceptantePersonaId !== inc.imaginariaNotificadaPersonaId) throw new Error('La imaginaria aceptante no coincide con la notificada.');
  const persona = personas.find(p => p.id === inc.imaginariaAceptantePersonaId);
  if (!persona || !persona.activo || persona.empleo !== inc.puesto) throw new Error('La imaginaria no tiene una ficha activa y del rol correspondiente.');
  if (servicio.fecha !== inc.fechaServicio || servicio.id !== inc.servicioId) throw new Error('La incidencia no coincide con el servicio.');
  const match = /^(rol1|rol2)_([12])$/.exec(inc.slotTipo);
  if (!match) throw new Error('El puesto de la incidencia no es válido.');
  const role = match[1]; const index = Number(match[2]) - 1;
  const copia = structuredClone(servicio);
  const slots = copia.titulares?.[role];
  if (!Array.isArray(slots) || !slots[index] || slots[index].personaIdReal !== inc.titularPersonaId) {
    throw new Error('El titular real del puesto ha cambiado; revisa la cobertura sin sobrescribir la asignación.');
  }
  const allSlots = [...(copia.titulares?.rol1 || []), ...(copia.titulares?.rol2 || [])];
  if (allSlots.some((slot: any) => slot?.personaIdReal === persona.id)) throw new Error('La imaginaria ya ocupa otro puesto del servicio.');
  slots[index] = { ...slots[index], personaIdReal: persona.id, estadoAsignacion: 'CUBIERTO_POR_IMAGINARIA',
    tipoOrigen: 'MODIFICADO_MANUAL', motivoCambio: 'Cobertura por ausencia sobrevenida ratificada por Administración',
    modificadoPorUid: adminUid, fechaModificacion: now };
  copia.tieneModificacionesManuales = true;
  copia.ultimaActualizacion = now;
  return copia;
}
