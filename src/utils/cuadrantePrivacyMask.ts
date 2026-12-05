/**
 * Opciones de salida de cuadrantes. Los nombres completos solo se permiten en
 * una descarga explícita de cuadrante con rol ADMIN ya verificado por la vista.
 * Todas las demás salidas fallan cerradas. Esta política no es autorización,
 * y no cambia los datos persistidos ni garantiza que otras rutas estén cubiertas.
 */

import { MASK_VISIBLE_PREFIX, maskDisplayName } from './nameMask';
import { maskPersonalLabel } from './personalDisplayPrivacy';

export interface CuadranteExportPrivacyOptions {
  /** true únicamente para administradores (Administrador Principal y ADMIN2). */
  isAdmin: boolean;
  /** Solo para descarga directa de cuadrante por ADMIN autenticado, nunca vista previa. */
  isAdminScheduleExport?: boolean;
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
  // Una sola fuente de verdad: misma máscara que listados, exportaciones y
  // directorio. Conserva 3 caracteres alfanuméricos Unicode y oculta también
  // espacios/signos (evita delatar la estructura del nombre).
  return maskDisplayName(rawText, MASK_VISIBLE_PREFIX);
}

/**
 * Construye opciones normalizadas de privacidad para cualquier exportación de cuadrante.
 */
export function buildCuadranteExportPrivacyOptions(params: {
  isAdmin: boolean;
  isAdminScheduleExport?: boolean;
  viewerPersonaId?: string | null;
  viewerAliases?: Array<string | null | undefined>;
}): CuadranteExportPrivacyOptions {
  const normalizedAliases = (params.viewerAliases || [])
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());

  return {
    isAdmin: params.isAdmin === true,
    isAdminScheduleExport: params.isAdmin === true && params.isAdminScheduleExport === true,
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

/** Formatea un texto legado; sin permiso explícito, siempre oculto. */
export function formatAliasForCuadranteExport(
  rawAlias: string,
  targetPersonaId?: string | null,
  options?: CuadranteExportPrivacyOptions
): string {
  const safeText = typeof rawAlias === 'string' ? rawAlias.trim() : '';
  if (!safeText) return '';
  if (options?.isAdmin === true && options?.isAdminScheduleExport === true) return safeText;
  return maskPersonalLabel(safeText);
}
