import type { SlotServicioTipo, SolicitudCambio } from '../types/index.js';
import { personaAsignadaEnSlot } from './serviciosContraoferta.js';

const slots: SlotServicioTipo[] = ['rol1_1', 'rol1_2', 'rol2_1', 'rol2_2', 'imaginaria_rol1', 'imaginaria_rol2', 'diurno_1', 'diurno_2', 'nocturno_1', 'nocturno_2', 'imaginaria_us'];

/**
 * Comprobación conservadora sobre los servicios facilitados al planificador.
 * No acredita que la lista sea actual ni completa: el commit debe revalidar
 * las lecturas en una transacción para impedir carreras.
 */
export function validarPuestosCambio(sol: SolicitudCambio, servicios: readonly any[]): { valido: boolean; motivo?: string } {
  const servicioEnFecha = (fecha: string, id?: string, cuadranteId?: string) => {
    // La aplicación heredada busca por fecha: dos documentos para esa fecha
    // harían ambigua su elección, aunque alguno coincida con el id.
    const candidatos = servicios.filter(s => s?.fecha === fecha);
    if (id && servicios.filter(s => s?.id === id).length !== 1) return undefined;
    if (candidatos.length !== 1) return undefined;
    const servicio = candidatos[0];
    if (id && servicio.id !== id) return undefined;
    if (cuadranteId && servicio.cuadranteId !== cuadranteId) return undefined;
    return servicio;
  };
  const revisar = (servicio: any, slot: SlotServicioTipo | undefined, personaId: string): boolean => {
    if (!servicio || !slot || !personaId || personaAsignadaEnSlot(servicio, slot) !== personaId) return false;
    // El algoritmo anterior elegía el primer puesto del titular; si está en
    // varios no podemos garantizar que aplique el puesto que se acordó.
    return slots.filter(s => personaAsignadaEnSlot(servicio, s) === personaId).length === 1;
  };
  const principal = servicioEnFecha(sol.fechaServicio, sol.servicioId, sol.cuadranteId);
  if (!revisar(principal, sol.slotTipo, sol.solicitantePersonaId)) {
    return { valido: false, motivo: 'El puesto principal no coincide con la asignación real o la fecha es ambigua. Recarga y revisa la solicitud.' };
  }
  if (sol.modalidad === 'PERMUTA' && !sol.servicioDevolucionFecha) {
    return { valido: false, motivo: 'La permuta no identifica una fecha de devolución.' };
  }
  if (sol.servicioDevolucionFecha) {
    const devolucion = servicioEnFecha(sol.servicioDevolucionFecha, sol.servicioDevolucionId, sol.servicioDevolucionCuadranteId);
    if (!revisar(devolucion, sol.servicioDevolucionSlot, sol.destinatarioPersonaId)) {
      return { valido: false, motivo: 'El puesto de devolución no coincide con la asignación real o la fecha es ambigua. Recarga y revisa la solicitud.' };
    }
  }
  return { valido: true };
}
