import { maskPersonalLabel } from '../utils/personalDisplayPrivacy';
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
  Lock,
} from 'lucide-react';
import { useAuth } from '../firebase/context';
import { asegurarCuentasParaPersonas } from '../services/cuentasService';
import {
  activarAccesoCuentaAdmin,
  activarAccesoLoteAdmin,
  diagnosticarAccesoAuthAdmin,
  cacheEstadoAuthCuentasAdmin,
  getCachedEstadoAuthCuentasAdmin,
  invalidateEstadoAuthCuentasCache,
  obtenerEstadoAuthCuentaAdmin,
  obtenerEstadoAuthCuentasAdmin,
  patchCachedEstadoAuthCuenta,
  restablecerPasswordCuentaAdmin,
  activacionInicialCuentaAdmin,
  suspenderAccesoCuentaAdmin,
  reactivarAccesoCuentaAdmin,
  type AccountAuthGroup,
  type CuentaAuthStatusItem,
  type DiagnosticoAuthCuentaItem,
  type EstadoAuthCuentasResponse,
} from '../services/authClientService';
import { validateStrongPassword, MIN_PASSWORD_LENGTH } from '../utils/passwordPolicy';

import { RestauracionCredencialesPanel } from '../components/cuentas/RestauracionCredencialesPanel';

interface CuentasPageProps {
  cuentas: Cuenta[];
  personas: Persona[];
  onCreateCuenta: (data: CuentaModalSaveData) => Promise<{
    temporaryPassword?: string;
    cuenta?: Cuenta;
    empleo?: string;
  } | void>;
  onUpdateCuenta?: (uid: string, data: CuentaModalSaveData) => Promise<Cuenta | void>;
  onDeleteCuenta?: (cuenta: Cuenta) => Promise<Cuenta | void>;
  onToggleActive: (cuenta: Cuenta) => Promise<Cuenta | void>;
  onRefreshCuentas?: () => Promise<void>;
  /** Aplica en memoria la cuenta devuelta por una operación, sin releer Firestore. */
  onCuentaActualizada?: (cuenta: Cuenta) => void;
}

export const CuentasPage: React.FC<CuentasPageProps> = ({
  cuentas,
  personas,
  onCreateCuenta,
  onUpdateCuenta,
  onDeleteCuenta,
  onToggleActive,
  onRefreshCuentas,
  onCuentaActualizada,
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
  const [authStatusData, setAuthStatusData] = useState<EstadoAuthCuentasResponse | null>(
    () => getCachedEstadoAuthCuentasAdmin()
  );
  const [loadingAuthStatus, setLoadingAuthStatus] = useState(
    () => getCachedEstadoAuthCuentasAdmin() === null
  );
  const [authStatusError, setAuthStatusError] = useState<string | null>(null);

  // Diagnóstico puntual real de Firebase Auth (token OAuth propietario, memoria).
  const [diagnosticTarget, setDiagnosticTarget] = useState<{
    cuenta: Cuenta;
    authStatus?: CuentaAuthStatusItem;
  } | null>(null);
  const [diagnosticToken, setDiagnosticToken] = useState('');
  const [diagnosticRunning, setDiagnosticRunning] = useState(false);
  const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
  const [diagnosticResult, setDiagnosticResult] = useState<DiagnosticoAuthCuentaItem | null>(null);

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
  // Token OAuth2 del propietario: sólo memoria; se borra tras cada intento,
  // al cancelar, al cerrar el modal y al completar la activación.
  const [activationOwnerToken, setActivationOwnerToken] = useState('');
  const [showActivationOwnerToken, setShowActivationOwnerToken] = useState(false);
  const clearActivationOwnerToken = () => {
    setActivationOwnerToken('');
    setShowActivationOwnerToken(false);
  };

  // Modal efímero de entrega controlada de contraseñas temporales (solo memoria)
  const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
  const [ephemeralCredentials, setEphemeralCredentials] = useState<CredencialTemporalItem[]>([]);
  const [ephemeralIncidents, setEphemeralIncidents] = useState<IncidenciaActivacionItem[]>([]);

  // Modal A) Restablecimiento administrativo de contraseña (identidad existente)
  const [resetTarget, setResetTarget] = useState<{
    cuenta: Cuenta;
    authStatus?: CuentaAuthStatusItem;
  } | null>(null);
  const [resetMode, setResetMode] = useState<'GENERATE' | 'MANUAL'>('GENERATE');
  const [resetManualPassword, setResetManualPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [resetAcknowledged, setResetAcknowledged] = useState(false);
  const [resettingSingle, setResettingSingle] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetNotFound, setResetNotFound] = useState(false);
  const [resetOwnerToken, setResetOwnerToken] = useState('');
  const [showResetOwnerToken, setShowResetOwnerToken] = useState(false);

  // Modal C) Suspensión / reactivación individual del ACCESO (estado independiente de activo)
  const [suspensionTarget, setSuspensionTarget] = useState<{
    cuenta: Cuenta;
    authStatus?: CuentaAuthStatusItem;
  } | null>(null);
  const [suspensionMotivo, setSuspensionMotivo] = useState('');
  const [suspensionAcknowledged, setSuspensionAcknowledged] = useState(false);
  const [suspending, setSuspending] = useState(false);
  const [suspensionError, setSuspensionError] = useState<string | null>(null);

  // Modal B) Activación inicial de primer acceso (apellido + rol) para cuentas nunca activadas
  const [initialTarget, setInitialTarget] = useState<{
    cuenta: Cuenta;
    authStatus?: CuentaAuthStatusItem;
  } | null>(null);
  const [initialAcknowledged, setInitialAcknowledged] = useState(false);
  const [activatingInitial, setActivatingInitial] = useState(false);
  const [initialError, setInitialError] = useState<string | null>(null);
  const [initialMode, setInitialMode] = useState<'GENERATE' | 'MANUAL'>('GENERATE');
  const [initialManualPassword, setInitialManualPassword] = useState('');
  const [initialConfirmPassword, setInitialConfirmPassword] = useState('');
  const [initialOwnerToken, setInitialOwnerToken] = useState('');
  const [showInitialOwnerToken, setShowInitialOwnerToken] = useState(false);
  const clearInitialOwnerToken = () => {
    setInitialOwnerToken('');
    setShowInitialOwnerToken(false);
  };

  const loadAuthStatus = useCallback(async (options?: { force?: boolean }) => {
    // La caché de UI evita releer las tres colecciones al cambiar de pestaña.
    // La petición de red siempre obtiene datos frescos del servidor.
    if (!options?.force) {
      const cached = getCachedEstadoAuthCuentasAdmin();
      if (cached) {
        setAuthStatusData(cached);
        setLoadingAuthStatus(false);
        setAuthStatusError(null);
        return;
      }
    }
    setLoadingAuthStatus(true);
    setAuthStatusError(null);
    try {
      const res = await obtenerEstadoAuthCuentasAdmin();
      if (!res.success) {
        setAuthStatusError(res.error || 'No se pudo cargar el estado real de acceso.');
      } else {
        cacheEstadoAuthCuentasAdmin(res);
        setAuthStatusData(res);
      }
    } finally {
      setLoadingAuthStatus(false);
    }
  }, []);

  useEffect(() => {
    loadAuthStatus();
    // Carga inicial del panel. Las altas/bajas y mutaciones actualizan el estado
    // puntual o fuerzan una recarga explícita solo cuando cambia el censo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAuthStatus]);

  const recomputeResumen = useCallback((items: CuentaAuthStatusItem[]) => {
    const blank = () => ({
      total: 0,
      activasPassword: 0,
      pendientes: 0,
      sinClasificar: 0,
      deshabilitadas: 0,
      conGoogle: 0,
      conFormatoAntiguo: 0,
    });
    const next = { TOTAL: blank(), ADMIN: blank(), ROL_1: blank(), ROL_2: blank(), OTRO: blank() };
    for (const item of items) {
      const buckets = [next.TOTAL, next[item.grupoAcceso] || next.OTRO];
      for (const b of buckets) {
        b.total += 1;
        if (item.passwordAuthStatus === 'ACTIVE') b.activasPassword += 1;
        else if (item.passwordAuthStatus === 'PENDING') b.pendientes += 1;
        else if (item.passwordAuthStatus === 'LEGACY_UNVERIFIED') b.sinClasificar += 1;
        else if (item.passwordAuthStatus === 'DISABLED') b.deshabilitadas += 1;
        if (item.hasGoogleRecoveryLink) b.conGoogle += 1;
        if (item.hasLegacyEmailFormat) b.conFormatoAntiguo += 1;
      }
    }
    return next;
  }, []);

  /**
   * Aplica el estado ya calculado por el servidor para UNA cuenta y actualiza el
   * resumen en memoria. No ejecuta ninguna lectura adicional de Firestore.
   */
  const applyAccountState = useCallback(
    (accountState?: CuentaAuthStatusItem) => {
      if (!accountState?.cuentaUid) return;
      setAuthStatusData((prev) => {
        if (!prev) return prev;
        const current = prev.cuentas || [];
        const exists = current.some((c) => c.cuentaUid === accountState.cuentaUid);
        const nextCuentas = exists
          ? current.map((c) => (c.cuentaUid === accountState.cuentaUid ? accountState : c))
          : [...current, accountState];
        return { ...prev, cuentas: nextCuentas, resumen: recomputeResumen(nextCuentas) };
      });
    },
    [recomputeResumen]
  );

  const applyCuentaOperacion = useCallback(
    (res: { cuenta?: Cuenta; accountState?: CuentaAuthStatusItem }) => {
      if (res.cuenta) onCuentaActualizada?.(res.cuenta);
      applyAccountState(res.accountState);
    },
    [applyAccountState, onCuentaActualizada]
  );

  /**
   * Refresco dirigido tras una mutación de cuenta: lee como máximo la cuenta,
   * su persona y sus vínculos, nunca las tres colecciones completas.
   */
  const refreshSingleAccountAuthState = useCallback(
    async (cuentaUid: string) => {
      const res = await obtenerEstadoAuthCuentaAdmin(cuentaUid);
      if (res.success && res.cuenta) {
        patchCachedEstadoAuthCuenta(res.cuenta);
        applyAccountState(res.cuenta);
      } else if (res.error) {
        setAuthStatusError(res.error);
      }
      return res;
    },
    [applyAccountState]
  );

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
      invalidateEstadoAuthCuentasCache();
      await loadAuthStatus({ force: true });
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
      let updated: Cuenta | void = undefined;
      if (onUpdateCuenta) {
        updated = await onUpdateCuenta(cuentaToEdit.uid, data);
      }
      if (updated && typeof updated === 'object' && 'uid' in updated) {
        onCuentaActualizada?.(updated);
      }
      await refreshSingleAccountAuthState(cuentaToEdit.uid);
    } else {
      const result = await onCreateCuenta(data);
      // El alta incorpora una cuenta nueva: se reconstruye el censo una sola vez.
      if (result && result.cuenta) {
        onCuentaActualizada?.(result.cuenta);
        await refreshSingleAccountAuthState(result.cuenta.uid);
      } else {
        await loadAuthStatus();
      }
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

  const handleOpenAssignPasswordModal = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    const isSelfAdmin = currentCuenta?.uid === cuenta.uid && cuenta.rol === 'ADMIN';
    setActivationTarget({ cuenta, authStatus });
    setActivationMode(isSelfAdmin ? 'ADMIN_SELF_PASSWORD' : 'MANUAL_TEMP');
    setManualPassword('');
    setConfirmManualPassword('');
    setExistingPasswordForLink('');
    setActivationError(null);
    setActivationCollisionGuidance(null);
    clearActivationOwnerToken();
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
    clearActivationOwnerToken();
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
      const ownerToken = activationOwnerToken.trim();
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
        ...(ownerToken ? { ownerOauthToken: ownerToken } : {}),
      });
      // El token se usa una sola vez: se borra de inmediato, tanto si hay
      // éxito como si la consulta/activación falla.
      clearActivationOwnerToken();

      if (!res.success) {
        if (
          res.code === 'AUTH_STATE_UNVERIFIED' ||
          res.code === 'AUTH_STATE_UNAVAILABLE' ||
          res.code === 'AUTH_LOOKUP_FAILED'
        ) {
          setShowActivationOwnerToken(true);
        }
        if (res.code === 'EMAIL_EXISTS') {
          setActivationCollisionGuidance(
            res.guidance ||
              'Ya existe un registro previo en Firebase Authentication para este usuario. No se ha borrado ni sobrescrito nada.'
          );
        }
        setActivationError(res.error || 'No se pudo activar el acceso para esta cuenta.');
        return;
      }

      // La respuesta ya incluye la cuenta y su estado: cero lecturas adicionales.
      applyCuentaOperacion(res);

      const targetEmpleo = authStatus?.empleo || null;
      setActivationTarget(null);
      setManualPassword('');
      setConfirmManualPassword('');
      setExistingPasswordForLink('');
      setActivationCollisionGuidance(null);
      clearActivationOwnerToken();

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

  const handleOpenResetPasswordModal = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    setResetTarget({ cuenta, authStatus });
    setResetMode('GENERATE');
    setResetManualPassword('');
    setResetConfirmPassword('');
    setResetAcknowledged(false);
    setResetError(null);
    setResetNotFound(false);
    setResetOwnerToken('');
    setShowResetOwnerToken(false);
  };

  const handleOpenSuspensionModal = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    setSuspensionTarget({ cuenta, authStatus });
    setSuspensionMotivo('');
    setSuspensionAcknowledged(false);
    setSuspensionError(null);
  };

  const handleSubmitSuspension = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!suspensionTarget || !suspensionAcknowledged) return;

    const { cuenta } = suspensionTarget;
    const isSuspended = cuenta.accesoSuspendido === true;
    const motivo = suspensionMotivo.trim().replace(/\s+/g, ' ');

    if (motivo.length < 10) {
      setSuspensionError('El motivo es obligatorio (mínimo 10 caracteres) y describe la causa objetiva del cambio.');
      return;
    }

    setSuspending(true);
    setSuspensionError(null);
    try {
      const res = isSuspended
        ? await reactivarAccesoCuentaAdmin({ cuentaUid: cuenta.uid, motivo, confirm: true })
        : await suspenderAccesoCuentaAdmin({ cuentaUid: cuenta.uid, motivo, confirm: true });

      if (!res.success) {
        setSuspensionError(res.error || (isSuspended ? 'No se pudo reactivar el acceso.' : 'No se pudo suspender el acceso.'));
        return;
      }

      const nextSuspended = !isSuspended;
      // El servidor devuelve la cuenta y su estado puntual; el fallback local solo
      // cubre almacenes/respuestas heredadas que aún no incluyan esos campos.
      onCuentaActualizada?.(
        res.cuenta || {
          ...cuenta,
          accesoSuspendido: nextSuspended,
          accesoSuspensionMotivo: nextSuspended ? motivo : cuenta.accesoSuspensionMotivo,
          accesoSuspensionFecha: nextSuspended ? new Date().toISOString() : cuenta.accesoSuspensionFecha,
          accesoReactivacionFecha: nextSuspended ? cuenta.accesoReactivacionFecha : new Date().toISOString(),
        }
      );
      applyAccountState(
        res.accountState ||
          (suspensionTarget.authStatus
            ? { ...suspensionTarget.authStatus, accesoSuspendido: nextSuspended }
            : undefined)
      );

      const targetUsername = suspensionTarget.authStatus?.username || cuenta.username || cuenta.uid;
      setSuspensionTarget(null);
      setSuspensionMotivo('');
      setSuspensionAcknowledged(false);
      setSyncFeedback(
        isSuspended
          ? `Acceso reactivado para "${targetUsername}". La cuenta y sus datos se han conservado íntegros (sin recreación). Las sesiones previas a la suspensión permanecen invalidadas.`
          : `Acceso suspendido para "${targetUsername}". La cuenta sigue activa y conserva UID, rol, unidad, personaId, relaciones e históricos. El titular no podrá iniciar sesión y las sesiones anteriores quedan invalidadas.`
      );
    } catch (err: any) {
      setSuspensionError(err?.message || 'Error inesperado.');
    } finally {
      setSuspending(false);
    }
  };

  const handleSubmitResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || !resetAcknowledged) return;

    const { cuenta, authStatus } = resetTarget;
    const username = authStatus?.username || cuenta.username || cuenta.uid;

    if (resetMode === 'MANUAL') {
      const policy = validateStrongPassword(resetManualPassword, {
        username,
        nombre: cuenta.nombre,
      });
      if (!policy.valid) {
        setResetError(`Contraseña insuficiente: ${policy.errors.join(' ')}`);
        return;
      }
      if (resetManualPassword !== resetConfirmPassword) {
        setResetError('Las contraseñas no coinciden.');
        return;
      }
    }

    setResettingSingle(true);
    setResetError(null);
    setResetNotFound(false);
    try {
      const ownerToken = resetOwnerToken.trim();
      const res = await restablecerPasswordCuentaAdmin({
        cuentaUid: cuenta.uid,
        mode: resetMode,
        temporaryPassword: resetMode === 'MANUAL' ? resetManualPassword : undefined,
        confirm: true,
        ...(ownerToken ? { ownerOauthToken: ownerToken } : {}),
      });
      // El token se usa una sola vez: se borra de inmediato de la memoria del formulario.
      setResetOwnerToken('');

      if (!res.success) {
        if (res.code === 'AUTH_IDENTITY_NOT_FOUND') {
          setResetNotFound(true);
        }
        if (res.code === 'ADMIN_SDK_NOT_CONFIGURED') {
          setShowResetOwnerToken(true);
        }
        setResetError(res.error || 'No se pudo restablecer la contraseña.');
        return;
      }

      applyCuentaOperacion(res);

      const targetEmpleo = authStatus?.empleo || null;
      setResetTarget(null);
      setResetManualPassword('');
      setResetConfirmPassword('');
      setResetAcknowledged(false);
      setResetNotFound(false);
      setResetOwnerToken('');
      setShowResetOwnerToken(false);

      if (res.temporaryPassword) {
        setEphemeralCredentials([
          {
            cuentaUid: cuenta.uid,
            username: res.username || username,
            nombre: res.nombre || cuenta.nombre,
            rol: cuenta.rol,
            empleo: targetEmpleo,
            temporaryPassword: res.temporaryPassword,
          },
        ]);
        setEphemeralIncidents([]);
        setDeliveryModalOpen(true);
      } else {
        setSyncFeedback(
          `Contraseña de "${res.username || username}" restablecida sobre la identidad existente. UID, vínculos, unidad, rol y personaId preservados. El usuario deberá establecer su contraseña personal en el próximo acceso.`
        );
      }
    } catch (err: any) {
      setResetError(err?.message || 'Error inesperado restableciendo la contraseña.');
    } finally {
      setResettingSingle(false);
    }
  };

  const handleOpenDiagnostics = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    setDiagnosticTarget({ cuenta, authStatus });
    setDiagnosticToken('');
    setDiagnosticError(null);
    setDiagnosticResult(null);
  };

  const handleRunDiagnostics = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!diagnosticTarget) return;
    const token = diagnosticToken.trim();
    if (!token) {
      setDiagnosticError('Pega un token OAuth2 de corta duración del propietario.');
      return;
    }
    setDiagnosticRunning(true);
    setDiagnosticError(null);
    setDiagnosticResult(null);
    try {
      const res = await diagnosticarAccesoAuthAdmin({
        cuentaUids: [diagnosticTarget.cuenta.uid],
        ownerOauthToken: token,
      });
      // El token vive solo en memoria durante la petición; se borra al terminar.
      setDiagnosticToken('');
      if (!res.success) {
        setDiagnosticError(res.error || 'No se pudo completar el diagnóstico.');
        return;
      }
      const item = (res.cuentas || []).find(
        (c) => c.cuentaUid === diagnosticTarget.cuenta.uid
      );
      if (!item) {
        setDiagnosticError('La respuesta no incluyó la cuenta solicitada.');
        return;
      }
      setDiagnosticResult(item);
    } catch (err: any) {
      setDiagnosticToken('');
      setDiagnosticError(err?.message || 'Error inesperado en el diagnóstico.');
    } finally {
      setDiagnosticRunning(false);
    }
  };

  const resetInitialForm = () => {
    setInitialTarget(null);
    setInitialAcknowledged(false);
    setInitialError(null);
    setInitialMode('GENERATE');
    setInitialManualPassword('');
    setInitialConfirmPassword('');
    clearInitialOwnerToken();
  };

  const handleOpenInitialActivationModal = (cuenta: Cuenta, authStatus?: CuentaAuthStatusItem) => {
    setInitialTarget({ cuenta, authStatus });
    setInitialAcknowledged(false);
    setInitialError(null);
    setInitialMode('GENERATE');
    setInitialManualPassword('');
    setInitialConfirmPassword('');
    clearInitialOwnerToken();
  };

  const handleSubmitInitialActivation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!initialTarget || !initialAcknowledged) return;

    const { cuenta, authStatus } = initialTarget;
    const username = authStatus?.username || cuenta.username || cuenta.uid;

    if (initialMode === 'MANUAL') {
      const policy = validateStrongPassword(initialManualPassword, {
        username,
        nombre: cuenta.nombre,
      });
      if (!policy.valid) {
        setInitialError(`Contraseña insuficiente: ${policy.errors.join(' ')}`);
        return;
      }
      if (initialManualPassword !== initialConfirmPassword) {
        setInitialError('Las contraseñas no coinciden.');
        return;
      }
    }

    setActivatingInitial(true);
    setInitialError(null);
    try {
      const ownerToken = initialOwnerToken.trim();
      const res = await activacionInicialCuentaAdmin({
        cuentaUid: cuenta.uid,
        confirm: true,
        mode: initialMode,
        temporaryPassword: initialMode === 'MANUAL' ? initialManualPassword : undefined,
        ...(ownerToken ? { ownerOauthToken: ownerToken } : {}),
      });
      // Uso único en memoria: se borra también en el camino de error.
      clearInitialOwnerToken();

      if (!res.success) {
        if (
          res.code === 'AUTH_STATE_UNVERIFIED' ||
          res.code === 'AUTH_STATE_UNAVAILABLE' ||
          res.code === 'AUTH_LOOKUP_FAILED'
        ) {
          setShowInitialOwnerToken(true);
        }
        setInitialError(res.error || 'No se pudo completar la activación inicial.');
        return;
      }

      applyCuentaOperacion(res);

      const targetEmpleo = authStatus?.empleo || null;
      resetInitialForm();

      if (res.initialCredentials) {
        setEphemeralCredentials([
          {
            cuentaUid: cuenta.uid,
            username: res.initialCredentials.username,
            nombre: res.nombre || cuenta.nombre,
            rol: cuenta.rol,
            empleo: targetEmpleo,
            temporaryPassword: res.initialCredentials.password,
          },
        ]);
        setEphemeralIncidents([]);
        setDeliveryModalOpen(true);
      } else {
        setSyncFeedback(
          `Activación inicial completada para "${res.username || username}". El usuario deberá establecer su contraseña personal en el primer acceso.`
        );
      }
    } catch (err: any) {
      setInitialError(err?.message || 'Error inesperado en la activación inicial.');
    } finally {
      setActivatingInitial(false);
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
        const itemOk = item.ok === true || item.success === true;
        if (itemOk && item.temporaryPassword && item.cuentaUid) {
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
      for (const item of res.results) {
        if (item.ok === true || item.success === true) applyCuentaOperacion(item);
      }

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
      const deleted = await onDeleteCuenta(cuentaToDelete);
      setCuentaToDelete(null);
      if (deleted && typeof deleted === 'object' && 'uid' in deleted) {
        onCuentaActualizada?.(deleted as Cuenta);
      } else {
        await refreshSingleAccountAuthState(cuentaToDelete.uid);
      }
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

      {/* Operación global sellada: restaurar acceso original (apellido + rol) */}
      <RestauracionCredencialesPanel />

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
            onClick={() => loadAuthStatus({ force: true })}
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
            onClick={() => loadAuthStatus({ force: true })}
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
        authStatusState={
          loadingAuthStatus && !authStatusData
            ? 'loading'
            : authStatusError
              ? 'error'
              : 'ready'
        }
        selectedForBatch={selectedBatchUids}
        onToggleSelectForBatch={handleToggleSelectBatch}
        onToggleActive={async (cuenta) => {
          const updated = await onToggleActive(cuenta);
          if (updated && typeof updated === 'object' && 'uid' in updated) {
            onCuentaActualizada?.(updated);
          }
          await refreshSingleAccountAuthState(cuenta.uid);
        }}
        onEditCuenta={handleOpenEdit}
        onDeleteCuenta={(cuenta) => setCuentaToDelete(cuenta)}
        onAssignPassword={handleOpenAssignPasswordModal}
        onResetPassword={handleOpenResetPasswordModal}
        onInitialActivation={handleOpenInitialActivationModal}
        onDiagnosticoAuth={handleOpenDiagnostics}
        onToggleSuspension={handleOpenSuspensionModal}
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
            clearActivationOwnerToken();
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
                <strong>Titular:</strong> {maskPersonalLabel(activationTarget.cuenta.nombre)} (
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

            <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 overflow-hidden">
              <button
                id="btn-toggle-owner-token-activar"
                type="button"
                onClick={() => setShowActivationOwnerToken((v) => !v)}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-[11px] font-bold text-indigo-800 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100/60 transition cursor-pointer"
              >
                <span>
                  Verificación con token OAuth2 del propietario (opcional; recomendado si no hay
                  Admin SDK)
                </span>
                <span aria-hidden="true">{showActivationOwnerToken ? '▲' : '▼'}</span>
              </button>
              {showActivationOwnerToken && (
                <div className="p-3 space-y-2 bg-white dark:bg-slate-900">
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Si el servidor no puede verificar Firebase Authentication, el{' '}
                    <strong>propietario</strong> puede pegar su token OAuth2 de corta duración
                    (scope <span className="font-mono">cloud-platform</span>, cuenta con permiso{' '}
                    <span className="font-mono">firebaseauth.users.get</span>). Se usa una sola vez
                    en memoria, no se guarda ni registra y se borra al terminar, cancelar o cerrar.
                  </p>
                  <input
                    id="input-owner-token-activar"
                    type="password"
                    autoComplete="off"
                    value={activationOwnerToken}
                    onChange={(e) => setActivationOwnerToken(e.target.value)}
                    placeholder="Token OAuth2 de propietario (access_token, ~1 hora de validez)"
                    className="w-full rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/40 dark:bg-slate-800 px-3 py-2 text-xs font-mono text-slate-900 dark:text-white"
                  />
                  <p className="text-[10px] text-slate-500">
                    Si está vacío, se usará la verificación configurada en el servidor. Un token
                    rechazado, sin permisos o una consulta fallida detiene la activación antes de
                    modificar credenciales.
                  </p>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setActivationTarget(null);
                  clearActivationOwnerToken();
                }}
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

      {/* Modal A) Restablecer contraseña de usuario (identidad existente) */}
      {resetTarget && (
        <Modal
          id="modal-restablecer-password-cuenta"
          isOpen={Boolean(resetTarget)}
          onClose={() => {
            setResetTarget(null);
            setResetOwnerToken('');
            setShowResetOwnerToken(false);
          }}
          title={`Restablecer contraseña: ${resetTarget.authStatus?.username || resetTarget.cuenta.username || resetTarget.cuenta.uid}`}
          subtitle="Actúa sobre la identidad EXISTENTE en Firebase Authentication. UID, vínculos, unidad y rol se preservan."
        >
          <form onSubmit={handleSubmitResetPassword} className="space-y-4">
            {resetError && (
              <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{resetError}</span>
              </div>
            )}
            {resetNotFound && (
              <div className="p-3 rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40 text-xs text-amber-900 dark:text-amber-200 flex items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Esta cuenta aún no tiene identidad en Firebase Authentication. Si nunca se ha
                    activado, usa «Activación inicial».
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const target = resetTarget;
                    setResetTarget(null);
                    handleOpenInitialActivationModal(target.cuenta, target.authStatus);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold cursor-pointer shrink-0"
                >
                  Ir a «Activación inicial»
                </button>
              </div>
            )}

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-1">
              <p>
                <strong>Titular:</strong> {maskPersonalLabel(resetTarget.cuenta.nombre)} (
                {resetTarget.cuenta.rol === 'ADMIN'
                  ? 'ADMIN'
                  : resetTarget.authStatus?.empleo || 'USUARIO'}
                )
              </p>
              <p>
                <strong>Identificador de acceso:</strong>{' '}
                <code className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                  {resetTarget.authStatus?.username || resetTarget.cuenta.username}
                </code>
              </p>
              <p>
                <strong>Unidad:</strong>{' '}
                {resetTarget.authStatus?.tipoServicio === 'US' ||
                resetTarget.cuenta.tipoServicio === 'US'
                  ? 'U.S.'
                  : 'U.G.'}
              </p>
              <p className="text-[11px] text-slate-500">
                Cuenta histórica preservada: <code className="font-mono">{resetTarget.cuenta.uid}</code>
                {' · '}La contraseña temporal no se almacena ni se registra en ningún sitio.
              </p>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                Contraseña temporal:
              </label>
              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                <input
                  type="radio"
                  name="resetMode"
                  checked={resetMode === 'GENERATE'}
                  onChange={() => setResetMode('GENERATE')}
                  className="mt-0.5"
                />
                <div className="text-xs">
                  <p className="font-bold text-slate-900 dark:text-white">
                    Generar contraseña temporal aleatoria (16 caracteres CSPRNG)
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Se muestra una sola vez para entrega controlada. El usuario deberá cambiarla en el próximo acceso.
                  </p>
                </div>
              </label>
              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                <input
                  type="radio"
                  name="resetMode"
                  checked={resetMode === 'MANUAL'}
                  onChange={() => setResetMode('MANUAL')}
                  className="mt-0.5"
                />
                <div className="text-xs">
                  <p className="font-bold text-slate-900 dark:text-white">
                    Escribir contraseña temporal manual (&gt;={MIN_PASSWORD_LENGTH} caracteres)
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Debe cumplir la política del portal (mayús, minús, número y símbolo).
                  </p>
                </div>
              </label>
            </div>

            {resetMode === 'MANUAL' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Contraseña temporal:
                  </label>
                  <input
                    type="password"
                    required
                    value={resetManualPassword}
                    onChange={(e) => setResetManualPassword(e.target.value)}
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
                    required
                    value={resetConfirmPassword}
                    onChange={(e) => setResetConfirmPassword(e.target.value)}
                    placeholder="Repite la contraseña"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}

            {/* Vía alternativa sin configuración del servidor (token OAuth2 del propietario) */}
            <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 overflow-hidden">
              <button
                type="button"
                id="btn-toggle-owner-token-restablecer"
                onClick={() => setShowResetOwnerToken((v) => !v)}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-[11px] font-bold text-indigo-800 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100/60 transition cursor-pointer"
              >
                <span>¿El servidor no tiene credenciales configuradas? Vía alternativa: token OAuth2 del propietario</span>
                <span aria-hidden="true">{showResetOwnerToken ? '▲' : '▼'}</span>
              </button>
              {showResetOwnerToken && (
                <div className="p-3 space-y-2 bg-white dark:bg-slate-900">
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Sin configuración alguna en Google Cloud, el restablecimiento puede aplicarlo exclusivamente
                    el <strong>propietario</strong> pegando su token OAuth2 de propietario (se obtiene en
                    <span className="font-mono"> https://developers.google.com/oauthplayground</span> con el alcance
                    <span className="font-mono"> https://www.googleapis.com/auth/cloud-platform</span>, con su propia
                    cuenta de Google registrada en el proyecto). El token:
                  </p>
                  <ul className="list-disc pl-5 text-[11px] text-slate-600 dark:text-slate-300 space-y-0.5">
                    <li>viaja únicamente en esta petición (nunca en cabecera, almacenamiento ni registros);</li>
                    <li>se usa una sola vez, en memoria, y se borra al terminar;</li>
                    <li>el servidor lo valida contra Google y detiene todo si lo rechaza (cero escrituras).</li>
                  </ul>
                  <input
                    id="input-owner-token-restablecer"
                    type="password"
                    autoComplete="off"
                    value={resetOwnerToken}
                    onChange={(e) => setResetOwnerToken(e.target.value)}
                    placeholder="Token OAuth2 de propietario (access_token, ~1 hora de validez)"
                    className="w-full rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/40 dark:bg-slate-800 px-3 py-2 text-xs font-mono text-slate-900 dark:text-white"
                  />
                  <p className="text-[10px] text-slate-500">
                    Si está vacío, se intentará el restablecimiento con las credenciales configuradas en el servidor
                    (Admin SDK). Nunca se guarda el token.
                  </p>
                </div>
              )}
            </div>

            <label className="flex items-start gap-2 p-3 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/30 text-[11px] text-amber-900 dark:text-amber-200 cursor-pointer">
              <input
                type="checkbox"
                checked={resetAcknowledged}
                onChange={(e) => setResetAcknowledged(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong>Confirmación expresa.</strong> Entiendo que el acceso actual del usuario quedará
                invalidado, que deberá establecer una contraseña personal en su próximo acceso y que esta
                operación no modifica su UID, vínculos, unidad, rol, permisos ni datos históricos.
              </span>
            </label>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                disabled={resettingSingle}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-restablecer-password"
                type="submit"
                disabled={resettingSingle || !resetAcknowledged}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {resettingSingle ? 'Restableciendo…' : 'Confirmar restablecimiento'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Diagnóstico puntual REAL de Firebase Auth (solo lectura, token propietario) */}
      {diagnosticTarget && (
        <Modal
          id="modal-diagnostico-auth-cuenta"
          isOpen={Boolean(diagnosticTarget)}
          onClose={() => {
            setDiagnosticTarget(null);
            setDiagnosticToken('');
            setDiagnosticError(null);
            setDiagnosticResult(null);
          }}
          title={`Verificar Firebase Auth: ${
            diagnosticTarget.authStatus?.username ||
            diagnosticTarget.cuenta.username ||
            diagnosticTarget.cuenta.uid
          }`}
          subtitle="Consulta sin cambios en cuentas ni Firebase Auth. Requiere administrador autorizado, permiso IAM efectivo y auditoría protegida; el token se usa una vez en memoria."
        >
          <form onSubmit={handleRunDiagnostics} className="space-y-4">
            {diagnosticError && (
              <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{diagnosticError}</span>
              </div>
            )}

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-1">
              <p>
                <strong>Cuenta:</strong>{' '}
                <code className="font-mono">{diagnosticTarget.cuenta.uid}</code>
              </p>
              <p>
                <strong>Estado mostrado actualmente:</strong>{' '}
                {diagnosticTarget.authStatus?.passwordAuthStatus || 'sin datos'}
                {diagnosticTarget.authStatus?.authAccessVerified === false
                  ? ' (no verificado contra Firebase Auth)'
                  : ''}
              </p>
              <p className="text-[11px] text-slate-500">
                No se crean, modifican ni eliminan cuentas, vínculos ni credenciales. Sólo se
                consultan los identificadores de esta cuenta y sus vínculos.
              </p>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Token OAuth2 del propietario (scope identitytoolkit):
              </label>
              <input
                id="input-owner-token-diagnostico-auth"
                type="password"
                autoComplete="off"
                value={diagnosticToken}
                onChange={(e) => setDiagnosticToken(e.target.value)}
                placeholder="access_token de corta duración"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs font-mono text-slate-900 dark:text-white"
              />
              <p className="mt-1 text-[10px] text-slate-500">
                Nunca se persiste ni se registra. Al cerrar o completar la consulta se borra del
                formulario.
              </p>
            </div>

            {diagnosticResult && (
              <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/50 dark:bg-indigo-950/30 p-3 text-xs space-y-1.5">
                <p className="font-bold text-indigo-900 dark:text-indigo-200">
                  Resultado verificado: {diagnosticResult.state} · {diagnosticResult.code}
                </p>
                <p className="text-indigo-900 dark:text-indigo-200">{diagnosticResult.message}</p>
                <p>
                  <strong>Permiso IAM exigido:</strong>{' '}
                  firebaseauth.users.get sobre el proyecto configurado por el servidor.
                  <br />
                  <strong>¿Puede activarse el acceso inicial?:</strong>{' '}
                  {diagnosticResult.canActivateInitial ? 'Sí' : 'No'}
                </p>
                <p>
                  <strong>¿Puede restablecerse la contraseña?:</strong>{' '}
                  {diagnosticResult.canResetPassword ? 'Sí' : 'No'}
                </p>
                <p>
                  <strong>Identidad que usaría el login:</strong>{' '}
                  {diagnosticResult.matchedIdentity
                    ? `${diagnosticResult.matchedIdentity.email} (${diagnosticResult.matchedIdentity.uid}; proveedores: ${
                        diagnosticResult.matchedIdentity.providerIds.join(', ') || 'ninguno'
                      }${diagnosticResult.matchedIdentity.disabled ? '; deshabilitada' : ''})`
                    : 'ninguna con contraseña verificada'}
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-300">
                  Candidatos de login:{' '}
                  {diagnosticResult.loginCandidates.join(', ') || '—'}
                </p>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setDiagnosticTarget(null);
                  setDiagnosticToken('');
                  setDiagnosticError(null);
                  setDiagnosticResult(null);
                }}
                disabled={diagnosticRunning}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cerrar
              </button>
              <button
                id="btn-confirm-diagnostico-auth"
                type="submit"
                disabled={diagnosticRunning || !diagnosticToken.trim()}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {diagnosticRunning ? 'Consultando…' : 'Verificar sin modificar datos'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Modal C) Suspensión / reactivación individual del acceso (estado independiente de activo) */}
      {suspensionTarget && (
        <Modal
          id="modal-suspension-acceso"
          isOpen={Boolean(suspensionTarget)}
          onClose={() => setSuspensionTarget(null)}
          title={
            suspensionTarget.cuenta.accesoSuspendido === true
              ? `Reactivar acceso: ${suspensionTarget.authStatus?.username || suspensionTarget.cuenta.username || suspensionTarget.cuenta.uid}`
              : `Suspender acceso: ${suspensionTarget.authStatus?.username || suspensionTarget.cuenta.username || suspensionTarget.cuenta.uid}`
          }
          subtitle="Estado de ACCESO independiente de la cuenta. La cuenta NO se elimina, desactiva ni recrea."
        >
          <form onSubmit={handleSubmitSuspension} className="space-y-4">
            {suspensionError && (
              <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{suspensionError}</span>
              </div>
            )}

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-1">
              <p>
                <strong>Titular:</strong> {maskPersonalLabel(suspensionTarget.cuenta.nombre)} (
                {suspensionTarget.cuenta.rol === 'ADMIN' ? 'ADMIN' : suspensionTarget.authStatus?.empleo || 'USUARIO'})
              </p>
              <p>
                <strong>Identificador:</strong>{' '}
                <code className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                  {suspensionTarget.authStatus?.username || suspensionTarget.cuenta.username}
                </code>
              </p>
              <p>
                <strong>Unidad:</strong>{' '}
                {suspensionTarget.authStatus?.tipoServicio === 'US' || suspensionTarget.cuenta.tipoServicio === 'US' ? 'U.S.' : 'U.G.'}
              </p>
              <p className="text-[11px] text-slate-500">
                Cuenta histórica: <code className="font-mono">{suspensionTarget.cuenta.uid}</code>
                {' · '}La cuenta seguirá figurando como <strong>activa</strong> y conservará íntegramente su perfil,
                UID, identificador, rol, unidad, personaId, relaciones, cuadrantes, servicios e históricos.
              </p>
            </div>

            {suspensionTarget.cuenta.accesoSuspendido === true ? (
              <div className="p-3 rounded-xl border border-emerald-300 bg-emerald-50/70 dark:border-emerald-900 dark:bg-emerald-950/30 text-[11px] text-emerald-900 dark:text-emerald-200 space-y-1">
                <p className="font-bold">Reactivación</p>
                <ul className="list-disc pl-5 space-y-0.5">
                  <li>No se recrea ni se recupera nada: simplemente se restaura el estado de acceso.</li>
                  <li>Las sesiones anteriores a la suspensión permanecen invalidadas; el titular iniciará sesión de nuevo.</li>
                  {suspensionTarget.cuenta.accesoSuspensionFecha && (
                    <li>
                      Suspendida desde {suspensionTarget.cuenta.accesoSuspensionFecha}
                      {suspensionTarget.cuenta.accesoSuspensionAdminUid
                        ? ` por ${suspensionTarget.cuenta.accesoSuspensionAdminUid}`
                        : ''}
                      {suspensionTarget.cuenta.accesoSuspensionMotivo
                        ? ` · Motivo: ${suspensionTarget.cuenta.accesoSuspensionMotivo}`
                        : ''}
                      .
                    </li>
                  )}
                </ul>
              </div>
            ) : (
              <div className="p-3 rounded-xl border border-rose-300 bg-rose-50/70 dark:border-rose-900 dark:bg-rose-950/30 text-[11px] text-rose-900 dark:text-rose-200 space-y-1">
                <p className="font-bold">Efectos de la suspensión (inmediatos)</p>
                <ul className="list-disc pl-5 space-y-0.5">
                  <li>El titular NO podrá iniciar sesión aunque introduzca correctamente sus credenciales.</li>
                  <li>Las sesiones ya abiertas quedan invalidadas (tokenValidAfter).</li>
                  <li>El bloqueo se aplica en el servidor; no es un simple ocultamiento en la interfaz.</li>
                  <li>La cuenta sigue activa y totalmente intacta; reversible en cualquier momento con «Reactivar acceso».</li>
                </ul>
              </div>
            )}

            <div className="p-3 rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800/50 text-[11px] text-slate-600 dark:text-slate-300 space-y-1">
              <p className="font-bold text-slate-800 dark:text-slate-100">Criterio uniforme y objetivo</p>
              <p>
                Este mecanismo se aplica por igual a todas las cuentas y solo por causas objetivas de control de acceso
                (p. ej. incidente de acceso, credenciales comprometidas, mantenimiento del control de acceso o
                solicitud del propio titular/cumplimiento). Nunca se utiliza como represalia por reclamaciones,
                denuncias o ejercicio legítimo de derechos, ni por afinidad, posición o afinidades personales.
                El motivo queda registrado en la auditoría append-only con fecha y administrador responsable.
              </p>
            </div>

            <div>
              <label htmlFor="suspension-motivo" className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Motivo (obligatorio, mínimo 10 caracteres):
              </label>
              <textarea
                id="suspension-motivo"
                rows={3}
                required
                value={suspensionMotivo}
                onChange={(e) => setSuspensionMotivo(e.target.value)}
                placeholder={
                  suspensionTarget.cuenta.accesoSuspendido === true
                    ? 'p. ej. Fin del incidente INC-2026-014: credenciales rotadas y verificadas por el titular.'
                    : 'p. ej. Incidente de acceso INC-2026-014: credenciales comprometidas notificadas por el titular.'
                }
                maxLength={500}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
              />
              <p className="text-[10px] text-slate-500 mt-1">
                Se registra en la auditoría junto con tu UID y la fecha/hora. No incluyas contraseñas ni datos personales innecesarios.
              </p>
            </div>

            <label className="flex items-start gap-2 p-3 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/30 text-[11px] text-amber-900 dark:text-amber-200 cursor-pointer">
              <input
                type="checkbox"
                checked={suspensionAcknowledged}
                onChange={(e) => setSuspensionAcknowledged(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                {suspensionTarget.cuenta.accesoSuspendido === true ? (
                  <>Entiendo que se reactivará el acceso de esta cuenta, sin recrearla ni recuperar datos, y que las sesiones previas a la suspensión permanecen invalidadas.</>
                ) : (
                  <>Entiendo que esta cuenta no podrá iniciar sesión (aunque sus credenciales sean correctas) y que sus sesiones abiertas quedarán invalidadas, y que la cuenta se conserva íntegra.</>
                )}
              </span>
            </label>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setSuspensionTarget(null)}
                disabled={suspending}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-suspension-acceso"
                type="submit"
                disabled={suspending || !suspensionAcknowledged || suspensionMotivo.trim().length < 10}
                className={`px-4 py-2 rounded-xl text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer ${
                  suspensionTarget.cuenta.accesoSuspendido === true
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {suspending
                  ? 'Aplicando…'
                  : suspensionTarget.cuenta.accesoSuspendido === true
                    ? 'Confirmar reactivación'
                    : 'Confirmar suspensión'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Modal B) Activación inicial (primer acceso) — apellido + rol1/rol2 */}
      {initialTarget && (
        <Modal
          id="modal-activacion-inicial-cuenta"
          isOpen={Boolean(initialTarget)}
          onClose={resetInitialForm}
          title={`Activación inicial: ${initialTarget.authStatus?.username || initialTarget.cuenta.username || initialTarget.cuenta.uid}`}
          subtitle="Primer acceso para cuentas NUNCA activadas. Identificador y contraseña iniciales = apellido normalizado + rol1/rol2, o contraseña temporal elegida por administración."
        >
          <form onSubmit={handleSubmitInitialActivation} className="space-y-4">
            {initialError && (
              <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{initialError}</span>
              </div>
            )}

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-1">
              <p>
                <strong>Titular:</strong> {maskPersonalLabel(initialTarget.cuenta.nombre)} (
                {initialTarget.authStatus?.empleo || 'USUARIO'})
              </p>
              <p>
                <strong>Unidad:</strong>{' '}
                {initialTarget.authStatus?.tipoServicio === 'US' ||
                initialTarget.cuenta.tipoServicio === 'US'
                  ? 'U.S.'
                  : 'U.G.'}
              </p>
              <p className="text-[11px] text-slate-500">
                Cuenta histórica preservada: <code className="font-mono">{initialTarget.cuenta.uid}</code>
                {initialTarget.authStatus?.hasGoogleRecoveryLink
                  ? ' · Vínculo Google de recuperación conservado intacto'
                  : ''}
              </p>
            </div>

            <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 text-[11px] leading-relaxed text-blue-950 dark:text-blue-200">
              <p className="font-bold">Mecanismo de primer acceso (histórico):</p>
              <p className="mt-1">
                Identificador inicial = <strong>apellido normalizado + rol1/rol2</strong> (p. ej.,{' '}
                <code className="font-mono">garciarol1</code>); contraseña inicial = la misma
                combinación. En el primer acceso la aplicación obligará a establecer una contraseña
                personal y la inicial dejará de ser válida.
              </p>
              <p className="mt-1.5">
                Si el identificador histórico es válido se preserva tal cual. Nunca se aplica a
                cuentas ya activadas ni a personas sin correspondencia inequívoca; nunca crea
                identidades duplicadas.
              </p>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                Contraseña inicial:
              </label>
              <div className="grid grid-cols-1 gap-2">
                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="initialMode"
                    checked={initialMode === 'GENERATE'}
                    onChange={() => setInitialMode('GENERATE')}
                    className="mt-0.5"
                  />
                  <div className="text-xs">
                    <p className="font-bold text-slate-900 dark:text-white">
                      Usar la combinación histórica (apellido + rol)
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Se entrega una sola vez; el usuario deberá cambiarla en su primer acceso.
                    </p>
                  </div>
                </label>
                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="initialMode"
                    checked={initialMode === 'MANUAL'}
                    onChange={() => setInitialMode('MANUAL')}
                    className="mt-0.5"
                  />
                  <div className="text-xs">
                    <p className="font-bold text-slate-900 dark:text-white">
                      Definir una contraseña temporal manual (&gt;={MIN_PASSWORD_LENGTH} caracteres)
                    </p>
                    <p className="text-[11px] text-slate-500">
                      La elige administración, cumple la política del portal y fuerza el cambio en el primer acceso.
                    </p>
                  </div>
                </label>
              </div>
            </div>

            {initialMode === 'MANUAL' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Contraseña temporal (mín. {MIN_PASSWORD_LENGTH} caracteres):
                  </label>
                  <input
                    id="input-activacion-inicial-manual"
                    type="password"
                    required
                    value={initialManualPassword}
                    onChange={(e) => setInitialManualPassword(e.target.value)}
                    placeholder="Mayús, minús, número y símbolo"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Confirmar contraseña:
                  </label>
                  <input
                    id="input-activacion-inicial-manual-confirm"
                    type="password"
                    required
                    value={initialConfirmPassword}
                    onChange={(e) => setInitialConfirmPassword(e.target.value)}
                    placeholder="Repite la contraseña"
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}

            <label className="flex items-start gap-2 p-3 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/30 text-[11px] text-amber-900 dark:text-amber-200 cursor-pointer">
              <input
                type="checkbox"
                checked={initialAcknowledged}
                onChange={(e) => setInitialAcknowledged(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong>Confirmación expresa.</strong> Entiendo que esta cuenta nunca se ha activado
                y que el usuario deberá establecer su contraseña personal en el primer acceso.
                {initialMode === 'GENERATE'
                  ? ' La contraseña inicial coincidirá con el identificador inicial (apellido + rol).'
                  : ' La contraseña inicial será la contraseña temporal manual que acabo de definir; no se mostrará de nuevo fuera de la entrega controlada.'}
              </span>
            </label>

            <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 overflow-hidden">
              <button
                id="btn-toggle-owner-token-activacion-inicial"
                type="button"
                onClick={() => setShowInitialOwnerToken((v) => !v)}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-[11px] font-bold text-indigo-800 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100/60 transition cursor-pointer"
              >
                <span>
                  Verificación con token OAuth2 del propietario (opcional; recomendado si no hay
                  Admin SDK)
                </span>
                <span aria-hidden="true">{showInitialOwnerToken ? '▲' : '▼'}</span>
              </button>
              {showInitialOwnerToken && (
                <div className="p-3 space-y-2 bg-white dark:bg-slate-900">
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    El <strong>propietario</strong> puede pegar su token OAuth2 de corta duración
                    (scope <span className="font-mono">cloud-platform</span>, cuenta con permiso{' '}
                    <span className="font-mono">firebaseauth.users.get</span>). Se usa una sola vez
                    en memoria, no se guarda ni registra y se borra al terminar, cancelar o cerrar.
                  </p>
                  <input
                    id="input-owner-token-activacion-inicial"
                    type="password"
                    autoComplete="off"
                    value={initialOwnerToken}
                    onChange={(e) => setInitialOwnerToken(e.target.value)}
                    placeholder="Token OAuth2 de propietario (access_token, ~1 hora de validez)"
                    className="w-full rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/40 dark:bg-slate-800 px-3 py-2 text-xs font-mono text-slate-900 dark:text-white"
                  />
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={resetInitialForm}
                disabled={activatingInitial}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-activacion-inicial"
                type="submit"
                disabled={activatingInitial || !initialAcknowledged}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {activatingInitial ? 'Activando…' : 'Confirmar activación inicial'}
              </button>
            </div>
          </form>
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
                  Se desactivará la cuenta de <strong>{maskPersonalLabel(cuentaToDelete.nombre)}</strong> (usuario:{' '}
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
