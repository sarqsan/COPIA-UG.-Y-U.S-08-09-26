import { getConfiguredFirebaseWebApiKey } from './firebaseIdTokenVerifier.js';

/**
 * Cliente REST para Firebase Auth Identity Toolkit (coste 0 € en Starter Tier, Zero-IAM).
 *
 * - NO requiere cuenta de servicio ni permisos IAM.
 * - Utiliza exclusivamente la Web API Key pública del proyecto Firebase.
 * - Permite:
 *   1. `signInWithEmailPasswordRest`: autenticar contra Firebase Auth nativo y obtener ID Token RS256 real.
 *   2. `signUpWithEmailPasswordRest`: registrar un usuario en Firebase Auth (solo desde rutas ADMIN).
 *   3. `updatePasswordWithIdTokenRest`: cambiar la contraseña de un usuario autenticado con su propio ID Token.
 *   4. `refreshFirebaseIdTokenRest`: renovar un Firebase ID Token expirado usando refreshToken nativo.
 */

const IDENTITY_TOOLKIT_BASE = 'https://identitytoolkit.googleapis.com/v1';
const SECURE_TOKEN_BASE = 'https://securetoken.googleapis.com/v1';

export class FirebaseAuthRestError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, httpStatus: number, message: string) {
    super(message);
    this.name = 'FirebaseAuthRestError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface FirebaseAuthSignInResult {
  idToken: string;
  refreshToken: string;
  localId: string;
  email: string;
  expiresIn: number;
}

function getApiKeyOrThrow(overrideKey?: string): string {
  const key = (overrideKey || getConfiguredFirebaseWebApiKey()).trim();
  if (!key) {
    throw new FirebaseAuthRestError(
      'API_KEY_MISSING',
      503,
      'Falta la clave pública Web de Firebase Auth (firebase-applet-config.json / FIREBASE_WEB_API_KEY).'
    );
  }
  return key;
}

function mapIdentityToolkitError(rawCode: string, fallbackStatus: number): FirebaseAuthRestError {
  const normalized = String(rawCode || 'AUTH_ERROR').split(':')[0].trim().toUpperCase();
  switch (normalized) {
    case 'EMAIL_NOT_FOUND':
    case 'INVALID_PASSWORD':
    case 'INVALID_LOGIN_CREDENTIALS':
      return new FirebaseAuthRestError(normalized, 401, 'Usuario o contraseña incorrectos.');
    case 'USER_DISABLED':
      return new FirebaseAuthRestError(
        normalized,
        403,
        'Tu cuenta se encuentra desactivada. Contacta con los administradores.'
      );
    case 'TOO_MANY_ATTEMPTS_TRY_LATER':
      return new FirebaseAuthRestError(
        normalized,
        429,
        'Demasiados intentos fallidos. Espera unos minutos antes de reintentar.'
      );
    case 'EMAIL_EXISTS':
      return new FirebaseAuthRestError(
        normalized,
        409,
        'Ya existe una cuenta de autenticación registrada con ese correo electrónico.'
      );
    case 'WEAK_PASSWORD':
      return new FirebaseAuthRestError(
        normalized,
        400,
        'La contraseña no cumple los requisitos mínimos de complejidad.'
      );
    case 'INVALID_ID_TOKEN':
    case 'TOKEN_EXPIRED':
    case 'CREDENTIAL_TOO_OLD_LOGIN_AGAIN':
      return new FirebaseAuthRestError(
        normalized,
        401,
        'Sesión expirada o credencial demasiado antigua. Vuelve a iniciar sesión.'
      );
    default:
      return new FirebaseAuthRestError(
        normalized,
        fallbackStatus >= 400 ? fallbackStatus : 400,
        'No se pudo completar la operación con Firebase Auth.'
      );
  }
}

export async function signInWithEmailPasswordRest(
  email: string,
  password: string,
  options?: { apiKey?: string; fetchImpl?: typeof fetch }
): Promise<FirebaseAuthSignInResult> {
  const apiKey = getApiKeyOrThrow(options?.apiKey);
  const fetchImpl = options?.fetchImpl || fetch;

  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_BASE}/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.trim(),
        password,
        returnSecureToken: true,
      }),
    }
  );

  const json: any = await resp.json().catch(() => null);
  if (!resp.ok || !json?.idToken) {
    throw mapIdentityToolkitError(json?.error?.message || 'INVALID_LOGIN_CREDENTIALS', resp.status);
  }

  return {
    idToken: String(json.idToken),
    refreshToken: String(json.refreshToken || ''),
    localId: String(json.localId),
    email: String(json.email || email),
    expiresIn: Number(json.expiresIn || 3600),
  };
}

export async function signUpWithEmailPasswordRest(
  email: string,
  password: string,
  options?: { apiKey?: string; fetchImpl?: typeof fetch }
): Promise<FirebaseAuthSignInResult> {
  const apiKey = getApiKeyOrThrow(options?.apiKey);
  const fetchImpl = options?.fetchImpl || fetch;

  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_BASE}/accounts:signUp?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.trim(),
        password,
        returnSecureToken: true,
      }),
    }
  );

  const json: any = await resp.json().catch(() => null);
  if (!resp.ok || !json?.localId) {
    throw mapIdentityToolkitError(json?.error?.message || 'SIGNUP_FAILED', resp.status);
  }

  return {
    idToken: String(json.idToken || ''),
    refreshToken: String(json.refreshToken || ''),
    localId: String(json.localId),
    email: String(json.email || email),
    expiresIn: Number(json.expiresIn || 3600),
  };
}

export async function updatePasswordWithIdTokenRest(
  idToken: string,
  newPassword: string,
  options?: { apiKey?: string; fetchImpl?: typeof fetch }
): Promise<{ idToken: string; refreshToken: string; localId: string }> {
  const apiKey = getApiKeyOrThrow(options?.apiKey);
  const fetchImpl = options?.fetchImpl || fetch;

  const resp = await fetchImpl(
    `${IDENTITY_TOOLKIT_BASE}/accounts:update?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken: idToken.trim(),
        password: newPassword,
        returnSecureToken: true,
      }),
    }
  );

  const json: any = await resp.json().catch(() => null);
  if (!resp.ok || !json?.idToken) {
    throw mapIdentityToolkitError(json?.error?.message || 'UPDATE_PASSWORD_FAILED', resp.status);
  }

  return {
    idToken: String(json.idToken),
    refreshToken: String(json.refreshToken || ''),
    localId: String(json.localId || ''),
  };
}

export async function refreshFirebaseIdTokenRest(
  refreshToken: string,
  options?: { apiKey?: string; fetchImpl?: typeof fetch }
): Promise<{ idToken: string; refreshToken: string; userId: string; expiresIn: number }> {
  const apiKey = getApiKeyOrThrow(options?.apiKey);
  const fetchImpl = options?.fetchImpl || fetch;

  const resp = await fetchImpl(
    `${SECURE_TOKEN_BASE}/token?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken.trim(),
      }).toString(),
    }
  );

  const json: any = await resp.json().catch(() => null);
  if (!resp.ok || !json?.id_token) {
    throw mapIdentityToolkitError(json?.error?.message || 'TOKEN_EXPIRED', resp.status);
  }

  return {
    idToken: String(json.id_token),
    refreshToken: String(json.refresh_token || refreshToken),
    userId: String(json.user_id || ''),
    expiresIn: Number(json.expires_in || 3600),
  };
}
