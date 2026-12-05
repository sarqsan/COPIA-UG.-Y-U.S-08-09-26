function stable(value: any): any {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, stable(value[k])]));
  return value;
}
/** Conserva datos del servidor y rechaza si un puesto cambió desde la edición. */
export function aplicarEdicionUGConfirmada(original: any, actual: any, editado: any): any {
  if (!original || !actual || !editado || original.id !== actual.id || editado.id !== actual.id ||
      original.fecha !== actual.fecha || editado.fecha !== actual.fecha) throw new Error('El servicio ha cambiado. Recarga antes de editar.');
  if (JSON.stringify(stable({ titulares: original.titulares, imaginarias: original.imaginarias })) !==
      JSON.stringify(stable({ titulares: actual.titulares, imaginarias: actual.imaginarias }))) {
    throw new Error('Los puestos del servicio han cambiado. Recarga antes de editar.');
  }
  return { ...actual, titulares: editado.titulares, imaginarias: editado.imaginarias,
    tieneModificacionesManuales: true, ultimaActualizacion: editado.ultimaActualizacion };
}
