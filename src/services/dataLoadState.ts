/**
 * Estado de una carga de datos operativos.
 *
 * Distingue un vacío legítimo (consulta correcta sin registros) de un fallo
 * de lectura o de un fallback a caché. Las pantallas de permutas lo usan para
 * no presentar un error de acceso como «no hay compañeros».
 */
export type DataLoadStatus = 'idle' | 'loading' | 'success' | 'error' | 'cached';

export interface DataLoadState {
  status: DataLoadStatus;
  /** Mensaje seguro para el usuario, sin datos personales ni detalles internos. */
  message: string | null;
  /** Momento del último intento (ms epoch). */
  at: number;
  /**
   * Fichas operativas recibidas sin identidad visible utilizable.
   * Permite distinguir un directorio legible pero degradado de una carga
   * realmente correcta, sin cambiar el estado `success`.
   */
  degradedCount?: number;
}

export const INITIAL_DATA_LOAD_STATE: DataLoadState = {
  status: 'idle',
  message: null,
  at: 0,
};

export const loadingState = (at: number = Date.now()): DataLoadState => ({
  status: 'loading',
  message: null,
  at,
});

export const successState = (at: number = Date.now()): DataLoadState => ({
  status: 'success',
  message: null,
  at,
});

export const cachedState = (
  message = 'Se muestran datos guardados en este dispositivo; puede que no estén actualizados.',
  at: number = Date.now()
): DataLoadState => ({
  status: 'cached',
  message,
  at,
});

export const errorState = (
  message = 'No se han podido cargar los datos. Reintenta antes de continuar.',
  at: number = Date.now()
): DataLoadState => ({
  status: 'error',
  message,
  at,
});

export const hasLoadedSuccessfully = (state: DataLoadState): boolean =>
  state.status === 'success' || state.status === 'cached';
