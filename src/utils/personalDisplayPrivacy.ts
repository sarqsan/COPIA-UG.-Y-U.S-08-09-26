import { isNeutralPlaceholderLabel, maskDisplayName } from './nameMask.js';

/**
 * Política de presentación para la restauración. No modifica ni sustituye datos
 * de identidad; no es autorización ni cifrado. Los llamadores deben usar los
 * identificadores originales para todas las operaciones y validar la sesión.
 */
export type PersonalLabel = { nombre?: string | null; alias?: string | null };

/** Oculta al menos un carácter identificativo, incluso en nombres cortos. */
export function maskPersonalLabel(raw?: string | null): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const text = raw.trim();
  if (isNeutralPlaceholderLabel(text)) return text;
  const alphanumerics = Array.from(text).filter((c) => /[\p{L}\p{N}]/u.test(c)).length;
  // Una etiqueta ya enmascarada no debe perder progresivamente su prefijo.
  const maskedCount = Array.from(text).filter((c) => c === '*').length;
  const visibleCount = Math.min(3, Math.max(0, alphanumerics + maskedCount - 1));
  return maskDisplayName(text, visibleCount);
}

/** Misma presentación para cualquier rol, incluso ADMIN. */
export function personalLabelOnScreen(entity?: PersonalLabel | null): string {
  const alias = typeof entity?.alias === 'string' ? entity.alias.trim() : '';
  const nombre = typeof entity?.nombre === 'string' ? entity.nombre.trim() : '';
  return maskPersonalLabel(alias || nombre) || 'Usuario';
}

/**
 * Única excepción: exportación de cuadrante disparada por un ADMIN verificado.
 * Los dos flags son explícitos para no confundir una vista previa, correo u otra
 * exportación con esta excepción. Un rol desconocido siempre falla cerrado.
 * La comprobación efectiva de sesión es responsabilidad del llamador.
 */
export function personalLabelForScheduleOutput(
  entity?: PersonalLabel | null,
  options?: { isVerifiedAdmin?: boolean; isAdminScheduleExport?: boolean }
): string {
  if (options?.isVerifiedAdmin === true && options?.isAdminScheduleExport === true) {
    const name = typeof entity?.nombre === 'string' ? entity.nombre.trim() : '';
    if (name) return name;
  }
  return personalLabelOnScreen(entity);
}

/** Conserva exactamente el nombre anterior si el campo de reemplazo queda vacío. */
export function resolveReplacementName(existing: string | null | undefined, replacement: string): string {
  const changed = replacement.trim();
  return changed || existing || '';
}
