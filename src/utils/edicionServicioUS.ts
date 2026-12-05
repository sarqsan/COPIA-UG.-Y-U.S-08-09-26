/** Solo compara los campos editables: el resto se conserva desde el servidor. */
function editable(service: any) {
  return {
    diurno: service?.diurno?.titulares || [],
    nocturno: service?.nocturno?.titulares || [],
    imaginaria: service?.imaginaria || null,
    presentes: service?.presentes || [],
    ausencias: service?.ausencias || [],
  };
}

function stable(value: any): any {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, stable(value[key])]));
  }
  return value;
}

/** Falla si cambió algo editable mientras el formulario estaba abierto. */
export function aplicarEdicionUSConfirmada(original: any, actual: any, editado: any): any {
  if (!original || !actual || !editado || !actual.id || original.id !== actual.id || editado.id !== actual.id ||
      original.cuadranteId !== actual.cuadranteId || editado.cuadranteId !== actual.cuadranteId ||
      original.fecha !== actual.fecha || editado.fecha !== actual.fecha) {
    throw new Error('El servicio ha cambiado o no se puede identificar. Recarga antes de editar.');
  }
  if (JSON.stringify(stable(editable(original))) !== JSON.stringify(stable(editable(actual)))) {
    throw new Error('El servicio ha cambiado mientras lo editabas. Recarga antes de volver a guardar.');
  }
  return {
    ...actual,
    diurno: { ...actual.diurno, titulares: editado.diurno.titulares },
    nocturno: { ...actual.nocturno, titulares: editado.nocturno.titulares },
    imaginaria: editado.imaginaria,
    presentes: editado.presentes,
    ausencias: editado.ausencias,
    tieneModificacionesManuales: true,
    ultimaActualizacion: editado.ultimaActualizacion,
  };
}
