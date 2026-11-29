/**
 * Cliente de autenticación, protección de datos y llamadas autenticadas al backend
 * - Almacena el token de sesión en memoria y sessionStorage (nunca en localStorage['app_active_uid']).
 * - Adjunta automáticamente Authorization: Bearer <token> a llamadas protegidas.
 * - Gestiona login, logout con revocación persistente, renovación de Firebase Custom Token,
 *   cambio de contraseña, invitaciones de un solo uso, sellado CSV, restauración administrativa
 *   y aceptación obligatoria del Aviso de Protección de Datos (Bloque 4).
 */

import type { Cuenta, DocumentoCambioFirmado, Grupo, Persona } from '../types';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
  type AliasDecisionOrigin,
  type AliasDecisionRecord,
  type AliasDecisionType,
  type AliasProposalRecord,
  type DataProtectionStatus,
} from '../constants/proteccionDatosAviso';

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

export function normalizeLoginIdentifierToEmail(identifier: string): {
  valid: boolean;
  email: string;
  usedLegacyDomain: boolean;
} {
  const cleanId = String(identifier || '').trim().toLowerCase();
  if (!cleanId) {
    return { valid: false, email: '', usedLegacyDomain: false };
  }
  if (cleanId.includes('@')) {
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanId);
    return { valid: validEmail, email: cleanId, usedLegacyDomain: false };
  }
  const validUsername = /^[a-z0-9._-]+$/.test(cleanId);
  return {
    valid: validUsername,
    email: validUsername ? `${cleanId}@grupo.local` : '',
    usedLegacyDomain: true,
  };
}

export function mapFirebaseClientAuthError(
  rawError: any,
  options?: { usedLegacyDomain?: boolean; fallbackMessage?: string }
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
        'El proveedor de acceso por correo electrónico y contraseña no está habilitado en Firebase Authentication. Contacta con los administradores.',
    };
  }

  if (lowerCode === 'auth/unauthorized-domain' || upperCode === 'UNAUTHORIZED_DOMAIN') {
    return {
      code: 'UNAUTHORIZED_DOMAIN',
      message:
        'Este dominio no está autorizado en Firebase Authentication (Authorized domains). Contacta con los administradores.',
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
        'Error de configuración de Firebase Authentication o Web API Key rechazada. Revisa la configuración del proyecto Firebase.',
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
      message: options?.usedLegacyDomain
        ? 'Correo electrónico o contraseña incorrectos. Si tu cuenta está vinculada en Firebase Authentication con un correo distinto, introduce tu correo electrónico completo.'
        : 'Correo electrónico o contraseña incorrectos.',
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
        'Tu usuario de Firebase Authentication no está vinculado a ninguna cuenta operativa. Contacta con los administradores.',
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

export async function loginViaServer(params: {
  identifier: string;
  password: string;
  totpCode?: string;
  clientAuthAdapter?: FirebaseClientAuthAdapter;
}): Promise<{
  success: boolean;
  code?: string;
  authMode?: 'firebase-id-token' | 'session-token';
  sessionToken?: string;
  firebaseIdToken?: string | null;
  firebaseRefreshToken?: string | null;
  firebaseCustomToken?: string | null;
  cuenta?: Cuenta;
  proteccionDatos?: DataProtectionStatus;
  mfaRequired?: boolean;
  hashUpgraded?: boolean;
  error?: string;
  networkUnavailable?: boolean;
}> {
  const normalized = normalizeLoginIdentifierToEmail(params.identifier);
  const rawPassword = String(params.password || '');

  if (!normalized.valid || !rawPassword) {
    return {
      success: false,
      code: 'INVALID_CREDENTIALS',
      error: 'Debes introducir un correo electrónico o identificador válido y tu contraseña.',
    };
  }

  clientLoginInProgress = true;
  let activeAdapter: FirebaseClientAuthAdapter | null = params.clientAuthAdapter || null;

  try {
    if (!activeAdapter) {
      const [{ signInWithEmailAndPassword, signOut }, { auth }] = await Promise.all([
        import('firebase/auth'),
        import('../firebase/config'),
      ]);
      activeAdapter = {
        signInWithEmailAndPassword: async (email: string, password: string) => {
          const credential = await signInWithEmailAndPassword(auth, email, password);
          return credential.user;
        },
        signOut: async () => {
          await signOut(auth);
        },
      };
    }

    // 1) Autenticación exclusivamente en el navegador contra Firebase Authentication
    //    (la contraseña nunca se envía a nuestro servidor backend).
    let firebaseIdToken: string;
    try {
      const firebaseUser = await activeAdapter.signInWithEmailAndPassword(
        normalized.email,
        rawPassword
      );
      firebaseIdToken = await firebaseUser.getIdToken(true);
      if (!firebaseIdToken) {
        await activeAdapter.signOut().catch(() => {});
        return {
          success: false,
          code: 'TOKEN_INVALID',
          error: 'No se pudo obtener un token válido de Firebase Authentication.',
        };
      }
    } catch (clientAuthErr: any) {
      const mapped = mapFirebaseClientAuthError(clientAuthErr, {
        usedLegacyDomain: normalized.usedLegacyDomain,
      });
      return {
        success: false,
        code: mapped.code,
        networkUnavailable: mapped.networkUnavailable,
        error: mapped.message,
      };
    }

    // 2) Enviar únicamente el Firebase ID Token al servidor para verificación RS256
    //    y resolución de cuenta vía /cuentas o /auth_links bajo firestore.rules.
    const fetchFn = activeAdapter.fetchImpl || fetch;
    const payload: Record<string, string> = { firebaseIdToken };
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
          Authorization: `Bearer ${firebaseIdToken}`,
        },
        body: JSON.stringify(payload),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      setAuthSessionToken(null);
      await activeAdapter.signOut().catch(() => {});
      return {
        success: false,
        code: 'NETWORK_UNAVAILABLE',
        networkUnavailable: true,
        error: 'Servidor de autenticación no accesible en este entorno.',
      };
    }

    if (!res.ok || !data?.success) {
      if (data?.mfaRequired) {
        return {
          success: false,
          code: data?.code || 'MFA_REQUIRED',
          mfaRequired: true,
          error: data?.error || 'Introduce el código de verificación en dos pasos (TOTP).',
        };
      }

      setAuthSessionToken(null);
      await activeAdapter.signOut().catch(() => {});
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

    const effectiveToken = data.sessionToken || firebaseIdToken;
    setAuthSessionToken(effectiveToken);

    return {
      success: true,
      authMode: data.authMode || 'firebase-id-token',
      sessionToken: effectiveToken,
      firebaseIdToken: data.firebaseIdToken ?? firebaseIdToken,
      firebaseRefreshToken: null,
      firebaseCustomToken: null,
      cuenta: data.cuenta,
      proteccionDatos: data.proteccionDatos,
      hashUpgraded: false,
    };
  } finally {
    clientLoginInProgress = false;
  }
}

export interface FirebasePasswordResetAdapter {
  sendPasswordResetEmail: (email: string) => Promise<void>;
}

/**
 * Envía el enlace oficial de restablecimiento de contraseña mediante Firebase Client SDK
 * (Zero-IAM, coste 0 €, sin enviar contraseñas al servidor ni crear/modificar cuentas ni auth_links).
 */
export async function requestPasswordResetViaClient(params: {
  email: string;
  clientAuthAdapter?: FirebasePasswordResetAdapter;
}): Promise<{
  success: boolean;
  code?: string;
  message?: string;
  error?: string;
  networkUnavailable?: boolean;
}> {
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return {
      success: false,
      code: 'INVALID_EMAIL',
      error: 'Introduce una dirección de correo electrónico válida registrada en Firebase Authentication.',
    };
  }

  try {
    let adapter = params.clientAuthAdapter;
    if (!adapter) {
      const [{ sendPasswordResetEmail }, { auth }] = await Promise.all([
        import('firebase/auth'),
        import('../firebase/config'),
      ]);
      adapter = {
        sendPasswordResetEmail: async (email: string) => {
          await sendPasswordResetEmail(auth, email);
        },
      };
    }

    await adapter.sendPasswordResetEmail(cleanEmail);
    return {
      success: true,
      code: 'PASSWORD_RESET_SENT',
      message:
        'Si el correo corresponde a una cuenta activa en Firebase Authentication, recibirás un enlace para establecer o restablecer tu contraseña. Revisa también la carpeta de spam y define una contraseña robusta distinta de tu correo.',
    };
  } catch (err: any) {
    const rawCode = String(err?.code || '').trim().toLowerCase();
    // Evitar enumeración de correos registrados en caso de auth/user-not-found
    if (rawCode === 'auth/user-not-found') {
      return {
        success: true,
        code: 'PASSWORD_RESET_SENT',
        message:
          'Si el correo corresponde a una cuenta activa en Firebase Authentication, recibirás un enlace para establecer o restablecer tu contraseña. Revisa también la carpeta de spam y define una contraseña robusta distinta de tu correo.',
      };
    }

    if (rawCode === 'auth/invalid-email') {
      return {
        success: false,
        code: 'INVALID_EMAIL',
        error: 'El formato del correo electrónico no es válido.',
      };
    }

    const mapped = mapFirebaseClientAuthError(err, {
      fallbackMessage:
        'No se pudo solicitar el enlace de restablecimiento en Firebase Authentication.',
    });
    return {
      success: false,
      code: mapped.code,
      networkUnavailable: mapped.networkUnavailable,
      error: mapped.message,
    };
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
      return {
        success: false,
        error: data?.error || 'No se pudo registrar la aceptación del aviso.',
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
}): Promise<{
  success: boolean;
  message?: string;
  error?: string;
  cuenta?: Cuenta;
  firebaseCustomToken?: string | null;
  proteccionDatos?: DataProtectionStatus;
}> {
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: buildAuthenticatedHeaders(),
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    return { success: false, error: data?.error || 'No se pudo cambiar la contraseña.' };
  }
  if (data.sessionToken) {
    setAuthSessionToken(data.sessionToken);
  }
  // En modo Zero-IAM, resincronizar el cliente Firebase Auth nativo con la nueva contraseña
  // para que el refresh token y las lecturas Firestore del navegador no queden revocados.
  if (data.firebaseIdToken && !data.firebaseCustomToken && data.cuenta) {
    try {
      const [{ signInWithEmailAndPassword }, { auth }] = await Promise.all([
        import('firebase/auth'),
        import('../firebase/config'),
      ]);
      const rawEmail = String(data.cuenta.email || '').trim().toLowerCase();
      const rawUser = String(data.cuenta.username || data.cuenta.uid || '').trim().toLowerCase();
      const candidateEmail = rawEmail.includes('@') ? rawEmail : `${rawUser}@grupo.local`;
      await signInWithEmailAndPassword(auth, candidateEmail, params.newPassword);
    } catch (clientAuthErr: any) {
      console.warn(
        '[authClientService] Resincronización Firebase Auth cliente tras cambio de contraseña diferida:',
        clientAuthErr?.message || clientAuthErr
      );
    }
  }
  return {
    success: true,
    message: data.message,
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
        error: data?.error || 'No se pudo cargar el directorio operativo.',
      };
    }
    return {
      success: true,
      proyeccionMinima: Boolean(data.proyeccionMinima),
      personas: data.personas,
    };
  } catch {
    return {
      success: false,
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
 * ADMIN Zero-IAM: sincroniza las proyecciones operativas mínimas desde los datos maestros.
 */
export async function sincronizarIndicesZeroIamAdmin(): Promise<{
  success: boolean;
  directorioCount?: number;
  matriculasCount?: number;
  ausenciasCuposCount?: number;
  error?: string;
}> {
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
      return { success: false, error: data?.error || 'No se pudieron sincronizar los índices.' };
    }
    return {
      success: true,
      directorioCount: data.directorioCount,
      matriculasCount: data.matriculasCount,
      ausenciasCuposCount: data.ausenciasCuposCount,
    };
  } catch {
    return { success: false, error: 'Error de conexión al sincronizar índices.' };
  }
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
      return { success: false, error: data?.error || 'No se pudo vincular la cuenta heredada.' };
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

