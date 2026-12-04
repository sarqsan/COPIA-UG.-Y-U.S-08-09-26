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
