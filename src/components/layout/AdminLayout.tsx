import React, { useState, useEffect } from 'react';
import { Header } from '../common/Header';
import { Sidebar, AdminTab } from '../common/Sidebar';
import { MobileNav } from '../common/MobileNav';
import { Persona, Cuenta, AuditLog, StatsPersonal, RolUsuario, TipoServicio } from '../../types';
import {
  getPersonas,
  crearPersona,
  actualizarPersona,
  toggleEstadoPersona,
  eliminarPersona,
  calcularStats,
} from '../../services/personasService';
import {
  getCuentas,
  crearCuenta,
  modificarCuenta,
  eliminarCuenta,
  toggleEstadoCuenta,
} from '../../services/cuentasService';
import {
  provisionarAdminZeroIam,
  provisionarCuentaZeroIamAdmin,
  sincronizarIndicesZeroIamAdmin,
} from '../../services/authClientService';
import {
  normalizarApellidoParaLogin,
  getRolSuffixParaLogin,
} from '../../utils/credencialesHelper';
import { buildCanonicalTechnicalEmail } from '../../utils/authIdentifierHelper';
import { getCuadranteDisplayAlias, getPersonaUnit } from '../../utils/cuadranteDisplayHelper';
import type { CuentaModalSaveData } from '../cuentas/CuentaModal';
import {
  EntregaCredencialTemporalModal,
  type CredencialTemporalItem,
} from '../cuentas/EntregaCredencialTemporalModal';
import { getAuditLogs, registrarAccionAudit } from '../../services/auditService';
import { useAuth } from '../../firebase/context';
import { PersonaFormModal } from '../personal/PersonaFormModal';
import {
  Shield,
  X,
  LayoutDashboard,
  CalendarDays,
  FileCheck,
  Users,
  KeyRound,
  History,
  FileSpreadsheet,
  Settings,
  ChevronRight,
  Database,
  BellRing,
  Send,
  Tag,
  Wrench,
} from 'lucide-react';
import { RevisionAliasAdminPanel } from '../admin/RevisionAliasAdminPanel';
import { DataAccessIssueBanner } from './DataAccessIssueBanner';
import {
  ADMIN_INDICES_SYNC_OPERATION,
  clearAdminMaintenanceIssue,
  reportAdminMaintenanceIssue,
  useAdminMaintenanceDiagnostics,
} from '../../services/adminMaintenanceDiagnostics';
import { DIRECTORY_PROJECTION_CONTRACT_VERSION } from '../../constants/dataIntegrity';
import { MAINTENANCE_MODE } from '../../constants/maintenance';

// Pages
import { AdminDashboardPage } from '../../pages/AdminDashboardPage';
import { PersonalPage } from '../../pages/PersonalPage';
import { PersonaDetailPage } from '../../pages/PersonaDetailPage';
import { CuadrantesPage } from '../../pages/CuadrantesPage';
import { CuentasPage } from '../../pages/CuentasPage';
import { HistorialPage } from '../../pages/HistorialPage';
import { ImportarExcelPage } from '../../pages/ImportarExcelPage';
import { ConfiguracionPage } from '../../pages/ConfiguracionPage';
import { ProximamentePage } from '../../pages/ProximamentePage';
import { DocumentosCambioSection } from '../cambios/DocumentosCambioSection';
import { PatrullasModule } from '../patrullas/PatrullasModule';
import { RespaldosModuleView } from '../backups/RespaldosModuleView';
import { asegurarBackupDiario, obtenerFechaDiaStr } from '../../services/backupRestoreService';
import { AvisoProgramadoCuadrantesModal } from '../configuracion/AvisoProgramadoCuadrantesModal';
import {
  getAvisoProgramadoConfig,
  getSlotsCompletadosLocal,
  mostrarNotificacionLocalAviso,
} from '../../services/emailAvisoManualService';
import {
  EmailProgramacionConfig,
  evaluarAvisoProgramadoPendiente,
} from '../../services/emailProgramacionScheduleHelper';

// Guardas de sesión para evitar repetir comprobaciones administrativas costosas
// cada vez que el layout se vuelve a montar (navegación, impersonación, recargas de vista).
const ADMIN_SESSION_FLAG_PREFIX = 'admin-layout:';
const hasAdminSessionFlag = (key: string): boolean => {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
};
const setAdminSessionFlag = (key: string): void => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(key, '1');
    }
  } catch {
    // Almacenamiento no disponible: la comprobación seguirá siendo idempotente en Firestore.
  }
};
const clearAdminSessionFlag = (key: string): void => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignorado.
  }
};

export const AdminLayout: React.FC = () => {
  const { currentCuenta, isImpersonating, startReadOnlyImpersonation } = useAuth();
  const [activeTab, setActiveTab] = useState<AdminTab>('inicio');
  const [selectedPersona, setSelectedPersona] = useState<Persona | null>(null);
  const [grupoActiva, setGrupoActiva] = useState<TipoServicio>('GUARDIA');
  const [pendingSolicitudIdToOpen, setPendingSolicitudIdToOpen] = useState<string | null>(null);
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState(false);

  // Data states
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [cuentas, setCuentas] = useState<Cuenta[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const maintenanceIssues = useAdminMaintenanceDiagnostics();
  const [retryingIndices, setRetryingIndices] = useState(false);

  // Modal for new persona from top action
  const [isNewPersonaModalOpen, setIsNewPersonaModalOpen] = useState(false);
  const [personaCredentialDelivery, setPersonaCredentialDelivery] =
    useState<CredencialTemporalItem | null>(null);

  // Estado global de aviso programado de envío de cuadrantes (UG + US)
  const [avisoPendiente, setAvisoPendiente] = useState<{
    config: EmailProgramacionConfig;
    slotKey: string;
    descripcionHorario: string | null;
    esAvisoAtrasado: boolean;
  } | null>(null);
  const [mostrarModalAviso, setMostrarModalAviso] = useState(false);
  const slotsPospuestosRef = React.useRef<Set<string>>(new Set());
  const slotsNotificadosRef = React.useRef<Set<string>>(new Set());
  const auditLogsRequestRef = React.useRef<{
    key: string;
    promise: Promise<AuditLog[]>;
  } | null>(null);
  const latestAuditRequestKeyRef = React.useRef<string>('');

  // La auditoría se carga sólo para las vistas que la muestran y con el límite
  // mínimo necesario: 5 registros en el panel, 100 en historial/detalle.
  const loadAuditLogsForView = async (
    tab: AdminTab = activeTab,
    persona: Persona | null = selectedPersona
  ) => {
    const maxResults = persona || tab === 'historial' ? 100 : tab === 'inicio' ? 5 : 0;
    if (maxResults === 0) return;

    const key = `${tab}|${persona?.id || ''}|${maxResults}`;
    latestAuditRequestKeyRef.current = key;
    try {
      let request = auditLogsRequestRef.current;
      if (!request || request.key !== key) {
        const promise = getAuditLogs({ maxResults });
        request = { key, promise };
        auditLogsRequestRef.current = request;
        const clearRequest = () => {
          if (auditLogsRequestRef.current?.promise === promise) {
            // Conserva el resultado resuelto un breve periodo para evitar
            // releer el mismo historial en remontajes inmediatos.
            setTimeout(() => {
              if (auditLogsRequestRef.current?.promise === promise) {
                auditLogsRequestRef.current = null;
              }
            }, 15_000);
          }
        };
        // `.then(ok, error)` evita un rechazo derivado sin manejar si la lectura falla.
        promise.then(clearRequest, clearRequest);
      }
      const logs = await request.promise;
      // Evita que una respuesta de una vista anterior pise la vista activa.
      if (latestAuditRequestKeyRef.current === key) {
        setAuditLogs(logs);
      }
    } catch (err) {
      console.warn('No se pudieron cargar los registros de auditoría:', err);
    }
  };

  const ensureAdminSessionMaintenance = () => {
    // No iniciar sincronizaciones ni copias automáticas mientras la aplicación
    // está en modo de sólo lectura. No marcar como completada ninguna tarea.
    if (MAINTENANCE_MODE) return;
    if (currentCuenta?.rol === 'ADMIN' && !isImpersonating) {
      // Sincronización idempotente y exclusiva de ADMIN de /directorio_operativo y cupos Zero-IAM.
      // Una vez por sesión de pestaña y cuenta administradora, no una por remontaje.
      const adminUid = currentCuenta?.uid || 'admin';
      // La versión del contrato invalida la marca de sesión tras desplegar una
      // corrección: una pestaña ADMIN ya abierta vuelve a sincronizar.
      const syncKey = `${ADMIN_SESSION_FLAG_PREFIX}indices:${DIRECTORY_PROJECTION_CONTRACT_VERSION}:${adminUid}`;
      if (!hasAdminSessionFlag(syncKey)) {
        setAdminSessionFlag(syncKey);
        sincronizarIndicesZeroIamAdmin()
          .then((result) => {
            if (result.success && (result.directorioDegradadoCount ?? 0) === 0) {
              clearAdminMaintenanceIssue(ADMIN_INDICES_SYNC_OPERATION);
            } else if (result.success) {
              reportAdminMaintenanceIssue(
                ADMIN_INDICES_SYNC_OPERATION,
                `La sincronización terminó, pero ${result.directorioDegradadoCount} ficha(s) del directorio siguen sin identidad válida. Revisa el personal afectado antes de que los usuarios soliciten permutas.`,
                'DIRECTORIO_DEGRADADO'
              );
            } else {
              // No dejar la marca de sesión como si hubiera funcionado: si no,
              // el reintento automático nunca se vuelve a ejecutar.
              clearAdminSessionFlag(syncKey);
              reportAdminMaintenanceIssue(
                ADMIN_INDICES_SYNC_OPERATION,
                result.error || 'No se pudieron sincronizar las proyecciones operativas.',
                result.code
              );
            }
          })
          .catch(() => {
            clearAdminSessionFlag(syncKey);
            reportAdminMaintenanceIssue(
              ADMIN_INDICES_SYNC_OPERATION,
              'No se pudieron sincronizar las proyecciones operativas. Los usuarios podrían ver datos incompletos.',
              'NETWORK_ERROR'
            );
          });
      }
    }

    // Asegurar copias diarias en segundo plano para ambas unidades. El ID canónico
    // ya garantiza idempotencia; la marca de sesión evita repetir getDoc en cada remontaje.
    const fechaDia = obtenerFechaDiaStr();
    (['GUARDIA', 'US'] as TipoServicio[]).forEach((tipoServicio) => {
      const backupKey = `${ADMIN_SESSION_FLAG_PREFIX}backup:${tipoServicio}:${fechaDia}`;
      if (hasAdminSessionFlag(backupKey)) return;
      setAdminSessionFlag(backupKey);
      asegurarBackupDiario(tipoServicio, {
        uid: currentCuenta?.uid || 'admin',
        nombre: currentCuenta?.nombre || 'Administrador',
        rol: currentCuenta?.rol,
      }).catch(() => {
        clearAdminSessionFlag(backupKey);
      });
    });
  };

  const reintentarSincronizacionIndices = async () => {
    setRetryingIndices(true);
    try {
      const result = await sincronizarIndicesZeroIamAdmin({ force: true });
      if (result.success && (result.directorioDegradadoCount ?? 0) === 0) {
        clearAdminMaintenanceIssue(ADMIN_INDICES_SYNC_OPERATION);
      } else if (result.success) {
        reportAdminMaintenanceIssue(
          ADMIN_INDICES_SYNC_OPERATION,
          `La sincronización terminó, pero ${result.directorioDegradadoCount} ficha(s) del directorio siguen sin identidad válida. Revisa el personal afectado antes de que los usuarios soliciten permutas.`,
          'DIRECTORIO_DEGRADADO'
        );
      } else {
        reportAdminMaintenanceIssue(
          ADMIN_INDICES_SYNC_OPERATION,
          result.error || 'No se pudieron sincronizar las proyecciones operativas.',
          result.code
        );
      }
    } finally {
      setRetryingIndices(false);
    }
  };

  const fetchAllData = async () => {
    try {
      const [fetchedPersonas, fetchedCuentas] = await Promise.all([
        getPersonas(),
        getCuentas(),
      ]);
      setPersonas(fetchedPersonas);
      setCuentas(fetchedCuentas);
      await loadAuditLogsForView();
    } catch (err) {
      console.error('Error fetching admin data:', err);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Inserta/actualiza una cuenta ya devuelta por una mutación sin recargar
   * /cuentas, /personas ni auditoría. Las lecturas dirigidas evitan tormentas
   * de lecturas tras operaciones administrativas habituales.
   */
  const onCuentaActualizadaLocal = (updated: Cuenta | null | undefined) => {
    if (!updated?.uid) return;
    setCuentas((prev) =>
      prev.some((c) => c.uid === updated.uid)
        ? prev.map((c) => (c.uid === updated.uid ? { ...c, ...updated } : c))
        : [...prev, updated]
    );
  };

  const verificarAvisoProgramado = async () => {
    try {
      const cfg = await getAvisoProgramadoConfig();
      const evaluacion = evaluarAvisoProgramadoPendiente({
        config: cfg,
        slotsCompletados: getSlotsCompletadosLocal(),
      });

      if (evaluacion.pendiente && evaluacion.slotKeyPendiente) {
        const slot = evaluacion.slotKeyPendiente;
        setAvisoPendiente({
          config: cfg,
          slotKey: slot,
          descripcionHorario: evaluacion.descripcionHorarioPendiente,
          esAvisoAtrasado: evaluacion.esAvisoAtrasado,
        });

        if (!slotsNotificadosRef.current.has(slot)) {
          slotsNotificadosRef.current.add(slot);
          if (!slotsPospuestosRef.current.has(slot)) {
            setMostrarModalAviso(true);
          }
          mostrarNotificacionLocalAviso({
            slotKey: slot,
            titulo: 'Recordatorio: Enviar Cuadrantes UG y US',
            mensaje: `Toca enviar los cuadrantes actualizados a ${cfg.destinatario} (${evaluacion.descripcionHorarioPendiente || cfg.horaEnvio}).`,
          });
        }
      } else {
        setAvisoPendiente(null);
      }
    } catch (err) {
      console.warn('[AdminLayout] Error comprobando aviso programado:', err);
    }
  };

  useEffect(() => {
    fetchAllData();
    ensureAdminSessionMaintenance();
    verificarAvisoProgramado();

    const intervalId = setInterval(() => {
      verificarAvisoProgramado();
    }, 20000);

    const handleAvisoUpdate = () => {
      verificarAvisoProgramado();
    };
    window.addEventListener('aviso_programado_updated', handleAvisoUpdate);
    window.addEventListener('focus', handleAvisoUpdate);

    return () => {
      clearInterval(intervalId);
      window.removeEventListener('aviso_programado_updated', handleAvisoUpdate);
      window.removeEventListener('focus', handleAvisoUpdate);
    };
  }, []);

  useEffect(() => {
    loadAuditLogsForView(activeTab, selectedPersona);
    // Sólo al cambiar de vista o de persona seleccionada; las mutaciones refrescan
    // la auditoría desde fetchAllData() con el mismo deduplicador en vuelo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, selectedPersona?.id]);

  const adminInfo = {
    uid: currentCuenta?.uid || 'admin-system',
    nombre: currentCuenta?.nombre || currentCuenta?.username || 'Administrador',
    rol: currentCuenta?.rol || 'ADMIN',
  };

  // Filtrar según grupo activa
  const personasFiltradas = personas.filter(
    (p) => (p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === grupoActiva
  );
  const cuentasFiltradas = cuentas.filter(
    (c) => c.rol === 'ADMIN' || (c.tipoServicio || 'GUARDIA') === grupoActiva
  );

  // Actions
  const handleSavePersona = async (data: any) => {
    await crearPersona(data, adminInfo);
    await fetchAllData();
  };

  const handleUpdatePersona = async (id: string, data: Partial<Persona>) => {
    const updated = await actualizarPersona(id, data, adminInfo);
    if (selectedPersona && selectedPersona.id === id && updated) {
      setSelectedPersona(updated);
    }
    await fetchAllData();
  };

  const handleTogglePersonaActive = async (persona: Persona) => {
    await toggleEstadoPersona(persona.id, !persona.activo, adminInfo);
    if (selectedPersona && selectedPersona.id === persona.id) {
      setSelectedPersona({ ...selectedPersona, activo: !persona.activo });
    }
    await fetchAllData();
  };

  const handleDeletePersona = async (persona: Persona) => {
    await eliminarPersona(persona.id, adminInfo);
    if (selectedPersona && selectedPersona.id === persona.id) {
      setSelectedPersona(null);
    }
    await fetchAllData();
  };

  const handleCreateCuenta = async (data: CuentaModalSaveData) => {
    const linkedPersona = data.personaId
      ? personas.find((p) => p.id === data.personaId) || null
      : null;
    const cleanUsername = (data.username || '').trim().toLowerCase();

    if (data.rol === 'ADMIN' && cleanUsername) {
      const provAdminRes = await provisionarAdminZeroIam({
        username: cleanUsername,
        nombre: data.nombre,
        alias: data.nombre,
        password: data.generateTemporaryPassword ? undefined : data.password,
        generateTemporaryPassword: data.generateTemporaryPassword !== false && !data.password,
      });

      if (!provAdminRes.success || !provAdminRes.cuenta) {
        throw new Error(
          provAdminRes.error ||
            'No se pudo provisionar la nueva cuenta de administrador en Firebase Authentication.'
        );
      }

      onCuentaActualizadaLocal(provAdminRes.cuenta);
      return {
        temporaryPassword: provAdminRes.temporaryPassword,
        cuenta: provAdminRes.cuenta,
        empleo: 'ADMIN',
      };
    }

    if (data.rol === 'USUARIO' && cleanUsername) {
      const provRes = await provisionarCuentaZeroIamAdmin({
        username: cleanUsername,
        password: data.generateTemporaryPassword ? undefined : data.password,
        generateTemporaryPassword: data.generateTemporaryPassword !== false && !data.password,
        nombre: data.nombre,
        grupo:
          linkedPersona?.grupo ||
          data.grupo ||
          (linkedPersona?.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
        empleo: linkedPersona?.empleo || data.empleo || 'ROL 2',
        personaId: data.personaId,
      });

      if (!provRes.success || !provRes.cuenta) {
        throw new Error(
          provRes.error || 'No se pudo provisionar la nueva cuenta en Firebase Authentication.'
        );
      }

      onCuentaActualizadaLocal(provRes.cuenta);
      return {
        temporaryPassword: provRes.temporaryPassword,
        cuenta: provRes.cuenta,
        empleo: linkedPersona?.empleo || data.empleo || 'ROL 2',
      };
    }

    const generatedUid = `user-${Date.now()}`;
    const nuevaCuenta = await crearCuenta(
      {
        ...data,
        email: cleanUsername ? buildCanonicalTechnicalEmail(cleanUsername) : data.email,
        uid: generatedUid,
      },
      adminInfo
    );
    onCuentaActualizadaLocal(nuevaCuenta);
  };

  const handleUpdateCuenta = async (uid: string, data: CuentaModalSaveData) => {
    const updated = await modificarCuenta(uid, data, adminInfo);
    onCuentaActualizadaLocal(updated);
  };

  const handleDeleteCuenta = async (cuenta: Cuenta) => {
    const updated = await eliminarCuenta(cuenta.uid, adminInfo);
    onCuentaActualizadaLocal(updated);
  };

  const handleToggleCuentaActive = async (cuenta: Cuenta) => {
    const updated = await toggleEstadoCuenta(cuenta.uid, !cuenta.activo, adminInfo);
    onCuentaActualizadaLocal(updated);
  };

  const handleCreateCuentaForPersona = async (persona: Persona) => {
    const cleanApellido = normalizarApellidoParaLogin(persona.nombre);
    const rolSuffix = getRolSuffixParaLogin(persona.empleo);
    const username = `${cleanApellido || 'usuario'}${rolSuffix}`;

    const provRes = await provisionarCuentaZeroIamAdmin({
      username,
      generateTemporaryPassword: true,
      nombre: persona.nombre,
      grupo: persona.grupo || (persona.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
      empleo: persona.empleo || 'ROL 2',
      personaId: persona.id,
    });

    if (!provRes.success || !provRes.cuenta) {
      throw new Error(
        provRes.error || 'No se pudo crear y activar la cuenta de acceso para esta persona.'
      );
    }

    onCuentaActualizadaLocal(provRes.cuenta);
    if (provRes.temporaryPassword) {
      setPersonaCredentialDelivery({
        cuentaUid: provRes.cuenta.uid,
        username,
        nombre: persona.nombre,
        rol: 'USUARIO',
        empleo: persona.empleo,
        temporaryPassword: provRes.temporaryPassword,
      });
    }
  };

  // Modo Administrador: Ver como usuario (estrictamente SOLO LECTURA y en memoria — R-07)
  const handleImpersonateUser = async (persona: Persona) => {
    if (!currentCuenta || currentCuenta.rol !== 'ADMIN') {
      alert('Acción restringida: solo los administradores pueden utilizar la función de simulación de usuario.');
      return;
    }

    try {
      // 1. Registrar en auditoría de acceso el inicio de la simulación
      await registrarAccionAudit(
        'MODO_ADMIN_VER_COMO_USUARIO_INICIO',
        adminInfo,
        {
          tipo: 'ADMINISTRACION',
          id: persona.id,
          nombre: persona.nombre,
        },
        `Admin ${adminInfo.nombre} activó la visualización simulada de SOLO LECTURA como el usuario ${getCuadranteDisplayAlias(persona as any, getPersonaUnit(persona as any), { isAdmin: true })} (${persona.empleo} - ${persona.grupo})`
      );

      // 2. Obtener cuenta existente o vista simulada sin escribir credenciales inseguras
      let targetCuenta = cuentas.find((c) => c.personaId === persona.id);
      if (!targetCuenta) {
        const cleanUser = `${normalizarApellidoParaLogin(persona.nombre)}${getRolSuffixParaLogin(persona.empleo)}`;
        targetCuenta = {
          id: `user-${persona.id}`,
          uid: `user-${persona.id}`,
          personaId: persona.id,
          username: cleanUser,
          nombre: persona.nombre,
          email: buildCanonicalTechnicalEmail(cleanUser),
          rol: 'USUARIO',
          tipoServicio: persona.tipoServicio || (persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
          activo: true,
          fechaCreacion: persona.fechaCreacion || new Date().toISOString(),
          ultimoAcceso: new Date().toISOString(),
        };
      }

      // 3. Activar modo simulación solo lectura en memoria (sin localStorage)
      startReadOnlyImpersonation(targetCuenta, persona);
    } catch (err) {
      console.error('Error al simular usuario:', err);
      alert('No se pudo activar la vista como usuario.');
    }
  };

  const stats: StatsPersonal = calcularStats(personas, cuentas);

  return (
    <div className="flex min-h-screen flex-col bg-slate-100 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Header */}
      <Header
        onToggleMobileMenu={() => setIsMobileDrawerOpen(true)}
        onNavigateTab={(tab: any, referenciaId?: any) => {
          setSelectedPersona(null);
          if (referenciaId?.startsWith('cambio-') || tab === 'cambios' || tab === 'solicitud_cambio' || tab === 'solicitudes') {
            setActiveTab('inicio');
            if (referenciaId) {
              setPendingSolicitudIdToOpen(referenciaId);
            }
          } else if (tab === 'cuadrantes') {
            setActiveTab('cuadrantes');
          } else if (tab === 'personal') {
            setActiveTab('personal');
          } else if (tab === 'inicio') {
            setActiveTab('inicio');
          } else if (tab === 'documentos') {
            setActiveTab('documentos');
          }
        }}
      />

      {/* Main Container with Sidebar + Content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar for Desktop */}
        <Sidebar
          activeTab={activeTab}
          onSelectTab={(tab) => {
            setSelectedPersona(null);
            setActiveTab(tab);
          }}
          personasCount={personasFiltradas.filter((p) => p.activo).length}
        />

        {/* Dynamic Body Content */}
        <main className="flex-1 overflow-y-auto p-4 pb-24 sm:p-6 lg:p-8 md:pb-8">
          <div className="mx-auto max-w-6xl space-y-4">
            {MAINTENANCE_MODE && (
              <div
                role="status"
                className="flex items-start gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 shadow-xs dark:border-amber-700/70 dark:bg-amber-950/40 dark:text-amber-100"
              >
                <Wrench className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div>
                  <div className="font-bold">Modo mantenimiento activo</div>
                  <div className="mt-0.5 leading-relaxed">
                    Los usuarios ordinarios están bloqueados. El acceso es de solo lectura:
                    puedes verificar cuadrantes, patrullas y cuentas, pero no guardar cambios.
                  </div>
                </div>
              </div>
            )}
            {!loading && <DataAccessIssueBanner empty={personas.length === 0} />}
            {!loading && maintenanceIssues.length > 0 && (
              <div
                role="alert"
                className="p-4 rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 text-xs leading-relaxed space-y-2 shadow-xs"
              >
                <p className="font-black uppercase tracking-wide flex items-center gap-2">
                  <Database className="w-4 h-4 shrink-0" />
                  Mantenimiento de datos incompleto
                </p>
                {maintenanceIssues.map((issue) => (
                  <p key={issue.operation}>
                    {issue.message}
                    {issue.code ? ` (${issue.code})` : ''}
                  </p>
                ))}
                <p>
                  Los usuarios ordinarios podrían seguir viendo datos antiguos o incompletos hasta que la
                  sincronización finalice correctamente.
                </p>
                <button
                  type="button"
                  onClick={reintentarSincronizacionIndices}
                  disabled={retryingIndices}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  <Database className={`w-3.5 h-3.5 ${retryingIndices ? 'animate-pulse' : ''}`} />
                  <span>{retryingIndices ? 'Sincronizando…' : 'Reintentar sincronización'}</span>
                </button>
              </div>
            )}
            {/* SELECTOR DE GRUPO OPERATIVO (Administración) */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs">
              <div className="flex items-center gap-3">
                <div className={`p-2 rounded-xl text-white ${grupoActiva === 'GUARDIA' ? 'bg-blue-600' : 'bg-indigo-600'}`}>
                  <Shield className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">
                    Grupo Operativo Seleccionado
                  </span>
                  <span className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                    {grupoActiva === 'GUARDIA' ? 'U.G.' : 'U.S.'}
                    <span className="text-xs font-semibold text-slate-500 font-mono">
                      {grupoActiva === 'GUARDIA' ? '(Guardias 24h)' : '(Turnos 12h)'}
                    </span>
                  </span>
                </div>
              </div>

              <div className="flex items-center bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700 self-start sm:self-auto">
                <button
                  id="btn-switch-guardia"
                  onClick={() => setGrupoActiva('GUARDIA')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                    grupoActiva === 'GUARDIA'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Guardia (24h)
                </button>
                <button
                  id="btn-switch-us"
                  onClick={() => setGrupoActiva('US')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                    grupoActiva === 'US'
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  U.S. (12h)
                </button>
              </div>
            </div>

            {avisoPendiente && (
              <div className="mb-4 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs shadow-xs dark:border-amber-700/70 dark:bg-amber-950/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start sm:items-center gap-2.5">
                  <BellRing className="h-4 w-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
                  <div className="text-amber-950 dark:text-amber-100">
                    <strong>Recordatorio programado pendiente:</strong> Enviar los cuadrantes actualizados de <strong>UG y US</strong> a <span className="font-mono">{avisoPendiente.config.destinatario}</span>
                    {avisoPendiente.descripcionHorario ? ` (${avisoPendiente.descripcionHorario})` : ''}.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMostrarModalAviso(true)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white px-3.5 py-2 text-[11px] font-bold shrink-0 cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>Generar Excel (.xlsx) y Preparar Correo</span>
                </button>
              </div>
            )}

            {selectedPersona ? (
              <PersonaDetailPage
                persona={selectedPersona}
                cuentas={cuentasFiltradas}
                auditLogs={auditLogs}
                onBack={() => setSelectedPersona(null)}
                onUpdatePersona={handleUpdatePersona}
                onTogglePersonaActive={handleTogglePersonaActive}
                onToggleCuentaActive={handleToggleCuentaActive}
                onCreateCuentaForPersona={handleCreateCuentaForPersona}
                onImpersonate={handleImpersonateUser}
              />
            ) : (
              <>
                {/* El panel se mantiene montado (oculto) al cambiar de pestaña.
                    Así sus suscripciones y datos no se descargan de nuevo en cada
                    vuelta a «Panel Principal», que era la principal fuente de
                    lecturas repetidas de notificaciones, solicitudes y servicios. */}
                <div className={activeTab === 'inicio' ? '' : 'hidden'}>
                  <AdminDashboardPage
                    personas={personasFiltradas}
                    todasLasPersonas={personas}
                    cuentas={cuentasFiltradas}
                    stats={stats}
                    recentLogs={auditLogs}
                    onSelectTab={setActiveTab}
                    onOpenNewPersonaModal={() => setIsNewPersonaModalOpen(false)}
                    adminInfo={adminInfo}
                    onRefreshPersonal={fetchAllData}
                    pendingSolicitudId={pendingSolicitudIdToOpen}
                    onClearPendingSolicitud={() => setPendingSolicitudIdToOpen(null)}
                  />
                </div>

                {activeTab === 'cuadrantes' && (
                  <CuadrantesPage
                    personas={personasFiltradas}
                    tipoServicio={grupoActiva}
                    onRefreshPersonal={fetchAllData}
                  />
                )}

                {activeTab === 'patrullas' && (
                  <PatrullasModule
                    personas={personas}
                    cuenta={currentCuenta}
                  />
                )}

                {activeTab === 'documentos' && (
                  <DocumentosCambioSection isAdmin={true} />
                )}

                {activeTab === 'personal' && (
                  <PersonalPage
                    personas={personasFiltradas}
                    cuentas={cuentasFiltradas}
                    tipoServicio={grupoActiva}
                    onSavePersona={handleSavePersona}
                    onUpdatePersona={handleUpdatePersona}
                    onDeletePersona={handleDeletePersona}
                    onTogglePersonaActive={handleTogglePersonaActive}
                    onOpenDetail={(p) => setSelectedPersona(p)}
                    onImpersonatePersona={handleImpersonateUser}
                  />
                )}

                {activeTab === 'cuentas' && (
                  <CuentasPage
                    cuentas={cuentasFiltradas}
                    personas={personasFiltradas}
                    onCreateCuenta={handleCreateCuenta}
                    onUpdateCuenta={handleUpdateCuenta}
                    onDeleteCuenta={handleDeleteCuenta}
                    onToggleActive={handleToggleCuentaActive}
                    onRefreshCuentas={fetchAllData}
                    onCuentaActualizada={(updated) => {
                      // Actualización local O(1): las operaciones de credenciales ya
                      // devuelven la cuenta y su estado, sin releer /cuentas ni /personas.
                      setCuentas((prev) =>
                        prev.some((c) => c.uid === updated.uid)
                          ? prev.map((c) => (c.uid === updated.uid ? { ...c, ...updated } : c))
                          : [...prev, updated]
                      );
                    }}
                  />
                )}

                {activeTab === 'alias' && <RevisionAliasAdminPanel />}

                {activeTab === 'historial' && <HistorialPage logs={auditLogs} />}

                {activeTab === 'backups' && (
                  <RespaldosModuleView
                    grupoActiva={grupoActiva}
                    onRestorationCompleted={fetchAllData}
                  />
                )}

                {activeTab === 'excel' && (
                  <ImportarExcelPage
                    personas={personas}
                    tipoServicio={grupoActiva}
                    onImportCompleted={fetchAllData}
                  />
                )}

                {activeTab === 'config' && (
                  <ConfiguracionPage
                    onRefreshAllData={fetchAllData}
                    onNavigateToBackups={() => setActiveTab('backups')}
                  />
                )}

                {activeTab === 'proximamente' && <ProximamentePage />}
              </>
            )}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <MobileNav
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setSelectedPersona(null);
          setActiveTab(tab);
        }}
      />

      {/* Mobile Drawer Navigation */}
      {isMobileDrawerOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden animate-fade-in">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
            onClick={() => setIsMobileDrawerOpen(false)}
          />

          {/* Drawer content */}
          <div className="relative w-72 max-w-[85vw] bg-slate-900 text-white h-full flex flex-col shadow-2xl border-r border-slate-800 z-10 overflow-y-auto">
            {/* Header */}
            <div className="flex items-center justify-between p-4 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-600 font-bold text-white shadow-sm">
                  <Shield className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-white leading-tight">Administración U.G.</h3>
                  <p className="text-[10px] text-slate-400">Navegación general</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsMobileDrawerOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white transition cursor-pointer"
                aria-label="Cerrar menú"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Nav list */}
            <div className="flex-1 p-3 space-y-1.5 overflow-y-auto">
              {[
                { id: 'inicio', label: 'Panel Principal', icon: LayoutDashboard, desc: 'Métricas y guardias' },
                { id: 'cuadrantes', label: 'Cuadrante Maestro', icon: CalendarDays, desc: 'Generación y 24h' },
                { id: 'patrullas', label: 'Patrullas U.G.', icon: Shield, desc: 'Capa independiente • 0h' },
                { id: 'documentos', label: 'Diligencias de Cambio', icon: FileCheck, desc: 'Documentos y diligencias' },
                { id: 'personal', label: 'Personal y Usuarios', icon: Users, desc: 'Gestión de personal' },
                { id: 'cuentas', label: 'Cuentas de Acceso', icon: KeyRound, desc: 'Roles y credenciales' },
                { id: 'alias', label: 'Revisión de Alias', icon: Tag, desc: 'Aprobación e historial' },
                { id: 'historial', label: 'Trazabilidad & Auditoría', icon: History, desc: 'Registro inmutable' },
                { id: 'backups', label: 'Respaldos & Restauración', icon: Database, desc: 'Puntos de retorno' },
                { id: 'excel', label: 'Importar Personal Excel', icon: FileSpreadsheet, desc: 'Carga masiva .xlsx' },
                { id: 'config', label: 'Ajustes', icon: Settings, desc: 'Configuración general' },
              ].map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedPersona(null);
                      setActiveTab(item.id as AdminTab);
                      setIsMobileDrawerOpen(false);
                    }}
                    className={`w-full flex items-center justify-between p-2.5 rounded-xl text-left transition cursor-pointer ${
                      isActive
                        ? 'bg-blue-600 text-white font-bold shadow-sm'
                        : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                          isActive ? 'bg-white/20 text-white' : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="truncate">
                        <div className="text-xs font-semibold leading-tight">{item.label}</div>
                        <div className={`text-[10px] truncate ${isActive ? 'text-blue-100' : 'text-slate-400'}`}>
                          {item.desc}
                        </div>
                      </div>
                    </div>
                    <ChevronRight className={`h-4 w-4 shrink-0 ${isActive ? 'text-white' : 'text-slate-500'}`} />
                  </button>
                );
              })}
            </div>

            {/* Footer */}
            <div className="p-3 border-t border-slate-800 bg-slate-950/60 text-[10px] text-slate-400 text-center">
              Sistema de Gestión Operativa • v3.0
            </div>
          </div>
        </div>
      )}

      {/* Global New Persona Modal */}
      <PersonaFormModal
        isOpen={isNewPersonaModalOpen}
        onClose={() => setIsNewPersonaModalOpen(false)}
        onSave={handleSavePersona}
      />

      {/* Modal Efímero de Entrega de Credencial Temporal creada desde Ficha de Persona */}
      <EntregaCredencialTemporalModal
        isOpen={Boolean(personaCredentialDelivery)}
        credentials={personaCredentialDelivery ? [personaCredentialDelivery] : []}
        onCloseAndWipe={() => setPersonaCredentialDelivery(null)}
      />

      {/* Modal Global de Aviso Programado de Envío (UG + US Excel .xlsx) */}
      {avisoPendiente && (
        <AvisoProgramadoCuadrantesModal
          isOpen={mostrarModalAviso}
          onClose={() => setMostrarModalAviso(false)}
          config={avisoPendiente.config}
          slotKeyPendiente={avisoPendiente.slotKey}
          descripcionHorario={avisoPendiente.descripcionHorario}
          esAvisoAtrasado={avisoPendiente.esAvisoAtrasado}
          onCompletado={() => {
            setMostrarModalAviso(false);
            setAvisoPendiente(null);
            verificarAvisoProgramado();
          }}
          onPosponer={() => {
            slotsPospuestosRef.current.add(avisoPendiente.slotKey);
            setMostrarModalAviso(false);
          }}
        />
      )}
    </div>
  );
};
