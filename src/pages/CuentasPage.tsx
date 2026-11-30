import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Cuenta, Persona, RolUsuario } from '../types';
import { CuentaTable } from '../components/cuentas/CuentaTable';
import { CuentaModal, type CuentaModalSaveData } from '../components/cuentas/CuentaModal';
import { CompartirEnlaceAltaModal } from '../components/cuentas/CompartirEnlaceAltaModal';
import {
  EntregaCredencialTemporalModal,
  type CredencialTemporalItem,
  type IncidenciaActivacionItem,
} from '../components/cuentas/EntregaCredencialTemporalModal';
import { Modal } from '../components/common/Modal';
import {
  KeyRound,
  Plus,
  Shield,
  AlertCircle,
  Link2,
  Trash2,
  RefreshCw,
  CheckCircle2,
  Clock,
  ShieldCheck,
  AlertTriangle,
  Layers,
  HelpCircle,
  Lock,
} from 'lucide-react';
import { useAuth } from '../firebase/context';
import { asegurarCuentasParaPersonas } from '../services/cuentasService';
import {
  activarAccesoCuentaAdmin,
  activarAccesoLoteAdmin,
  obtenerEstadoAuthCuentasAdmin,
  type AccountAuthGroup,
  type CuentaAuthStatusItem,
  type EstadoAuthCuentasResponse,
} from '../services/authClientService';
import { validateStrongPassword, MIN_PASSWORD_LENGTH } from '../utils/passwordPolicy';

interface CuentasPageProps {
  cuentas: Cuenta[];
  personas: Persona[];
  onCreateCuenta: (data: CuentaModalSaveData) => Promise<{
    temporaryPassword?: string;
    cuenta?: Cuenta;
    empleo?: string;
  } | void>;
  onUpdateCuenta?: (uid: string, data: CuentaModalSaveData) => Promise<void>;
  onDeleteCuenta?: (cuenta: Cuenta) => Promise<void>;
  onToggleActive: (cuenta: Cuenta) => Promise<void>;
  onRefreshCuentas?: () => Promise<void>;
}

export const CuentasPage: React.FC<CuentasPageProps> = ({
  cuentas,
  personas,
  onCreateCuenta,
  onUpdateCuenta,
  onDeleteCuenta,
  onToggleActive,
  onRefreshCuentas,
}) => {
  const { currentCuenta, isGoogleRecoverySession } = useAuth();

  const [modalOpen, setModalOpen] = useState(false);
  const [cuentaToEdit, setCuentaToEdit] = useState<Cuenta | null>(null);
  const [enlaceModalOpen, setEnlaceModalOpen] = useState(false);
  const [cuentaToDelete, setCuentaToDelete] = useState<Cuenta | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);

  // Filtros
  const [filterGroup, setFilterGroup] = useState<'TODOS' | AccountAuthGroup>('TODOS');
  const [filterAuthState, setFilterAuthState] = useState<
    'TODOS' | 'PENDING' | 'ACTIVE' | 'GOOGLE' | 'LEGACY_FORMAT'
  >('TODOS');

  // Estado real Zero-IAM desde /api/admin/cuentas/estado-auth
  const [authStatusData, setAuthStatusData] = useState<EstadoAuthCuentasResponse | null>(null);
  const [loadingAuthStatus, setLoadingAuthStatus] = useState(false);
  const [authStatusError, setAuthStatusError] = useState<string | null>(null);

  // Selección de lote
  const [selectedBatchUids, setSelectedBatchUids] = useState<Set<string>>(new Set());
  const [batchRunning, setBatchRunning] = useState(false);

  // Modal de activación individual
  const [activationTarget, setActivationTarget] = useState<{
    cuenta: Cuenta;
    authStatus?: CuentaAuthStatusItem;
  } | null>(null);
  const [activationMode, setActivationMode] = useState<
    'GENERATE_TEMP' | 'MANUAL_TEMP' | 'ADMIN_SELF_PASSWORD' | 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
  >('GENERATE_TEMP');
  const [manualPassword, setManualPassword] = useState('');
  const [confirmManualPassword, setConfirmManualPassword] = useState('');
  const [existingPasswordForLink, setExistingPasswordForLink] = useState('');
  const [activatingSingle, setActivatingSingle] = useState(false);
  const [activationError, setActivationError] = useState<string | null>(null);
  const [activationCollisionGuidance, setActivationCollisionGuidance] = useState<string | null>(null);

  // Modal efímero de entrega controlada de contraseñas temporales (solo memoria)
  const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
  const [ephemeralCredentials, setEphemeralCredentials] = useState<CredencialTemporalItem[]>([]);
  const [ephemeralIncidents, setEphemeralIncidents] = useState<IncidenciaActivacionItem[]>([]);

  // Modal informativo de recuperación ante contraseña olvidada
  const [recoveryHelpTarget, setRecoveryHelpTarget] = useState<{
    cuenta: Cuenta;
    authStatus?: CuentaAuthStatusItem;
  } | null>(null);

  const loadAuthStatus = useCallback(async () => {
    setLoadingAuthStatus(true);
    setAuthStatusError(null);
    try {
      const res = await obtenerEstadoAuthCuentasAdmin();
      if (!res.success) {
        setAuthStatusError(res.error || 'No se pudo cargar el estado real de acceso.');
      } else {
        setAuthStatusData(res);
      }
    } finally {
      setLoadingAuthStatus(false);
    }
  }, []);

  useEffect(() => {
    loadAuthStatus();
  }, [loadAuthStatus, cuentas.length]);

  const authStatusByUid = useMemo(() => {
    const map: Record<string, CuentaAuthStatusItem> = {};
    (authStatusData?.cuentas || []).forEach((item) => {
      map[item.cuentaUid] = item;
    });
    return map;
  }, [authStatusData]);

  const ownAdminAuthStatus = currentCuenta ? authStatusByUid[currentCuenta.uid] : undefined;
  const showSelfAdminGoogleBanner = Boolean(
    currentCuenta?.rol === 'ADMIN' &&
      (isGoogleRecoverySession || authStatusData?.currentAdminSession?.isGoogleRecoverySession) &&
      ownAdminAuthStatus &&
      ownAdminAuthStatus.passwordAuthStatus !== 'ACTIVE'
  );

  const personasSinCuenta = useMemo(() => {
    const linkedPersonaIds = new Set(
      (cuentas || []).map((c) => c.personaId).filter((id): id is string => Boolean(id))
    );
    return (personas || []).filter((p) => p.activo && !linkedPersonaIds.has(p.id));
  }, [cuentas, personas]);

  const cuentasFiltradas = useMemo(() => {
    return (cuentas || []).filter((c) => {
      const st = authStatusByUid[c.uid];
      if (filterGroup !== 'TODOS') {
        const grp: AccountAuthGroup =
          st?.grupoAcceso || (c.rol === 'ADMIN' ? 'ADMIN' : 'OTRO');
        if (grp !== filterGroup) return false;
      }
      if (filterAuthState === 'PENDING') {
        if (!c.activo) return false;
        if (st && st.passwordAuthStatus === 'ACTIVE') return false;
      } else if (filterAuthState === 'ACTIVE') {
        if (!st || st.passwordAuthStatus !== 'ACTIVE') return false;
      } else if (filterAuthState === 'GOOGLE') {
        if (!st || !st.hasGoogleRecoveryLink) return false;
      } else if (filterAuthState === 'LEGACY_FORMAT') {
        if (!st || !st.hasLegacyEmailFormat) return false;
      }
      return true;
    });
  }, [cuentas, authStatusByUid, filterGroup, filterAuthState]);

  const selectablePendingInFilter = useMemo(() => {
    return cuentasFiltradas.filter((c) => {
      const st = authStatusByUid[c.uid];
      return c.activo && st && st.passwordAuthStatus !== 'ACTIVE';
    });
  }, [cuentasFiltradas, authStatusByUid]);

  const handleCloseAndWipeDelivery = useCallback(() => {
    setDeliveryModalOpen(false);
    setEphemeralCredentials([]);
    setEphemeralIncidents([]);
  }, []);

  const handleSincronizarCuentas = async () => {
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      await asegurarCuentasParaPersonas(personas, true);
      if (onRefreshCuentas) {
        await onRefreshCuentas();
      }
      await loadAuthStatus();
      setSyncFeedback('Cuentas sincronizadas con el personal actual y estado Zero-IAM actualizado.');
      setTimeout(() => setSyncFeedback(null), 5000);
    } catch (e: any) {
      setSyncFeedback(`Error al sincronizar: ${e?.message || 'Desconocido'}`);
    } finally {
      setIsSyncing(false);
    }
  };

  const handleOpenCreate = () => {
    setCuentaToEdit(null);
    setModalOpen(true);
  };

  const handleOpenEdit = (cuenta: Cuenta) => {
    setCuentaToEdit(cuenta);
    setModalOpen(true);
  };

  const handleSaveCuenta = async (data: CuentaModalSaveData) => {
    if (cuentaToEdit) {
      if (onUpdateCuenta) {
        await onUpdateCuenta(cuentaToEdit.uid, data);
      }
      await loadAuthStatus();
    } else {
      const result = await onCreateCuenta(data);
      await loadAuthStatus();
      if (result && result.temporaryPassword && result.cuenta) {
        setEphemeralCredentials([
          {
            cuentaUid: result.cuenta.uid,
            username: result.cuenta.username || data.username || result.cuenta.uid,
            nombre: result.cuenta.nombre || data.nombre,
            rol: result.cuenta.rol,
            empleo: result.empleo || data.empleo || null,
            temporaryPassword: result.temporaryPassword,
          },
        ]);
        setEphemeralIncidents([]);
        setDeliveryModalOpen(true);
      }
    }
  };

  const handleOpenActivationModal = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    const isSelfAdmin = currentCuenta?.uid === cuenta.uid && cuenta.rol === 'ADMIN';
    setActivationTarget({ cuenta, authStatus });
    setActivationMode(isSelfAdmin ? 'ADMIN_SELF_PASSWORD' : 'GENERATE_TEMP');
    setManualPassword('');
    setConfirmManualPassword('');
    setExistingPasswordForLink('');
    setActivationError(null);
    setActivationCollisionGuidance(null);
  };

  const handleSubmitSingleActivation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activationTarget) return;
    setActivationError(null);

    const { cuenta, authStatus } = activationTarget;
    const username = authStatus?.username || cuenta.username || cuenta.uid;

    if (activationMode === 'ADMIN_SELF_PASSWORD' || activationMode === 'MANUAL_TEMP') {
      const policy = validateStrongPassword(manualPassword, {
        username,
        nombre: cuenta.nombre,
      });
      if (!policy.valid) {
        setActivationError(`Contraseña insuficiente: ${policy.errors.join(' ')}`);
        return;
      }
      if (manualPassword !== confirmManualPassword) {
        setActivationError('Las contraseñas no coinciden.');
        return;
      }
    }

    if (activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD') {
      if (!existingPasswordForLink.trim()) {
        setActivationError('Introduce la contraseña anterior registrada en Firebase Authentication.');
        return;
      }
      if (manualPassword.trim()) {
        const policy = validateStrongPassword(manualPassword, {
          username,
          nombre: cuenta.nombre,
        });
        if (!policy.valid) {
          setActivationError(`La nueva contraseña no cumple la política: ${policy.errors.join(' ')}`);
          return;
        }
        if (manualPassword !== confirmManualPassword) {
          setActivationError('Las nuevas contraseñas no coinciden.');
          return;
        }
      }
    }

    setActivatingSingle(true);
    try {
      const res = await activarAccesoCuentaAdmin({
        cuentaUid: cuenta.uid,
        mode: activationMode,
        temporaryPassword: activationMode === 'MANUAL_TEMP' ? manualPassword : undefined,
        existingPassword:
          activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
            ? existingPasswordForLink
            : undefined,
        newPassword:
          activationMode === 'ADMIN_SELF_PASSWORD' ||
          (activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD' && manualPassword.trim())
            ? manualPassword
            : undefined,
      });

      if (!res.success) {
        if (res.code === 'EMAIL_EXISTS') {
          setActivationCollisionGuidance(
            res.guidance ||
              'Ya existe un registro previo en Firebase Authentication para este usuario. No se ha borrado ni sobrescrito nada.'
          );
        }
        setActivationError(res.error || 'No se pudo activar el acceso para esta cuenta.');
        return;
      }

      if (onRefreshCuentas) {
        await onRefreshCuentas().catch(() => {});
      }
      await loadAuthStatus();

      const targetEmpleo = authStatus?.empleo || null;
      setActivationTarget(null);
      setManualPassword('');
      setConfirmManualPassword('');
      setExistingPasswordForLink('');
      setActivationCollisionGuidance(null);

      if (res.temporaryPassword) {
        setEphemeralCredentials([
          {
            cuentaUid: cuenta.uid,
            username: res.username || username,
            nombre: res.nombre || cuenta.nombre,
            rol: cuenta.rol,
            empleo: targetEmpleo,
            temporaryPassword: res.temporaryPassword,
            preservedGoogleRecovery: res.preservedGoogleRecovery,
            normalizedLegacyEmail: res.normalizedLegacyEmail,
          },
        ]);
        setEphemeralIncidents([]);
        setDeliveryModalOpen(true);
      } else {
        setSyncFeedback(
          `Acceso ordinario activado y verificado para "${res.username || username}". ${
            res.preservedGoogleRecovery ? 'Vínculo Google de recuperación conservado intacto. ' : ''
          }Ya puedes probar cerrando sesión e iniciando con usuario y contraseña.`
        );
      }
    } catch (err: any) {
      setActivationError(err?.message || 'Error inesperado activando el acceso.');
    } finally {
      setActivatingSingle(false);
    }
  };

  const handleToggleSelectBatch = (cuentaUid: string) => {
    setSelectedBatchUids((prev) => {
      const next = new Set(prev);
      if (next.has(cuentaUid)) next.delete(cuentaUid);
      else next.add(cuentaUid);
      return next;
    });
  };

  const handleSelectPendingGroupForBatch = (group: 'ALL_FILTERED' | AccountAuthGroup) => {
    const candidates = (cuentas || []).filter((c) => {
      const st = authStatusByUid[c.uid];
      if (!c.activo || !st || st.passwordAuthStatus === 'ACTIVE') return false;
      if (group === 'ALL_FILTERED') {
        return selectablePendingInFilter.some((x) => x.uid === c.uid);
      }
      return st.grupoAcceso === group;
    });
    setSelectedBatchUids(new Set(candidates.slice(0, 50).map((c) => c.uid)));
  };

  const handleRunBatchActivation = async () => {
    const uids = Array.from(selectedBatchUids);
    if (uids.length === 0) return;

    setBatchRunning(true);
    setSyncFeedback(null);
    try {
      const res = await activarAccesoLoteAdmin(uids);
      if (!res.success || !res.results) {
        setSyncFeedback(`Error en activación por lote: ${res.error || 'Desconocido'}`);
        return;
      }

      const activatedCreds: CredencialTemporalItem[] = [];
      const incidents: IncidenciaActivacionItem[] = [];

      for (const item of res.results) {
        const st = item.cuentaUid ? authStatusByUid[item.cuentaUid] : undefined;
        if (item.success && item.temporaryPassword && item.cuentaUid) {
          activatedCreds.push({
            cuentaUid: item.cuentaUid,
            username: item.username || st?.username || item.cuentaUid,
            nombre: item.nombre || st?.nombre || item.cuentaUid,
            rol: item.rol || st?.rol || 'USUARIO',
            empleo: st?.empleo || null,
            temporaryPassword: item.temporaryPassword,
            preservedGoogleRecovery: item.preservedGoogleRecovery,
            normalizedLegacyEmail: item.normalizedLegacyEmail,
          });
        } else {
          incidents.push({
            cuentaUid: item.cuentaUid || 'desconocido',
            username: item.username || st?.username || '',
            nombre: item.nombre || st?.nombre || item.cuentaUid || '',
            status: item.status || 'ERROR',
            code: item.code,
            error: item.error,
            guidance: item.guidance,
          });
        }
      }

      setSelectedBatchUids(new Set());
      if (onRefreshCuentas) {
        await onRefreshCuentas().catch(() => {});
      }
      await loadAuthStatus();

      if (activatedCreds.length > 0 || incidents.length > 0) {
        setEphemeralCredentials(activatedCreds);
        setEphemeralIncidents(incidents);
        setDeliveryModalOpen(true);
      }
    } finally {
      setBatchRunning(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!cuentaToDelete || !onDeleteCuenta) return;
    setIsDeleting(true);
    try {
      await onDeleteCuenta(cuentaToDelete);
      setCuentaToDelete(null);
      await loadAuthStatus();
    } catch (e) {
      console.error('Error al eliminar la cuenta:', e);
    } finally {
      setIsDeleting(false);
    }
  };

  const resumen = authStatusData?.resumen;

  return (
    <div id="cuentas-page" className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black tracking-tight text-slate-900 dark:text-white sm:text-2xl">
            Cuentas y Acceso por Usuario y Contraseña (Zero-IAM)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {cuentas.length} cuentas históricas registradas · Identificador técnico unificado{' '}
            <span className="font-mono">usuario@grupo.local</span> (transparente para los usuarios)
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
          <button
            id="btn-sincronizar-cuentas"
            onClick={handleSincronizarCuentas}
            disabled={isSyncing}
            className="flex items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 shadow-sm hover:bg-slate-50 transition-all dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin text-blue-600' : 'text-slate-500'}`} />
            <span>{isSyncing ? 'Sincronizando...' : 'Sincronizar'}</span>
          </button>

          <button
            id="btn-enlace-alta"
            onClick={() => setEnlaceModalOpen(true)}
            className="flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-3 py-2 text-xs font-bold text-white shadow-md hover:bg-blue-700 transition-all shrink-0 cursor-pointer"
          >
            <Link2 className="h-3.5 w-3.5" />
            <span>Enlace y Alta Rápida</span>
          </button>

          <button
            id="btn-crear-cuenta"
            onClick={handleOpenCreate}
            className="flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white shadow-md hover:bg-slate-800 transition-all dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white shrink-0 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Nueva Cuenta</span>
          </button>
        </div>
      </div>

      {/* Banner especial ADMIN conectado por Google sin contraseña ordinaria activada */}
      {showSelfAdminGoogleBanner && currentCuenta && (
        <div className="rounded-2xl border-2 border-blue-300 bg-blue-50/90 dark:border-blue-800 dark:bg-blue-950/40 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <ShieldCheck className="w-6 h-6 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
            <div className="text-xs text-blue-950 dark:text-blue-100 space-y-1">
              <p className="font-black text-sm">
                Has accedido con Google (recuperación) — Activa tu contraseña ordinaria para{' '}
                <span className="font-mono">{ownAdminAuthStatus?.username || currentCuenta.username}</span>
              </p>
              <p className="opacity-90 leading-relaxed">
                Tu cuenta histórica ({currentCuenta.uid}) y tu respaldo de Google se conservarán intactos.
                Al activarla podrás cerrar sesión e iniciar directamente con tu usuario y contraseña sin depender de Google.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => handleOpenActivationModal(currentCuenta, ownAdminAuthStatus)}
            className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-md shrink-0 cursor-pointer flex items-center gap-2"
          >
            <KeyRound className="w-4 h-4" />
            <span>Activar mi acceso ({ownAdminAuthStatus?.username || currentCuenta.username})</span>
          </button>
        </div>
      )}

      {syncFeedback && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200 flex items-center justify-between">
          <span>{syncFeedback}</span>
          <button
            onClick={() => setSyncFeedback(null)}
            className="text-emerald-600 hover:text-emerald-800 font-bold ml-4 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {authStatusError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200 flex items-center justify-between">
          <span>{authStatusError}</span>
          <button
            type="button"
            onClick={loadAuthStatus}
            className="underline font-bold ml-3 cursor-pointer"
          >
            Reintentar
          </button>
        </div>
      )}

      {/* Panel Resumen por Grupo: ADMIN, ROL 1, ROL 2 */}
      {resumen && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {(
            [
              { key: 'ADMIN', title: 'Administradores (ADMIN 1 y 2)', accent: 'purple' },
              { key: 'ROL_1', title: 'Usuarios Rol 1', accent: 'blue' },
              { key: 'ROL_2', title: 'Usuarios Rol 2', accent: 'indigo' },
            ] as const
          ).map(({ key, title }) => {
            const g = resumen[key];
            const pendientesTotales = g.pendientes + g.sinClasificar;
            return (
              <div
                key={key}
                className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2.5 shadow-2xs"
              >
                <div className="flex items-center justify-between">
                  <p className="text-xs font-black text-slate-800 dark:text-slate-100">{title}</p>
                  <span className="text-[11px] font-mono font-bold text-slate-500">
                    {g.total} total
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 font-bold">
                    <CheckCircle2 className="w-3 h-3" />
                    {g.activasPassword} activas
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 font-bold">
                    <Clock className="w-3 h-3" />
                    {pendientesTotales} pendientes
                  </span>
                  {g.conGoogle > 0 && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 font-semibold">
                      {g.conGoogle} Google
                    </span>
                  )}
                </div>
                {pendientesTotales > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterGroup(key);
                      setFilterAuthState('PENDING');
                      handleSelectPendingGroupForBatch(key);
                    }}
                    className="w-full py-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 text-[11px] font-bold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/60 transition cursor-pointer"
                  >
                    Seleccionar {pendientesTotales} pendiente(s) de {key === 'ADMIN' ? 'ADMIN' : key === 'ROL_1' ? 'Rol 1' : 'Rol 2'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Barra de Filtros y Activación por Lotes Controlada */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <label className="text-xs font-semibold text-slate-500">Perfil:</label>
            <select
              id="select-filter-cuentas-rol"
              value={filterGroup}
              onChange={(e) => setFilterGroup(e.target.value as any)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <option value="TODOS">Todos los perfiles</option>
              <option value="ADMIN">Solo ADMIN (1 y 2)</option>
              <option value="ROL_1">Solo Rol 1</option>
              <option value="ROL_2">Solo Rol 2</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <label className="text-xs font-semibold text-slate-500">Estado acceso:</label>
            <select
              value={filterAuthState}
              onChange={(e) => setFilterAuthState(e.target.value as any)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <option value="TODOS">Todos</option>
              <option value="PENDING">Pendientes de activar</option>
              <option value="ACTIVE">Usuario + Contraseña activos</option>
              <option value="GOOGLE">Con recuperación Google</option>
              <option value="LEGACY_FORMAT">Con formato técnico antiguo</option>
            </select>
          </div>

          <button
            type="button"
            onClick={loadAuthStatus}
            disabled={loadingAuthStatus}
            className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingAuthStatus ? 'animate-spin' : ''}`} />
            Actualizar estado
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectablePendingInFilter.length > 0 && (
            <button
              type="button"
              onClick={() => handleSelectPendingGroupForBatch('ALL_FILTERED')}
              className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              Marcar pendientes visibles ({Math.min(50, selectablePendingInFilter.length)})
            </button>
          )}
          {selectedBatchUids.size > 0 && (
            <>
              <button
                type="button"
                onClick={() => setSelectedBatchUids(new Set())}
                className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
              >
                Limpiar ({selectedBatchUids.size})
              </button>
              <button
                id="btn-activar-lote-cuentas"
                type="button"
                disabled={batchRunning}
                onClick={handleRunBatchActivation}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>
                  {batchRunning
                    ? 'Activando lote...'
                    : `Activar lote seleccionado (${selectedBatchUids.size})`}
                </span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Tabla de Cuentas */}
      <CuentaTable
        cuentas={cuentasFiltradas}
        personas={personas}
        authStatusByUid={authStatusByUid}
        selectedForBatch={selectedBatchUids}
        onToggleSelectForBatch={handleToggleSelectBatch}
        onToggleActive={async (cuenta) => {
          await onToggleActive(cuenta);
          await loadAuthStatus();
        }}
        onEditCuenta={handleOpenEdit}
        onDeleteCuenta={(cuenta) => setCuentaToDelete(cuenta)}
        onActivateAccess={handleOpenActivationModal}
        onOpenRecoveryHelp={(cuenta, authStatus) => setRecoveryHelpTarget({ cuenta, authStatus })}
      />

      {/* Modal Crear / Modificar Cuenta */}
      <CuentaModal
        isOpen={modalOpen}
        onClose={() => {
          setModalOpen(false);
          setCuentaToEdit(null);
        }}
        personas={personas}
        cuentaToEdit={cuentaToEdit}
        isPasswordAuthActive={Boolean(
          cuentaToEdit && authStatusByUid[cuentaToEdit.uid]?.passwordAuthStatus === 'ACTIVE'
        )}
        onSave={handleSaveCuenta}
      />

      {/* Modal Enlace Limpio y Alta Rápida Zero-IAM */}
      <CompartirEnlaceAltaModal
        isOpen={enlaceModalOpen}
        onClose={() => setEnlaceModalOpen(false)}
        personasSinCuenta={personasSinCuenta}
        onProvisionedCredential={(cred) => {
          setEphemeralCredentials([cred]);
          setEphemeralIncidents([]);
          setDeliveryModalOpen(true);
        }}
        onRefreshAfterProvision={async () => {
          if (onRefreshCuentas) await onRefreshCuentas();
          await loadAuthStatus();
        }}
      />

      {/* Modal Activación Individual Segura */}
      {activationTarget && (
        <Modal
          id="modal-activar-acceso-cuenta"
          isOpen={Boolean(activationTarget)}
          onClose={() => {
            setActivationTarget(null);
            setManualPassword('');
            setConfirmManualPassword('');
            setExistingPasswordForLink('');
            setActivationError(null);
            setActivationCollisionGuidance(null);
          }}
          title={`Activar Acceso: ${activationTarget.authStatus?.username || activationTarget.cuenta.username || activationTarget.cuenta.uid}`}
          subtitle="Conserva intactos el documento histórico /cuentas/{uid}, personaId y cualquier respaldo Google."
        >
          <form onSubmit={handleSubmitSingleActivation} className="space-y-4">
            {activationError && (
              <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{activationError}</span>
              </div>
            )}

            {activationCollisionGuidance && (
              <div className="p-3 rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold">Colisión EMAIL_EXISTS (sin borrado automático)</p>
                    <p className="mt-1 leading-relaxed">{activationCollisionGuidance}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActivationMode('LINK_EXISTING_WITH_KNOWN_PASSWORD')}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold cursor-pointer"
                >
                  Cambiar a «Vincular con contraseña existente»
                </button>
              </div>
            )}

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-1">
              <p>
                <strong>Titular:</strong> {activationTarget.cuenta.nombre} (
                {activationTarget.cuenta.rol === 'ADMIN'
                  ? 'ADMIN'
                  : activationTarget.authStatus?.empleo || 'USUARIO'}
                )
              </p>
              <p>
                <strong>Usuario para login:</strong>{' '}
                <code className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                  {activationTarget.authStatus?.username || activationTarget.cuenta.username}
                </code>
              </p>
              <p className="text-[11px] text-slate-500">
                Cuenta histórica preservada: <code className="font-mono">{activationTarget.cuenta.uid}</code>
                {activationTarget.authStatus?.hasGoogleRecoveryLink
                  ? ' · Respaldo Google conservado intacto'
                  : ''}
              </p>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                Procedimiento de activación:
              </label>
              <div className="grid grid-cols-1 gap-2">
                {currentCuenta?.uid === activationTarget.cuenta.uid &&
                  activationTarget.cuenta.rol === 'ADMIN' && (
                    <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <input
                        type="radio"
                        name="activationMode"
                        checked={activationMode === 'ADMIN_SELF_PASSWORD'}
                        onChange={() => setActivationMode('ADMIN_SELF_PASSWORD')}
                        className="mt-0.5"
                      />
                      <div className="text-xs">
                        <p className="font-bold text-slate-900 dark:text-white">
                          Establecer mi contraseña ordinaria definitiva (recomendado para tu cuenta)
                        </p>
                        <p className="text-[11px] text-slate-500">
                          Crea y verifica inmediatamente el acceso con tu usuario sin modificar tu cuenta de Google.
                        </p>
                      </div>
                    </label>
                  )}

                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="activationMode"
                    checked={activationMode === 'GENERATE_TEMP'}
                    onChange={() => setActivationMode('GENERATE_TEMP')}
                    className="mt-0.5"
                  />
                  <div className="text-xs">
                    <p className="font-bold text-slate-900 dark:text-white">
                      Generar contraseña temporal aleatoria (16 caracteres CSPRNG)
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Se muestra una sola vez en memoria para entrega controlada y obliga al usuario a cambiarla en el primer acceso.
                    </p>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="activationMode"
                    checked={activationMode === 'MANUAL_TEMP'}
                    onChange={() => setActivationMode('MANUAL_TEMP')}
                    className="mt-0.5"
                  />
                  <div className="text-xs">
                    <p className="font-bold text-slate-900 dark:text-white">
                      Definir contraseña temporal manual (&gt;={MIN_PASSWORD_LENGTH} caracteres)
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Obliga al usuario a cambiarla por su clave personal al iniciar sesión por primera vez.
                    </p>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="activationMode"
                    checked={activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD'}
                    onChange={() => setActivationMode('LINK_EXISTING_WITH_KNOWN_PASSWORD')}
                    className="mt-0.5"
                  />
                  <div className="text-xs">
                    <p className="font-bold text-slate-900 dark:text-white">
                      Vincular identidad ya existente en Firebase Auth (resolución EMAIL_EXISTS)
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Si el identificador ya existía en Firebase Auth y conoces su contraseña actual, la verifica, vincula y opcionalmente la actualiza sin borrar nada.
                    </p>
                  </div>
                </label>
              </div>
            </div>

            {activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD' && (
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Contraseña actual existente en Firebase Authentication:
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-2.5 w-3.5 h-3.5 text-slate-400" />
                  <input
                    type="password"
                    required
                    value={existingPasswordForLink}
                    onChange={(e) => setExistingPasswordForLink(e.target.value)}
                    placeholder="Contraseña registrada previamente"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}

            {(activationMode === 'ADMIN_SELF_PASSWORD' ||
              activationMode === 'MANUAL_TEMP' ||
              activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD') && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {activationMode === 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
                      ? 'Nueva contraseña (opcional):'
                      : `Contraseña (mín. ${MIN_PASSWORD_LENGTH} caracteres):`}
                  </label>
                  <input
                    type="password"
                    required={activationMode !== 'LINK_EXISTING_WITH_KNOWN_PASSWORD'}
                    value={manualPassword}
                    onChange={(e) => setManualPassword(e.target.value)}
                    placeholder="Mayús, minús, número y símbolo"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Confirmar contraseña:
                  </label>
                  <input
                    type="password"
                    required={
                      activationMode !== 'LINK_EXISTING_WITH_KNOWN_PASSWORD' ||
                      Boolean(manualPassword.trim())
                    }
                    value={confirmManualPassword}
                    onChange={(e) => setConfirmManualPassword(e.target.value)}
                    placeholder="Repite la contraseña"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setActivationTarget(null)}
                disabled={activatingSingle}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-activar-acceso"
                type="submit"
                disabled={activatingSingle}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {activatingSingle ? 'Activando...' : 'Confirmar Activación'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Modal Efímero de Entrega Segura de Credenciales Temporales */}
      <EntregaCredencialTemporalModal
        isOpen={deliveryModalOpen}
        credentials={ephemeralCredentials}
        incidents={ephemeralIncidents}
        onCloseAndWipe={handleCloseAndWipeDelivery}
      />

      {/* Modal de Recuperación ante Contraseña Olvidada (Zero-IAM) */}
      {recoveryHelpTarget && (
        <Modal
          id="modal-recuperacion-password-olvidada"
          isOpen={Boolean(recoveryHelpTarget)}
          onClose={() => setRecoveryHelpTarget(null)}
          title={`Recuperación Segura: ${recoveryHelpTarget.authStatus?.username || recoveryHelpTarget.cuenta.username}`}
          subtitle="Procedimiento Zero-IAM (Spark 0 €) ante contraseña olvidada sin perder cuentas ni datos históricos."
        >
          <div className="space-y-4 text-xs text-slate-700 dark:text-slate-300">
            <div className="p-3.5 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 space-y-1.5">
              <p className="font-bold text-blue-950 dark:text-blue-200 flex items-center gap-1.5">
                <HelpCircle className="w-4 h-4 text-blue-600" />
                <span>Cómo restablecer una contraseña olvidada preservando el 100 % de los datos:</span>
              </p>
              <ol className="list-decimal pl-5 space-y-1.5 text-[11px] leading-relaxed">
                <li>
                  Accede a <strong>Firebase Console → Authentication → Users</strong> del proyecto.
                </li>
                <li>
                  Localiza únicamente el identificador técnico{' '}
                  <code className="font-mono font-bold bg-white/80 dark:bg-slate-900 px-1.5 py-0.5 rounded">
                    {recoveryHelpTarget.authStatus?.canonicalTechnicalEmail ||
                      `${recoveryHelpTarget.cuenta.username}@grupo.local`}
                  </code>{' '}
                  y elimina <strong>solo ese registro de Authentication</strong>.
                  <br />
                  <span className="text-emerald-700 dark:text-emerald-300 font-semibold">
                    (NO toques Firestore: el documento /cuentas/{recoveryHelpTarget.cuenta.uid}, personaId, cuadrantes, servicios y respaldo Google permanecen intactos.)
                  </span>
                </li>
                <li>
                  Vuelve aquí y pulsa el botón inferior para emitir una nueva contraseña temporal de primer acceso vinculada a la misma cuenta histórica.
                </li>
              </ol>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setRecoveryHelpTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
              >
                Cerrar
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = recoveryHelpTarget;
                  setRecoveryHelpTarget(null);
                  handleOpenActivationModal(target.cuenta, target.authStatus);
                }}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
              >
                Reactivar con Nueva Contraseña Temporal
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Delete Confirmation Modal */}
      {cuentaToDelete && (
        <Modal
          id="modal-confirm-delete-cuenta"
          isOpen={Boolean(cuentaToDelete)}
          onClose={() => setCuentaToDelete(null)}
          title="Confirmar Desactivación de Cuenta"
          subtitle="La cuenta histórica se desactivará de forma segura preservando toda la trazabilidad."
        >
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
              <AlertCircle className="h-5 w-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">¿Estás seguro de que deseas retirar el acceso a esta cuenta?</p>
                <p className="mt-1 text-[11px] opacity-90 leading-relaxed">
                  Se desactivará la cuenta de <strong>{cuentaToDelete.nombre}</strong> (usuario:{' '}
                  <code className="font-mono">{cuentaToDelete.username || cuentaToDelete.uid}</code>).
                  La ficha histórica y los cuadrantes se mantienen intactos.
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                id="btn-cancel-delete-cuenta"
                type="button"
                onClick={() => setCuentaToDelete(null)}
                disabled={isDeleting}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-delete-cuenta"
                type="button"
                onClick={handleConfirmDelete}
                disabled={isDeleting}
                className="flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{isDeleting ? 'Procesando...' : 'Desactivar Cuenta'}</span>
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
