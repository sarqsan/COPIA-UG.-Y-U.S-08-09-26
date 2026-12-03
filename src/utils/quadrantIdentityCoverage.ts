/**
 * Cobertura de identidad entre los servicios de un cuadrante y el directorio
 * recibido.
 *
 * Una permuta sólo es fiable si todos los IDs que aparecen en los servicios
 * tienen una ficha en el directorio y esa ficha no presenta una identidad
 * incoherente (neutra estando marcada como `ok`). Los neutros legítimos sin
 * verificación todavía no son prueba de corrupción: se avisa de forma general
 * desde el directorio, pero no se bloquea toda operación antes de que el ADMIN
 * pueda resincronizar.
 */
import type { Persona, ServicioDia } from '../types';
import { getProjectedIdentityState, hasUsableProjectedIdentity } from './projectedIdentity.js';

export interface DegradedQuadrantIdentity {
  /** Número de IDs de servicio sin identidad fiable. */
  degradedCount: number;
  /** Ids afectados (uso interno; NO mostrar en UI ni registrar PII). */
  personaIds: string[];
}

const collectServicioPersonaIds = (servicios: ReadonlyArray<ServicioDia>): string[] => {
  const ids = new Set<string>();
  const add = (value?: string | null) => {
    if (typeof value === 'string' && value.trim()) ids.add(value.trim());
  };
  for (const servicio of servicios || []) {
    servicio?.titulares?.rol1?.forEach((t) => {
      add(t?.personaIdReal);
      add(t?.personaIdOriginal);
    });
    servicio?.titulares?.rol2?.forEach((t) => {
      add(t?.personaIdReal);
      add(t?.personaIdOriginal);
    });
    add(servicio?.imaginarias?.rol1?.personaIdReal);
    add(servicio?.imaginarias?.rol1?.personaIdOriginal);
    add(servicio?.imaginarias?.rol2?.personaIdReal);
    add(servicio?.imaginarias?.rol2?.personaIdOriginal);
  }
  return Array.from(ids);
};

/**
 * Identidad incoherente: la proyección se marcó como verificada con datos
 * (`ok`) pero sólo muestra una etiqueta neutra.
 */
const hasIncoherentIdentity = (persona: Persona): boolean =>
  getProjectedIdentityState(persona) === 'ok' && !hasUsableProjectedIdentity(persona);

export function detectDegradedQuadrantIdentities(
  personas: ReadonlyArray<Persona>,
  servicios: ReadonlyArray<ServicioDia>
): DegradedQuadrantIdentity {
  const byId = new Map<string, Persona>();
  for (const persona of personas || []) {
    if (persona?.id) byId.set(persona.id, persona);
  }
  const personaIds = collectServicioPersonaIds(servicios).filter((id) => {
    const persona = byId.get(id);
    if (!persona) return true;
    return hasIncoherentIdentity(persona);
  });
  return { degradedCount: personaIds.length, personaIds };
}

/** Mensaje seguro para el usuario; no incluye IDs ni etiquetas concretas. */
export const QUADRANT_IDENTITY_DEGRADED_MESSAGE =
  'Hay servicios del cuadrante cuyos titulares no aparecen identificados en el directorio. No se puede comprobar la permuta con fiabilidad.';
