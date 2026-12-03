/**
 * Evaluación de identidad visible de una proyección operativa.
 *
 * Una proyección con alias aprobado o nombre enmascarado es válida.
 * Si sólo queda la denominación neutra («Usuario U.G.»/«Usuario U.S.»), hay
 * que distinguir entre:
 *   - neutro legítimo verificado por sincronización (`identidadEstado:
 *     'sin_datos'`), porque la ficha origen tampoco tiene datos; y
 *   - proyección degradada/heredada, sin verificación o con verificación
 *     incoherente, que no debe presentarse como compañero identificado.
 */
import {
  PROJECTED_IDENTITY_STATE_FIELD,
  type ProjectedIdentityState,
} from '../constants/dataIntegrity.js';
import { isNeutralPlaceholderLabel } from './nameMask.js';

export interface ProjectedIdentityLike {
  alias?: string | null;
  aliasVisible?: string | null;
  nombre?: string | null;
  identidadEstado?: ProjectedIdentityState | null;
}

/** `true` si la proyección aporta un alias o un nombre visible utilizable. */
export function hasUsableProjectedIdentity(data?: ProjectedIdentityLike | null): boolean {
  if (!data) return false;
  const alias = typeof data.alias === 'string' ? data.alias.trim() : '';
  if (alias && !isNeutralPlaceholderLabel(alias)) return true;
  const aliasVisible = typeof data.aliasVisible === 'string' ? data.aliasVisible.trim() : '';
  if (aliasVisible && !isNeutralPlaceholderLabel(aliasVisible)) return true;
  const nombre = typeof data.nombre === 'string' ? data.nombre.trim() : '';
  return Boolean(nombre && !isNeutralPlaceholderLabel(nombre));
}

/** Estado de verificación registrado por la sincronización, si existe. */
export function getProjectedIdentityState(
  data?: ProjectedIdentityLike | null
): ProjectedIdentityState | undefined {
  const value = data?.[PROJECTED_IDENTITY_STATE_FIELD as 'identidadEstado'];
  return value === 'ok' || value === 'sin_datos' ? value : undefined;
}

/**
 * `true` si la proyección existe, carece de identidad utilizable y no está
 * verificada como neutro legítimo (`sin_datos`).
 */
export function isDegradedProjectedIdentity(data?: ProjectedIdentityLike | null): boolean {
  if (!data) return false;
  if (hasUsableProjectedIdentity(data)) return false;
  return getProjectedIdentityState(data) !== 'sin_datos';
}

/**
 * Distingue una proyección neutra legítima de una degradada por herencia.
 * Si el origen tiene identidad y la proyección no la refleja, es degradada.
 */
export function isProjectionIdentityDegraded(
  projection: ProjectedIdentityLike | null | undefined,
  source: ProjectedIdentityLike | null | undefined
): boolean {
  return hasUsableProjectedIdentity(source) && !hasUsableProjectedIdentity(projection);
}

/** Cuenta proyecciones degradadas sin exponer identificadores ni nombres. */
export function countDegradedProjectedIdentities(
  docs: ReadonlyArray<ProjectedIdentityLike | null | undefined>
): number {
  return (docs || []).reduce(
    (total, doc) => total + (isDegradedProjectedIdentity(doc) ? 1 : 0),
    0
  );
}
