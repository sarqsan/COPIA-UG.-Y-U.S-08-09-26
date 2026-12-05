import type { SolicitudCambio } from '../types';

/** Invalida también aprobaciones descubiertas por primera vez: el cuadrante
 * pudo leerse antes de que llegara la primera instantánea del servidor. */
export function detectarAprobacionesNuevas(
  anteriores: ReadonlyMap<string, string>, actuales: readonly SolicitudCambio[]
): { estados: Map<string, string>; cuadrantes: string[] } {
  const estados = new Map(anteriores);
  const cuadrantes = new Set<string>();
  for (const solicitud of actuales) {
    const previo = anteriores.get(solicitud.id);
    if (previo !== 'APROBADA_ADMIN' && solicitud.estado === 'APROBADA_ADMIN') {
      if (solicitud.cuadranteId) cuadrantes.add(solicitud.cuadranteId);
      if (solicitud.servicioDevolucionCuadranteId) cuadrantes.add(solicitud.servicioDevolucionCuadranteId);
    }
    estados.set(solicitud.id, solicitud.estado);
  }
  return { estados, cuadrantes: [...cuadrantes] };
}
