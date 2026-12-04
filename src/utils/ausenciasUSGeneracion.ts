import type { SolicitudAusenciaUS } from '../types/usTypes';

/**
 * Comprueba la colección confirmada frente a los indicios históricos ya
 * recuperados. La segunda fuente no se usa como verdad ni se persiste: si
 * contiene una aprobación sin documento verificable, obliga a revisarla.
 * No demuestra que se hayan localizado todos los históricos posibles.
 */
export function validarAusenciasUSParaGeneracion(
  confirmadas: Array<SolicitudAusenciaUS & { eliminadoLogico?: boolean }>,
  indicios: SolicitudAusenciaUS[],
  inicio: string,
  fin: string,
): SolicitudAusenciaUS[] {
  const porId = new Map(confirmadas.map(item => [item.id, item]));
  const esFecha = (f: unknown): f is string => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f);
  const fechasValidas = (item: SolicitudAusenciaUS) => Array.isArray(item.fechasAfectadas) && item.fechasAfectadas.length > 0 && item.fechasAfectadas.every(esFecha);
  const afectaPeriodo = (item: SolicitudAusenciaUS) => item.fechasAfectadas.some(f => f >= inicio && f <= fin);
  const vigentes: SolicitudAusenciaUS[] = [];
  for (const item of confirmadas) {
    if (item.eliminadoLogico || item.estado !== 'APROBADA') continue;
    if (!item.id || !item.personaId || !item.personaNombre || !['VACACIONES', 'PERMISO', 'ASUNTOS_PROPIOS'].includes(item.tipoAusencia) || !fechasValidas(item)) {
      throw new Error('Hay una ausencia aprobada en el servidor con datos incompletos. Revísala antes de generar el cuadrante.');
    }
    if (afectaPeriodo(item)) vigentes.push(item);
  }
  for (const item of indicios) {
    if (item.estado !== 'APROBADA' || porId.has(item.id)) continue;
    if (!fechasValidas(item) || afectaPeriodo(item)) {
      throw new Error('Hay una ausencia histórica recuperada sin documento confirmado para este periodo. Revísala antes de generar el cuadrante; no se han modificado datos.');
    }
  }
  return vigentes;
}

export type MapaAusenciasUS = Record<string, import('../types/usTypes').AusenciaDiaUS[]>;

/** Comparación estable sin depender del orden devuelto por Firestore. */
export function firmaMapaAusenciasUS(mapa: MapaAusenciasUS): string {
  const filas: string[] = [];
  for (const [fecha, ausencias] of Object.entries(mapa)) {
    for (const ausencia of ausencias) {
      filas.push(JSON.stringify([fecha, ausencia.solicitudId ?? '', ausencia.personaId, ausencia.personaNombre, ausencia.tipo, ausencia.motivo ?? '']));
    }
  }
  return JSON.stringify(filas.sort());
}

/** Construye el mapa operativo a partir de documentos aprobados. */
export function mapaAusenciasUSDesdeSolicitudes(
  aprobadas: SolicitudAusenciaUS[], inicio: string, fin: string,
): MapaAusenciasUS {
  const mapa: MapaAusenciasUS = {};
  for (const sol of aprobadas) {
    for (const f of sol.fechasAfectadas) {
      if (f < inicio || f > fin) continue;
      (mapa[f] ||= []).push({
        personaId: sol.personaId, personaNombre: sol.personaNombre,
        tipo: sol.tipoAusencia === 'VACACIONES' ? 'V' : sol.tipoAusencia === 'PERMISO' ? 'P' : 'AP',
        motivo: sol.motivo, solicitudId: sol.id,
      });
    }
  }
  return mapa;
}
