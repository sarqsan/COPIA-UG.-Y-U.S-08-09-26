export interface PendienteSincronizacionUS {
  revision: string;
  personaId: string;
  fechas: string[];
}

function fechaValida(fecha: unknown): fecha is string {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const millis = Date.parse(`${fecha}T00:00:00Z`);
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === fecha;
}

function fechasAnteriores(actual: any): string[] {
  // Registros históricos pueden tener rango sin lista de días. No olvidar el
  // intervalo original al retirar entradas antiguas sin solicitudId.
  if (!fechaValida(actual.fechaInicio) || !fechaValida(actual.fechaFin) || actual.fechaInicio > actual.fechaFin) {
    throw new Error('La ausencia histórica requiere revisión antes de sincronizar.');
  }
  const inicio = Date.parse(`${actual.fechaInicio}T00:00:00Z`);
  const fin = Date.parse(`${actual.fechaFin}T00:00:00Z`);
  const dias = (fin - inicio) / 86400000 + 1;
  if (!Number.isInteger(dias) || dias > 3000) throw new Error('La ausencia histórica excede el límite seguro.');
  const rango = Array.from({ length: dias }, (_, i) => new Date(inicio + i * 86400000).toISOString().slice(0, 10));
  return [...new Set([...rango, ...(Array.isArray(actual.fechasAfectadas) ? actual.fechasAfectadas : [])])];
}

/** Conserva todas las fechas pendientes, incluso tras varias correcciones seguidas. */
export function prepararPendienteSincronizacionUS(actual: any, fechasNuevas: string[], revision: string): PendienteSincronizacionUS {
  const anterior = actual.sincronizacionCuadranteUS;
  if (actual.sincronizacionCuadrantePendiente && (!anterior || anterior.personaId !== actual.personaId || !Array.isArray(anterior.fechas))) {
    throw new Error('La sincronización pendiente requiere revisión antes de modificar la ausencia.');
  }
  const fechas = [...new Set([...(anterior?.fechas || []), ...fechasAnteriores(actual), ...fechasNuevas])].sort();
  if (!revision || !actual.personaId || fechas.length === 0 || fechas.length > 3000 || fechas.some(f => !fechaValida(f))) {
    throw new Error('La sincronización pendiente contiene fechas o datos no válidos.');
  }
  return { revision, personaId: actual.personaId, fechas };
}

export function mismaRevisionPendienteUS(actual: any, revision: string): boolean {
  return actual?.sincronizacionCuadrantePendiente === true && actual?.sincronizacionCuadranteUS?.revision === revision;
}

/** La confirmación se condiciona a la revisión procesada; nunca borra otra posterior. */
export async function procesarPendienteSincronizacionUS<T>(
  leer: () => Promise<T | null>,
  sincronizar: (actual: T) => Promise<void>,
  confirmar: (actual: T) => Promise<boolean>
): Promise<'completada' | 'cambiada' | 'sin-pendiente'> {
  const actual = await leer();
  if (!actual) return 'sin-pendiente';
  await sincronizar(actual);
  return (await confirmar(actual)) ? 'completada' : 'cambiada';
}
