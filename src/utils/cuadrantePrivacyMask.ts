/**
 * Enmascaramiento de privacidad para descargas, exportaciones e impresión de cuadrantes.
 *
 * REGLAS:
 * - Administradores (Administrador Principal y ADMIN2, rol === 'ADMIN' sin impersonación):
 *   ven todos los nombres y alias completos en todas las descargas/exportaciones.
 * - Usuarios Rol 1 y Rol 2 (no administradores):
 *   - Su propio alias aparece completo.
 *   - El alias de todos los demás usuarios muestra únicamente los 3 primeros caracteres
 *     y sustituye cada carácter restante por '*'.
 *   - Si un alias tiene 3 caracteres o menos, se muestra completo.
 *
 * Esta transformación se aplica directamente al contenido generado (Excel, impresión/PDF A4,
 * Excel de diligencia con cuadrante del mes, etc.) sin modificar la base de datos ni las reglas
 * operativas de U.G. / U.S.
 */

export interface CuadranteExportPrivacyOptions {
  /** true únicamente para administradores (Administrador Principal y ADMIN2). */
  isAdmin: boolean;
  /** Identificador interno de persona del usuario que descarga o imprime el cuadrante. */
  viewerPersonaId?: string | null;
  /** Alias/identificadores propios de respaldo cuando un registro histórico carece de personaId. */
  viewerAliases?: string[];
}

/**
 * Enmascara un alias/nombre de tercero dejando visibles únicamente los 3 primeros
 * caracteres Unicode y sustituyendo cada carácter restante por '*'.
 *
 * Ejemplos:
 * - "Santiago" -> "San*****"
 * - "Arquero"  -> "Arq****"
 * - "Usuario"  -> "Usu****"
 * - "Ana"      -> "Ana"
 * - "Al"       -> "Al"
 */
export function maskThirdPartyAlias(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  const trimmed = rawText.trim();
  if (!trimmed) return '';

  const chars = Array.from(trimmed);
  if (chars.length <= 3) {
    return trimmed;
  }

  const visiblePrefix = chars.slice(0, 3).join('');
  const maskedSuffix = '*'.repeat(chars.length - 3);
  return `${visiblePrefix}${maskedSuffix}`;
}

/**
 * Construye opciones normalizadas de privacidad para cualquier exportación de cuadrante.
 */
export function buildCuadranteExportPrivacyOptions(params: {
  isAdmin: boolean;
  viewerPersonaId?: string | null;
  viewerAliases?: Array<string | null | undefined>;
}): CuadranteExportPrivacyOptions {
  const normalizedAliases = (params.viewerAliases || [])
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());

  return {
    isAdmin: params.isAdmin === true,
    viewerPersonaId: params.viewerPersonaId ? String(params.viewerPersonaId).trim() : null,
    viewerAliases: normalizedAliases.length > 0 ? normalizedAliases : undefined,
  };
}

/**
 * Determina si la entrada corresponde al propio usuario que está descargando el cuadrante.
 */
export function isOwnCuadranteEntry(
  targetPersonaId: string | null | undefined,
  rawAlias: string,
  options?: CuadranteExportPrivacyOptions
): boolean {
  if (!options || options.isAdmin === true) {
    return true;
  }

  const normalizedTargetId =
    typeof targetPersonaId === 'string' && targetPersonaId.trim().length > 0
      ? targetPersonaId.trim()
      : null;
  const normalizedViewerId =
    typeof options.viewerPersonaId === 'string' && options.viewerPersonaId.trim().length > 0
      ? options.viewerPersonaId.trim()
      : null;

  if (normalizedTargetId && normalizedViewerId) {
    return normalizedTargetId === normalizedViewerId;
  }

  // Respaldo estrictamente cuando el registro carece de personaId (ej. textos legados)
  if (!normalizedTargetId && options.viewerAliases && options.viewerAliases.length > 0) {
    const candidateNorm = rawAlias.trim().toLocaleLowerCase('es-ES');
    if (!candidateNorm) return false;
    return options.viewerAliases.some(
      (ownAlias) => ownAlias.trim().toLocaleLowerCase('es-ES') === candidateNorm
    );
  }

  return false;
}

/**
 * Formatea un alias/nombre para su escritura en un cuadrante descargado o impreso.
 * - Si el usuario es administrador (Administrador Principal o ADMIN2): devuelve el texto completo.
 * - Si el usuario es Rol 1 o Rol 2:
 *   - Si corresponde a su propia fila/asignación: devuelve el texto completo.
 *   - Si corresponde a otro usuario: devuelve los 3 primeros caracteres + '*' por cada carácter restante.
 */
export function formatAliasForCuadranteExport(
  rawAlias: string,
  targetPersonaId?: string | null,
  options?: CuadranteExportPrivacyOptions
): string {
  const safeText = typeof rawAlias === 'string' ? rawAlias.trim() : '';
  if (!safeText) return '';

  // Por compatibilidad con servicios exclusivamente administrativos que no pasan opciones,
  // únicamente se enmascara cuando options está presente con isAdmin === false.
  if (!options || options.isAdmin === true) {
    return safeText;
  }

  if (isOwnCuadranteEntry(targetPersonaId, safeText, options)) {
    return safeText;
  }

  return maskThirdPartyAlias(safeText);
}
