import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  User,
  onAuthStateChanged,
  onIdTokenChanged,
  signInWithEmailAndPassword,
  signInWithCustomToken,
  signOut,
} from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { auth, db } from './config';
import { Cuenta, Notificacion, Persona, RolUsuario } from '../types';
import { getCuentaByUid, registrarAccesoCuenta } from '../services/cuentasService';
import { getPersonas, getPersonasLoadState } from '../services/personasService';
import { DataLoadState } from '../services/dataLoadState';
import {
  initFCMClient,
  desregistrarSuscripcionWebPushVapid,
} from '../services/pushNotificationService';
import { desregistrarDispositivoFCM } from '../services/fcmTokenService';
import {
  getNotificaciones as subscribeNotificacionesRefresh,
  subscribeNotificaciones,
} from '../services/notificacionesService';
import { BrowserNotificationDispatcher } from '../services/browserNotificationDeliveryService';
import {
  acceptDataProtectionNoticeViaServer,
  fetchCurrentSessionBundleViaServer,
  fetchDataProtectionStatusViaServer,
  isClientLoginInProgress,
  loginWithGoogleViaServer,
  logoutViaServer,
  setAuthSessionToken,
  submitAliasDecisionViaServer,
  updateMyAliasViaServer,
  type AuthSessionInfo,
} from '../services/authClientService';
import {
  activateImpersonationMode,
  clearImpersonationMode,
  getImpersonationState,
  subscribeImpersonationState,
  type ImpersonationState,
} from '../utils/impersonationGuard';
import {
  purgeSensitiveBrowserStorage,
  rescatarDatosNoSincronizadosLocalStorage,
} from '../services/dataIntegrityInventoryService';
import { desconectarGmailOAuth } from '../services/gmailAuthService';
import { resolveApprovedAlias } from '../utils/aliasHelper';
import {
  isInternalTechnicalAuthEmail,
  resolvePendingActivationIsGoogleRecovery,
} from '../utils/authIdentifierHelper';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
  type AliasDecisionOrigin,
  type AliasDecisionRecord,
  type AliasDecisionType,
  type AliasProposalRecord,
  type DataProtectionStatus,
} from '../constants/proteccionDatosAviso';
import { BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO } from '../constants/featureFlags';
import { MAINTENANCE_MODE } from '../constants/maintenance';

export interface AuthContextType {
  firebaseUser: User | null;
  currentCuenta: Cuenta | null;
  currentPersona: Persona | null;
  currentAlias: string | null;
  personas: Persona[];
  /** Estado de la carga de personas: éxito, caché, error o cargando. */
  personasLoad: DataLoadState;
  /** Reintenta la carga de personas de la sesión activa. */
  refreshPersonas: () => Promise<void>;
  rol: RolUsuario | null;
  isAdmin: boolean;
  isUsuario: boolean;
  authSessionInfo: AuthSessionInfo | null;
  isGoogleRecoverySession: boolean;
  loading: boolean;
  authError: string | null;
  isImpersonating: boolean;
  impersonationState: ImpersonationState;
  dataProtectionStatus: DataProtectionStatus | null;
  dataProtectionAccepted: boolean;
  /** Notificaciones ya filtradas para la sesión activa (canal compartido). */
  notificaciones: Notificacion[];
  refreshNotificaciones: () => Promise<void>;
  acceptDataProtectionNotice: () => Promise<{ success: boolean; error?: string }>;
  saveAliasDecision: (params: {
    decision: AliasDecisionType;
    nuevoAlias?: string;
    origen?: AliasDecisionOrigin;
  }) => Promise<{
    success: boolean;
    estado?: 'MANTENIDO' | 'PENDIENTE_REVISION';
    message?: string;
    aliasActual?: string | null;
    aliasVisible?: string;
    propuestaPendiente?: AliasProposalRecord | null;
    decisionAlias?: AliasDecisionRecord;
    error?: string;
  }>;
  updateMyAlias: (alias: string) => Promise<{
    success: boolean;
    estado?: 'PENDIENTE_REVISION';
    message?: string;
    aliasActual?: string | null;
    aliasVisible?: string;
    propuestaPendiente?: AliasProposalRecord | null;
    decisionAlias?: AliasDecisionRecord;
    error?: string;
  }>;
  loginWithEmail: (email: string, password: string) => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  completeAuthenticatedSession: (
    cuenta: Cuenta,
    firebaseCustomToken?: string | null,
    proteccionDatos?: DataProtectionStatus | null,
    authSessionInfo?: AuthSessionInfo | null
  ) => Promise<void>;
  startReadOnlyImpersonation: (targetCuenta: Cuenta, targetPersona?: Persona | null) => void;
  exitReadOnlyImpersonation: () => Promise<void>;
  /** Conservado solo para compatibilidad controlada con salida de simulación en memoria */
  loginAsSimulatedUser: (simulatedUid: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

// REVERSIÓN TEMPORAL (orden expresa del propietario): mientras el bloqueo del Aviso de
// Privacidad esté desactivado, la sesión puede cargar el contexto de personas/FCM sin exigir
// constancia vigente. Con el bloqueo reactivado, vuelve a exigirse. No borra constancias.
const sesionPermiteCargarPersonas = (dp?: DataProtectionStatus | null): boolean =>
  !BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO || Boolean(dp?.aceptadoVigente);

// Modalidad 2: durante mantenimiento sólo la administración puede seguir
// recibiendo datos operativos. Los usuarios conservan su sesión para poder
// cerrar sesión, pero no se cargan sus paneles ni datos de trabajo.
const sesionTieneAccesoOperativo = (cuenta?: Pick<Cuenta, 'rol'> | null): boolean =>
  !MAINTENANCE_MODE || cuenta?.rol === 'ADMIN';

const DEFAULT_PENDING_DP_STATUS: DataProtectionStatus = {
  aceptadoVigente: false,
  versionVigente: PROTECCION_DATOS_AVISO_VERSION,
  textoIdVigente: PROTECCION_DATOS_TEXTO_ID,
  aceptacionActual: null,
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [currentCuenta, setCurrentCuenta] = useState<Cuenta | null>(null);
  const latestCuentaRef = useRef<Cuenta | null>(null);
  latestCuentaRef.current = currentCuenta;
  const [realAdminCuenta, setRealAdminCuenta] = useState<Cuenta | null>(null);
  const [currentPersona, setCurrentPersona] = useState<Persona | null>(null);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [personasLoad, setPersonasLoad] = useState<DataLoadState>({
    status: 'idle',
    message: null,
    at: 0,
  });
  const [notificaciones, setNotificaciones] = useState<Notificacion[]>([]);
  const [dataProtectionStatus, setDataProtectionStatus] = useState<DataProtectionStatus | null>(null);
  const [authSessionInfo, setAuthSessionInfo] = useState<AuthSessionInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [impersonationState, setImpersonationState] = useState<ImpersonationState>(() =>
    getImpersonationState()
  );

  useEffect(() => {
    // Limpiar cualquier clave heredada de autoridad en localStorage
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem('app_active_uid');
        localStorage.removeItem('admin_impersonator_uid');
        localStorage.removeItem('admin_impersonator_nombre');
      } catch {
        // Ignorar
      }
    }
    return subscribeImpersonationState(setImpersonationState);
  }, []);

  const loadPersonasForSession = async (cuenta: Cuenta) => {
    try {
      const esAdmin = cuenta.rol === 'ADMIN';
      // Modalidad 2: durante mantenimiento no cargar datos operativos para
      // sesiones ordinarias, ni siquiera si ya estaban autenticadas.
      if (MAINTENANCE_MODE && !esAdmin) {
        setPersonas([]);
        setCurrentPersona(null);
        setPersonasLoad({ status: 'idle', message: null, at: Date.now() });
        return;
      }
      const lista = await getPersonas({
        activoOnly: false,
        requesterRol: esAdmin ? 'ADMIN' : 'USUARIO',
        requesterPersonaId: cuenta.personaId,
        ...(esAdmin ? {} : { tipoServicio: cuenta.tipoServicio || 'GUARDIA' }),
      });

      const approvedCuentaAlias = resolveApprovedAlias(cuenta);
      const hydratedLista =
        !esAdmin && cuenta.personaId && approvedCuentaAlias
          ? lista.map((p) => {
              if (p.id !== cuenta.personaId) return p;
              const existingAlias = resolveApprovedAlias(p);
              if (existingAlias) return p;
              return {
                ...p,
                alias: approvedCuentaAlias,
                nombre: approvedCuentaAlias,
              };
            })
          : lista;

      setPersonas(hydratedLista);
      setPersonasLoad(getPersonasLoadState());
      if (cuenta.personaId) {
        const match = hydratedLista.find((p) => p.id === cuenta.personaId) || null;
        setCurrentPersona(match);
      } else {
        setCurrentPersona(null);
      }
    } catch {
      setPersonasLoad({
        status: 'error',
        message: 'No se ha podido cargar el personal. Reintenta antes de solicitar una permuta o un cambio.',
        at: Date.now(),
      });
      setCurrentPersona(null);
    }
  };

  const refreshPersonas = async () => {
    if (latestCuentaRef.current) {
      await loadPersonasForSession(latestCuentaRef.current);
    }
  };

  const syncFirebaseCustomToken = async (customToken?: string | null) => {
    if (!customToken) return;
    try {
      const cred = await signInWithCustomToken(auth, customToken);
      setFirebaseUser(cred.user);
    } catch (err: any) {
      console.warn('[AuthContext] signInWithCustomToken diferido:', err?.message || err);
    }
  };

  const resolveAccountByUid = async (uid: string) => {
    try {
      let cuenta = await getCuentaByUid(uid).catch(() => null);
      let invalidAuthLinkMessage: string | null = null;

      if (!cuenta) {
        try {
          const linkSnap = await getDoc(doc(db, 'auth_links', uid));
          if (linkSnap.exists()) {
            const linkData = linkSnap.data() as Record<string, any>;
            if (linkData.activo === false) {
              invalidAuthLinkMessage =
                'Tu vinculación de acceso se encuentra desactivada. Contacta con los administradores.';
            } else if (
              typeof linkData.cuentaUid !== 'string' ||
              !linkData.cuentaUid.trim() ||
              linkData.cuentaUid !== linkData.cuentaUid.trim()
            ) {
              invalidAuthLinkMessage =
                'La vinculación técnica de tu cuenta (auth_links.cuentaUid) presenta un formato inconsistente. Contacta con los administradores.';
            } else {
              cuenta = await getCuentaByUid(linkData.cuentaUid).catch(() => null);
            }
          }
        } catch {
          // Si auth_links no existe o no es accesible, denegar acceso sin crear vínculos
        }
      }

      if (cuenta) {
        if (!cuenta.activo) {
          setAuthError('Tu cuenta se encuentra desactivada. Contacta con los administradores.');
          setCurrentCuenta(null);
          setCurrentPersona(null);
          setDataProtectionStatus(null);
          return;
        }
        const dpStatus = (await fetchDataProtectionStatusViaServer()) || DEFAULT_PENDING_DP_STATUS;
        setDataProtectionStatus(dpStatus);
        setCurrentCuenta(cuenta);
        setAuthError(null);
        // Misma reversión temporal que el resto de la sesión: con el bloqueo desactivado,
        // la carga de personas no exige constancia v4 (antes quedaba fuera de la reversión
        // y dejaba la sesión restaurada con listas vacías).
        if (sesionPermiteCargarPersonas(dpStatus) && sesionTieneAccesoOperativo(cuenta)) {
          await loadPersonasForSession(cuenta);
          registrarAccesoCuenta(cuenta.uid).catch(() => {});
        }
        return;
      }

      setAuthSessionToken(null);
      await signOut(auth).catch(() => {});
      setAuthError(
        invalidAuthLinkMessage ||
          'Tu usuario no está vinculado a ninguna cuenta operativa. Contacta con los administradores.'
      );
      setCurrentCuenta(null);
      setCurrentPersona(null);
      setDataProtectionStatus(null);
    } catch (error: any) {
      setAuthError(error?.message || 'Error al cargar el perfil de cuenta.');
      setCurrentCuenta(null);
      setCurrentPersona(null);
      setDataProtectionStatus(null);
    }
  };

  // REVERSIÓN TEMPORAL (orden expresa): con el bloqueo desactivado, el acceso se considera
  // permitido a efectos de sesión (carga de datos, FCM, avisos). La constancia histórica
  // registrada no se modifica ni se pierde.
  const dataProtectionAccepted = !BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO
    ? true
    : Boolean(
        dataProtectionStatus &&
          dataProtectionStatus.aceptadoVigente &&
          dataProtectionStatus.versionVigente === PROTECCION_DATOS_AVISO_VERSION
      );

  // Inicializar FCM solo cuando el usuario está autenticado, ha aceptado el aviso y no está simulando
  useEffect(() => {
    if (currentCuenta?.uid && dataProtectionAccepted && !impersonationState.active &&
        (!MAINTENANCE_MODE || currentCuenta.rol === 'ADMIN')) {
      initFCMClient(currentCuenta.uid).catch(() => {});
    }
  }, [currentCuenta?.uid, currentCuenta?.rol, dataProtectionAccepted, impersonationState.active]);

  // Receptor centralizado de notificaciones de navegador/Chrome del lado DESTINATARIO:
  // solo proyecta notificaciones cuya sesión autenticada coincida exactamente con el destinatario
  // real (nunca dispara avisos destinados a terceros en el navegador del administrador emisor).
  const activeNotifPersonaId = currentPersona?.id || currentCuenta?.personaId || null;
  const activeNotifTipoServicio =
    currentPersona?.grupo === 'US_SEGURIDAD' || currentCuenta?.tipoServicio === 'US'
      ? 'US'
      : 'GUARDIA';

  useEffect(() => {
    if (!currentCuenta?.uid || !dataProtectionAccepted || impersonationState.active ||
        (MAINTENANCE_MODE && currentCuenta.rol !== 'ADMIN')) {
      return;
    }

    const sessionIsAdmin = currentCuenta.rol === 'ADMIN';
    const dispatcher = new BrowserNotificationDispatcher({
      uid: currentCuenta.uid,
      personaId: activeNotifPersonaId,
      rol: currentCuenta.rol,
      tipoServicio: activeNotifTipoServicio,
      isImpersonating: impersonationState.active,
    });

    // Único canal de notificaciones de la sesión: actualiza el estado compartido
    // (Header/Portal) y mantiene intacto el dispatcher de navegador.
    const unsubscribe = subscribeNotificaciones(
      (notifs) => {
        setNotificaciones(notifs);
        dispatcher.processIncomingNotifications(notifs).catch(() => {});
      },
      activeNotifPersonaId,
      currentCuenta.uid,
      sessionIsAdmin,
      sessionIsAdmin ? undefined : activeNotifTipoServicio
    );

    return () => {
      unsubscribe();
      setNotificaciones([]);
      dispatcher.reset(false);
    };
  }, [
    currentCuenta?.uid,
    currentCuenta?.rol,
    activeNotifPersonaId,
    activeNotifTipoServicio,
    dataProtectionAccepted,
    impersonationState.active,
  ]);

  // Restaurar sesión mediante token verificado del servidor o Firebase Auth nativo (Zero-IAM)
  useEffect(() => {
    let active = true;
    let unsubAuth: (() => void) | undefined;
    let unsubToken: (() => void) | undefined;

    // Mantener el Firebase ID Token siempre renovado automáticamente en authClientService (Zero-IAM)
    unsubToken = onIdTokenChanged(auth, async (user) => {
      if (!active) return;
      if (user) {
        try {
          const freshToken = await user.getIdToken();
          if (freshToken) setAuthSessionToken(freshToken);
        } catch {
          // Ignorar fallo puntual de renovación offline
        }
      }
    });

    const bootstrapAuth = async () => {
      try {
        // Si Firebase Auth ya tiene usuario activo, refrescar ID Token antes de consultar /api/auth/me
        if (auth.currentUser) {
          const idToken = await auth.currentUser.getIdToken().catch(() => null);
          if (idToken) setAuthSessionToken(idToken);
        }
        const bundle = await fetchCurrentSessionBundleViaServer();
        if (active && bundle && bundle.cuenta.activo) {
          // NC-11: Renovar Firebase Custom Token si el backend opera con Admin SDK
          await syncFirebaseCustomToken(bundle.firebaseCustomToken);
          setDataProtectionStatus(bundle.proteccionDatos || DEFAULT_PENDING_DP_STATUS);
          setAuthSessionInfo(bundle.authSessionInfo ?? null);
          setCurrentCuenta(bundle.cuenta);
          setAuthError(null);
          if (sesionPermiteCargarPersonas(bundle.proteccionDatos) && sesionTieneAccesoOperativo(bundle.cuenta)) {
            await loadPersonasForSession(bundle.cuenta);
          }
          if (active) setLoading(false);
          unsubAuth = onAuthStateChanged(auth, (user) => {
            if (active && user) setFirebaseUser(user);
          });
          return;
        }
      } catch {
        // Fallback a Firebase Auth listener
      }

      unsubAuth = onAuthStateChanged(auth, async (user) => {
        if (!active) return;
        setFirebaseUser(user);
        // Evitar condición de carrera mientras loginViaServer ejecuta
        // signInWithEmailAndPassword + POST /api/auth/login.
        if (isClientLoginInProgress()) {
          return;
        }
        if (user) {
          try {
            const freshToken = await user.getIdToken();
            if (freshToken) setAuthSessionToken(freshToken);
            const bundle = await fetchCurrentSessionBundleViaServer();
            if (active && bundle && bundle.cuenta.activo) {
              setDataProtectionStatus(bundle.proteccionDatos || DEFAULT_PENDING_DP_STATUS);
              setAuthSessionInfo(bundle.authSessionInfo ?? null);
              setCurrentCuenta(bundle.cuenta);
              setAuthError(null);
              if (sesionPermiteCargarPersonas(bundle.proteccionDatos) && sesionTieneAccesoOperativo(bundle.cuenta)) {
                await loadPersonasForSession(bundle.cuenta);
              }
              if (active) setLoading(false);
              return;
            }
          } catch {
            // Fallback a lectura directa en Firestore si el backend no respondió
          }
          await resolveAccountByUid(user.uid);
        } else if (!impersonationState.active) {
          setCurrentCuenta(null);
          setCurrentPersona(null);
          setDataProtectionStatus(null);
        }
        if (active) setLoading(false);
      });
    };

    bootstrapAuth();

    return () => {
      active = false;
      if (unsubAuth) unsubAuth();
      if (unsubToken) unsubToken();
    };
  }, []);

  const completeAuthenticatedSession = async (
    cuenta: Cuenta,
    firebaseCustomToken?: string | null,
    proteccionDatos?: DataProtectionStatus | null,
    sessionInfo?: AuthSessionInfo | null
  ) => {
    setLoading(true);
    setAuthError(null);
    clearImpersonationMode();
    setRealAdminCuenta(null);

    try {
      await syncFirebaseCustomToken(firebaseCustomToken);

      const resolvedDp =
        proteccionDatos ||
        (await fetchDataProtectionStatusViaServer()) ||
        DEFAULT_PENDING_DP_STATUS;
      setDataProtectionStatus(resolvedDp);
      if (sessionInfo !== undefined) {
        setAuthSessionInfo(sessionInfo);
      }

      const { password: _p, passwordHash: _h, passwordSalt: _s, ...safeCuenta } = cuenta;
      setCurrentCuenta(safeCuenta as Cuenta);
      if (sesionPermiteCargarPersonas(resolvedDp) && sesionTieneAccesoOperativo(safeCuenta as Cuenta)) {
        await loadPersonasForSession(safeCuenta as Cuenta);
      }
    } finally {
      setLoading(false);
    }
  };

  const acceptDataProtectionNotice = async (): Promise<{ success: boolean; error?: string }> => {
    const res = await acceptDataProtectionNoticeViaServer();
    if (!res.success || !res.proteccionDatos?.aceptadoVigente) {
      return {
        success: false,
        error: res.error || 'No se pudo confirmar la aceptación del aviso en el servidor.',
      };
    }

    await syncFirebaseCustomToken(res.firebaseCustomToken);
    setDataProtectionStatus(res.proteccionDatos);

    const activeCuenta = latestCuentaRef.current || currentCuenta;
    if (activeCuenta) {
      await loadPersonasForSession(activeCuenta);
    }
    return { success: true };
  };

  const applyUpdatedAliasToState = (alias: string, updatedCuenta?: Cuenta, updatedPersona?: Persona | null) => {
    const nowIso = new Date().toISOString();
    setCurrentCuenta((prev) => {
      if (updatedCuenta) return updatedCuenta;
      if (!prev) return prev;
      return { ...prev, alias, aliasActualizadoEn: nowIso };
    });
    setCurrentPersona((prev) => {
      if (updatedPersona) return updatedPersona;
      if (!prev) return prev;
      return { ...prev, alias, aliasActualizadoEn: nowIso };
    });
    setPersonas((prev) =>
      prev.map((p) => {
        const targetId = updatedPersona?.id || currentPersona?.id || currentCuenta?.personaId;
        if (targetId && p.id === targetId) {
          return updatedPersona ? { ...p, ...updatedPersona } : { ...p, alias, aliasActualizadoEn: nowIso };
        }
        return p;
      })
    );
  };

  const saveAliasDecision = async (params: {
    decision: AliasDecisionType;
    nuevoAlias?: string;
    origen?: AliasDecisionOrigin;
  }): Promise<{
    success: boolean;
    estado?: 'MANTENIDO' | 'PENDIENTE_REVISION';
    message?: string;
    aliasActual?: string | null;
    aliasVisible?: string;
    propuestaPendiente?: AliasProposalRecord | null;
    decisionAlias?: AliasDecisionRecord;
    error?: string;
  }> => {
    if (impersonationState.active) {
      return {
        success: false,
        error: 'Acción bloqueada: el modo "Ver como usuario" es de solo lectura.',
      };
    }
    const res = await submitAliasDecisionViaServer(params);
    if (!res.success) {
      return { success: false, error: res.error || 'No se pudo registrar la decisión de alias.' };
    }
    // Solo reflejar el alias aprobado vigente; si está PENDIENTE_REVISION se conserva intacto el anterior
    if (res.estado !== 'PENDIENTE_REVISION' && res.aliasActual) {
      applyUpdatedAliasToState(res.aliasActual, res.cuenta, res.persona);
    }
    return {
      success: true,
      estado: res.estado,
      message: res.message,
      aliasActual: res.aliasActual ?? null,
      aliasVisible: res.aliasVisible,
      propuestaPendiente: res.propuestaPendiente ?? res.propuesta ?? null,
      decisionAlias: res.decisionAlias,
    };
  };

  const updateMyAlias = async (alias: string): Promise<{
    success: boolean;
    estado?: 'PENDIENTE_REVISION';
    message?: string;
    aliasActual?: string | null;
    aliasVisible?: string;
    propuestaPendiente?: AliasProposalRecord | null;
    decisionAlias?: AliasDecisionRecord;
    error?: string;
  }> => {
    if (impersonationState.active) {
      return {
        success: false,
        error: 'Acción bloqueada: el modo "Ver como usuario" es de solo lectura.',
      };
    }
    const res = await updateMyAliasViaServer(alias);
    if (!res.success) {
      return { success: false, error: res.error || 'No se pudo enviar la propuesta de alias.' };
    }
    // El alias propuesto queda en revisión por el administrador: NO sustituye al alias aprobado anterior
    return {
      success: true,
      estado: res.estado || 'PENDIENTE_REVISION',
      message: res.message,
      aliasActual: res.aliasActual ?? null,
      aliasVisible: res.aliasVisible,
      propuestaPendiente: res.propuestaPendiente ?? res.propuesta ?? null,
      decisionAlias: res.decisionAlias,
    };
  };

  const loginWithEmail = async (email: string, password: string) => {
    setAuthError(null);
    setLoading(true);
    try {
      const cred = await signInWithEmailAndPassword(auth, email, password);
      await resolveAccountByUid(cred.user.uid);
    } catch (error: any) {
      setAuthError(error?.message || 'Error al iniciar sesión.');
      throw error;
    } finally {
      setLoading(false);
    }
  };

  const loginWithGoogle = async () => {
    setAuthError(null);
    setLoading(true);
    try {
      const res = await loginWithGoogleViaServer();
      if (!res.success || !res.cuenta) {
        const msg = res.error || 'No se pudo completar el acceso con Google.';
        setAuthError(msg);
        throw new Error(msg);
      }
      await completeAuthenticatedSession(
        res.cuenta,
        res.firebaseCustomToken,
        res.proteccionDatos ?? null,
        res.authSessionInfo ?? {
          signInProvider: 'google.com',
          isCanonicalPasswordIdentity: false,
          isGoogleRecoverySession: true,
        }
      );
    } catch (error: any) {
      setAuthError(error?.message || 'Error al iniciar sesión con Google.');
      throw error;
    } finally {
      setLoading(false);
    }
  };

  /**
   * Modo "Ver como usuario" estrictamente de SOLO LECTURA y únicamente en memoria (R-07 / NC-13).
   */
  const startReadOnlyImpersonation = (targetCuenta: Cuenta, targetPersona?: Persona | null) => {
    if (!currentCuenta || currentCuenta.rol !== 'ADMIN') {
      throw new Error('Solo un administrador autenticado puede activar la vista simulada.');
    }

    setRealAdminCuenta(currentCuenta);
    activateImpersonationMode({
      impersonatorUid: currentCuenta.uid,
      impersonatorNombre: currentCuenta.nombre,
      targetUid: targetCuenta.uid,
      targetPersonaId: targetCuenta.personaId || targetPersona?.id || null,
      targetNombre: targetPersona?.nombre || targetCuenta.nombre,
    });

    const { password: _p, passwordHash: _h, passwordSalt: _s, ...safeTarget } = targetCuenta;
    setCurrentCuenta({ ...safeTarget, rol: 'USUARIO' } as Cuenta);
    if (targetPersona) {
      setCurrentPersona(targetPersona);
    } else if (targetCuenta.personaId) {
      setCurrentPersona(personas.find((p) => p.id === targetCuenta.personaId) || null);
    } else {
      setCurrentPersona(null);
    }
  };

  const exitReadOnlyImpersonation = async () => {
    clearImpersonationMode();
    if (realAdminCuenta) {
      setCurrentCuenta(realAdminCuenta);
      setCurrentPersona(null);
      setRealAdminCuenta(null);
      return;
    }
    const bundle = await fetchCurrentSessionBundleViaServer();
    if (bundle) {
      setCurrentCuenta(bundle.cuenta);
      setDataProtectionStatus(bundle.proteccionDatos);
      if (sesionPermiteCargarPersonas(bundle.proteccionDatos)) {
        await loadPersonasForSession(bundle.cuenta);
      }
    }
  };

  const loginAsSimulatedUser = async (simulatedUid: string) => {
    if (impersonationState.active && impersonationState.impersonatorUid === simulatedUid) {
      await exitReadOnlyImpersonation();
      return;
    }
    throw new Error(
      'Operación bloqueada: utiliza el flujo de autenticación verificado por el servidor.'
    );
  };

  const logout = async () => {
    setLoading(true);
    try {
      const uidActual = realAdminCuenta?.uid || currentCuenta?.uid || null;

      // 1. Inspeccionar cachés locales antes de limpiar (sin declarar sincronización inexistente)
      const resumenLocal = await rescatarDatosNoSincronizadosLocalStorage();
      if (resumenLocal.keysWithData.length > 0 && !resumenLocal.syncedToServer) {
        console.info(
          `[Cierre de sesión] Verificadas ${resumenLocal.keysWithData.length} cachés locales de solo lectura antes de la purga (SHA-256: ${resumenLocal.sha256.slice(0, 12)}).`
        );
      }

      // 2. NC-14: Desregistrar dispositivo FCM y suscripción Web Push VAPID antes de revocar la sesión
      if (uidActual) {
        await desregistrarDispositivoFCM(uidActual).catch(() => {});
      }
      await desregistrarSuscripcionWebPushVapid().catch(() => {});

      // 3. Limpiar simulación, desconectar Gmail OAuth en memoria y revocar sesión en servidor
      clearImpersonationMode();
      setRealAdminCuenta(null);
      desconectarGmailOAuth();
      await logoutViaServer();
      setAuthSessionToken(null);

      try {
        await signOut(auth);
      } catch {
        // Ignorar si no había sesión Firebase activa
      }

      // 4. Purga exhaustiva de cachés locales y tokens sensibles (NC-14)
      purgeSensitiveBrowserStorage();

      setCurrentCuenta(null);
      setCurrentPersona(null);
      setPersonas([]);
      setFirebaseUser(null);
      setDataProtectionStatus(null);
      setAuthSessionInfo(null);
      setAuthError(null);
    } finally {
      setLoading(false);
    }
  };

  const refreshProfile = async () => {
    if (impersonationState.active) return;
    const bundle = await fetchCurrentSessionBundleViaServer();
    if (bundle) {
      await syncFirebaseCustomToken(bundle.firebaseCustomToken);
      setCurrentCuenta(bundle.cuenta);
      setDataProtectionStatus(bundle.proteccionDatos);
      setAuthSessionInfo(bundle.authSessionInfo ?? null);
      if (sesionPermiteCargarPersonas(bundle.proteccionDatos)) {
        await loadPersonasForSession(bundle.cuenta);
      }
    } else if (firebaseUser?.uid) {
      await resolveAccountByUid(firebaseUser.uid);
    }
  };

  const refreshNotificaciones = useCallback(async () => {
    if (!currentCuenta?.uid || impersonationState.active) {
      setNotificaciones([]);
      return;
    }
    const sessionIsAdmin = currentCuenta.rol === 'ADMIN';
    const notifs = await subscribeNotificacionesRefresh(
      activeNotifPersonaId,
      currentCuenta.uid,
      sessionIsAdmin,
      sessionIsAdmin ? undefined : activeNotifTipoServicio
    );
    setNotificaciones(notifs);
  }, [
    currentCuenta?.uid,
    currentCuenta?.rol,
    activeNotifPersonaId,
    activeNotifTipoServicio,
    impersonationState.active,
  ]);

  const rol: RolUsuario | null = currentCuenta?.rol || null;
  const isAdmin = rol === 'ADMIN' && !impersonationState.active;
  const isUsuario = rol === 'USUARIO' || impersonationState.active;
  const currentAlias = resolveApprovedAlias(currentCuenta, currentPersona);
  // Veredicto del servidor (sign_in_provider demostrado) > respaldo de dominio consciente de
  // heredados. Nunca se marca recuperación Google solo por un dominio interno no canónico.
  const isGoogleRecoverySession = resolvePendingActivationIsGoogleRecovery({
    serverIsGoogleRecoverySession: authSessionInfo?.isGoogleRecoverySession ?? null,
    fallbackIsGoogleRecoverySession: firebaseUser?.email
      ? !isInternalTechnicalAuthEmail(firebaseUser.email)
      : false,
  });

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        currentCuenta,
        currentPersona,
        currentAlias,
        personas,
        personasLoad,
        refreshPersonas,
        rol,
        isAdmin,
        isUsuario,
        authSessionInfo,
        isGoogleRecoverySession,
        loading,
        authError,
        isImpersonating: impersonationState.active,
        impersonationState,
        dataProtectionStatus,
        dataProtectionAccepted,
        notificaciones,
        refreshNotificaciones,
        acceptDataProtectionNotice,
        saveAliasDecision,
        updateMyAlias,
        loginWithEmail,
        loginWithGoogle,
        completeAuthenticatedSession,
        startReadOnlyImpersonation,
        exitReadOnlyImpersonation,
        loginAsSimulatedUser,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth debe ser utilizado dentro de un AuthProvider');
  }
  return context;
};
