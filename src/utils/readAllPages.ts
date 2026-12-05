/**
 * Reúne un historial paginado antes de devolverlo. Si falla una página, rechaza
 * toda la lectura: nunca presenta una parte como si fuera el historial completo.
 * El cursor es el último documento, no su fecha, para respetar empates.
 */
export async function readAllPages<T>(
  readPage: (cursor: T | undefined) => Promise<readonly T[]>,
  pageSize: number,
): Promise<T[]> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Tamaño de página inválido');
  const all: T[] = [];
  let cursor: T | undefined;
  while (true) {
    const page = await readPage(cursor);
    all.push(...page);
    if (page.length < pageSize) return all;
    cursor = page[page.length - 1];
  }
}
