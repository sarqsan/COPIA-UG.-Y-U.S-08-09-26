/**
 * Aviso diferenciado de acceso a datos operativos (panel de administración).
 * Distingue expresamente cuatro situaciones, sin datos personales:
 *   a) No existen documentos (consulta correcta y vacía).
 *   b) No se han podido consultar los documentos (conexión/disponibilidad).
 *   c) El acceso ha sido rechazado por las reglas de acceso (permisos).
 *   d) Error de conexión o configuración con la base de datos.
 * Nunca sustituye silenciosamente datos reales por datos ficticios.
 */
import React from 'react';
import { Inbox, ShieldAlert, CloudOff, Settings2, BellRing } from 'lucide-react';
import { useDataAccessDiagnostics, type DataAccessIssueKind } from '../../services/dataAccessDiagnostics';

const SOURCE_LABELS: Record<string, string> = {
  personas: 'Personal',
  cuentas: 'Cuentas de acceso',
  cuadrantes: 'Cuadrantes',
  solicitudes_cambio: 'Solicitudes / permutas',
  patrullas: 'Patrullas',
};

const KIND_META: Record<DataAccessIssueKind, { title: string; body: string }> = {
  'permission-denied': {
    title: 'Acceso rechazado por las reglas de acceso de la base de datos',
    body: 'La base de datos ha denegado la lectura a esta sesión (reglas/permisos). Los datos reales NO se han perdido: esta cuenta no puede leerlos ahora mismo.',
  },
  unavailable: {
    title: 'No se han podido consultar los documentos',
    body: 'La base de datos no responde o la conexión ha fallado. Los datos reales NO se han perdido por este motivo.',
  },
  misconfigured: {
    title: 'Error de conexión o configuración con la base de datos',
    body: 'El proyecto o la base configurados no atienden esta consulta (configuración, proyecto o base inexistente/no autorizada). Los datos reales NO se han perdido por este motivo.',
  },
};

export const DataAccessIssueBanner: React.FC<{ empty: boolean }> = ({ empty }) => {
  const issues = useDataAccessDiagnostics();

  if (issues.length > 0) {
    const kinds = new Set(issues.map((i) => i.kind));
    // Prioridad: configuración > permisos > conexión
    const kind: DataAccessIssueKind = kinds.has('misconfigured')
      ? 'misconfigured'
      : kinds.has('permission-denied')
        ? 'permission-denied'
        : 'unavailable';
    const meta = KIND_META[kind];
    const sources = issues.map((i) => SOURCE_LABELS[i.source] || i.source).join(', ');
    const tone =
      kind === 'permission-denied'
        ? 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200'
        : 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200';
    const Icon = kind === 'permission-denied' ? ShieldAlert : kind === 'misconfigured' ? Settings2 : CloudOff;

    return (
      <div role="alert" className={`p-4 rounded-2xl border text-xs leading-relaxed space-y-2 shadow-xs ${tone}`}>
        <p className="font-black uppercase tracking-wide flex items-center gap-2">
          <Icon className="w-4 h-4 shrink-0" />
          {meta.title}
        </p>
        <p>{meta.body}</p>
        <p>
          <strong>Fuentes afectadas:</strong> {sources}.
        </p>
        <p>
          No crees ni modifiques datos desde esta pantalla hasta restablecer el acceso: podrías sobrescribir
          o duplicar registros. Avisa al administrador del sistema.
        </p>
      </div>
    );
  }

  if (empty) {
    return (
      <div
        role="status"
        className="p-4 rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 text-xs text-slate-700 dark:text-slate-300 leading-relaxed space-y-1 shadow-xs"
      >
        <p className="font-black uppercase tracking-wide flex items-center gap-2">
          <Inbox className="w-4 h-4 shrink-0" />
          No hay documentos que mostrar
        </p>
        <p>
          La base de datos ha respondido correctamente, pero no se ha encontrado ningún registro de personal
          activo. Si esperabas ver cuentas, cuadrantes o solicitudes, avisa al administrador del sistema.
        </p>
      </div>
    );
  }

  return null;
};
