/**
 * Enmascaramiento de nombres de terceros para TODA la interfaz visible
 * (cuadrantes, solicitudes de cambio, ausencias, perfiles ajenos, informes en pantalla, etc.).
 *
 * REGLAS DE PRODUCTO (acordadas con el propietario):
 * - Administrador: ve los datos completos (esta utilidad NO se aplica a su vista).
 * - Usuario ordinario (Rol 1, Rol 2, U.S.):
 *   - Si la persona dispone de alias aprobado, se muestra el alias (ver aliasHelper.ts).
 *   - Si no hay alias aprobado, se muestra el nombre enmascarado:
 *     las 3 primeras letras visibles y el resto de caracteres como '*'.
 *   - Si no hay ningún dato identificativo utilizable, se muestra la denominación neutra.
 *
 * El enmascarado preserva la longitud del texto original (cada carácter fuera del
 * prefijo visible pasa a '*') y respeta caracteres fuera del plano básico (Unicode code points).
 */

export const MASK_VISIBLE_PREFIX = 3;

/**
 * Enmascara un nombre dejando visibles únicamente los `visibleCount` primeros
 * caracteres alfanuméricos. Los espacios y el resto de letras/números/signos
 * se sustituyen por '*'.
 *
 * Ejemplos (visibleCount = 3):
 * - "MARTINEZ"          -> "MAR*****"
 * - "MARTINEZ GARCIA"   -> "MAR***** ******" (el espacio se conserva)
 * - "ANA"               -> "ANA"
 * - "Al"                -> "Al"
 * - "Éloïse Ferrer"     -> "Élo*** ******"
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
      if (/\s/u.test(ch)) {
        // Conservar separación visual entre palabras como espacio, sin revelar caracteres
        return ' ';
      }
      if (/\p{L}|\p{N}/u.test(ch)) {
        seen += 1;
        return seen <= visibleCount ? ch : '*';
      }
      // Cualquier otro signo (guiones, apóstrofes, puntos) queda oculto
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
