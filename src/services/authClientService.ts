/**
 * Cliente de autenticación, protección de datos y llamadas autenticadas al backend
 * - Almacena el token de sesión en memoria y sessionStorage (nunca en localStorage['app_active_uid']).
 * - Adjunta automáticamente Authorization: Bearer <token> a llamadas protegidas.
 * - Gestiona login, logout con revocación persistente, renovación de Firebase Custom Token,
 *   cambio de contraseña, invitaciones de un solo uso, sellado CSV, restauración administrativa
 *   y aceptación obligatoria del Aviso de Protección de Datos (Bloque 4).
 */

import type { Cuenta, DocumentoCambioFirmado, Grupo, Persona } from '../types';
import { requiresInitialCredentialChange } from '../utils/initialCredentialPolicy';
import {
  CANONICAL_TECHNICAL_AUTH_DOMAIN,
  buildLoginTechnicalIdentifierCandidates,
  isExternalOrGoogleAuthSession,
  isInternalTechnicalEmailForAccount,
  normalizeAccountUsername,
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
import { recordFirestoreRead } from './firestoreReadUsage';
import { MAINTENANCE_MODE } from '../constants/maintenance';

export interface AuthSessionInfo {
  signInProvider: string | null;
  isCanonicalPasswordIdentity: boolean;
  isGoogleRecoverySession: boolean;
}

export interface PerfilAliasState {
  aliasActual: string | null;
  aliasVisible?: string;
  tieneAlias: boolean;
  camposEditables: string[];
  propuestaPendiente?: AliasProposalRecord | null;
  ultimaPropuesta?: AliasProposalRecord | null;
  ultimaDecisionAlias: AliasDecisionRecord | null;
}

const SESSION_TOKEN_KEY = 'app_session_token';

let inMemorySessionToken: string | null = null;
let clientLoginInProgress = false;

export function isClientLoginInProgress(): boolean {
  return clientLoginInProgress;
}

export interface FirebaseClientAuthAdapter {
  signInWithEmailAndPassword: (email: string, password: string) => Promise<{
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  }>;
  signOut: () => Promise<void>;
  fetchImpl?: typeof fetch;
}

export interface FirebaseClientGoogleAuthAdapter {
  signInWithGooglePopup: () => Promise<{
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  }>;
  signOut: () => Promise<void>;
  fetchImpl?: typeof fetch;
}

export interface ServerLoginResult {
  success: boolean;
  code?: string;
  authMode?: 'firebase-id-token' | 'session-token';
  passwordChangeRequired?: boolean;
  sessionToken?: string;
  firebaseIdToken?: string | null;
  firebaseRefreshToken?: string | null;
  firebaseCustomToken?: string | null;
  authSessionInfo?: AuthSessionInfo | null;
  cuenta?: Cuenta;
  proteccionDatos?: DataProtectionStatus;
  mfaRequired?: boolean;
  hashUpgraded?: boolean;
  error?: string;
  networkUnavailable?: boolean;
}

export interface FirebaseClientPasswordChangeAdapter {
  getCurrentUserIdentifier: () => string | null;
  getCurrentSignInProvider?: () => string | null | Promise<string | null>;
  reauthenticate?: (currentPassword: string) => Promise<void>;
  updatePasswordAndRefreshToken: (newPassword: string) => Promise<string>;
  fetchImpl?: typeof fetch;
}


/**
 * Construye el identificador técnico interno requerido por Firebase Auth a partir
 * del nombre de usuario, manteniendo oculto el sufijo técnico al usuario final.
 * Normaliza tildes/diacríticos (NFD), mayúsculas y espacios internos, y proporciona
 * candidatos heredados de solo lectura para compatibilidad con cuentas históricas.
 */
export function resolveTechnicalAuthIdentifier(username: string): {
  valid: boolean;
  technicalId: string;
  normalizedUsername: string;
  fallbackTechnicalIds: string[];
} {
  const resolved = buildLoginTechnicalIdentifierCandidates(username);
  return {
    valid: resolved.valid,
    technicalId: resolved.primaryTechnicalId,
    normalizedUsername: resolved.normalizedUsername,
    fallbackTechnicalIds: resolved.fallbackTechnicalIds,
  };
}

export function mapFirebaseClientAuthError(
  rawError: any,
  options?: { fallbackMessage?: string }
): { code: string; message: string; networkUnavailable?: boolean } {
  const rawCode = String(rawError?.code || '').trim();
  const lowerCode = rawCode.toLowerCase();
  const upperCode = rawCode.toUpperCase();
  const rawMsgUpper = String(rawError?.message || '').toUpperCase();

  if (
    lowerCode === 'auth/operation-not-allowed' ||
    lowerCode === 'auth/configuration-not-found' ||
    upperCode === 'AUTH_PROVIDER_DISABLED' ||
    upperCode === 'OPERATION_NOT_ALLOWED' ||
    upperCode === 'CONFIGURATION_NOT_FOUND'
  ) {
    return {
      code: 'AUTH_PROVIDER_DISABLED',
      message:
        'El método de acceso por usuario y contraseña no está habilitado en el sistema de autenticación. Contacta con los administradores.',
    };
  }

  if (lowerCode === 'auth/unauthorized-domain' || upperCode === 'UNAUTHORIZED_DOMAIN') {
    return {
      code: 'UNAUTHORIZED_DOMAIN',
      message:
        'Este dominio no está autorizado en el sistema de autenticación. Contacta con los administradores.',
    };
  }

  if (
    lowerCode === 'auth/invalid-api-key' ||
    lowerCode.startsWith('auth/api-key-not-valid') ||
    lowerCode === 'auth/app-not-authorized' ||
    lowerCode === 'auth/app-deleted' ||
    lowerCode === 'auth/internal-error' ||
    upperCode === 'AUTH_CONFIG_ERROR' ||
    upperCode === 'API_KEY_INVALID' ||
    upperCode === 'API_KEY_MISSING' ||
    upperCode === 'API_KEY_HTTP_REFERRER_BLOCKED' ||
    upperCode === 'API_KEY_SERVICE_BLOCKED' ||
    upperCode === 'SERVER_CONFIG_INCOMPLETE' ||
    rawMsgUpper.includes('API_KEY') ||
    rawMsgUpper.includes('REFERER')
  ) {
    return {
      code: 'AUTH_CONFIG_ERROR',
      message:
        'Error de configuración del sistema de autenticación. Contacta con los administradores.',
    };
  }

  if (
    lowerCode === 'auth/invalid-credential' ||
    lowerCode === 'auth/wrong-password' ||
    lowerCode === 'auth/user-not-found' ||
    lowerCode === 'auth/invalid-login-credentials' ||
    lowerCode === 'auth/invalid-email' ||
    upperCode === 'INVALID_CREDENTIALS' ||
    upperCode === 'INVALID_LOGIN_CREDENTIALS' ||
    upperCode === 'EMAIL_NOT_FOUND' ||
    upperCode === 'INVALID_PASSWORD' ||
    upperCode === 'INVALID_EMAIL'
  ) {
    return {
      code: 'INVALID_CREDENTIALS',
      message: 'Usuario o contraseña incorrectos.',
    };
  }

  if (lowerCode === 'auth/requires-recent-login' || upperCode === 'RECENT_AUTH_REQUIRED') {
    return {
      code: 'RECENT_AUTH_REQUIRED',
      message: 'Por protección de tu cuenta, vuelve a iniciar sesión para completar el cambio de contraseña.',
    };
  }

  if (upperCode === 'PASSWORD_CHANGE_REQUIRED') {
    return {
      code: 'PASSWORD_CHANGE_REQUIRED',
      message: 'Debes establecer una nueva contraseña personal antes de acceder a la aplicación.',
    };
  }

  if (
    lowerCode === 'auth/id-token-expired' ||
    lowerCode === 'auth/user-token-expired' ||
    upperCode === 'TOKEN_EXPIRED'
  ) {
    return {
      code: 'TOKEN_EXPIRED',
      message: 'El token de autenticación ha expirado o la sesión fue revocada. Vuelve a iniciar sesión.',
    };
  }

  if (upperCode === 'TOKEN_INVALID' || upperCode === 'INVALID_ID_TOKEN') {
    return {
      code: 'TOKEN_INVALID',
      message:
        'El token de autenticación no es válido para este proyecto. Vuelve a iniciar sesión.',
    };
  }

  if (upperCode === 'ACCOUNT_NOT_LINKED') {
    return {
      code: 'ACCOUNT_NOT_LINKED',
      message:
        'Tu usuario no está vinculado a ninguna cuenta operativa. Contacta con los administradores.',
    };
  }

  if (upperCode === 'AUTH_LINK_INVALID') {
    return {
      code: 'AUTH_LINK_INVALID',
      message:
        'La vinculación técnica de tu cuenta presenta un formato inconsistente. Contacta con los administradores para revisarla.',
    };
  }

  if (
    lowerCode === 'auth/user-disabled' ||
    upperCode === 'USER_DISABLED' ||
    upperCode === 'ACCOUNT_DISABLED'
  ) {
    return {
      code: 'ACCOUNT_DISABLED',
      message: 'Tu cuenta se encuentra desactivada. Contacta con los administradores.',
    };
  }

  if (upperCode === 'ACCOUNT_SUSPENDED') {
    return {
      code: 'ACCOUNT_SUSPENDED',
      message:
        'Tu acceso se encuentra suspendido por decisión administrativa. Contacta con los administradores.',
    };
  }

  if (
    lowerCode === 'auth/too-many-requests' ||
    upperCode === 'TOO_MANY_ATTEMPTS_TRY_LATER' ||
    upperCode === 'TOO_MANY_REQUESTS'
  ) {
    return {
      code: 'TOO_MANY_REQUESTS',
      message: 'Demasiados intentos fallidos. Espera unos minutos antes de reintentar.',
    };
  }

  if (upperCode === 'RULES_TRANSITION_PENDING') {
    return {
      code: 'RULES_TRANSITION_PENDING',
      message:
        options?.fallbackMessage ||
        'Actualización de reglas de acceso de Firestore en curso. Reintenta en unos segundos.',
    };
  }

  if (upperCode === 'FIRESTORE_QUOTA_EXHAUSTED') {
    return {
      code: 'FIRESTORE_QUOTA_EXHAUSTED',
      message:
        options?.fallbackMessage ||
        'El servicio de datos ha agotado temporalmente su capacidad gratuita diaria. Inténtalo de nuevo más tarde.',
    };
  }

  if (
    lowerCode === 'auth/popup-closed-by-user' ||
    lowerCode === 'auth/cancelled-popup-request' ||
    upperCode === 'POPUP_CLOSED'
  ) {
    return {
      code: 'POPUP_CLOSED',
      message: 'Se cerró la ventana de acceso con Google antes de completar el inicio de sesión.',
    };
  }

  if (lowerCode === 'auth/popup-blocked' || upperCode === 'POPUP_BLOCKED') {
    return {
      code: 'POPUP_BLOCKED',
      message:
        'El navegador bloqueó la ventana emergente de Google. Permite ventanas emergentes e inténtalo de nuevo.',
    };
  }

  if (
    lowerCode === 'auth/account-exists-with-different-credential' ||
    upperCode === 'AUTH_CONFLICT'
  ) {
    return {
      code: 'AUTH_CONFLICT',
      message: 'Esta identidad ya está registrada con otro método de acceso.',
    };
  }

  if (lowerCode === 'auth/network-request-failed' || upperCode === 'NETWORK_UNAVAILABLE') {
    return {
      code: 'NETWORK_UNAVAILABLE',
      networkUnavailable: true,
      message: 'No se pudo conectar con Firebase Authentication. Comprueba tu conexión e inténtalo de nuevo.',
    };
  }

  return {
    code: upperCode || 'AUTH_ERROR',
    message:
      options?.fallbackMessage ||
      'No se pudo completar el inicio de sesión con Firebase Authentication.',
  };
}

export function getAuthSessionToken(): string | null {
  if (inMemorySessionToken) return inMemorySessionToken;
  if (typeof sessionStorage !== 'undefined') {
    try {
      const stored = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (stored) {
        inMemorySessionToken = stored;
        return stored;
      }
    } catch {
      // Ignorar restricciones de almacenamiento
    }
  }
  return null;
}

export function setAuthSessionToken(token: string | null): void {
  inMemorySessionToken = token;
  if (typeof sessionStorage !== 'undefined') {
    try {
      if (token) {
        sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      } else {
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
      }
    } catch {
      // Ignorar restricciones de almacenamiento
    }
  }
}

export function buildAuthenticatedHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(extra || {}),
  };
  const token = getAuthSessionToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function exchangeFirebaseIdTokenForSession(params: {
  firebaseIdToken: string;
  totpCode?: string;
  signOut: () => Promise<void>;
  fetchImpl?: typeof fetch;
}): Promise<ServerLoginResult> {
  const fetchFn = params.fetchImpl || fetch;
  const payload: Record<string, string> = { firebaseIdToken: params.firebaseIdToken };
  if (params.totpCode && String(params.totpCode).trim()) {
    payload.totpCode = String(params.totpCode).trim();
  }

  let res: Response;
  let data: any;
  try {
    res = await fetchFn('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.firebaseIdToken}`,
      },
      body: JSON.stringify(payload),
    });
    data = await res.json().catch(() => ({}));
  } catch {
    setAuthSessionToken(null);
    await params.signOut().catch(() => {});
    return {
      success: false,
      code: 'NETWORK_UNAVAILABLE',
      networkUnavailable: true,
      error: 'Servidor de autenticación no accesible en este entorno.',
    };
  }

  if (!res.ok || !data?.success) {
    if (data?.mfaRequired) {
      setAuthSessionToken(null);
      return {
        success: false,
        code: data?.code || 'MFA_REQUIRED',
        mfaRequired: true,
        firebaseIdToken: params.firebaseIdToken,
        error: data?.error || 'Introduce el código de verificación en dos pasos (TOTP).',
      };
    }

    setAuthSessionToken(null);
    await params.signOut().catch(() => {});
    const mapped = mapFirebaseClientAuthError(
      { code: data?.code },
      { fallbackMessage: data?.error || `Error de autenticación (${res.status})` }
    );
    return {
      success: false,
      code: mapped.code,
      mfaRequired: false,
      error: data?.error || mapped.message,
    };
  }

  const effectiveToken = data.sessionToken || params.firebaseIdToken;
  setAuthSessionToken(effectiveToken);

  return {
    success: true,
    authMode: data.authMode || 'firebase-id-token',
    passwordChangeRequired: requiresInitialCredentialChange({
      rol: data.cuenta?.rol,
      requiereCambioCredenciales: Boolean(data.passwordChangeRequired || data.cuenta?.requiereCambioCredenciales),
    }),
    sessionToken: effectiveToken,
    firebaseIdToken: data.firebaseIdToken ?? params.firebaseIdToken,
    firebaseRefreshToken: null,
    firebaseCustomToken: null,
    authSessionInfo: (data.authSessionInfo as AuthSessionInfo) ?? null,
    cuenta: data.cuenta,
    proteccionDatos: data.proteccionDatos,
    hashUpgraded: false,
  };
}

export async function loginViaServer(params: {
  identifier: string;
  password: string;
  totpCode?: string;
  clientAuthAdapter?: FirebaseClientAuthAdapter;
  /** Permite habilitar en tests el respaldo de solo lectura a dominios técnicos heredados (activo por defecto en navegador real). */
  enableLegacyDomainFallback?: boolean;
}): Promise<ServerLoginResult> {
  const normalized = resolveTechnicalAuthIdentifier(params.identifier);
  const rawPassword = String(params.password || '');

  if (!normalized.valid || !rawPassword) {
    return {
      success: false,
      code: 'INVALID_CREDENTIALS',
      error: 'Debes introducir tu nombre de usuario y contraseña.',
    };
  }

  clientLoginInProgress = true;
  let activeAdapter: FirebaseClientAuthAdapter | null = params.clientAuthAdapter || null;
  const allowLegacyFallback =
    params.enableLegacyDomainFallback !== undefined
      ? params.enableLegacyDomainFallback
      : !params.clientAuthAdapter;

  try {
    if (!activeAdapter) {
      const [{ signInWithEmailAndPassword, signOut }, { auth }] = await Promise.all([
        import('firebase/auth'),
        import('../firebase/config'),
      ]);
      activeAdapter = {
        signInWithEmailAndPassword: async (technicalId: string, password: string) => {
          const credential = await signInWithEmailAndPassword(auth, technicalId, password);
          return credential.user;
        },
        signOut: async () => {
          await signOut(auth);
        },
      };
    }

    // 1) Autenticación exclusivamente en el navegador contra Firebase Authentication
    //    usando el identificador técnico canónico (`@grupo.local`) y, solo si falla por
    //    credencial inexistente y el respaldo histórico está habilitado, probando
    //    dominios técnicos heredados en modo solo lectura (la contraseña nunca se envía al servidor).
    const candidates = allowLegacyFallback
      ? [normalized.technicalId, ...normalized.fallbackTechnicalIds]
      : [normalized.technicalId];

    let firebaseIdToken = '';
    let lastClientErr: any = null;

    for (let i = 0; i < candidates.length; i++) {
      const candidateTechnicalId = candidates[i];
      try {
        const firebaseUser = await activeAdapter.signInWithEmailAndPassword(
          candidateTechnicalId,
          rawPassword
        );
        firebaseIdToken = await firebaseUser.getIdToken(true);
        if (!firebaseIdToken) {
          await activeAdapter.signOut().catch(() => {});
          return {
            success: false,
            code: 'TOKEN_INVALID',
            error: 'No se pudo obtener una sesión válida del sistema de autenticación.',
          };
        }
        lastClientErr = null;
        break;
      } catch (clientAuthErr: any) {
        lastClientErr = clientAuthErr;
        const mapped = mapFirebaseClientAuthError(clientAuthErr);
        const rawCodeLower = String(clientAuthErr?.code || '').trim().toLowerCase();
        const isNotFoundOrInvalidCred =
          mapped.code === 'INVALID_CREDENTIALS' && rawCodeLower !== 'auth/wrong-password';
        if (!isNotFoundOrInvalidCred) {
          return {
            success: false,
            code: mapped.code,
            networkUnavailable: mapped.networkUnavailable,
            error: mapped.message,
          };
        }
      }
    }

    if (lastClientErr || !firebaseIdToken) {
      const mapped = mapFirebaseClientAuthError(lastClientErr);
      return {
        success: false,
        code: mapped.code,
        networkUnavailable: mapped.networkUnavailable,
        error: mapped.message,
      };
    }

    // 2) Enviar únicamente el Firebase ID Token al servidor para verificación RS256
    //    y resolución de cuenta vía /cuentas o /auth_links bajo firestore.rules.
    return await exchangeFirebaseIdTokenForSession({
      firebaseIdToken,
      totpCode: params.totpCode,
      signOut: activeAdapter.signOut,
      fetchImpl: activeAdapter.fetchImpl,
    });
  } finally {
    clientLoginInProgress = false;
  }
}

/**
 * Autenticación mediante identidad Google ya existente en Firebase Authentication:
 * - No crea cuentas, vínculos ni privilegios automáticamente.
 * - No vincula ni modifica credenciales, correos ni contraseñas.
 * - Envía únicamente el Firebase ID Token a POST /api/auth/login para que el servidor
 *   verifique RS256 y resuelva el UID vía /cuentas o /auth_links.
 * - Si el servidor deniega el acceso (p. ej. ACCOUNT_NOT_LINKED), cierra inmediatamente
 *   la sesión del navegador en Firebase Client SDK.
 */
export async function loginWithGoogleViaServer(params?: {
  totpCode?: string;
  existingIdToken?: string;
  clientGoogleAuthAdapter?: FirebaseClientGoogleAuthAdapter;
}): Promise<ServerLoginResult> {
  clientLoginInProgress = true;
  let activeAdapter: FirebaseClientGoogleAuthAdapter | null =
    params?.clientGoogleAuthAdapter || null;

  try {
    if (!activeAdapter) {
      const [{ GoogleAuthProvider, signInWithPopup, signOut }, { auth }] = await Promise.all([
        import('firebase/auth'),
        import('../firebase/config'),
      ]);
      activeAdapter = {
        signInWithGooglePopup: async () => {
          const provider = new GoogleAuthProvider();
          provider.setCustomParameters({ prompt: 'select_account' });
          const credential = await signInWithPopup(auth, provider);
          return credential.user;
        },
        signOut: async () => {
          await signOut(auth);
        },
      };
    }

    let firebaseIdToken = String(params?.existingIdToken || '').trim();
    if (!firebaseIdToken) {
      try {
        const firebaseUser = await activeAdapter.signInWithGooglePopup();
        firebaseIdToken = await firebaseUser.getIdToken(true);
        if (!firebaseIdToken) {
          await activeAdapter.signOut().catch(() => {});
          return {
            success: false,
            code: 'TOKEN_INVALID',
            error: 'No se pudo obtener una sesión válida del sistema de autenticación.',
          };
        }
      } catch (clientAuthErr: any) {
        const mapped = mapFirebaseClientAuthError(clientAuthErr);
        return {
          success: false,
          code: mapped.code,
          networkUnavailable: mapped.networkUnavailable,
          error: mapped.message,
        };
      }
    }

    return await exchangeFirebaseIdTokenForSession({
      firebaseIdToken,
      totpCode: params?.totpCode,
      signOut: activeAdapter.signOut,
      fetchImpl: activeAdapter.fetchImpl,
    });
  } finally {
    clientLoginInProgress = false;
  }
}

export async function logoutViaServer(): Promise<void> {
  const token = getAuthSessionToken();
  setAuthSessionToken(null);
  if (!token) return;
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    // Revocación mejor esfuerzo sin conexión
  }
}

export interface ServerSessionBundle {
  cuenta: Cuenta;
  persona?: Persona | null;
  authSessionInfo?: AuthSessionInfo | null;
  proteccionDatos: DataProtectionStatus;
  perfilAlias?: PerfilAliasState | null;
  firebaseCustomToken: string | null;
}

export async function fetchCurrentSessionBundleViaServer(): Promise<ServerSessionBundle | null> {
  const token = getAuthSessionToken();
  if (!token) return null;
  try {
    const res = await fetch('/api/auth/me', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) setAuthSessionToken(null);
      return null;
    }
    const data = await res.json();
    if (!data?.success || !data.cuenta) return null;
    return {
      cuenta: data.cuenta as Cuenta,
      persona: (data.persona as Persona) ?? null,
      authSessionInfo: (data.authSessionInfo as AuthSessionInfo) ?? null,
      proteccionDatos: data.proteccionDatos as DataProtectionStatus,
      perfilAlias: (data.perfilAlias as PerfilAliasState) ?? null,
      firebaseCustomToken: data.firebaseCustomToken ?? null,
    };
  } catch {
    return null;
  }
}

export async function fetchCurrentSessionViaServer(): Promise<Cuenta | null> {
  const bundle = await fetchCurrentSessionBundleViaServer();
  return bundle ? bundle.cuenta : null;
}

export async function refreshFirebaseCustomTokenViaServer(): Promise<{
  firebaseCustomToken: string | null;
  proteccionDatos: DataProtectionStatus | null;
}> {
  const token = getAuthSessionToken();
  if (!token) return { firebaseCustomToken: null, proteccionDatos: null };
  try {
    const res = await fetch('/api/auth/firebase-token', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
    });
    if (!res.ok) return { firebaseCustomToken: null, proteccionDatos: null };
    const data = await res.json();
    return {
      firebaseCustomToken: data?.firebaseCustomToken ?? null,
      proteccionDatos: data?.proteccionDatos ?? null,
    };
  } catch {
    return { firebaseCustomToken: null, proteccionDatos: null };
  }
}

export async function fetchDataProtectionStatusViaServer(): Promise<DataProtectionStatus | null> {
  const token = getAuthSessionToken();
  if (!token) return null;
  try {
    const res = await fetch('/api/proteccion-datos/estado', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.success) return null;
    return {
      aceptadoVigente: Boolean(data.aceptadoVigente),
      versionVigente: data.versionVigente,
      textoIdVigente: data.textoIdVigente,
      aceptacionActual: data.aceptacionActual || null,
      historialAceptaciones: Array.isArray(data.historialAceptaciones)
        ? data.historialAceptaciones
        : undefined,
    };
  } catch {
    return null;
  }
}

export async function acceptDataProtectionNoticeViaServer(): Promise<{
  success: boolean;
  proteccionDatos?: DataProtectionStatus;
  firebaseCustomToken?: string | null;
  error?: string;
}> {
  try {
    const res = await fetch('/api/proteccion-datos/aceptar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({
        aceptado: true,
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const baseError = data?.error || 'No se pudo registrar la aceptación del aviso.';
      const diagParts = [
        typeof data?.code === 'string' && data.code ? data.code : '',
        typeof data?.stage === 'string' && data.stage ? data.stage : '',
      ].filter(Boolean);
      const errorWithDiag =
        diagParts.length > 0 && res.status >= 500
          ? `${baseError} (${diagParts.join(' · ')})`
          : baseError;
      return {
        success: false,
        error: errorWithDiag,
      };
    }
    return {
      success: true,
      proteccionDatos: data.proteccionDatos,
      firebaseCustomToken: data.firebaseCustomToken ?? null,
    };
  } catch {
    return {
      success: false,
      error: 'Servidor no accesible para registrar la constancia de aceptación.',
    };
  }
}

export async function changePasswordViaServer(params: {
  currentPassword?: string;
  newPassword: string;
  newUsername?: string;
  expectedUsername?: string;
  clientPasswordAdapter?: FirebaseClientPasswordChangeAdapter;
}): Promise<{
  success: boolean;
  code?: string;
  message?: string;
  error?: string;
  sessionToken?: string;
  cuenta?: Cuenta;
  firebaseCustomToken?: string | null;
  proteccionDatos?: DataProtectionStatus;
}> {
  let adapter: FirebaseClientPasswordChangeAdapter | null = params.clientPasswordAdapter || null;

  if (!adapter) {
    try {
      const [
        {
          EmailAuthProvider,
          reauthenticateWithCredential,
          signInWithEmailAndPassword,
          getIdTokenResult,
          updatePassword,
        },
        { auth },
      ] = await Promise.all([import('firebase/auth'), import('../firebase/config')]);

      if (auth.currentUser && auth.currentUser.email) {
        const currentUser = auth.currentUser;
        const technicalId = currentUser.email;
        adapter = {
          getCurrentUserIdentifier: () => technicalId,
          // providerData enumera TODOS los proveedores vinculados y no identifica el
          // proveedor de la sesión actual. Leer el claim de la sesión Firebase vigente;
          // el servidor vuelve a verificarlo criptográficamente antes de confirmar el cambio.
          getCurrentSignInProvider: async () => {
            try {
              const tokenResult = await getIdTokenResult(currentUser);
              const firebaseClaims = tokenResult.claims.firebase as
                | { sign_in_provider?: unknown }
                | undefined;
              return typeof firebaseClaims?.sign_in_provider === 'string'
                ? firebaseClaims.sign_in_provider
                : null;
            } catch {
              return null;
            }
          },
          reauthenticate: async (currentPassword: string) => {
            const cred = EmailAuthProvider.credential(technicalId, currentPassword);
            await reauthenticateWithCredential(currentUser, cred);
          },
          updatePasswordAndRefreshToken: async (newPassword: string) => {
            await updatePassword(currentUser, newPassword);
            const refreshedCred = await signInWithEmailAndPassword(auth, technicalId, newPassword);
            return refreshedCred.user.getIdToken(true);
          },
        };
      }
    } catch {
      adapter = null;
    }
  }

  // MODO ZERO-IAM (navegador): actualización de contraseña directamente en Firebase Auth
  // mediante Firebase Client SDK, sin transmitir jamás contraseñas a nuestro servidor.
  if (adapter && adapter.getCurrentUserIdentifier()) {
    const currentIdentifier = String(adapter.getCurrentUserIdentifier() || '').trim().toLowerCase();
    const currentProvider = (await adapter.getCurrentSignInProvider?.()) ?? null;
    const expectedNorm = normalizeAccountUsername(params.expectedUsername);
    const requestedNewUsername = normalizeAccountUsername(params.newUsername);

    // Nunca descartar silenciosamente un intento de cambio de nombre de usuario en Zero-IAM
    if (requestedNewUsername && expectedNorm && requestedNewUsername !== expectedNorm) {
      return {
        success: false,
        code: 'USERNAME_CHANGE_NOT_SUPPORTED_IN_ZERO_IAM',
        error:
          'El nombre de usuario histórico no puede modificarse durante el cambio de contraseña para mantener la sincronización del acceso.',
      };
    }

    // BLINDAJE ANTI-FALSO POSITIVO:
    // Si el usuario entró por Google o su email activo en Firebase Auth NO corresponde a
    // `<username>@grupo.local`, JAMÁS llamar a updatePassword sobre su Gmail.
    const isExternalOrMismatched = isExternalOrGoogleAuthSession({
      firebaseEmail: currentIdentifier,
      signInProvider: currentProvider,
      account: expectedNorm ? { username: expectedNorm } : null,
    });
    if (isExternalOrMismatched) {
      return {
        success: false,
        code: 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH',
        error:
          'Tu sesión actual corresponde a un acceso de recuperación externo (Google) y no a tu identidad ordinaria de usuario y contraseña. Para establecer tu contraseña ordinaria sin modificar tu cuenta de Google, utiliza la activación de acceso ordinario.',
      };
    }

    if (expectedNorm) {
      // Solo se permite actualizar cuando el proveedor efectivo del token es password
      // Y la identidad técnica está ligada a la cuenta. Un proveedor vinculado (providerData)
      // o un email canónico por sí solos nunca acreditan el método de sesión.
      const isAllowedInternalIdentity =
        currentProvider === 'password' &&
        isInternalTechnicalEmailForAccount(currentIdentifier, { username: expectedNorm });
      if (!isAllowedInternalIdentity) {
        return {
          success: false,
          code: 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH',
          error:
            'La sesión activa no coincide con la identidad ordinaria de tu usuario. Activa o vincula tu acceso por usuario y contraseña antes de cambiar la clave.',
        };
      }
    }

    clientLoginInProgress = true;
    try {
      if (params.currentPassword && adapter.reauthenticate) {
        try {
          await adapter.reauthenticate(params.currentPassword);
        } catch (reauthErr: any) {
          const mapped = mapFirebaseClientAuthError(reauthErr, {
            fallbackMessage: 'La contraseña actual introducida no es correcta.',
          });
          return {
            success: false,
            code: mapped.code,
            error:
              mapped.code === 'INVALID_CREDENTIALS'
                ? 'La contraseña actual introducida no es correcta.'
                : mapped.message,
          };
        }
      }

      let freshIdToken: string;
      try {
        freshIdToken = await adapter.updatePasswordAndRefreshToken(params.newPassword);
        if (!freshIdToken) {
          return {
            success: false,
            code: 'TOKEN_INVALID',
            error: 'No se pudo renovar la sesión tras actualizar la contraseña.',
          };
        }
      } catch (updateErr: any) {
        const mapped = mapFirebaseClientAuthError(updateErr, {
          fallbackMessage: 'No se pudo actualizar la contraseña. Vuelve a iniciar sesión e inténtalo de nuevo.',
        });
        return {
          success: false,
          code: mapped.code,
          error: mapped.message,
        };
      }

      const fetchFn = adapter.fetchImpl || fetch;
      const res = await fetchFn('/api/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${freshIdToken}`,
        },
        body: JSON.stringify({
          passwordUpdatedInClient: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        return {
          success: false,
          code: data?.code,
          error: data?.error || 'No se pudo confirmar la actualización de credenciales en el servidor.',
        };
      }

      const effectiveToken = data.sessionToken || freshIdToken;
      setAuthSessionToken(effectiveToken);

      return {
        success: true,
        message: data.message,
        sessionToken: effectiveToken,
        cuenta: data.cuenta,
        firebaseCustomToken: data.firebaseCustomToken ?? null,
        proteccionDatos: data.proteccionDatos,
      };
    } catch {
      return {
        success: false,
        code: 'NETWORK_UNAVAILABLE',
        error: 'No se pudo contactar con el servidor para confirmar el cambio de contraseña.',
      };
    } finally {
      clientLoginInProgress = false;
    }
  }

  // Compatibilidad con modo local sin sesión Firebase Client activa
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: buildAuthenticatedHeaders(),
    body: JSON.stringify({
      currentPassword: params.currentPassword,
      newPassword: params.newPassword,
      newUsername: params.newUsername,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    return { success: false, error: data?.error || 'No se pudo cambiar la contraseña.' };
  }
  if (data.sessionToken) {
    setAuthSessionToken(data.sessionToken);
  }
  return {
    success: true,
    message: data.message,
    sessionToken: data.sessionToken,
    cuenta: data.cuenta,
    firebaseCustomToken: data.firebaseCustomToken ?? null,
    proteccionDatos: data.proteccionDatos,
  };
}

export async function createSingleUseInviteViaServer(params: {
  grupo: Grupo;
  personaId?: string | null;
  ttlHours?: number;
}): Promise<{
  success: boolean;
  token?: string;
  tokenId?: string;
  fechaExpiracion?: string;
  error?: string;
}> {
  try {
    const res = await fetch('/api/auth/invitaciones', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo generar la invitación.' };
    }
    return {
      success: true,
      token: data.token,
      tokenId: data.tokenId,
      fechaExpiracion: data.fechaExpiracion,
    };
  } catch {
    return {
      success: false,
      error: 'Servidor no disponible para generar invitaciones de un solo uso.',
    };
  }
}

export async function validateInviteTokenViaServer(token: string): Promise<{
  valid: boolean;
  grupo?: Grupo;
  tipoServicio?: 'GUARDIA' | 'US';
  personaVinculada?: boolean;
  fechaExpiracion?: string;
  error?: string;
}> {
  try {
    const res = await fetch(
      `/api/auth/invitaciones/validar?token=${encodeURIComponent(token)}`,
      { method: 'GET' }
    );
    const data = await res.json();
    if (!res.ok || !data.valid) {
      return { valid: false, error: data?.error || 'Enlace de invitación inválido o caducado.' };
    }
    return data;
  } catch {
    return {
      valid: false,
      error: 'No se pudo validar el enlace de invitación con el servidor.',
    };
  }
}

export async function completeInviteRegistrationViaServer(params: {
  token: string;
  alias?: string;
  nombre?: string;
  empleo: 'ROL 1' | 'ROL 2';
  username: string;
  password: string;
}): Promise<{
  success: boolean;
  sessionToken?: string;
  firebaseCustomToken?: string | null;
  proteccionDatos?: DataProtectionStatus;
  cuenta?: Cuenta;
  error?: string;
}> {
  try {
    const res = await fetch('/api/auth/invitaciones/completar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'Error completando el alta.' };
    }
    if (data.sessionToken) {
      setAuthSessionToken(data.sessionToken);
    }
    return data;
  } catch {
    return {
      success: false,
      error: 'No se pudo conectar con el servidor para completar el registro.',
    };
  }
}

export async function sealDocumentoViaServer(
  documento: DocumentoCambioFirmado,
  prefijo: 'CSV' | 'US-CSV' = 'CSV'
): Promise<{
  success: boolean;
  documento?: DocumentoCambioFirmado;
  error?: string;
}> {
  try {
    const res = await fetch('/api/documentos/sellar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ documento, prefijo }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'Error sellando documento en servidor.' };
    }
    return { success: true, documento: data.documento };
  } catch {
    return { success: false, error: 'Servidor de sellado no disponible en este entorno.' };
  }
}

export async function verifyDocumentoViaServer(documento: DocumentoCambioFirmado): Promise<{
  valido: boolean;
  modoVerificacion?: string;
  integridadContenidoOk?: boolean;
  selloServidorOk?: boolean;
  coincideConServidor?: boolean | null;
  errores?: string[];
  advertencias?: string[];
}> {
  try {
    const res = await fetch('/api/documentos/verificar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ documento }),
    });
    const data = await res.json();
    return data;
  } catch {
    return {
      valido: false,
      errores: ['No se pudo conectar con el verificador independiente del servidor.'],
    };
  }
}

export interface ServerBackupRestoreResult {
  success: boolean;
  httpStatus?: number;
  code?: string;
  datosModificados?: boolean;
  networkError?: boolean;
  tipoServicio?: 'GUARDIA' | 'US';
  backupEmergenciaId?: string;
  backupEmergenciaAlmacenamiento?: 'INLINE' | 'FRAGMENTADO';
  backupEmergenciaFragmentos?: number;
  cuadrantesRestaurados?: number;
  serviciosRestaurados?: number;
  personasRestauradas?: number;
  compensacionesRestauradas?: number;
  mensaje?: string;
  error?: string;
}

const SENSITIVE_ERROR_PATTERN =
  /(\/home\/|\/var\/|\/usr\/|\/tmp\/|[a-zA-Z]:\\|FIREBASE_SERVICE_ACCOUNT|AUTH_SESSION_SECRET|CSV_HMAC_SECRET|BEGIN PRIVATE KEY|firestore\.googleapis\.com|ECONNREFUSED|ETIMEDOUT|\bat\s+\S+\s*\(|TypeError:|ReferenceError:|SyntaxError:|Error:\s)/i;

function getSafeRestoreFallbackMessage(httpStatus: number, code?: string): string {
  if (httpStatus === 422 || code === 'BACKUP_INTEGRITY_ERROR') {
    return 'El respaldo seleccionado no supera la verificación obligatoria de integridad. La restauración no se ha iniciado y no se ha modificado ningún dato.';
  }
  if (httpStatus === 401) {
    return 'Sesión administrativa no válida o caducada. Inicia sesión nuevamente para restaurar respaldos.';
  }
  if (httpStatus === 403) {
    return 'Acceso denegado: solo una cuenta administradora autorizada puede restaurar respaldos.';
  }
  if (httpStatus === 404) {
    return 'El respaldo seleccionado no existe en el servidor. No se ha modificado ningún dato.';
  }
  if (httpStatus === 503) {
    if (code === 'EMERGENCY_BACKUP_FAILED') {
      return 'Restauración detenida antes de modificar datos: no se pudo almacenar o verificar el respaldo previo de emergencia.';
    }
    return 'El servicio administrativo de restauración no está disponible temporalmente. No se ha modificado ningún dato.';
  }
  if (httpStatus >= 500) {
    return 'El servidor no pudo completar la restauración solicitada. La operación se ha detenido sin aplicar cambios desde el navegador.';
  }
  return 'El servidor rechazó la solicitud de restauración. No se ha modificado ningún dato.';
}

function sanitizeServerRestoreError(
  rawError: unknown,
  httpStatus: number,
  code?: string
): string {
  const fallback = getSafeRestoreFallbackMessage(httpStatus, code);
  if (typeof rawError !== 'string') return fallback;
  const trimmed = rawError.trim();
  if (!trimmed || trimmed.length > 360 || SENSITIVE_ERROR_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export async function restoreBackupViaAdminServer(
  backupId: string
): Promise<ServerBackupRestoreResult> {
  try {
    const res = await fetch('/api/admin/respaldos/restaurar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      credentials: 'include',
      body: JSON.stringify({ backupId }),
    });

    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    const code = typeof data?.code === 'string' ? data.code : undefined;

    if (!res.ok || !data?.success) {
      return {
        success: false,
        httpStatus: res.status,
        code: code || `HTTP_${res.status}`,
        datosModificados: data?.datosModificados === false ? false : undefined,
        networkError: false,
        error: sanitizeServerRestoreError(data?.error, res.status, code),
      };
    }

    return {
      ...data,
      success: true,
      httpStatus: res.status,
      networkError: false,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || /timeout/i.test(String(err?.message || ''));
    return {
      success: false,
      httpStatus: 0,
      code: isAbort ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR',
      datosModificados: false,
      networkError: true,
      error: isAbort
        ? 'La conexión con el servidor administrativo agotó el tiempo de espera. Restauración abortada sin modificar ningún dato.'
        : 'No se pudo conectar con el servidor administrativo para validar y ejecutar la restauración. Operación abortada sin modificar ningún dato.',
    };
  }
}

// =========================================================================
// DIRECTORIO OPERATIVO MINIMIZADO DE PERSONAS (SIN DATOS PERSONALES DE TERCEROS)
// =========================================================================

export async function fetchOperationalPersonasDirectoryViaServer(options?: {
  activoOnly?: boolean;
  tipoServicio?: 'GUARDIA' | 'US';
}): Promise<{
  success: boolean;
  proyeccionMinima?: boolean;
  personas?: any[];
  error?: string;
  /** Código estable del servidor para diagnóstico sin PII (p. ej. FIRESTORE_PERMISSION_DENIED). */
  code?: string;
  httpStatus?: number;
  /** Fichas del directorio con identidad visible degradada (sin alias ni nombre). */
  directorioDegradadoCount?: number;
  /** Mensaje seguro cuando el directorio es legible pero está degradado. */
  warning?: string;
}> {
  try {
    const params = new URLSearchParams();
    if (options?.activoOnly) params.set('activoOnly', 'true');
    if (options?.tipoServicio) params.set('tipoServicio', options.tipoServicio);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/personas/directorio-operativo${qs}`, {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
      credentials: 'include',
    });
    const data = await res.json();
    if (!res.ok || !data?.success || !Array.isArray(data.personas)) {
      return {
        success: false,
        httpStatus: res.status,
        code: typeof data?.code === 'string' ? data.code : undefined,
        error: data?.error || 'No se pudo cargar el directorio operativo.',
      };
    }
    return {
      success: true,
      proyeccionMinima: Boolean(data.proyeccionMinima),
      personas: data.personas,
      code: typeof data.code === 'string' ? data.code : undefined,
      directorioDegradadoCount:
        typeof data.directorioDegradadoCount === 'number'
          ? data.directorioDegradadoCount
          : undefined,
      warning: typeof data.warning === 'string' ? data.warning : undefined,
    };
  } catch {
    return {
      success: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      error: 'Servidor no accesible para cargar el directorio operativo.',
    };
  }
}

// =========================================================================
// PERFIL CON ALIAS LIBRE, PROPUESTAS Y REVISIÓN ADMINISTRATIVA
// =========================================================================

export async function fetchMyProfileViaServer(): Promise<{
  success: boolean;
  perfil?: {
    uid: string;
    personaId: string | null;
    rol: 'ADMIN' | 'USUARIO';
    tipoServicio: 'GUARDIA' | 'US';
    empleo: string | null;
    aliasActual: string | null;
    aliasVisible: string;
    tieneAlias: boolean;
    aliasActualizadoEn: string | null;
    camposEditables: string[];
    propuestaPendiente: AliasProposalRecord | null;
    ultimaPropuesta: AliasProposalRecord | null;
    ultimaDecisionAlias: AliasDecisionRecord | null;
  };
  error?: string;
}> {
  try {
    const res = await fetch('/api/perfil', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo obtener el perfil.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Servidor de perfil no disponible.' };
  }
}

export async function submitAliasDecisionViaServer(params: {
  decision: AliasDecisionType;
  nuevoAlias?: string;
  origen?: AliasDecisionOrigin;
}): Promise<{
  success: boolean;
  estado?: 'MANTENIDO' | 'PENDIENTE_REVISION';
  message?: string;
  aliasActual?: string | null;
  aliasVisible?: string;
  propuesta?: AliasProposalRecord | null;
  propuestaPendiente?: AliasProposalRecord | null;
  decisionAlias?: AliasDecisionRecord;
  cuenta?: Cuenta;
  persona?: Persona | null;
  error?: string;
}> {
  try {
    const payload: Record<string, unknown> = {
      decision: params.decision,
      origen: params.origen || 'CONSENTIMIENTO_ACCESO',
    };
    if (params.nuevoAlias !== undefined) {
      payload.nuevoAlias = params.nuevoAlias;
    }
    const res = await fetch('/api/perfil/alias/decision', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo registrar la decisión sobre el alias.' };
    }
    return data;
  } catch {
    return { success: false, error: 'No se pudo conectar con el servidor para registrar el alias.' };
  }
}

export async function updateMyAliasViaServer(alias: string): Promise<{
  success: boolean;
  estado?: 'PENDIENTE_REVISION';
  message?: string;
  aliasActual?: string | null;
  aliasVisible?: string;
  propuesta?: AliasProposalRecord | null;
  propuestaPendiente?: AliasProposalRecord | null;
  decisionAlias?: AliasDecisionRecord;
  cuenta?: Cuenta;
  persona?: Persona | null;
  error?: string;
}> {
  try {
    const res = await fetch('/api/perfil/alias', {
      method: 'PUT',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ alias }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo enviar la propuesta de alias.' };
    }
    return data;
  } catch {
    return { success: false, error: 'No se pudo conectar con el servidor para enviar la propuesta.' };
  }
}

export async function fetchAdminAliasProposalsViaServer(): Promise<{
  success: boolean;
  policyVersion?: string;
  totalPendientes?: number;
  totalHistorial?: number;
  pendientes?: AliasProposalRecord[];
  historial?: AliasProposalRecord[];
  propuestas?: AliasProposalRecord[];
  categoriasRechazo?: Record<string, string>;
  error?: string;
}> {
  try {
    const res = await fetch('/api/admin/alias/propuestas', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudieron cargar las propuestas de alias.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Servidor administrativo no disponible.' };
  }
}

export async function approveAliasProposalViaServer(proposalId: string): Promise<{
  success: boolean;
  message?: string;
  propuesta?: AliasProposalRecord;
  error?: string;
}> {
  try {
    const res = await fetch(`/api/admin/alias/propuestas/${encodeURIComponent(proposalId)}/aprobar`, {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo aprobar la propuesta.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Error de conexión al aprobar la propuesta.' };
  }
}

export async function rejectAliasProposalViaServer(
  proposalId: string,
  motivoCategoria: string
): Promise<{
  success: boolean;
  message?: string;
  propuesta?: AliasProposalRecord;
  error?: string;
}> {
  try {
    const res = await fetch(`/api/admin/alias/propuestas/${encodeURIComponent(proposalId)}/rechazar`, {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ motivoCategoria }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo rechazar la propuesta.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Error de conexión al rechazar la propuesta.' };
  }
}

/**
 * C-02: Obtiene el resumen operativo proyectado de ausencias U.S. a través del servidor
 * (solicitudes propias completas + proyección mínima de cupos de terceros sin motivos ni datos históricos).
 */
export async function fetchOperationalAusenciasUSViaServer(): Promise<{
  success: boolean;
  solicitudes?: any[];
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/ausencias-us/resumen-operativo', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success || !Array.isArray(data.solicitudes)) {
      return { success: false, error: data?.error || 'No se pudo consultar el resumen operativo de ausencias U.S.' };
    }
    return { success: true, solicitudes: data.solicitudes };
  } catch {
    return { success: false, error: 'Error de conexión al consultar ausencias U.S.' };
  }
}

/**
 * Obtiene la clave pública VAPID para registrar notificaciones Web Push RFC 8291/8292 (0 €).
 */
export async function fetchVapidPublicKeyViaServer(): Promise<{
  configured: boolean;
  publicKey: string | null;
}> {
  if (!getAuthSessionToken()) {
    return { configured: false, publicKey: null };
  }
  try {
    const res = await fetch('/api/push/vapid-public-key', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    if (!res.ok) return { configured: false, publicKey: null };
    const data = await res.json();
    return {
      configured: Boolean(data?.configured && data?.publicKey),
      publicKey: typeof data?.publicKey === 'string' ? data.publicKey : null,
    };
  } catch {
    return { configured: false, publicKey: null };
  }
}

/**
 * Registra una suscripción PushSubscription del navegador en el buzón cifrado del servidor.
 */
export async function registerWebPushSubscriptionViaServer(
  subscription: PushSubscriptionJSON
): Promise<{ success: boolean; subscriptionId?: string; error?: string }> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ subscription }),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || 'No se pudo registrar la suscripción Web Push.' };
    }
    return { success: true, subscriptionId: data.subscriptionId };
  } catch {
    return { success: false, error: 'Error de conexión al registrar suscripción Web Push.' };
  }
}

/**
 * Revoca una suscripción Web Push VAPID del buzón cifrado del usuario actual al cerrar sesión.
 */
export async function unregisterWebPushSubscriptionViaServer(
  subscriptionId: string
): Promise<{ success: boolean; removed?: boolean; error?: string }> {
  if (!getAuthSessionToken() || !subscriptionId.trim()) {
    return { success: false, error: 'Sesión no autenticada o subscriptionId vacío.' };
  }
  try {
    const res = await fetch('/api/push/unsubscribe', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ subscriptionId: subscriptionId.trim() }),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'No se pudo revocar la suscripción Web Push.',
      };
    }
    return { success: true, removed: Boolean(data.removed) };
  } catch {
    return { success: false, error: 'Error de conexión al revocar suscripción Web Push.' };
  }
}

export interface SincronizarIndicesResult {
  success: boolean;
  directorioCount?: number;
  directorioActualizadosCount?: number;
  /** Proyecciones que siguen sin identidad utilizable tras sincronizar. */
  directorioDegradadoCount?: number;
  ausenciasCuposCount?: number;
  error?: string;
  /** Código HTTP y código estable para diagnóstico de mantenimiento ADMIN. */
  httpStatus?: number;
  code?: string;
}

// Una sincronización completa lee varias colecciones. Se comparte entre todas
// las vistas y se agrupan las mutaciones consecutivas para evitar ráfagas.
const INDICES_AUTO_MIN_INTERVAL_MS = 60_000;
const INDICES_MUTATION_DEBOUNCE_MS = 4_000;
let indicesSyncInFlight: Promise<SincronizarIndicesResult> | null = null;
let indicesSyncLastSuccessAt = 0;
let indicesSyncLastResult: SincronizarIndicesResult | null = null;
let indicesSyncScheduled: Promise<SincronizarIndicesResult> | null = null;
let indicesSyncScheduledTimer: ReturnType<typeof setTimeout> | null = null;

async function ejecutarSincronizacionIndices(): Promise<SincronizarIndicesResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/indices/sincronizar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return {
        success: false,
        httpStatus: res.status,
        code: typeof data?.code === 'string' ? data.code : undefined,
        error: data?.error || 'No se pudieron sincronizar los índices.',
      };
    }
    const result: SincronizarIndicesResult = {
      success: true,
      directorioCount: data.directorioCount,
      directorioActualizadosCount: data.directorioActualizadosCount,
      directorioDegradadoCount: data.directorioDegradadoCount,
      ausenciasCuposCount: data.ausenciasCuposCount,
    };
    indicesSyncLastSuccessAt = Date.now();
    indicesSyncLastResult = result;
    return result;
  } catch {
    return {
      success: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      error: 'Error de conexión al sincronizar índices.',
    };
  }
}

/**
 * ADMIN Zero-IAM: sincroniza proyecciones operativas con deduplicación.
 *
 * - Llamadas concurrentes comparten exactamente la misma petición.
 * - Las llamadas automáticas (montaje/mantenimiento) se omiten si hubo una
 *   sincronización correcta reciente.
 * - Las llamadas posteriores a mutaciones fuerzan una ejecución, pero se
 *   agrupan durante unos segundos si hay varias seguidas.
 */
export async function sincronizarIndicesZeroIamAdmin(options?: {
  force?: boolean;
}): Promise<SincronizarIndicesResult> {
  // Durante mantenimiento no generar ni actualizar proyecciones en segundo plano.
  // No afirmar que se han sincronizado: los consumidores deben tratarlo como omitido.
  if (MAINTENANCE_MODE) {
    return { success: false, code: 'MAINTENANCE_SYNC_DISABLED', error: 'Sincronización automática desactivada durante mantenimiento.' };
  }
  const force = options?.force === true;
  const now = Date.now();

  if (indicesSyncInFlight) return indicesSyncInFlight;

  if (!force && indicesSyncLastResult?.success) {
    if (now - indicesSyncLastSuccessAt < INDICES_AUTO_MIN_INTERVAL_MS) {
      return indicesSyncLastResult;
    }
  }

  if (force && indicesSyncLastResult?.success) {
    const elapsed = now - indicesSyncLastSuccessAt;
    if (elapsed < INDICES_MUTATION_DEBOUNCE_MS) {
      if (!indicesSyncScheduled) {
        indicesSyncScheduled = new Promise<SincronizarIndicesResult>((resolve) => {
          indicesSyncScheduledTimer = setTimeout(() => {
            indicesSyncScheduled = null;
            indicesSyncScheduledTimer = null;
            ejecutarSincronizacionIndices().then(resolve);
          }, INDICES_MUTATION_DEBOUNCE_MS - elapsed);
        });
      }
      return indicesSyncScheduled;
    }
  }

  indicesSyncInFlight = ejecutarSincronizacionIndices().finally(() => {
    indicesSyncInFlight = null;
  });
  return indicesSyncInFlight;
}

/** Solo para pruebas: reinicia el estado de deduplicación del cliente. */
export function resetSincronizacionIndicesClientStateForTests(): void {
  if (indicesSyncScheduledTimer) clearTimeout(indicesSyncScheduledTimer);
  indicesSyncInFlight = null;
  indicesSyncLastSuccessAt = 0;
  indicesSyncLastResult = null;
  indicesSyncScheduled = null;
  indicesSyncScheduledTimer = null;
}

/**
 * ADMIN Zero-IAM: vincula una cuenta heredada con Firebase Auth conservando uid y personaId históricos.
 */
export async function vincularCuentaHeredadaAdmin(params: {
  cuentaUid: string;
  firebaseUid?: string;
  email?: string;
  password?: string;
}): Promise<{
  success: boolean;
  code?: string;
  cuentaUidPreservado?: string;
  personaIdPreservado?: string | null;
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/vincular-firebase-auth', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || 'No se pudo vincular la cuenta heredada.',
      };
    }
    return {
      success: true,
      cuentaUidPreservado: data.cuentaUidPreservado,
      personaIdPreservado: data.personaIdPreservado,
    };
  } catch {
    return { success: false, error: 'Error de conexión al vincular la cuenta heredada.' };
  }
}

export type AccountAuthGroup = 'ADMIN' | 'ROL_1' | 'ROL_2' | 'OTRO';
export type AccountPasswordAuthStatus =
  | 'ACTIVE'
  | 'LEGACY_UNVERIFIED'
  | 'PENDING'
  | 'DISABLED';

export interface CuentaAuthStatusItem {
  cuentaUid: string;
  username: string;
  nombre: string;
  alias: string | null;
  rol: 'ADMIN' | 'USUARIO';
  grupoAcceso: AccountAuthGroup;
  empleo: string | null;
  tipoServicio: 'GUARDIA' | 'US';
  personaId: string | null;
  activo: boolean;
  requiereCambioCredenciales: boolean;
  emailAlmacenado: string;
  canonicalTechnicalEmail: string;
  hasLegacyEmailFormat: boolean;
  passwordAuthStatus: AccountPasswordAuthStatus;
  hasGoogleRecoveryLink: boolean;
  linksCount: number;
  passwordLinks: Array<{
    firebaseUid: string;
    technicalEmail: string | null;
    fechaVinculacion: string | null;
  }>;
  googleLinks: Array<{
    firebaseUid: string;
    fechaVinculacion: string | null;
  }>;
  legacyUnclassifiedLinks: Array<{
    firebaseUid: string;
    fechaVinculacion: string | null;
  }>;
  /** ESTADO DE ACCESO independiente de `activo` (suspensión administrativa individual). */
  accesoSuspendido?: boolean;
  accesoSuspensionMotivo?: string | null;
  accesoSuspensionFecha?: string | null;
  accesoSuspensionAdminUid?: string | null;
  accesoReactivacionFecha?: string | null;
  /**
   * Estado de acceso resuelto por la MISMA fuente compartida del servidor.
   * `authAccessVerified` sólo es true si se contrastó contra Firebase Auth
   * (Admin SDK / token propietario); un vínculo histórico no basta.
   */
  authAccessState?: 'ACTIVATED' | 'PENDING_ACTIVATION' | 'CONFLICT' | 'NOT_FOUND';
  authAccessCode?: string;
  authAccessVerified?: boolean;
  authAccessMessage?: string;
  authAccessCanActivateInitial?: boolean;
  authAccessCanResetPassword?: boolean;
}

export interface GrupoAuthSummary {
  total: number;
  activasPassword: number;
  pendientes: number;
  sinClasificar: number;
  deshabilitadas: number;
  conGoogle: number;
  conFormatoAntiguo: number;
}

export interface EstadoAuthCuentasResponse {
  success: boolean;
  currentAdminSession?: {
    cuentaUid: string;
    signInProvider: string | null;
    isGoogleRecoverySession: boolean;
  };
  resumen?: {
    TOTAL: GrupoAuthSummary;
    ADMIN: GrupoAuthSummary;
    ROL_1: GrupoAuthSummary;
    ROL_2: GrupoAuthSummary;
    OTRO: GrupoAuthSummary;
  };
  cuentas?: CuentaAuthStatusItem[];
  error?: string;
}

export async function obtenerEstadoAuthCuentaAdmin(cuentaUid: string): Promise<{
  success: boolean;
  cuenta?: CuentaAuthStatusItem;
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  const cleanUid = String(cuentaUid || '').trim();
  if (!cleanUid) return { success: false, error: 'Cuenta no válida.' };
  try {
    const res = await fetch(
      `/api/admin/cuentas/estado-auth/${encodeURIComponent(cleanUid)}`,
      {
        method: 'GET',
        headers: buildAuthenticatedHeaders(),
        cache: 'no-store',
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success || !data?.cuenta) {
      return {
        success: false,
        error: data?.error || 'No se pudo consultar el estado de acceso de la cuenta.',
      };
    }
    recordFirestoreRead('estado-auth-cuenta', 'server-query', 1);
    return { success: true, cuenta: data.cuenta as CuentaAuthStatusItem };
  } catch {
    return { success: false, error: 'Error de conexión al consultar el estado de la cuenta.' };
  }
}

// El estado de acceso es una proyección cara en el servidor (lee cuentas,
// vínculos y personas). La consulta se deduplica mientras hay una petición en
// vuelo. La caché de interfaz evita releer las tres colecciones cada vez que se
// vuelve a abrir «Cuentas de Acceso» y se actualiza puntualmente tras mutaciones.
const AUTH_STATUS_UI_CACHE_TTL_MS = 5 * 60 * 1000;
let authStatusUiCache: EstadoAuthCuentasResponse | null = null;
let authStatusUiCacheAt = 0;
let authStatusUiCacheSession = '';
let authStatusInFlight: Promise<EstadoAuthCuentasResponse> | null = null;

const currentAuthCacheScope = (): string => {
  const token = getAuthSessionToken();
  if (!token) return '';
  // No se guarda el token; basta una huella para aislar administradores.
  let hash = 0;
  for (let i = 0; i < token.length; i += 1) {
    hash = (hash * 31 + token.charCodeAt(i)) | 0;
  }
  return String(hash);
};

export function getCachedEstadoAuthCuentasAdmin(): EstadoAuthCuentasResponse | null {
  if (!authStatusUiCache?.success) return null;
  if (authStatusUiCacheSession !== currentAuthCacheScope()) return null;
  if (Date.now() - authStatusUiCacheAt >= AUTH_STATUS_UI_CACHE_TTL_MS) return null;
  return authStatusUiCache;
}

export function cacheEstadoAuthCuentasAdmin(result: EstadoAuthCuentasResponse): void {
  if (!result?.success) return;
  authStatusUiCache = result;
  authStatusUiCacheAt = Date.now();
  authStatusUiCacheSession = currentAuthCacheScope();
}

export function invalidateEstadoAuthCuentasCache(): void {
  authStatusUiCache = null;
  authStatusUiCacheAt = 0;
  authStatusUiCacheSession = '';
}

/** Solo para pruebas: limpia caché y promesas compartidas. */
export function resetEstadoAuthClientStateForTests(): void {
  authStatusUiCache = null;
  authStatusUiCacheAt = 0;
  authStatusUiCacheSession = '';
  authStatusInFlight = null;
}

export async function obtenerEstadoAuthCuentasAdmin(): Promise<EstadoAuthCuentasResponse> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  if (authStatusInFlight) return authStatusInFlight;

  authStatusInFlight = (async (): Promise<EstadoAuthCuentasResponse> => {
    try {
      const res = await fetch('/api/admin/cuentas/estado-auth', {
        method: 'GET',
        headers: buildAuthenticatedHeaders(),
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || 'No se pudo consultar el estado de acceso de las cuentas.',
        };
      }
      const result = data as EstadoAuthCuentasResponse;
      recordFirestoreRead(
        'estado-auth-cuentas',
        'server-query',
        Array.isArray(result.cuentas) ? result.cuentas.length : null
      );
      return result;
    } catch {
      return { success: false, error: 'Error de conexión al consultar el estado de acceso.' };
    }
  })().finally(() => {
    authStatusInFlight = null;
  });

  return authStatusInFlight;
}

/** Actualiza la caché de interfaz tras una operación que devuelve estado puntual. */
export function patchCachedEstadoAuthCuenta(cuenta: CuentaAuthStatusItem): void {
  if (!authStatusUiCache?.success || !cuenta?.cuentaUid) return;
  if (authStatusUiCacheSession !== currentAuthCacheScope()) return;
  const current = authStatusUiCache.cuentas || [];
  const exists = current.some((c) => c.cuentaUid === cuenta.cuentaUid);
  const next = exists
    ? current.map((c) => (c.cuentaUid === cuenta.cuentaUid ? cuenta : c))
    : [...current, cuenta];
  authStatusUiCache = { ...authStatusUiCache, cuentas: next };
  authStatusUiCacheAt = Date.now();
}

export interface ActivarAccesoCuentaResult {
  /** Respuesta de activación individual: `success`; en lote cada item usa `ok`. */
  success?: boolean;
  ok?: boolean;
  httpStatus?: number;
  accountState?: CuentaAuthStatusItem;
  cuenta?: Cuenta;
  status?:
    | 'ACTIVATED'
    | 'LINKED_EXISTING'
    | 'SKIPPED_ALREADY_ACTIVE'
    | 'SKIPPED_DISABLED'
    | 'COLLISION_EMAIL_EXISTS'
    | 'COLLISION_LINK_OTHER_ACCOUNT'
    | 'ERROR';
  code?: string;
  cuentaUid?: string;
  username?: string;
  nombre?: string;
  rol?: 'ADMIN' | 'USUARIO';
  canonicalEmail?: string;
  firebaseUid?: string;
  requiereCambioCredenciales?: boolean;
  preservedGoogleRecovery?: boolean;
  normalizedLegacyEmail?: boolean;
  temporaryPassword?: string;
  error?: string;
  guidance?: string;
}

export async function activarAccesoCuentaAdmin(params: {
  cuentaUid: string;
  mode?: 'GENERATE_TEMP' | 'MANUAL_TEMP' | 'ADMIN_SELF_PASSWORD' | 'LINK_EXISTING_WITH_KNOWN_PASSWORD';
  temporaryPassword?: string;
  existingPassword?: string;
  newPassword?: string;
  /** Token OAuth2 de corta duración aportado por el propietario; sólo en memoria. */
  ownerOauthToken?: string;
}): Promise<ActivarAccesoCuentaResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/activar-acceso', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as ActivarAccesoCuentaResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo activar el acceso.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al activar las credenciales.' };
  }
}

export interface DiagnosticoAuthCuentaItem {
  cuentaUid: string;
  username: string;
  verification: 'VERIFIED' | 'UNVERIFIED';
  state: 'ACTIVATED' | 'PENDING_ACTIVATION' | 'CONFLICT' | 'NOT_FOUND';
  code: string;
  message: string;
  canActivateInitial: boolean;
  canResetPassword: boolean;
  loginCandidates: string[];
  matchedIdentity: {
    uid: string;
    email: string;
    providerIds: string[];
    disabled: boolean;
  } | null;
  identityCount: number;
  linksCount: number;
}

/**
 * Diagnóstico puntual de identidades reales con token OAuth2 del propietario.
 *
 * El token viaja una sola vez y nunca se almacena ni devuelve. La autorización
 * efectiva la concede Google IAM (`firebaseauth.users.get`) sobre el proyecto
 * configurado en servidor; no se afirma una verificación local de propiedad.
 *
 * NO escribe datos de negocio ni modifica Firebase Auth. El servidor SÍ puede
 * persistir un registro mínimo de auditoría en auditLogs, sin token ni secretos.
 */
export async function diagnosticarAccesoAuthAdmin(params: {
  cuentaUids: string[];
  ownerOauthToken: string;
}): Promise<{
  success: boolean;
  verified?: boolean;
  source?: string;
  cuentas?: DiagnosticoAuthCuentaItem[];
  authorization?: {
    actor: 'ADMIN_EXPLICITAMENTE_AUTORIZADO';
    requiredPermission: 'firebaseauth.users.get';
    projectId: string;
    auditPersisted: true;
    businessWrites: false;
    authWrites: false;
  };
  code?: string;
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/estado-auth/diagnostico', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify({
        cuentaUids: params.cuentaUids.slice(0, 25),
        ownerOauthToken: params.ownerOauthToken,
      }),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as any),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo completar el diagnóstico.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al diagnosticar el acceso.' };
  }
}

export interface RestablecerPasswordCuentaResult {
  success: boolean;
  accountState?: CuentaAuthStatusItem;
  cuenta?: Cuenta;
  code?: string;
  cuentaUid?: string;
  username?: string;
  nombre?: string;
  rol?: 'ADMIN' | 'USUARIO';
  canonicalEmail?: string;
  identityEmail?: string;
  authUid?: string;
  requiereCambioCredenciales?: boolean;
  preservedUid?: boolean;
  identityCorrespondence?: 'AUTH_UID_IGUAL_CUENTA_UID' | 'VINCULO_AUTH_LINKS_VERIFICADO';
  temporaryPassword?: string;
  via?: 'owner-oauth' | 'admin-sdk';
  error?: string;
  guidance?: string;
}

export async function restablecerPasswordCuentaAdmin(params: {
  cuentaUid: string;
  mode?: 'GENERATE' | 'MANUAL';
  temporaryPassword?: string;
  confirm: true;
  /**
   * Ruta alternativa SIN configuración del servidor: token OAuth2 del PROPIETARIO.
   * Viaja únicamente en el cuerpo de la petición (nunca cabecera, storage ni logs);
   * el servidor lo usa una sola vez y no lo persiste. Omitir si el servidor tiene
   * credenciales de administrador configuradas (vía Admin SDK).
   */
  ownerOauthToken?: string;
}): Promise<RestablecerPasswordCuentaResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/restablecer-password', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as RestablecerPasswordCuentaResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo restablecer la contraseña.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al restablecer la contraseña.' };
  }
}

export interface ActivacionInicialCuentaResult {
  success: boolean;
  accountState?: CuentaAuthStatusItem;
  cuenta?: Cuenta;
  code?: string;
  cuentaUid?: string;
  username?: string;
  nombre?: string;
  rol?: 'ADMIN' | 'USUARIO';
  canonicalEmail?: string;
  requiereCambioCredenciales?: boolean;
  initialCredentials?: {
    username: string;
    password: string;
  };
  error?: string;
  guidance?: string;
}

export async function activacionInicialCuentaAdmin(params: {
  cuentaUid: string;
  confirm: true;
  mode?: 'GENERATE' | 'MANUAL';
  temporaryPassword?: string;
  /** Token OAuth2 de corta duración aportado por el propietario; sólo en memoria. */
  ownerOauthToken?: string;
}): Promise<ActivacionInicialCuentaResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/activacion-inicial', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as ActivacionInicialCuentaResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo completar la activación inicial.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al activar la cuenta.' };
  }
}

export interface ActivarAccesoLoteResponse {
  success: boolean;
  summary?: {
    total: number;
    activated: number;
    skippedAlreadyActive: number;
    skippedDisabled: number;
    collisions: number;
    errors: number;
  };
  results?: ActivarAccesoCuentaResult[];
  code?: string;
  error?: string;
}

export async function activarAccesoLoteAdmin(
  cuentaUids: string[],
  options?: { ownerOauthToken?: string }
): Promise<ActivarAccesoLoteResponse> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/activar-acceso-lote', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify({
        cuentaUids,
        ...(options?.ownerOauthToken
          ? { ownerOauthToken: options.ownerOauthToken }
          : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || 'No se pudo procesar el lote de activación.',
      };
    }
    return data as ActivarAccesoLoteResponse;
  } catch {
    return { success: false, error: 'Error de conexión al procesar el lote de activación.' };
  }
}

export interface ProvisionarCuentaZeroIamResult {
  success: boolean;
  code?: string;
  cuenta?: Cuenta;
  firebaseUid?: string;
  personaId?: string;
  canonicalEmail?: string;
  temporaryPassword?: string;
  error?: string;
}

export async function provisionarCuentaZeroIamAdmin(params: {
  username: string;
  password?: string;
  generateTemporaryPassword?: boolean;
  nombre?: string;
  grupo?: Grupo;
  empleo?: 'ROL 1' | 'ROL 2';
  personaId?: string | null;
}): Promise<ProvisionarCuentaZeroIamResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/provisionar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || 'No se pudo provisionar la nueva cuenta.',
      };
    }
    return data as ProvisionarCuentaZeroIamResult;
  } catch {
    return { success: false, error: 'Error de conexión al provisionar la cuenta.' };
  }
}

export async function provisionarAdminZeroIam(params: {
  username: string;
  nombre?: string;
  alias?: string;
  password?: string;
  generateTemporaryPassword?: boolean;
}): Promise<ProvisionarCuentaZeroIamResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/provisionar-admin', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || 'No se pudo provisionar la nueva cuenta de administrador.',
      };
    }
    return data as ProvisionarCuentaZeroIamResult;
  } catch {
    return { success: false, error: 'Error de conexión al provisionar la cuenta de administrador.' };
  }
}




// ============================================================================
// R) Restauración global de credenciales iniciales (apellido + rol1/rol2)
// ----------------------------------------------------------------------------
// El token OAuth2 del PROPIETARIO se recibe como parámetro, se envía en el body
// y NUNCA se persiste en storage/headers/logs. Solo vive en la llamada.
// ============================================================================

export type RestauracionPlanEntryKind =
  | 'RESTORE_READY'
  | 'RESTORE_CREATE_IDENTITY'
  | 'RENAMED_IDENTIFIER'
  | 'AMBIGUOUS_CANDIDATE'
  | 'EMAIL_TAKEN_OTHER_UID'
  | 'INACTIVE_ACCOUNT'
  | 'NO_PERSONA'
  | 'NO_DERIVATION'
  | 'ADMIN_DECISION';

export interface RestauracionPlanEntryDTO {
  kind: RestauracionPlanEntryKind;
  uid: string;
  rol?: string | null;
  empleo?: string | null;
  personaId?: string | null;
  derivedIdentifier?: string;
  targetEmail?: string;
  currentAuthEmail?: string | null;
  currentAuthDisabled?: boolean;
  displayName?: string;
  cuentaUsername?: string | null;
  tokenValidAfter?: number;
  reason?: string;
  linkMustBeCreated?: boolean;
  rebaseTechnicalEmail?: boolean;
}

export interface RestauracionPlanSummaryDTO {
  total: number;
  restoreReady: number;
  restoreCreate: number;
  renamed: number;
  ambiguous: number;
  emailTakenOtherUid: number;
  inactive: number;
  noPersona: number;
  noDerivation: number;
  adminDecision: number;
}

export interface RestauracionBackupDTO {
  fileName: string;
  generatedAt: string;
  cuentas: Array<{ id: string; data: Record<string, any> }>;
  personas: Array<{ id: string; nombre?: string | null; empleo?: string | null; grupo?: string | null }>;
  authLinks: Array<{ id: string; data: Record<string, any> }>;
  authUsers: Array<{ localId: string; email?: string | null; displayName?: string | null; disabled?: boolean }>;
}

export interface RestauracionAnalisisResult {
  success: boolean;
  code?: string;
  error?: string;
  generatedAt?: string;
  baseCommit?: string;
  includeRenamed?: boolean;
  entries?: RestauracionPlanEntryDTO[];
  summary?: RestauracionPlanSummaryDTO;
  planSha256?: string;
  backup?: RestauracionBackupDTO;
  message?: string;
}

export async function restauracionCredencialesAnalisis(params: {
  ownerOauthToken: string;
  includeRenamed: boolean;
}): Promise<RestauracionAnalisisResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/restauracion-credenciales/analisis', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as RestauracionAnalisisResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo completar el análisis.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al analizar la restauración.' };
  }
}

export interface RestauracionAplicarResult {
  success: boolean;
  code?: string;
  error?: string;
  restored?: number;
  created?: number;
  rebased?: number;
  adminsRestored?: number;
  skipped?: number;
  failed?: Array<{ uid: string; reason: string }>;
  adminTemporaryPasswords?: Array<{ uid: string; username: string; password: string }>;
  message?: string;
}

export async function restauracionCredencialesAplicar(params: {
  ownerOauthToken: string;
  plan: {
    version: number;
    generatedAt?: string;
    baseCommit?: string;
    includeRenamed: boolean;
    entries: RestauracionPlanEntryDTO[];
    planSha256: string;
  };
  confirmPhrase: string;
  backupDownloaded: true;
  adminMode: 'identifier' | 'csprng' | 'ninguno';
}): Promise<RestauracionAplicarResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/restauracion-credenciales/aplicar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as RestauracionAplicarResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo aplicar la restauración.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al aplicar la restauración.' };
  }
}

// ============================================================================
// SUSPENSIÓN / REACTIVACIÓN INDIVIDUAL DEL ACCESO (estado independiente de activo)
// ============================================================================
// El servidor comprueba el estado en cada petición y en el inicio de sesión.
// La cuenta se conserva íntegra; jamás se elimina, desactiva ni recrea.

export interface SuspensionAccesoResult {
  success: boolean;
  code?: string;
  cuentaUid?: string;
  accesoSuspendido?: boolean;
  activo?: boolean;
  suspensionFecha?: string;
  reactivacionFecha?: string;
  sesionesAnterioresInvalidadas?: boolean;
  accountState?: CuentaAuthStatusItem;
  cuenta?: Cuenta;
  message?: string;
  error?: string;
}

/**
 * Suspende el acceso de UNA cuenta individual. La cuenta sigue figurando como
 * activa y conserva UID, identificador, rol, unidad, personaId, relaciones,
 * cuadrantes, servicios e históricos; únicamente se impide el inicio de sesión
 * y se invalidan las sesiones anteriores. `motivo` es obligatorio (≥10 caracteres)
 * y queda registrado en la auditoría append-only con fecha y administrador responsable.
 */
export async function suspenderAccesoCuentaAdmin(params: {
  cuentaUid: string;
  motivo: string;
  confirm: true;
}): Promise<SuspensionAccesoResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/suspender-acceso', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as SuspensionAccesoResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo suspender el acceso.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al suspender el acceso.' };
  }
}

/**
 * Reactiva el acceso de UNA cuenta suspendida. No recrea ni recupera nada:
 * simplemente limpia el estado de acceso. Las sesiones anteriores a la suspensión
 * permanecen invalidadas; el titular vuelve a poder iniciar sesión.
 */
export async function reactivarAccesoCuentaAdmin(params: {
  cuentaUid: string;
  motivo: string;
  confirm: true;
}): Promise<SuspensionAccesoResult> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/reactivar-acceso', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      cache: 'no-store',
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => ({}));
    return {
      ...(data as SuspensionAccesoResult),
      success: Boolean(res.ok && data?.success),
      error: res.ok && data?.success ? undefined : data?.error || 'No se pudo reactivar el acceso.',
    };
  } catch {
    return { success: false, error: 'Error de conexión al reactivar el acceso.' };
  }
}
