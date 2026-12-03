import React from 'react';
import { Cuenta, Persona } from '../../types';
import type { CuentaAuthStatusItem } from '../../services/authClientService';
import { Badge } from '../common/Badge';
import { formatFecha } from '../../utils/formatters';
import { getApellidoUG, getRolUG } from '../../utils/ugNomenclatura';
import {
  Shield,
  User,
  Power,
  Link,
  Pencil,
  Trash2,
  KeyRound,
  CheckCircle2,
  Clock,
  AlertTriangle,
  ShieldCheck,
  Ban,
} from 'lucide-react';
import { disambiguateVisibleLabels, maskDisplayName } from '../../utils/nameMask';

/** Etiqueta compartida para filas de cuenta: alias aprobado o nombre enmascarado. */
function resolveCuentaVisibleLabel(params: {
  cuenta: Cuenta;
  persona?: { nombre?: string | null; alias?: string | null } | null;
  personaNombre?: string | null;
}): string {
  const approvedAlias =
    (typeof params.persona?.alias === 'string' && params.persona.alias.trim()) ||
    (typeof params.cuenta.alias === 'string' && params.cuenta.alias.trim()) ||
    '';
  if (approvedAlias) return approvedAlias;
  const sourceName =
    (typeof params.persona?.nombre === 'string' && params.persona.nombre.trim()) ||
    (typeof params.personaNombre === 'string' && params.personaNombre.trim()) ||
    (typeof params.cuenta.nombre === 'string' ? params.cuenta.nombre.trim() : '');
  if (!sourceName) return '—';
  return maskDisplayName(sourceName);
}

/** Desambigua etiquetas repetidas preservando identificador; compartido escritorio/móvil. */
function buildCuentaVisibleLabels(params: {
  cuentas: Cuenta[];
  getPersona: (cuenta: Cuenta) => { nombre?: string | null; alias?: string | null } | null;
  getPersonaNombre: (cuenta: Cuenta) => string;
}): Map<string, string> {
  const labels = disambiguateVisibleLabels({
    items: params.cuentas,
    getLabel: (cuenta) =>
      resolveCuentaVisibleLabel({
        cuenta,
        persona: params.getPersona(cuenta),
        personaNombre: params.getPersonaNombre(cuenta),
      }),
    getId: (cuenta) => cuenta.uid,
  });
  const map = new Map<string, string>();
  params.cuentas.forEach((cuenta, index) => map.set(cuenta.uid, labels[index]));
  return map;
}

function canResetPasswordAction(cuenta: Cuenta, authStatus?: CuentaAuthStatusItem): boolean {
  if (!cuenta.activo) return false;
  if (authStatus?.authAccessCanResetPassword !== undefined) {
    return authStatus.authAccessCanResetPassword === true;
  }
  if (!authStatus) return false;
  return authStatus.passwordAuthStatus === 'ACTIVE';
}

function canActivateOrAssignAction(cuenta: Cuenta, authStatus?: CuentaAuthStatusItem): boolean {
  if (!cuenta.activo || !Boolean(authStatus)) return false;
  if (authStatus.authAccessCanActivateInitial !== undefined) {
    return authStatus.authAccessCanActivateInitial === true;
  }
  return authStatus.passwordAuthStatus !== 'ACTIVE';
}

interface CuentaTableProps {
  cuentas: Cuenta[];
  personas: Persona[];
  authStatusByUid?: Record<string, CuentaAuthStatusItem>;
  /** Distingue carga real, error de consulta y respuesta sin esa cuenta. */
  authStatusState?: 'loading' | 'error' | 'ready';
  selectedForBatch?: Set<string>;
  onToggleSelectForBatch?: (cuentaUid: string) => void;
  onToggleActive: (cuenta: Cuenta) => void;
  onEditCuenta: (cuenta: Cuenta) => void;
  onDeleteCuenta: (cuenta: Cuenta) => void;
  onAssignPassword?: (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => void;
  onResetPassword?: (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => void;
  onInitialActivation?: (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => void;
  onDiagnosticoAuth?: (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => void;
  onToggleSuspension?: (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => void;
}

export const CuentaTable: React.FC<CuentaTableProps> = ({
  cuentas,
  personas,
  authStatusByUid = {},
  authStatusState = 'ready',
  selectedForBatch,
  onToggleSelectForBatch,
  onToggleActive,
  onEditCuenta,
  onDeleteCuenta,
  onAssignPassword,
  onResetPassword,
  onInitialActivation,
  onDiagnosticoAuth,
  onToggleSuspension,
}) => {
  const getPersonaNombre = (personaId: string | null) => {
    if (!personaId) return null;
    const p = personas.find((x) => x.id === personaId);
    return p ? `${getApellidoUG(p)} (${getRolUG(p.empleo)})` : 'Persona no encontrada';
  };

  const visibleLabelsByUid = React.useMemo(
    () =>
      buildCuentaVisibleLabels({
        cuentas,
        getPersona: (cuenta) =>
          cuenta.personaId ? personas.find((x) => x.id === cuenta.personaId) || null : null,
        getPersonaNombre: (cuenta) => getPersonaNombre(cuenta.personaId) || '',
      }),
    // getPersonaNombre depende sólo de personas; recalcúlese también con cuentas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cuentas, personas]
  );

  const renderSuspensionBadge = (cuenta: Cuenta) =>
    cuenta.accesoSuspendido === true ? (
      <span
        id={`badge-acceso-suspendido-${cuenta.uid}`}
        title={
          cuenta.accesoSuspensionMotivo
            ? `Acceso suspendido desde ${cuenta.accesoSuspensionFecha || '—'}. Motivo: ${cuenta.accesoSuspensionMotivo}`
            : 'Acceso suspendido administrativamente. La cuenta se conserva íntegra; el titular no puede iniciar sesión.'
        }
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:ring-rose-800"
      >
        <Ban className="w-3 h-3" />
        Acceso suspendido
      </span>
    ) : null;

  const renderAuthStatusBadges = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    const suspensionBadge = renderSuspensionBadge(cuenta);
    if (!cuenta.activo) {
      return (
        <div className="flex flex-wrap items-center gap-1">
          {suspensionBadge}
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
            Cuenta desactivada
          </span>
        </div>
      );
    }

    if (!authStatus) {
      if (authStatusState === 'loading') {
        return (
          <div className="flex flex-wrap items-center gap-1">
            {suspensionBadge}
            <span
              role="status"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
            >
              <Clock className="w-3 h-3 animate-pulse" />
              Consultando estado...
            </span>
          </div>
        );
      }
      if (authStatusState === 'error') {
        return (
          <div className="flex flex-wrap items-center gap-1">
            {suspensionBadge}
            <span
              title="No se pudo consultar el estado real de acceso. Usa «Actualizar estado» para reintentar."
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
            >
              <AlertTriangle className="w-3 h-3" />
              Estado no disponible
            </span>
          </div>
        );
      }
      return (
        <div className="flex flex-wrap items-center gap-1">
          {suspensionBadge}
          <span
            title="La respuesta del servidor no incluyó esta cuenta. Actualiza el estado para reintentarlo."
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
          >
            Sin datos de acceso
          </span>
        </div>
      );
    }

    return (
      <div className="flex flex-wrap items-center gap-1">
        {suspensionBadge}
        {authStatus.passwordAuthStatus === 'ACTIVE' && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
            <CheckCircle2 className="w-3 h-3" />
            Usuario + Contraseña activo
          </span>
        )}
        {authStatus.passwordAuthStatus === 'PENDING' && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
            <Clock className="w-3 h-3" />
            Pendiente de activar
          </span>
        )}
        {authStatus.passwordAuthStatus === 'LEGACY_UNVERIFIED' && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-yellow-100 text-yellow-800 dark:bg-yellow-950/60 dark:text-yellow-300">
            <AlertTriangle className="w-3 h-3" />
            Vínculo previo sin verificar
          </span>
        )}
        {authStatus.hasGoogleRecoveryLink && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300">
            Google recuperación vinculado
          </span>
        )}
        {authStatus.requiereCambioCredenciales && authStatus.passwordAuthStatus === 'ACTIVE' && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300">
            1er acceso pendiente
          </span>
        )}
        {authStatus.hasLegacyEmailFormat && (
          <span
            title={`Formato técnico anterior (${authStatus.emailAlmacenado || 'vacío'}) → se unificará a ${authStatus.canonicalTechnicalEmail} al activar`}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-100 text-purple-800 dark:bg-purple-950/60 dark:text-purple-300"
          >
            Formato antiguo
          </span>
        )}
      </div>
    );
  };

  return (
    <div id="cuentas-table-container" className="space-y-4">
      {/* Desktop Table */}
      <div className="hidden overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800 dark:bg-slate-900 md:block">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-100 bg-slate-50/75 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
            <tr>
              {onToggleSelectForBatch && <th className="pl-4 pr-2 py-3.5 w-8">Lote</th>}
              <th className="px-4 py-3.5">Cuenta / Usuario</th>
              <th className="px-3 py-3.5">Rol / Perfil</th>
              <th className="px-3 py-3.5">Estado de Acceso (Zero-IAM)</th>
              <th className="px-3 py-3.5">Estado</th>
              <th className="px-3 py-3.5">Último Acceso</th>
              <th className="px-4 py-3.5 text-right">Acciones</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {cuentas.map((cuenta) => {
              const personaNombre = getPersonaNombre(cuenta.personaId);
              const pVinculada = cuenta.personaId
                ? personas.find((x) => x.id === cuenta.personaId)
                : null;
              const displayName =
                visibleLabelsByUid.get(cuenta.uid) ||
                (pVinculada
                  ? getApellidoUG(pVinculada)
                  : cuenta.nombre.startsWith('Administrador')
                    ? cuenta.nombre
                    : getApellidoUG(cuenta.nombre));

              const authStatus = authStatusByUid[cuenta.uid];
              const userHandle = authStatus?.username || cuenta.username || cuenta.uid;
              const canSelectBatch =
                Boolean(onToggleSelectForBatch) &&
                cuenta.activo &&
                authStatus &&
                authStatus.passwordAuthStatus !== 'ACTIVE';
              const isSelected = Boolean(selectedForBatch?.has(cuenta.uid));
              // Sin estado conocido no se ofrecen acciones de activación: la
              // cuenta podría estar activa y duplicar credenciales o vínculos.
              const needsActivation = canActivateOrAssignAction(cuenta, authStatus);
              const canResetPassword = canResetPasswordAction(cuenta, authStatus);

              return (
                <tr
                  key={cuenta.uid}
                  id={`row-cuenta-${cuenta.uid}`}
                  className="transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                >
                  {onToggleSelectForBatch && (
                    <td className="pl-4 pr-2 py-3.5">
                      <input
                        type="checkbox"
                        disabled={!canSelectBatch}
                        checked={isSelected}
                        onChange={() => canSelectBatch && onToggleSelectForBatch(cuenta.uid)}
                        title={
                          canSelectBatch
                            ? 'Seleccionar para activación por lote'
                            : 'Ya activa o deshabilitada'
                        }
                        className="h-4 w-4 rounded border-slate-300 disabled:opacity-30 cursor-pointer"
                      />
                    </td>
                  )}

                  {/* Nombre y Usuario */}
                  <td className="px-4 py-3.5">
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200 shrink-0">
                        {cuenta.rol === 'ADMIN' ? (
                          <Shield className="h-4 w-4 text-purple-600" />
                        ) : (
                          <User className="h-4 w-4 text-slate-500" />
                        )}
                      </div>
                      <div>
                        <p className="font-bold text-slate-900 dark:text-white">{displayName}</p>
                        <p className="text-[11px] text-slate-500 font-mono">
                          usuario: <strong className="text-slate-700 dark:text-slate-300">{userHandle}</strong>
                        </p>
                      </div>
                    </div>
                  </td>

                  {/* Rol y Persona */}
                  <td className="px-3 py-3.5">
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5">
                        <Badge tipo="rol" valor={cuenta.rol} />
                        {authStatus?.empleo && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                            {authStatus.empleo}
                          </span>
                        )}
                      </div>
                      {personaNombre ? (
                        <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                          <Link className="h-3 w-3 text-blue-500 shrink-0" />
                          <span>{personaNombre}</span>
                        </div>
                      ) : (
                        <span className="text-[11px] text-slate-400 italic">
                          Cuenta independiente (Admin)
                        </span>
                      )}
                    </div>
                  </td>

                  {/* Estado de acceso Zero-IAM */}
                  <td className="px-3 py-3.5">{renderAuthStatusBadges(cuenta, authStatus)}</td>

                  {/* Estado Cuenta */}
                  <td className="px-3 py-3.5">
                    <Badge tipo="estado" valor={cuenta.activo} />
                  </td>

                  {/* Último Acceso */}
                  <td className="px-3 py-3.5 font-mono text-slate-500 text-[11px]">
                    {formatFecha(cuenta.ultimoAcceso)}
                  </td>

                  {/* Acciones */}
                  <td className="px-4 py-3.5 text-right">
                    <div className="flex items-center justify-end gap-1.5 flex-wrap">
                      {onAssignPassword && needsActivation && (
                        <button
                          id={`btn-asignar-password-${cuenta.uid}`}
                          type="button"
                          onClick={() => onAssignPassword(cuenta, authStatus)}
                          title="Asignar contraseña temporal: generada automáticamente o elegida por administración. El usuario deberá cambiarla en su primer acceso."
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-bold text-white hover:bg-emerald-700 transition cursor-pointer shadow-2xs"
                        >
                          <KeyRound className="h-3.5 w-3.5" />
                          <span>Asignar contraseña</span>
                        </button>
                      )}

                      {onInitialActivation && needsActivation && (
                        <button
                          id={`btn-activacion-inicial-${cuenta.uid}`}
                          type="button"
                          onClick={() => onInitialActivation(cuenta, authStatus)}
                          title="Primer acceso histórico: identificador y contraseña iniciales (apellido + rol). Solo para cuentas de plantilla nunca activadas."
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 transition cursor-pointer"
                        >
                          <KeyRound className="h-3 w-3" />
                          <span>Primer acceso (apellido+rol)</span>
                        </button>
                      )}

                      {onDiagnosticoAuth && (
                        <button
                          type="button"
                          onClick={() => onDiagnosticoAuth(cuenta, authStatus)}
                          title="Verificar contra Firebase Authentication con token OAuth2 del propietario (solo lectura)"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 transition cursor-pointer"
                        >
                          <ShieldCheck className="h-3 w-3" />
                          <span>Verificar Auth</span>
                        </button>
                      )}

                      {onResetPassword && canResetPassword && (
                        <button
                          id={`btn-restablecer-password-${cuenta.uid}`}
                          type="button"
                          onClick={() => onResetPassword(cuenta, authStatus)}
                          title="Restablecer contraseña sobre la identidad EXISTENTE (usuario, UID y vínculos preservados)"
                          className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-300 transition cursor-pointer"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          <span>Restablecer contraseña</span>
                        </button>
                      )}

                      {onToggleSuspension &&
                        (cuenta.accesoSuspendido === true ? (
                          <button
                            id={`btn-reactivar-acceso-${cuenta.uid}`}
                            type="button"
                            onClick={() => onToggleSuspension(cuenta, authStatus)}
                            title="Reactivar el acceso sin recrear la cuenta: conserva UID, rol, unidad, personaId, relaciones e históricos"
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50/80 px-2 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300 transition cursor-pointer"
                          >
                            <Power className="h-3.5 w-3.5" />
                            <span>Reactivar acceso</span>
                          </button>
                        ) : (
                          <button
                            id={`btn-suspender-acceso-${cuenta.uid}`}
                            type="button"
                            onClick={() => onToggleSuspension(cuenta, authStatus)}
                            title="Suspender el acceso conservando la cuenta íntegra (UID, rol, unidad, personaId, relaciones, cuadrantes, servicios e históricos). No se puede iniciar sesión hasta la reactivación."
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-300 bg-rose-50/80 px-2 py-1 text-xs font-semibold text-rose-800 hover:bg-rose-100 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300 transition cursor-pointer"
                          >
                            <Ban className="h-3.5 w-3.5" />
                            <span>Suspender acceso</span>
                          </button>
                        ))}

                      <button
                        id={`btn-edit-cuenta-${cuenta.uid}`}
                        onClick={() => onEditCuenta(cuenta)}
                        title="Modificar metadatos de la cuenta"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 transition cursor-pointer shadow-2xs"
                      >
                        <Pencil className="h-3.5 w-3.5 text-blue-500" />
                        <span>Editar</span>
                      </button>

                      <button
                        id={`btn-toggle-cuenta-${cuenta.uid}`}
                        onClick={() => onToggleActive(cuenta)}
                        title={cuenta.activo ? 'Desactivar acceso a la cuenta' : 'Activar cuenta'}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold transition cursor-pointer ${
                          cuenta.activo
                            ? 'bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-950/50 dark:text-amber-300'
                            : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:text-emerald-300'
                        }`}
                      >
                        <Power className="h-3.5 w-3.5" />
                        <span>{cuenta.activo ? 'Desactivar' : 'Reactivar'}</span>
                      </button>

                      <button
                        id={`btn-delete-cuenta-${cuenta.uid}`}
                        onClick={() => onDeleteCuenta(cuenta)}
                        title="Desactivar / eliminar cuenta"
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50/50 px-2 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950 transition cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile Card View */}
      <div className="grid grid-cols-1 gap-3 md:hidden">
        {cuentas.map((cuenta) => {
          const personaNombre = getPersonaNombre(cuenta.personaId);
          const pVinculada = cuenta.personaId
            ? personas.find((x) => x.id === cuenta.personaId)
            : null;
          const displayName =
            visibleLabelsByUid.get(cuenta.uid) ||
            (pVinculada
              ? getApellidoUG(pVinculada)
              : cuenta.nombre.startsWith('Administrador')
                ? cuenta.nombre
                : getApellidoUG(cuenta.nombre));
          const authStatus = authStatusByUid[cuenta.uid];
          const userHandle = authStatus?.username || cuenta.username || cuenta.uid;
          const needsActivation = canActivateOrAssignAction(cuenta, authStatus);
          const canResetPassword = canResetPasswordAction(cuenta, authStatus);

          return (
            <div
              key={cuenta.uid}
              id={`card-cuenta-mobile-${cuenta.uid}`}
              className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h4 className="font-bold text-slate-900 dark:text-white text-sm">{displayName}</h4>
                  <p className="text-xs text-slate-500 font-mono">Usuario: {userHandle}</p>
                </div>
                <Badge tipo="rol" valor={cuenta.rol} size="sm" />
              </div>

              <div>{renderAuthStatusBadges(cuenta, authStatus)}</div>

              <div className="space-y-1 rounded-xl bg-slate-50 p-2.5 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Vinculación:</span>
                  <span className="font-semibold text-slate-800 dark:text-slate-200">
                    {personaNombre || 'Admin independiente'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Último acceso:</span>
                  <span className="font-mono text-[11px]">{formatFecha(cuenta.ultimoAcceso)}</span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tipo="estado" valor={cuenta.activo} size="sm" />
                  {renderSuspensionBadge(cuenta)}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {onAssignPassword && needsActivation && (
                    <button
                      type="button"
                      onClick={() => onAssignPassword(cuenta, authStatus)}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-bold text-white flex items-center gap-1"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>Asignar contraseña</span>
                    </button>
                  )}

                  {onInitialActivation && needsActivation && (
                    <button
                      type="button"
                      onClick={() => onInitialActivation(cuenta, authStatus)}
                      className="rounded-lg border border-emerald-300 bg-emerald-50 px-2 py-1.5 text-[11px] font-semibold text-emerald-800 flex items-center gap-1"
                    >
                      <KeyRound className="w-3 h-3" />
                      <span>Primer acceso (apellido+rol)</span>
                    </button>
                  )}

                  {onDiagnosticoAuth && (
                    <button
                      type="button"
                      onClick={() => onDiagnosticoAuth(cuenta, authStatus)}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-[11px] font-semibold text-slate-700 flex items-center gap-1 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                    >
                      <ShieldCheck className="w-3 h-3" />
                      <span>Verificar Auth</span>
                    </button>
                  )}

                  {onResetPassword && canResetPassword && (
                    <button
                      type="button"
                      onClick={() => onResetPassword(cuenta, authStatus)}
                      className="rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1.5 text-xs font-bold text-indigo-700 flex items-center gap-1 dark:border-indigo-900 dark:bg-indigo-950 dark:text-indigo-300"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Restablecer contraseña</span>
                    </button>
                  )}

                  {onToggleSuspension &&
                    (cuenta.accesoSuspendido === true ? (
                      <button
                        id={`btn-reactivar-acceso-mobile-${cuenta.uid}`}
                        type="button"
                        onClick={() => onToggleSuspension(cuenta, authStatus)}
                        className="rounded-lg border border-emerald-300 bg-emerald-50 px-2 py-1.5 text-xs font-bold text-emerald-800 flex items-center gap-1 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300"
                      >
                        <Power className="w-3.5 h-3.5" />
                        <span>Reactivar acceso</span>
                      </button>
                    ) : (
                      <button
                        id={`btn-suspender-acceso-mobile-${cuenta.uid}`}
                        type="button"
                        onClick={() => onToggleSuspension(cuenta, authStatus)}
                        className="rounded-lg border border-rose-300 bg-rose-50 px-2 py-1.5 text-xs font-bold text-rose-800 flex items-center gap-1 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-300"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>Suspender acceso</span>
                      </button>
                    ))}

                  <button
                    onClick={() => onEditCuenta(cuenta)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 flex items-center gap-1"
                  >
                    <Pencil className="w-3.5 h-3.5 text-blue-500" />
                    <span>Editar</span>
                  </button>

                  <button
                    onClick={() => onToggleActive(cuenta)}
                    className={`rounded-lg px-2.5 py-1.5 text-xs font-bold ${
                      cuenta.activo
                        ? 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                        : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                    }`}
                  >
                    {cuenta.activo ? 'Desactivar' : 'Reactivar'}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
