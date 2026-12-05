import type { SlotServicioTipo } from '../types/index.js';

export interface ServicioContraoferta {
  key: string;
  cuadranteId: string;
  servicioId: string;
  fecha: string;
  slotTipo: SlotServicioTipo;
  tipoCambio: 'SERVICIO' | 'IMAGINARIA';
  label: string;
}

/** Solo la asignación real acredita quién puede ofrecer una devolución. */
export function personaAsignadaEnSlot(servicio: any, slot: SlotServicioTipo): string | undefined {
  switch (slot) {
    case 'rol1_1': return servicio?.titulares?.rol1?.[0]?.personaIdReal;
    case 'rol1_2': return servicio?.titulares?.rol1?.[1]?.personaIdReal;
    case 'rol2_1': return servicio?.titulares?.rol2?.[0]?.personaIdReal;
    case 'rol2_2': return servicio?.titulares?.rol2?.[1]?.personaIdReal;
    case 'rol1_imag': case 'imaginaria_rol1': return servicio?.imaginarias?.rol1?.personaIdReal;
    case 'rol2_imag': case 'imaginaria_rol2': return servicio?.imaginarias?.rol2?.personaIdReal;
    case 'diurno_1': return servicio?.diurno?.titulares?.[0]?.personaIdReal;
    case 'diurno_2': return servicio?.diurno?.titulares?.[1]?.personaIdReal;
    case 'nocturno_1': return servicio?.nocturno?.titulares?.[0]?.personaIdReal;
    case 'nocturno_2': return servicio?.nocturno?.titulares?.[1]?.personaIdReal;
    case 'imaginaria_us': return servicio?.imaginaria?.personaIdReal;
  }
}

const SLOTS_UG: Array<[SlotServicioTipo, string]> = [
  ['rol1_1', 'ROL 1 · titular 1'], ['rol1_2', 'ROL 1 · titular 2'],
  ['rol2_1', 'ROL 2 · titular 1'], ['rol2_2', 'ROL 2 · titular 2'],
  ['imaginaria_rol1', 'ROL 1 · imaginaria'], ['imaginaria_rol2', 'ROL 2 · imaginaria'],
];
const SLOTS_US: Array<[SlotServicioTipo, string]> = [
  ['diurno_1', 'diurno · titular 1'], ['diurno_2', 'diurno · titular 2'],
  ['nocturno_1', 'nocturno · titular 1'], ['nocturno_2', 'nocturno · titular 2'],
  ['imaginaria_us', 'imaginaria'],
];

export function listarServiciosContraoferta(servicios: readonly any[], personaId: string, unidad: 'US' | 'GUARDIA', hoy: string): ServicioContraoferta[] {
  const opciones = new Map<string, ServicioContraoferta>();
  for (const servicio of servicios) {
    if (!servicio || typeof servicio.id !== 'string' || !servicio.id || typeof servicio.cuadranteId !== 'string' || !servicio.cuadranteId || typeof servicio.fecha !== 'string' || servicio.fecha < hoy) continue;
    // Nunca mezclar unidades aunque lleguen servicios combinados al modal.
    if (unidad === 'US' ? !servicio.diurno : !servicio.titulares) continue;
    for (const [slotTipo, descripcion] of unidad === 'US' ? SLOTS_US : SLOTS_UG) {
      if (personaAsignadaEnSlot(servicio, slotTipo) !== personaId) continue;
      const key = JSON.stringify([servicio.cuadranteId, servicio.id, slotTipo]);
      opciones.set(key, { key, cuadranteId: servicio.cuadranteId, servicioId: servicio.id, fecha: servicio.fecha,
        slotTipo, tipoCambio: slotTipo.includes('imag') ? 'IMAGINARIA' : 'SERVICIO', label: `${servicio.fecha} — ${descripcion}` });
    }
  }
  return [...opciones.values()].sort((a, b) => a.fecha.localeCompare(b.fecha) || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}
