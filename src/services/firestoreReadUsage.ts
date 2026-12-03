/**
 * Estimación local de lecturas de Firestore de ESTA aplicación.
 *
 * IMPORTANTE:
 * - Es una estimación de operaciones de lectura iniciadas por este navegador.
 * - NO es una lectura oficial de Cloud Monitoring ni un dato de facturación.
 * - No incluye lecturas de otros dispositivos, del servidor, copias de
 *   tráfico de servidor, consolas de Firebase ni tareas de mantenimiento de Google.
 * - Una consulta puede facturar 0, 1 o muchos documentos; aquí se contabiliza
 *   la operación y, cuando el SDK la expone, el tamaño del resultado.
 *
 * La ventana es operativa y propia: 09:00–09:00 Europe/Madrid.
 */
import { getReadUsageDayKey, getReadUsageWindow, formatMadridDateTime } from './readUsageWindow';

export type ReadOperationKind =
  | 'getDocs'
  | 'getDoc'
  | 'onSnapshot'
  | 'server-directory'
  | 'server-query';

export interface ReadUsageEntry {
  source: string;
  kind: ReadOperationKind;
  /** Documentos devueltos cuando se conoce; null si solo se conoce la operación. */
  documents: number | null;
  at: number;
}

export interface ReadUsageSnapshot {
  dayKey: string;
  windowStartIso: string;
  windowEndIso: string;
  windowStartLabel: string;
  /** Operaciones de lectura/escucha iniciadas por este navegador. */
  operations: number;
  /** Documentos observados en consultas directas (no incluye listeners). */
  knownDocuments: number;
  operationsWithoutDocumentCount: number;
  /** Eventos de listeners: no equivalen a lecturas facturadas. */
  listenerEvents: number;
  listenerDocuments: number;
  /** Consultas directas + operaciones sin recuento; nunca suma listeners. */
  billableOperationsEstimate: number;
  bySource: Array<{
    source: string;
    operations: number;
    knownDocuments: number;
    listenerEvents: number;
  }>;
  recent: ReadUsageEntry[];
  isEstimate: true;
  officialBilling: false;
}

const STORAGE_KEY = 'app_firestore_read_usage_v1';
const MAX_ENTRIES = 2000;
const MAX_RECENT = 25;

let entries: ReadUsageEntry[] = [];
let loaded = false;

const load = () => {
  if (loaded) return;
  loaded = true;
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      entries = parsed.filter(
        (e) => e && typeof e.source === 'string' && typeof e.at === 'number'
      );
    }
  } catch {
    entries = [];
  }
};

const persist = () => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // Almacenamiento no disponible o lleno: la estimación sigue en memoria.
  }
};

const pruneToCurrentWindow = () => {
  const { start } = getReadUsageWindow();
  entries = entries.filter((e) => e.at >= start.getTime());
};

/** Registra una operación de lectura. No debe interrumpir nunca la operación real. */
export const recordFirestoreRead = (
  source: string,
  kind: ReadOperationKind,
  documents: number | null = null,
  at: number = Date.now()
): void => {
  try {
    load();
    pruneToCurrentWindow();
    entries.push({
      source: String(source || 'desconocido').slice(0, 80),
      kind,
      documents: Number.isFinite(documents as number) ? Math.max(0, Number(documents)) : null,
      at,
    });
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
    persist();
  } catch {
    // El visor nunca puede romper la lectura de datos.
  }
};

export const getReadUsageSnapshot = (now: Date = new Date()): ReadUsageSnapshot => {
  load();
  pruneToCurrentWindow();
  const window = getReadUsageWindow(now);
  const bySourceMap = new Map<
    string,
    { operations: number; knownDocuments: number; listenerEvents: number }
  >();
  let knownDocuments = 0;
  let operationsWithoutDocumentCount = 0;
  let listenerEvents = 0;
  let listenerDocuments = 0;
  let directOperations = 0;

  for (const e of entries) {
    const bucket = bySourceMap.get(e.source) || {
      operations: 0,
      knownDocuments: 0,
      listenerEvents: 0,
    };
    bucket.operations += 1;
    if (e.kind === 'onSnapshot') {
      listenerEvents += 1;
      bucket.listenerEvents += 1;
      if (e.documents !== null) listenerDocuments += e.documents;
    } else {
      directOperations += 1;
      if (e.documents === null) {
        operationsWithoutDocumentCount += 1;
      } else {
        bucket.knownDocuments += e.documents;
        knownDocuments += e.documents;
      }
    }
    bySourceMap.set(e.source, bucket);
  }

  return {
    dayKey: window.dayKey,
    windowStartIso: window.start.toISOString(),
    windowEndIso: window.end.toISOString(),
    windowStartLabel: formatMadridDateTime(window.start),
    operations: entries.length,
    knownDocuments,
    operationsWithoutDocumentCount,
    listenerEvents,
    listenerDocuments,
    billableOperationsEstimate: directOperations,
    bySource: Array.from(bySourceMap.entries())
      .map(([source, v]) => ({ source, ...v }))
      .sort((a, b) => b.operations - a.operations || a.source.localeCompare(b.source)),
    recent: entries.slice(-MAX_RECENT).reverse(),
    isEstimate: true,
    officialBilling: false,
  };
};

export const resetReadUsageForTests = (): void => {
  entries = [];
  loaded = true;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignorado.
    }
  }
};

export const READ_USAGE_STORAGE_KEY = STORAGE_KEY;
export const readUsageDayKey = getReadUsageDayKey;
