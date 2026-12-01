/**
 * Enmascaramiento de privacidad para descargas, exportaciones e impresión de cuadrantes.
 *
 * REGLAS (2026-12, idénticas para U.G. y U.S.):
 * - Administradores (Administrador Principal y ADMIN2, rol === 'ADMIN' sin impersonación):
 *   ven el dato que cada usuario eligió como alias (exacto); en ausencia de alias, el dato
 *   disponible almacenado — jamás un nombre inventado ni reconstruido.
 * - Usuarios Rol 1, Rol 2 y U.S. (no administradores):
 *   - Alias aprobado: se muestra COMPLETO (es la identidad elegida por su titular).
 *   - Sin alias aprobado: únicamente los 3 primeros caracteres + '*' para el resto.
 *   - Nunca el nombre ni el apellido completo de un tercero.
 * - Las etiquetas visibles se pre-resuelven en el llamador (getCuadranteDisplayAlias /
 *   directorio). Esta utilidad es únicamente la barrera fail-closed de último recurso.
 *
 * Esta transformación se aplica directamente al contenido generado (Excel, impresión/PDF A4,
 * Excel de diligencia con cuadrante del mes, etc.) sin modificar la base de datos ni las reglas
 * operativas de U.G. / U.S.
 */

import { maskDisplayName } from './nameMask';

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
 * Utilidad auxiliar conservada para llamadores legados; la visibilidad ordinaria de 2026-12
 * es uniforme (alias íntegro o enmascarado) y no depende de esta comprobación.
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
 * Formatea una etiqueta visible para su escritura en un cuadrante descargado o impreso.
 *
 * Contrato (2026-12): los llamadores DEBEN entregar `rawAlias` pre-resuelto según el rol
 * del observador (getCuadranteDisplayAlias con { isAdmin } correspondiente al directorio).
 * - options ausente (rol indeterminable)  -> fail-closed: se enmascara el texto recibido.
 * - options.isAdmin === true               -> se devuelve el texto recibido tal cual
 *   (alias exacto aprobado o dato disponible; lo aportaron los llamadores).
 * - options.isAdmin === false (ordinario)  -> se devuelve el texto recibido tal cual
 *   (alias aprobado completo o nombre enmascarado `Mar***` ya pre-resuelto).
 *
 * Esta función ya NO decide entre «propio» y «tercero»: desde 2026-12 la visibilidad
 * ordinaria es uniforme para self y terceros (alias aprobado íntegro; si no hay alias,
 * solo prefijo + '*'), por lo que no existe privilegio de «propio» en la descarga.
 */
export function formatAliasForCuadranteExport(
  rawAlias: string,
  targetPersonaId?: string | null,
  options?: CuadranteExportPrivacyOptions
): string {
  const safeText = typeof rawAlias === 'string' ? rawAlias.trim() : '';
  if (!safeText) return '';

  if (!options) {
    // Rol indeterminable: fail-closed.
    return maskDisplayName(safeText);
  }
  return safeText;
}
