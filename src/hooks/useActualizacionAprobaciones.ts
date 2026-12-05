import { useEffect, useRef } from 'react';
import type { SolicitudCambio } from '../types';
import { detectarAprobacionesNuevas } from '../utils/detectarAprobaciones';

type Opciones = {
  /** Identifica la suscripción; cambia al cambiar usuario o unidad. */
  identidad: string;
  suscribir: (callback: (solicitudes: SolicitudCambio[]) => void) => () => void;
  publicarSolicitudes: (solicitudes: SolicitudCambio[]) => void;
  invalidar: (ids: string[]) => Promise<void>;
  recargar: () => Promise<void>;
  informarError: () => void;
};

/** Aun una primera instantánea puede llegar después de la lectura del cuadrante. */
export function useActualizacionAprobaciones(opciones: Opciones): void {
  const actual = useRef(opciones);
  actual.current = opciones;
  useEffect(() => {
    let activo = true;
    const identidad = opciones.identidad;
    const vigente = () => activo && actual.current.identidad === identidad;
    let estados = new Map<string, string>();
    const unsubscribe = actual.current.suscribir(solicitudes => {
      if (!vigente()) return;
      actual.current.publicarSolicitudes(solicitudes);
      const cambios = detectarAprobacionesNuevas(estados, solicitudes);
      estados = cambios.estados;
      if (cambios.cuadrantes.length) {
        void actual.current.invalidar(cambios.cuadrantes)
          .then(() => { if (vigente()) return actual.current.recargar(); })
          .catch(() => { if (vigente()) actual.current.informarError(); });
      }
    });
    return () => { activo = false; unsubscribe(); };
  }, [opciones.identidad]);
}
