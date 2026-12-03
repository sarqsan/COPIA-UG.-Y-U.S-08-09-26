import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Database,
  Info,
  RefreshCw,
  Clock,
  ListOrdered,
} from 'lucide-react';
import {
  getReadUsageSnapshot,
  type ReadUsageSnapshot,
} from '../../services/firestoreReadUsage';

const formatNumber = (n: number) => new Intl.NumberFormat('es-ES').format(n);

/**
 * Visor de consumo de lecturas Firestore.
 *
 * Muestra una ESTIMACIÓN propia de la aplicación, nunca una lectura oficial de
 * Cloud Monitoring ni un dato de facturación. No requiere credenciales ni IAM.
 */
export const ConsumoLecturasPanel: React.FC<{
  compact?: boolean;
  onOpenDetail?: () => void;
}> = ({ compact = false, onOpenDetail }) => {
  const [snapshot, setSnapshot] = useState<ReadUsageSnapshot>(() => getReadUsageSnapshot());
  const [autoRefresh, setAutoRefresh] = useState(true);

  const refresh = useCallback(() => {
    setSnapshot(getReadUsageSnapshot());
  }, []);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(refresh, 15000);
    return () => window.clearInterval(id);
  }, [autoRefresh, refresh]);

  // Nunca se suman documentos de listeners como si fueran lecturas nuevas:
  // Firestore factura principalmente cambios/documentos leídos, no cada aviso
  // de snapshot. El panel distingue consultas directas y actividad de escucha.
  const totalAprox = snapshot.billableOperationsEstimate;

  return (
    <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 space-y-4 lg:col-span-2">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-3 dark:border-slate-800">
        <div className="flex items-center gap-2">
          <Activity className="h-5 w-5 text-blue-600" />
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Consumo de lecturas Firestore (estimación)
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Contador propio de esta aplicación · estimación del dispositivo (isEstimate) · no oficial · no facturable
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-bold border cursor-pointer ${
              autoRefresh
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            {autoRefresh ? 'Actualización automática' : 'Actualización pausada'}
          </button>
          <button
            type="button"
            onClick={refresh}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Actualizar
          </button>
        </div>
      </div>

      <div className="p-3.5 rounded-2xl border border-blue-200 bg-blue-50 text-blue-950 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-100 text-xs leading-relaxed flex items-start gap-2">
        <Info className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p>
            Ventana operativa: desde las <strong>09:00 Europe/Madrid</strong> del{' '}
            <strong>{snapshot.windowStartLabel}</strong>. El día operativo actual es{' '}
            <strong className="font-mono">{snapshot.dayKey}</strong>.
          </p>
          {!compact && (
            <p>
              Las cifras son una <strong>estimación del navegador</strong>: no incluyen otros
              dispositivos, el servidor, la consola de Firebase ni la facturación de Google. La
              cuota gratuita oficial (50.000 lecturas/día) se renueva alrededor de medianoche del
              Pacífico, no a las 09:00 de Madrid.
            </p>
          )}
          {compact && (
            <p>
              Estimación local del navegador; no es consumo oficial ni facturación de Firestore.
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-2xl border border-slate-200 dark:border-slate-700">
          <span className="text-[11px] text-slate-500 block">Operaciones registradas</span>
          <span className="text-lg font-black text-slate-900 dark:text-white">
            {formatNumber(snapshot.operations)}
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5">
            Consultas/lecturas iniciadas en este navegador
          </span>
        </div>
        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-2xl border border-slate-200 dark:border-slate-700">
          <span className="text-[11px] text-slate-500 block">
            Documentos de consultas directas
          </span>
          <span className="text-lg font-black text-slate-900 dark:text-white">
            {formatNumber(snapshot.knownDocuments)}
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5">
            {formatNumber(snapshot.operationsWithoutDocumentCount)} consultas sin recuento ·{' '}
            {formatNumber(snapshot.listenerDocuments)} documentos vistos en listeners (no sumados)
          </span>
        </div>
        <div className="p-3 bg-amber-50 dark:bg-amber-950/30 rounded-2xl border border-amber-200 dark:border-amber-800">
          <span className="text-[11px] text-amber-800 dark:text-amber-300 block">
            Consultas directas estimadas
          </span>
          <span className="text-lg font-black text-amber-950 dark:text-amber-100">
            {formatNumber(totalAprox)}
          </span>
          <span className="text-[10px] text-amber-800/80 dark:text-amber-300/80 block mt-0.5">
            getDocs/getDoc de este navegador · no incluye listeners
          </span>
        </div>
      </div>

      {!compact && (
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200">
          <ListOrdered className="w-4 h-4 text-slate-500" />
          Desglose por fuente
        </div>
        {snapshot.bySource.length === 0 ? (
          <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50 text-xs text-slate-500 text-center dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-400">
            Todavía no se han registrado lecturas en esta ventana.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-700">
                  <th className="py-2 pr-3">Fuente</th>
                  <th className="py-2 pr-3">Operaciones</th>
                  <th className="py-2 pr-3">Documentos (consultas directas)</th>
                  <th className="py-2">Avisos listener</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.bySource.map((row) => (
                  <tr
                    key={row.source}
                    className="border-b border-slate-100 dark:border-slate-800 last:border-0"
                  >
                    <td className="py-2 pr-3 font-mono text-slate-700 dark:text-slate-300">
                      {row.source}
                    </td>
                    <td className="py-2 pr-3 font-bold text-slate-900 dark:text-white">
                      {formatNumber(row.operations)}
                    </td>
                    <td className="py-2 pr-3 text-slate-700 dark:text-slate-300">
                      {formatNumber(row.knownDocuments)}
                    </td>
                    <td className="py-2 text-slate-700 dark:text-slate-300">
                      {formatNumber(row.listenerEvents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      )}

      {compact && onOpenDetail && (
        <button
          type="button"
          onClick={onOpenDetail}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 px-3 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
        >
          <ListOrdered className="w-3.5 h-3.5" />
          Ver desglose completo en Ajustes
        </button>
      )}

      <div className="p-3 rounded-2xl border border-slate-200 bg-slate-50 text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300 flex items-start gap-2">
        <Database className="w-4 h-4 shrink-0 mt-0.5 text-slate-500" />
        <p>
          Para juzgar si el consumo es excesivo, compara esta estimación entre días y revisa las
          fuentes con más operaciones. Si el dato oficial es imprescindible, debe consultarse en
          Cloud Monitoring o en la consola de Firebase; este visor no los sustituye.
        </p>
      </div>

      {snapshot.operations > 2000 && (
        <div className="p-3 rounded-2xl border border-amber-300 bg-amber-50 text-xs text-amber-900 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <p>
            El número de operaciones registradas en esta ventana es elevado para una aplicación
            pequeña. Revisa las fuentes principales antes de seguir navegando. Los avisos de
            listeners no equivalen a lecturas facturadas: no los sumes a las consultas directas.
          </p>
        </div>
      )}
    </div>
  );
};
