import type { ExcelRowParsed, Persona, TipoServicio } from '../types';
import { normalizeEmpleo } from '../utils/validators';

/**
 * Preparación sin efectos secundarios. Una coincidencia de nombre, incluso
 * única, NO es prueba de identidad y nunca se acepta automáticamente.
 * El llamador debe usar una lectura confirmada y volver a verificarla antes de
 * cualquier operación persistente. No crea, desactiva ni modifica fichas.
 */
export interface PropuestaFilaPlantilla {
  indice: number;
  numeroFila: number;
  nombre: string;
  empleo: string;
  candidatos: Array<{ id: string; nombre: string; empleo: string }>;
}

const claveNombre = (value: unknown): string =>
  typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleUpperCase('es-ES') : '';

function perteneceUnidad(persona: Persona, unidad: TipoServicio): boolean {
  // Datos contradictorios o ausentes no son base segura para inferir unidad.
  const tipo = persona.tipoServicio;
  const grupo = persona.grupo;
  if (tipo && tipo !== 'GUARDIA' && tipo !== 'US') return false;
  if (grupo && grupo !== 'U.G.' && grupo !== 'US_SEGURIDAD') return false;
  if (tipo && grupo && (tipo === 'US') !== (grupo === 'US_SEGURIDAD')) return false;
  if (!tipo && !grupo) return false;
  return (tipo || (grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === unidad;
}

export function proponerConciliacionPlantilla(
  filas: ExcelRowParsed[], personasConfirmadas: Persona[], unidad: TipoServicio
): PropuestaFilaPlantilla[] {
  const counts = new Map<string, number>();
  for (const persona of personasConfirmadas) {
    if (typeof persona.id === 'string' && persona.id) counts.set(persona.id, (counts.get(persona.id) || 0) + 1);
  }
  return filas.map((fila, indice) => {
    const rol = typeof fila.empleo === 'string' ? normalizeEmpleo(fila.empleo) : null;
    const nombre = claveNombre(fila.nombre);
    const candidatos = !fila.valid || !rol || !nombre ? [] : personasConfirmadas
      .filter((p) => typeof p.id === 'string' && p.id.length > 0 && !p.id.includes('/') &&
        counts.get(p.id) === 1 && p.activo === true && !(p as any).eliminadoLogico &&
        perteneceUnidad(p, unidad) && typeof p.empleo === 'string' && normalizeEmpleo(p.empleo) === rol && claveNombre(p.nombre) === nombre)
      .map((p) => ({ id: p.id, nombre: p.nombre, empleo: p.empleo }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return { indice, numeroFila: fila.rowNumber, nombre: fila.nombre, empleo: fila.empleo, candidatos };
  });
}

export function aplicarConciliacionRevisada(
  filas: ExcelRowParsed[], personasConfirmadas: Persona[], unidad: TipoServicio,
  seleccionPorIndice: Record<number, string>
): Persona[] {
  if (!filas.length) throw new Error('La plantilla está vacía; no se ha aplicado ningún cambio.');
  const propuestas = proponerConciliacionPlantilla(filas, personasConfirmadas, unidad);
  const usados = new Set<string>();
  const porId = new Map(personasConfirmadas.map((p) => [p.id, p]));
  return propuestas.map((fila) => {
    const id = seleccionPorIndice[fila.indice];
    if (!id || !fila.candidatos.some((c) => c.id === id)) {
      throw new Error(`La fila ${fila.numeroFila} requiere una selección explícita válida para su unidad y rol. No se ha aplicado ningún cambio.`);
    }
    if (usados.has(id)) throw new Error('Una misma persona no puede seleccionarse en varias filas. No se ha aplicado ningún cambio.');
    usados.add(id);
    // El orden del archivo solo se usa en la simulación; no se persiste en la ficha.
    return { ...porId.get(id)!, ordenRotacion: fila.indice + 1 };
  });
}
