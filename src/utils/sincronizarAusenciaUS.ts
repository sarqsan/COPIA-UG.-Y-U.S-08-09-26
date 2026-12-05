/** Ajusta solo la ausencia correspondiente; nunca modifica los puestos ni otras solicitudes. */
export function actualizarAusenciasServicioUS(servicio: Record<string, any>, params: {
  tipoAccion: 'MODIFICAR' | 'ELIMINAR'; solicitudId: string; solicitudAnterior?: any; solicitudNueva?: any;
}): any[] | null {
  const anteriores = Array.isArray(servicio.ausencias) ? servicio.ausencias : [];
  const antes = params.solicitudAnterior;
  // Sin solicitudId no se puede distinguir esta ausencia de otra del mismo
  // usuario y día. No adivinar: mantener la cola pendiente para revisión.
  if (antes && antes.fechasAfectadas?.includes(servicio.fecha) &&
      anteriores.some((aus: any) => !aus?.solicitudId && aus?.personaId === antes.personaId)) {
    throw new Error('Hay una ausencia histórica sin identificador inequívoco; requiere revisión manual.');
  }
  const restantes = anteriores.filter((aus: any) => aus?.solicitudId !== params.solicitudId);
  if (params.tipoAccion === 'MODIFICAR' && params.solicitudNueva?.fechasAfectadas?.includes(servicio.fecha)) {
    const sol = params.solicitudNueva;
    restantes.push({ personaId: sol.personaId, personaNombre: sol.personaNombre,
      tipo: sol.tipoAusencia === 'VACACIONES' ? 'V' : sol.tipoAusencia === 'PERMISO' ? 'P' : 'AP',
      ...(sol.motivo !== undefined ? { motivo: sol.motivo } : {}), solicitudId: sol.id });
  }
  return JSON.stringify(restantes) === JSON.stringify(anteriores) ? null : restantes;
}
