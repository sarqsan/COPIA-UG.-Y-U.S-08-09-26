import React from 'react';
import { ShieldAlert, Wrench } from 'lucide-react';
import {
  MAINTENANCE_ADMIN_HINT,
  MAINTENANCE_MESSAGE,
  MAINTENANCE_TITLE,
  MAINTENANCE_USER_MESSAGE,
} from '../../constants/maintenance';

interface MaintenanceViewProps {
  /** Muestra el acceso discreto para administración. */
  onAdminAccess: () => void;
  /** En modo usuario autenticado, permite cerrar la sesión. */
  onLogout?: () => void;
  /** Variante compacta para una sesión ordinaria ya abierta. */
  authenticated?: boolean;
}

export const MaintenanceView: React.FC<MaintenanceViewProps> = ({
  onAdminAccess,
  onLogout,
  authenticated = false,
}) => {
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center px-5 py-10">
      <section
        role="status"
        aria-live="polite"
        className="w-full max-w-lg rounded-3xl border border-amber-400/30 bg-slate-900/95 p-7 sm:p-9 shadow-2xl shadow-black/40"
      >
        <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl border border-amber-300/40 bg-amber-400/10 text-amber-300">
          <Wrench className="h-8 w-8" aria-hidden="true" />
        </div>

        <div className="space-y-4 text-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-amber-400/30 bg-amber-400/10 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-amber-200">
            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
            Mantenimiento temporal
          </div>
          <h1 className="text-2xl font-black tracking-tight text-white sm:text-3xl">
            {MAINTENANCE_TITLE}
          </h1>
          <p className="text-sm leading-relaxed text-slate-300">
            {MAINTENANCE_MESSAGE}
          </p>
          {authenticated && (
            <p className="rounded-xl border border-slate-700 bg-slate-950/70 px-4 py-3 text-xs leading-relaxed text-slate-300">
              {MAINTENANCE_USER_MESSAGE}
            </p>
          )}
          <p className="text-xs text-slate-500">
            No se ha borrado información. Por favor, no reintentéis cambios hasta que finalice el mantenimiento.
          </p>
        </div>

        <div className="mt-7 flex flex-col gap-3">
          {authenticated && onLogout ? (
            <button
              type="button"
              onClick={onLogout}
              className="inline-flex w-full items-center justify-center rounded-xl border border-slate-600 bg-slate-800 px-4 py-2.5 text-sm font-semibold text-slate-100 transition hover:bg-slate-700"
            >
              Cerrar sesión
            </button>
          ) : (
            <button
              type="button"
              onClick={onAdminAccess}
              className="inline-flex w-full items-center justify-center rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-400 transition hover:border-slate-500 hover:text-slate-200"
            >
              {MAINTENANCE_ADMIN_HINT}
            </button>
          )}
        </div>
      </section>
    </main>
  );
};

export default MaintenanceView;
