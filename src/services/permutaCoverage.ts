/**
 * Cobertura de servicios para evaluar candidatos de permuta/cambio.
 *
 * El motor de candidatos (`getCandidatosViablesPermuta`) recorre todos los
 * servicios futuros recibidos. Si el portal sólo ha cargado el cuadrante
 * seleccionado y el siguiente, un compañero con un servicio viable en otro
 * cuadrante futuro no aparece y la interfaz puede afirmar erróneamente que
 * «no hay compañeros».
 *
 * Este módulo NO descarga datos. Sólo calcula, con metadatos de cuadrantes:
 * - qué cuadrantes futuros son necesarios para una cobertura completa;
 * - cuáles faltan por cargar;
 * - si el resultado puede considerarse fiable según los estados de lectura.
 *
 * La carga efectiva se hace bajo demanda desde el portal, con deduplicación,
 * caché y un límite explícito de cuadrantes por apertura.
 */

export interface CuadranteCoberturaPermuta {
  id: string;
  fechaInicio?: string | null;
  fechaFin?: string | null;
  estado?: string | null;
}

export interface PlanCoberturaCandidatos {
  /** Cuadrantes que pueden aportar servicios futuros de candidatos. */
  requeridos: string[];
  /** Subconjunto aún no cargado en memoria. */
  faltantes: string[];
  /** true si no falta ningún cuadrante necesario. */
  completo: boolean;
}

export type EstadoCoberturaCandidatos = 'ready' | 'loading' | 'error' | 'cached';

export interface EstadoLecturaCobertura {
  status: 'idle' | 'loading' | 'success' | 'error' | 'cached';
  message?: string | null;
}

export interface ResultadoCoberturaCandidatos {
  /** Sólo `ready` permite afirmar que no existen candidatos. */
  fiable: boolean;
  estado: EstadoCoberturaCandidatos;
  message: string | null;
}

/** Límite de lecturas bajo demanda por apertura del modal (anti-ráfagas). */
export const MAX_CUADRANTES_COBERTURA_PERMUTA = 8;

const cleanDate = (value?: string | null): string =>
  typeof value === 'string' ? value.slice(0, 10) : '';

/**
 * Un cuadrante puede aportar candidatos si todavía contiene fechas futuras.
 * Los cuadrantes sin metadatos de fecha se incluyen por precaución: no se
 * descartan a ciegas.
 */
export const cuadrantePuedeAportarCandidatos = (
  cuadrante: CuadranteCoberturaPermuta,
  hoyStr: string
): boolean => {
  const hoy = cleanDate(hoyStr);
  const inicio = cleanDate(cuadrante.fechaInicio);
  const fin = cleanDate(cuadrante.fechaFin);
  if (!inicio && !fin) return true;
  if (fin && hoy && fin < hoy) return false;
  if (!fin && inicio && hoy && inicio < hoy) {
    // Sin fecha fin no puede descartarse que siga vigente.
    return true;
  }
  return true;
};

/**
 * Calcula la cobertura necesaria para evaluar candidatos. Sólo considera
 * cuadrantes confirmados/simulados (los que el portal ya filtra) con fechas
 * futuras. No hace lecturas ni modifica estado.
 */
export const planificarCoberturaCandidatosPermuta = (params: {
  cuadrantes: CuadranteCoberturaPermuta[];
  serviciosPorCuadrante: Record<string, readonly unknown[] | undefined>;
  hoyStr: string;
}): PlanCoberturaCandidatos => {
  const {
    cuadrantes,
    serviciosPorCuadrante,
    hoyStr,
  } = params;

  const requeridos = (Array.isArray(cuadrantes) ? cuadrantes : [])
    .filter((c) => c && typeof c.id === 'string' && c.id.length > 0)
    .filter((c) => {
      const estado = String(c.estado || '').toUpperCase();
      return !estado || estado === 'CONFIRMADO' || estado === 'SIMULACION';
    })
    .filter((c) => cuadrantePuedeAportarCandidatos(c, hoyStr))
    .sort((a, b) => cleanDate(a.fechaInicio).localeCompare(cleanDate(b.fechaInicio)))
    .map((c) => c.id);

  const unicos = [...new Set(requeridos)];
  const faltantes = unicos.filter(
    (id) => !Object.prototype.hasOwnProperty.call(serviciosPorCuadrante, id)
  );

  return {
    requeridos: unicos,
    faltantes,
    completo: faltantes.length === 0,
  };
};

/**
 * Determina si la cobertura permite presentar un vacío de candidatos como
 * concluyente. Un error o una respuesta sólo-caché NO son fiables: la UI debe
 * decir que no puede comprobar la disponibilidad, no que no hay compañeros.
 */
export const evaluarCoberturaCandidatos = (params: {
  requeridos: string[];
  estados: Record<string, EstadoLecturaCobertura | undefined>;
  cargando?: boolean;
}): ResultadoCoberturaCandidatos => {
  const { requeridos, estados, cargando = false } = params;
  if (cargando) {
    return {
      fiable: false,
      estado: 'loading',
      message: 'Comprobando la disponibilidad de compañeros en los cuadrantes necesarios…',
    };
  }

  const relevantes = (Array.isArray(requeridos) ? requeridos : [])
    .map((id) => estados[id])
    .filter((state): state is EstadoLecturaCobertura => Boolean(state));

  const error = relevantes.find((state) => state.status === 'error');
  if (error) {
    return {
      fiable: false,
      estado: 'error',
      message:
        error.message ||
        'No se han podido cargar los servicios necesarios para comprobar candidatos. Reintenta antes de continuar.',
    };
  }

  const cached = relevantes.find((state) => state.status === 'cached');
  if (cached) {
    return {
      fiable: false,
      estado: 'cached',
      message:
        cached.message ||
        'Se muestran servicios guardados en este dispositivo; puede que falten candidatos actualizados.',
    };
  }

  const pendiente = relevantes.some(
    (state) => state.status === 'idle' || state.status === 'loading'
  );
  if (pendiente) {
    return {
      fiable: false,
      estado: 'loading',
      message: 'Comprobando la disponibilidad de compañeros en los cuadrantes necesarios…',
    };
  }

  return { fiable: true, estado: 'ready', message: null };
};
