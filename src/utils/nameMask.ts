/**
 * Enmascaramiento de nombres de terceros para TODA la interfaz visible
 * (cuadrantes, solicitudes de cambio, ausencias, perfiles ajenos, informes en pantalla, etc.).
 *
 * REGLAS DE PRODUCTO (orden del propietario, 2026-12):
 * - Administrador: ve los datos completos (esta utilidad NO se aplica a su vista).
 * - Usuario ordinario (Rol 1, Rol 2, U.S.):
 *   - Si la persona dispone de alias aprobado, se muestra el alias (ver aliasHelper.ts).
 *   - Si no hay alias aprobado, se muestran las 3 primeras letras del nombre completo
 *     y asteriscos para TODO el resto, incluidos los espacios.
 *   - Si no hay ningún dato identificativo utilizable, se muestra la denominación neutra.
 *
 * Ejemplos (visibleCount = 3):
 * - "Santiago Arquero" -> "San*************"
 * - "Francisco Pérez"  -> "Fra************"
 * - "MARTINEZ"         -> "MAR*****"
 * - "Ana"              -> "ANA"
 *
 * El enmascarado preserva la longitud del texto original (cada carácter fuera del
 * prefijo visible pasa a '*') y respeta caracteres fuera del plano básico (Unicode
 * code points). No se conserva ningún espacio: ocultar también los espacios evita
 * revelar la estructura del nombre.
 */

export const MASK_VISIBLE_PREFIX = 3;

/**
 * Enmascara un nombre dejando visibles únicamente los `visibleCount` primeros
 * caracteres alfanuméricos. Los espacios y el resto de letras/números/signos se
 * sustituyen por '*', de modo que el resultado no delata la separación entre
 * palabras ni la longitud de cada una.
 */
export function maskDisplayName(
  raw?: string | null,
  visibleCount: number = MASK_VISIBLE_PREFIX
): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (visibleCount < 0) visibleCount = 0;

  let seen = 0;
  return Array.from(trimmed)
    .map((ch) => {
      if (/\p{L}|\p{N}/u.test(ch)) {
        seen += 1;
        return seen <= visibleCount ? ch : '*';
      }
      // Cualquier otro carácter (espacios incluidos) queda oculto sin conservar
      // la separación entre palabras.
      return '*';
    })
    .join('');
}

/**
 * Devuelve `true` si el texto es una denominación neutra interna del sistema
 * (placeholder seguro sin PII) y por tanto no debe re-enmascararse ni provocar
 * dobles transformaciones.
 */
export function isNeutralPlaceholderLabel(raw?: string | null): boolean {
  if (typeof raw !== 'string') return false;
  return /^Usuario U\.[GS]\.$/i.test(raw.trim());
}

/**
 * Desambigua etiquetas visibles repetidas dentro de UN MISMO listado operativo.
 *
 * Los prefijos iguales (p. ej. dos «San*************») se numeran de forma
 * consecutiva: el primero conserva la etiqueta y los siguientes reciben
 * « (2)», « (3)»… en el orden en que aparecen. La numeración es estable para
 * una misma secuencia de identificadores y nunca revela caracteres adicionales.
 * Si el llamador no aporta identificador, se usa el índice del listado.
 */
export function disambiguateVisibleLabels<T>(params: {
  items: ReadonlyArray<T>;
  getLabel: (item: T, index: number) => string;
  getId?: (item: T, index: number) => string | null | undefined;
}): string[] {
  const used = new Map<string, number>();
  const occurrenceById = new Map<string, string>();
  const result: string[] = [];

  params.items.forEach((item, index) => {
    const base = params.getLabel(item, index);
    const rawId = params.getId ? params.getId(item, index) : null;
    const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null;

    // Si el mismo registro aparece repetido en el listado (p. ej. varios turnos)
    // debe conservar su etiqueta ya desambiguada, sin consumir nuevos sufijos.
    if (id && occurrenceById.has(`${base}::${id}`)) {
      result.push(occurrenceById.get(`${base}::${id}`)!);
      return;
    }

    const occurrence = (used.get(base) || 0) + 1;
    used.set(base, occurrence);
    const label = occurrence === 1 ? base : `${base} (${occurrence})`;
    if (id) occurrenceById.set(`${base}::${id}`, label);
    result.push(label);
  });

  return result;
}
