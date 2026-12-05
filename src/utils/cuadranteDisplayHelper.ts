/**
 * Utilidades puras de resolución y visualización en pantalla de cuadrantes diarios y mensuales
 * para U.G. (Rol 1 y Rol 2) y U.S.
 *
 * REGLAS:
 * - Respetar estrictamente el alias voluntario aprobado (`persona.alias`).
 * - Si una persona todavía no dispone de alias aprobado, el usuario ordinario ve el NOMBRE
 *   ENMASCARADO (3 primeras letras visibles + '*' para el resto); nunca el nombre completo de un tercero.
 * - El administrador (`options.isAdmin === true`) ve el dato exacto que cada usuario eligió como
 *   alias; en ausencia de alias, el dato disponible almacenado (nunca inventado ni reconstruido).
 * - Mantener separación estricta entre U.G. (`GUARDIA`) y U.S. (`US`): nunca mezclar plantillas.
 * - No ocultar nunca compañeros con servicio asignado en el cuadrante mensual o diario.
 * - Mantener completamente separado el enmascaramiento de descargas/impresión (cuadrantePrivacyMask.ts)
 *   de la visualización normal en pantalla.
 */

import { Empleo, Persona, ServicioDia, TipoServicio } from '../types/index.js';
import { ServicioDiaUS } from '../types/usTypes.js';
import {
  AliasBearingEntity,
  getApprovedVisibleAlias,
  getNeutralTemporaryAlias,
  resolveApprovedAlias,
} from './aliasHelper.js';

export function getPersonaUnit(
  persona?: Pick<Persona, 'tipoServicio' | 'grupo'> | null
): TipoServicio {
  if (!persona) return 'GUARDIA';
  return persona.tipoServicio === 'US' || persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
}

/**
 * Obtiene la etiqueta visible en pantalla para una persona en cuadrantes U.G. o U.S.
 * REGLAS (2026-12, idénticas para U.G. y U.S.):
 * - Si existe `alias` aprobado, devuelve EXACTAMENTE ese alias (administrador y ordinarios);
 *   jamás se sustituye por el nombre real almacenado en /personas.
 * - Si no hay alias aprobado:
 *   - ADMIN (`options.isAdmin === true`): devuelve el dato disponible (nombre histórico almacenado),
 *     sin inventar ni reconstruir alias.
 *   - Usuario ordinario (por defecto, fail-closed): NOMBRE ENMASCARADO
 *     (3 primeras letras visibles + '*' para el resto); nunca el nombre completo de un tercero.
 * - Si no hay dato identificativo utilizable, devuelve la denominación neutra («Usuario U.G.» / «Usuario U.S.»).
 */
export function getCuadranteDisplayAlias(
  entity?: (AliasBearingEntity & { empleo?: Empleo | string }) | null,
  tipoServicio: TipoServicio = 'GUARDIA',
  options?: { isAdmin?: boolean }
): string {
  const approved = resolveApprovedAlias(entity);
  if (approved) {
    return approved;
  }

  // U.G. y U.S. comparten exactamente la misma cadena de resolución.
  return getApprovedVisibleAlias(
    entity,
    tipoServicio === 'US' ? 'US' : 'GUARDIA',
    { isAdmin: options?.isAdmin === true }
  );
}

/**
 * Construye la plantilla completa de U.G. para visualización mensual:
 * - Aísla estrictamente personal de U.G. (excluye cualquier registro U.S.).
 * - Incluye a todo el personal con servicios asignados en el cuadrante aunque falte
 *   temporalmente algún registro en `/directorio_operativo` (evita que la matriz mensual
 *   colapse a un único usuario).
 * - Ordena ROL 1 primero, luego ROL 2, respetando `ordenRotacion` y desempatando por alias visible.
 * - Permite filtrar por rol y buscar por alias visible, rol o grupo.
 */
export function buildUnitRosterForMonthlyCuadranteUG(
  personas: ReadonlyArray<Persona>,
  servicios: ReadonlyArray<ServicioDia>,
  options?: {
    filtroEmpleo?: 'TODOS' | 'ROL 1' | 'ROL 2';
    busqueda?: string;
    isAdmin?: boolean;
  }
): Persona[] {
  const isAdmin = Boolean(options?.isAdmin);
  const ugPersonas = (personas || []).filter((p) => p && getPersonaUnit(p) === 'GUARDIA');
  const ugById = new Map<string, Persona>();
  ugPersonas.forEach((p) => ugById.set(p.id, p));

  const idsEnCuadrante = new Set<string>();
  const empleoInferidoPorId = new Map<string, Empleo>();

  const registerId = (personaId: string | undefined | null, empleo: Empleo) => {
    if (!personaId || typeof personaId !== 'string' || !personaId.trim()) return;
    idsEnCuadrante.add(personaId);
    if (!empleoInferidoPorId.has(personaId)) {
      empleoInferidoPorId.set(personaId, empleo);
    }
  };

  (servicios || []).forEach((s) => {
    s?.titulares?.rol1?.forEach((t) => {
      registerId(t?.personaIdReal, 'ROL 1');
      registerId(t?.personaIdOriginal, 'ROL 1');
    });
    s?.titulares?.rol2?.forEach((t) => {
      registerId(t?.personaIdReal, 'ROL 2');
      registerId(t?.personaIdOriginal, 'ROL 2');
    });
    registerId(s?.imaginarias?.rol1?.personaIdReal, 'ROL 1');
    registerId(s?.imaginarias?.rol1?.personaIdOriginal, 'ROL 1');
    registerId(s?.imaginarias?.rol2?.personaIdReal, 'ROL 2');
    registerId(s?.imaginarias?.rol2?.personaIdOriginal, 'ROL 2');
  });

  const rosterById = new Map<string, Persona>();

  // Se conserva SIEMPRE la plantilla U.G. activa conocida, aunque los
  // servicios cargados sean parciales (p. ej. sólo el cuadrante propio o una
  // lectura desde caché). La versión anterior, cuando había IDs en servicios,
  // descartaba a cualquier compañero que no apareciera en ellos: el cuadrante
  // podía mostrar a una persona y, a la vez, la permuta afirmar que no existía.
  // Los IDs asignados que falten en el directorio siguen teniendo respaldo
  // neutro sin PII; nunca se pierden por una proyección incompleta.
  ugPersonas.forEach((p) => {
    if (p.activo || idsEnCuadrante.has(p.id)) {
      rosterById.set(p.id, p);
    }
  });
  idsEnCuadrante.forEach((id) => {
    if (!rosterById.has(id)) {
      const neutral = getNeutralTemporaryAlias('GUARDIA');
      rosterById.set(id, {
        id,
        nombre: neutral,
        empleo: empleoInferidoPorId.get(id) || 'ROL 2',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        telefono: '',
        activo: true,
        notas: '',
        fechaCreacion: '',
        fechaActualizacion: '',
      });
    }
  });

  const sortByRotacionYAlias = (a: Persona, b: Persona) => {
    const ordA = a.ordenRotacion ?? 999;
    const ordB = b.ordenRotacion ?? 999;
    if (ordA !== ordB) return ordA - ordB;
    return getCuadranteDisplayAlias(a, 'GUARDIA', { isAdmin }).localeCompare(
      getCuadranteDisplayAlias(b, 'GUARDIA', { isAdmin }),
      'es'
    );
  };

  const baseList = Array.from(rosterById.values());
  const rol1 = baseList.filter((p) => p.empleo === 'ROL 1').sort(sortByRotacionYAlias);
  const rol2 = baseList.filter((p) => p.empleo !== 'ROL 1').sort(sortByRotacionYAlias);

  let lista = [...rol1, ...rol2];

  if (options?.filtroEmpleo && options.filtroEmpleo !== 'TODOS') {
    lista = lista.filter((p) => p.empleo === options.filtroEmpleo);
  }

  const q = (options?.busqueda || '').trim().toLowerCase();
  if (q) {
    lista = lista.filter((p) => {
      const displayAlias = getCuadranteDisplayAlias(p, 'GUARDIA', { isAdmin }).toLowerCase();
      const aliasRaw = typeof p.alias === 'string' ? p.alias.toLowerCase() : '';
      const nombreAdmin = isAdmin && typeof p.nombre === 'string' ? p.nombre.toLowerCase() : '';
      return (
        displayAlias.includes(q) ||
        aliasRaw.includes(q) ||
        nombreAdmin.includes(q) ||
        (p.empleo || '').toLowerCase().includes(q) ||
        (p.grupo || '').toLowerCase().includes(q)
      );
    });
  }

  return lista;
}

/**
 * Construye la plantilla completa de U.S. para visualización mensual:
 * - Aísla estrictamente personal de U.S. (excluye cualquier registro U.G.).
 * - Conserva a todo el personal U.S. del directorio y garantiza que ningún ID asignado en
 *   `serviciosUS` desaparezca aunque faltase temporalmente su proyección en `/directorio_operativo`.
 * - Ordena por `ordenRotacion` y desempata por alias visible (fail-closed), con paridad respecto a U.G.
 */
export function buildUnitRosterForMonthlyCuadranteUS(
  personasUS: ReadonlyArray<Persona>,
  serviciosUS: ReadonlyArray<ServicioDiaUS>,
  options?: {
    busqueda?: string;
    isAdmin?: boolean;
  }
): Persona[] {
  const isAdmin = Boolean(options?.isAdmin);
  const onlyUS = (personasUS || []).filter((p) => p && getPersonaUnit(p) === 'US');
  const rosterById = new Map<string, Persona>();
  onlyUS.forEach((p) => rosterById.set(p.id, p));

  const registerUSId = (personaId: string | undefined | null) => {
    if (!personaId || typeof personaId !== 'string' || !personaId.trim()) return;
    if (!rosterById.has(personaId)) {
      const neutral = getNeutralTemporaryAlias('US');
      rosterById.set(personaId, {
        id: personaId,
        nombre: neutral,
        empleo: 'ROL 2',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        telefono: '',
        activo: true,
        notas: '',
        fechaCreacion: '',
        fechaActualizacion: '',
      });
    }
  };

  (serviciosUS || []).forEach((s) => {
    s?.diurno?.titulares?.forEach((t) => {
      registerUSId(t?.personaIdReal);
      registerUSId(t?.personaIdOriginal);
    });
    s?.nocturno?.titulares?.forEach((t) => {
      registerUSId(t?.personaIdReal);
      registerUSId(t?.personaIdOriginal);
    });
    registerUSId(s?.imaginaria?.personaIdReal);
    registerUSId(s?.imaginaria?.personaIdOriginal);
    s?.presentes?.forEach((pr) => registerUSId(pr?.personaIdReal));
    s?.ausencias?.forEach((aus) => registerUSId(aus?.personaId));
  });

  const q = (options?.busqueda || '').trim().toLowerCase();
  return Array.from(rosterById.values())
    .filter((p) => {
      if (!q) return true;
      const visible = getCuadranteDisplayAlias(p, 'US', { isAdmin }).toLowerCase();
      const aliasRaw = typeof p.alias === 'string' ? p.alias.toLowerCase() : '';
      const nombreAdmin = isAdmin && typeof p.nombre === 'string' ? p.nombre.toLowerCase() : '';
      return (
        visible.includes(q) ||
        aliasRaw.includes(q) ||
        nombreAdmin.includes(q) ||
        (p.empleo || '').toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      const ordA = a.ordenRotacion !== undefined && a.ordenRotacion !== null ? a.ordenRotacion : 9999;
      const ordB = b.ordenRotacion !== undefined && b.ordenRotacion !== null ? b.ordenRotacion : 9999;
      if (ordA !== ordB) return ordA - ordB;
      return getCuadranteDisplayAlias(a, 'US', { isAdmin }).localeCompare(
        getCuadranteDisplayAlias(b, 'US', { isAdmin }),
        'es'
      );
    });
}

export interface DailyAssignedSlotUG {
  slotKey: 'rol1_1' | 'rol1_2' | 'rol2_1' | 'rol2_2' | 'rol1_imag' | 'rol2_imag';
  slotLabel: string;
  rol: 'ROL 1' | 'ROL 2';
  tipoSlot: 'TITULAR' | 'IMAGINARIA';
  horario: string;
  personaId: string | null;
  aliasVisible: string;
  tieneAliasAprobado: boolean;
  esUsuarioActual: boolean;
  cambiado: boolean;
}

/**
 * Extrae las asignaciones diarias de U.G. (titulares Rol 1/Rol 2 + imaginarias) resolviendo
 * exclusivamente personal de U.G. y su alias aprobado (o etiqueta neutra «Usuario U.G.»).
 */
export function extractDailyAssignedPersonnelUG(
  servicio: ServicioDia | undefined | null,
  personas: ReadonlyArray<Persona>,
  currentPersonaId?: string | null,
  options?: { isAdmin?: boolean; includeImaginarias?: boolean }
): DailyAssignedSlotUG[] {
  if (!servicio) return [];

  const ugMap = new Map<string, Persona>();
  (personas || []).forEach((p) => {
    if (p && getPersonaUnit(p) === 'GUARDIA') {
      ugMap.set(p.id, p);
    }
  });

  const buildEntry = (
    slotKey: DailyAssignedSlotUG['slotKey'],
    slotLabel: string,
    rol: 'ROL 1' | 'ROL 2',
    tipoSlot: 'TITULAR' | 'IMAGINARIA',
    slot?: { personaIdReal?: string; cambiado?: boolean } | null
  ): DailyAssignedSlotUG => {
    const personaId = slot?.personaIdReal || null;
    const persona = personaId ? ugMap.get(personaId) || null : null;
    const approvedAlias = resolveApprovedAlias(persona);
    const aliasVisible = personaId
      ? getCuadranteDisplayAlias(persona, 'GUARDIA', { isAdmin: options?.isAdmin })
      : 'Sin asignar';

    return {
      slotKey,
      slotLabel,
      rol,
      tipoSlot,
      horario: '08:00 a 08:00 (24h)',
      personaId,
      aliasVisible,
      tieneAliasAprobado: Boolean(approvedAlias),
      esUsuarioActual: Boolean(personaId && currentPersonaId && personaId === currentPersonaId),
      cambiado: Boolean(slot?.cambiado),
    };
  };

  const entries: DailyAssignedSlotUG[] = [
    buildEntry('rol1_1', 'ROL 1 (1)', 'ROL 1', 'TITULAR', servicio.titulares?.rol1?.[0]),
    buildEntry('rol1_2', 'ROL 1 (2)', 'ROL 1', 'TITULAR', servicio.titulares?.rol1?.[1]),
    buildEntry('rol2_1', 'ROL 2 (1)', 'ROL 2', 'TITULAR', servicio.titulares?.rol2?.[0]),
    buildEntry('rol2_2', 'ROL 2 (2)', 'ROL 2', 'TITULAR', servicio.titulares?.rol2?.[1]),
  ];

  if (options?.includeImaginarias) {
    if (servicio.imaginarias?.rol1?.personaIdReal) {
      entries.push(
        buildEntry('rol1_imag', 'Imaginaria ROL 1', 'ROL 1', 'IMAGINARIA', servicio.imaginarias.rol1)
      );
    }
    if (servicio.imaginarias?.rol2?.personaIdReal) {
      entries.push(
        buildEntry('rol2_imag', 'Imaginaria ROL 2', 'ROL 2', 'IMAGINARIA', servicio.imaginarias.rol2)
      );
    }
  }

  return entries;
}

export interface DailyAssignedSlotUS {
  slotKey: string;
  slotLabel: string;
  turno: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA' | 'PRESENTE';
  horario: string;
  personaId: string | null;
  aliasVisible: string;
  tieneAliasAprobado: boolean;
  esUsuarioActual: boolean;
  cambiado: boolean;
}

/**
 * Extrae las asignaciones diarias de U.S. (Diurno, Nocturno, Imaginaria y opcionalmente Presentes)
 * aplicando la misma cadena de resolución que U.G. (alias aprobado exacto, o enmascarado para
 * ordinario / dato disponible para admin, fail-closed por defecto).
 */
export function extractDailyAssignedPersonnelUS(
  servicioUS: ServicioDiaUS | undefined | null,
  personasUS: ReadonlyArray<Persona>,
  currentPersonaId?: string | null,
  options?: { includeImaginaria?: boolean; includePresentes?: boolean; isAdmin?: boolean }
): DailyAssignedSlotUS[] {
  if (!servicioUS) return [];

  const usMap = new Map<string, Persona>();
  (personasUS || []).forEach((p) => {
    if (p && getPersonaUnit(p) === 'US') {
      usMap.set(p.id, p);
    }
  });

  const buildEntry = (
    slotKey: string,
    slotLabel: string,
    turno: DailyAssignedSlotUS['turno'],
    horario: string,
    slot?: { personaIdReal?: string; cambiado?: boolean } | null
  ): DailyAssignedSlotUS => {
    const personaId = slot?.personaIdReal || null;
    const persona = personaId ? usMap.get(personaId) || null : null;
    const approvedAlias = resolveApprovedAlias(persona);
    const aliasVisible = personaId
      ? getCuadranteDisplayAlias(persona, 'US', { isAdmin: options?.isAdmin })
      : 'Sin asignar';

    return {
      slotKey,
      slotLabel,
      turno,
      horario,
      personaId,
      aliasVisible,
      tieneAliasAprobado: Boolean(approvedAlias),
      esUsuarioActual: Boolean(personaId && currentPersonaId && personaId === currentPersonaId),
      cambiado: Boolean(slot?.cambiado),
    };
  };

  const nocturnoHorario = servicioUS.esNocturnoProlongado
    ? '19:00 a 07:45 (12.75h)'
    : '19:00 a 07:00 (12h)';

  const entries: DailyAssignedSlotUS[] = [
    buildEntry('diurno_1', 'DIURNO (1)', 'DIURNO', '07:00 a 19:00 (12h)', servicioUS.diurno?.titulares?.[0]),
    buildEntry('diurno_2', 'DIURNO (2)', 'DIURNO', '07:00 a 19:00 (12h)', servicioUS.diurno?.titulares?.[1]),
    buildEntry('nocturno_1', 'NOCTURNO (1)', 'NOCTURNO', nocturnoHorario, servicioUS.nocturno?.titulares?.[0]),
    buildEntry('nocturno_2', 'NOCTURNO (2)', 'NOCTURNO', nocturnoHorario, servicioUS.nocturno?.titulares?.[1]),
  ];

  if (options?.includeImaginaria && servicioUS.imaginaria?.personaIdReal) {
    entries.push(
      buildEntry('imaginaria', 'IMAGINARIA', 'IMAGINARIA', '24h localizable', servicioUS.imaginaria)
    );
  }

  if (options?.includePresentes && Array.isArray(servicioUS.presentes)) {
    servicioUS.presentes.forEach((pr, idx) => {
      if (pr?.personaIdReal) {
        entries.push(
          buildEntry(`presente_${idx + 1}`, `PRESENTE (${idx + 1})`, 'PRESENTE', '07:30 a 14:30 (7h)', pr)
        );
      }
    });
  }

  return entries;
}

/**
 * Selecciona el mes inicial óptimo dentro del ciclo disponible:
 * 1. Si el mes actual (YYYY-MM) pertenece al ciclo y tiene servicios, lo elige.
 * 2. Si no, elige el primer mes del ciclo que tenga servicios cargados.
 * 3. En último caso, el primer mes del ciclo.
 */
export function selectInitialMonthKeyUG(
  servicios: ReadonlyArray<Pick<ServicioDia, 'fecha'>>,
  cycleKeys: ReadonlyArray<string>,
  todayDateStr?: string
): string {
  const fallback = cycleKeys[0] || '2026-09';
  if (!cycleKeys.length) return fallback;

  const mesesConServicios = new Set<string>();
  (servicios || []).forEach((s) => {
    if (typeof s?.fecha === 'string' && s.fecha.length >= 7) {
      mesesConServicios.add(s.fecha.slice(0, 7));
    }
  });

  const todayKey = (todayDateStr || new Date().toISOString()).slice(0, 7);
  if (cycleKeys.includes(todayKey) && mesesConServicios.has(todayKey)) {
    return todayKey;
  }

  const firstWithServices = cycleKeys.find((k) => mesesConServicios.has(k));
  if (firstWithServices) {
    return firstWithServices;
  }

  return fallback;
}
