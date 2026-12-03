/**
 * Lectura puntual de identidades REALES de Firebase Authentication.
 *
 * La API key web permite `accounts:createAuthUri` (métodos de acceso de un
 * correo) sin credenciales privilegiadas; `accounts:lookup` por UID/correo
 * exige credencial OAuth/Admin SDK. La resolución de acceso usa la mejor fuente
 * disponible y declara si el resultado es VERIFIED o UNVERIFIED.
 *
 * Ninguna función escribe ni devuelve secretos. Los errores de red/permiso no se
 * convierten en «no existe»: se devuelve `ok:false` fail-closed.
 */

import {
  identityHasPasswordCapability,
  normalizeAuthIdentityFromProviderData,
  type AuthIdentityForLoginResolution,
} from './authIdentityResolution.js';

export type AuthIdentityLookupSource =
  | 'admin-sdk'
  | 'owner-oauth'
  | 'web-api-key'
  | 'none';

export interface AuthIdentityLookupResult {
  ok: boolean;
  verified: boolean;
  source: AuthIdentityLookupSource;
  identities: AuthIdentityForLoginResolution[];
  /** true si la fuente permite consultar proveedores por UID y no sólo métodos por email. */
  hasProviderData: boolean;
  error?: string;
}

export interface AuthIdentityLookupRequest {
  emails?: Array<string | null | undefined>;
  uids?: Array<string | null | undefined>;
}

function dedupe(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const v = String(raw || '').trim().toLowerCase();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function dedupeUids(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const v = String(raw || '').trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export interface AuthIdentityLookup {
  readonly source: AuthIdentityLookupSource;
  readonly hasProviderData: boolean;
  lookup(request: AuthIdentityLookupRequest): Promise<AuthIdentityLookupResult>;
}

/** Sin fuente: resultado no verificado, nunca afirmativo. */
export const unavailableAuthIdentityLookup: AuthIdentityLookup = {
  source: 'none',
  hasProviderData: false,
  async lookup() {
    return {
      ok: false,
      verified: false,
      source: 'none',
      identities: [],
      hasProviderData: false,
    };
  },
};

interface AdminAuthUserLike {
  uid: string;
  email?: string | null;
  disabled?: boolean;
  providerData?: Array<{ providerId?: string | null }>;
}

interface AdminAuthLike {
  getUsers(
    identifiers: Array<{ uid: string } | { email: string }>
  ): Promise<{ users: AdminAuthUserLike[]; notFound: unknown[] }>;
}

/**
 * Lookup mediante Admin SDK (FIREBASE_SERVICE_ACCOUNT_JSON o ADC).
 * `getUsers` admite hasta 100 identificadores por llamada.
 */
export function createAdminSdkAuthIdentityLookup(params: {
  getAuth: () => Promise<AdminAuthLike | null>;
}): AuthIdentityLookup {
  return {
    source: 'admin-sdk',
    hasProviderData: true,
    async lookup(request) {
      try {
        const auth = await params.getAuth();
        if (!auth) {
          return {
            ok: false,
            verified: false,
            source: 'none',
            identities: [],
            hasProviderData: true,
            error: 'ADMIN_SDK_NOT_CONFIGURED',
          };
        }
        const emails = dedupe(request.emails || []);
        const uids = dedupeUids(request.uids || []);
        const identifiers: Array<{ uid: string } | { email: string }> = [
          ...emails.map((email) => ({ email })),
          ...uids.map((uid) => ({ uid })),
        ];
        if (identifiers.length === 0) {
          return {
            ok: true,
            verified: true,
            source: 'admin-sdk',
            identities: [],
            hasProviderData: true,
          };
        }
        const found = new Map<string, AuthIdentityForLoginResolution>();
        for (let i = 0; i < identifiers.length; i += 100) {
          const chunk = identifiers.slice(i, i + 100);
          const result = await auth.getUsers(chunk);
          for (const user of result.users || []) {
            const normalized = normalizeAuthIdentityFromProviderData({
              uid: user.uid,
              email: user.email,
              disabled: user.disabled === true,
              providerData: user.providerData,
            });
            if (normalized && !found.has(normalized.uid)) {
              found.set(normalized.uid, normalized);
            }
          }
        }
        return {
          ok: true,
          verified: true,
          source: 'admin-sdk',
          identities: Array.from(found.values()),
          hasProviderData: true,
        };
      } catch {
        return {
          ok: false,
          verified: false,
          source: 'admin-sdk',
          identities: [],
          hasProviderData: true,
          error: 'AUTH_LOOKUP_FAILED',
        };
      }
    },
  };
}

/**
 * Lookup con token OAuth2 del propietario (Identity Toolkit `accounts:lookup`).
 * El token se usa en memoria y jamás se registra ni se devuelve.
 */
export function createOwnerOauthAuthIdentityLookup(params: {
  projectId: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): AuthIdentityLookup {
  const accessToken = String(params.accessToken || '').trim();
  const projectId = String(params.projectId || '').trim();
  const fetchImpl = params.fetchImpl || fetch;
  return {
    source: 'owner-oauth',
    hasProviderData: true,
    async lookup(request) {
      if (!accessToken || !projectId) {
        return {
          ok: false,
          verified: false,
          source: 'owner-oauth',
          identities: [],
          hasProviderData: true,
          error: 'OWNER_TOKEN_REQUIRED',
        };
      }
      const emails = dedupe(request.emails || []);
      const uids = dedupeUids(request.uids || []);
      try {
        const byUid = new Map<string, AuthIdentityForLoginResolution>();
        const lookupOne = async (body: Record<string, unknown>) => {
          const url = new URL(
            `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`
          );
          // No se envía `x-goog-user-project`: con tokens de OAuth Playground
          // esa cabecera exige además `serviceusage.services.use` sobre el
          // proyecto y puede convertir una consulta legítima en un 403 aunque
          // el principal sí tenga `firebaseauth.users.get`. La autorización
          // efectiva la sigue decidiendo Google IAM.
          const resp = await fetchImpl(url.toString(), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(params.timeoutMs ?? 30_000),
          });
          const json: any = await resp.json().catch(() => null);
          if (resp.status === 401) {
            throw new Error('OWNER_TOKEN_REJECTED');
          }
          if (resp.status === 403) {
            throw new Error('OWNER_TOKEN_INSUFFICIENT_PERMISSION');
          }
          if (!resp.ok) {
            throw new Error('AUTH_LOOKUP_FAILED');
          }
          return Array.isArray(json?.users) ? json.users : [];
        };

        for (let i = 0; i < emails.length; i += 100) {
          const chunk = emails.slice(i, i + 100);
          const users = await lookupOne({ email: chunk });
          for (const user of users) {
            const normalized = normalizeAuthIdentityFromProviderData({
              uid: user.localId,
              email: user.email,
              disabled: user.disabled === true,
              providerUserInfo: user.providerUserInfo,
              passwordHash: user.passwordHash,
            });
            if (normalized && !byUid.has(normalized.uid)) byUid.set(normalized.uid, normalized);
          }
        }
        for (let i = 0; i < uids.length; i += 100) {
          const chunk = uids.slice(i, i + 100);
          const users = await lookupOne({ localId: chunk });
          for (const user of users) {
            const normalized = normalizeAuthIdentityFromProviderData({
              uid: user.localId,
              email: user.email,
              disabled: user.disabled === true,
              providerUserInfo: user.providerUserInfo,
              passwordHash: user.passwordHash,
            });
            if (normalized && !byUid.has(normalized.uid)) byUid.set(normalized.uid, normalized);
          }
        }
        return {
          ok: true,
          verified: true,
          source: 'owner-oauth',
          identities: Array.from(byUid.values()),
          hasProviderData: true,
        };
      } catch (err: any) {
        // Sólo se propagan códigos controlados. Un fallo de red, timeout o
        // excepción imprevista es un fallo de consulta (AUTH_LOOKUP_FAILED),
        // nunca «no existe» ni un mensaje interno de la librería.
        const raw = String(err?.message || '').trim();
        const controlled =
          raw === 'OWNER_TOKEN_REJECTED' ||
          raw === 'OWNER_TOKEN_INSUFFICIENT_PERMISSION' ||
          raw === 'AUTH_LOOKUP_FAILED'
            ? raw
            : 'AUTH_LOOKUP_FAILED';
        return {
          ok: false,
          verified: false,
          source: 'owner-oauth',
          identities: [],
          hasProviderData: true,
          error: controlled,
        };
      }
    },
  };
}

/**
 * Mejor esfuerzo sin credenciales privilegiadas: `accounts:createAuthUri`.
 *
 * LIMITACIÓN: con «Email Enumeration Protection» puede devolver listas vacías
 * para correos registrados, por lo que un resultado vacío NO acredita ausencia.
 * Sólo se marca VERIFIED para afinar el estado cuando devuelve métodos reales.
 */
export function createWebApiKeyAuthIdentityLookup(params: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  continueUri?: string;
}): AuthIdentityLookup {
  const apiKey = String(params.apiKey || '').trim();
  const fetchImpl = params.fetchImpl || fetch;
  return {
    source: 'web-api-key',
    hasProviderData: false,
    async lookup(request) {
      if (!apiKey) {
        return {
          ok: false,
          verified: false,
          source: 'none',
          identities: [],
          hasProviderData: false,
          error: 'API_KEY_MISSING',
        };
      }
      const emails = dedupe(request.emails || []);
      const uids = dedupeUids(request.uids || []);
      if (uids.length > 0) {
        // createAuthUri no resuelve UIDs: no se puede completar una verificación
        // que exija correspondencia por UID.
        return {
          ok: false,
          verified: false,
          source: 'web-api-key',
          identities: [],
          hasProviderData: false,
          error: 'UID_LOOKUP_UNAVAILABLE',
        };
      }
      try {
        const identities: AuthIdentityForLoginResolution[] = [];
        let anyMethods = false;
        for (const email of emails) {
          const url = `https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=${encodeURIComponent(apiKey)}`;
          const resp = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              identifier: email,
              continueUri: params.continueUri || 'https://localhost/',
            }),
          });
          const json: any = await resp.json().catch(() => null);
          if (!resp.ok) {
            return {
              ok: false,
              verified: false,
              source: 'web-api-key',
              identities: [],
              hasProviderData: false,
              error: 'AUTH_LOOKUP_FAILED',
            };
          }
          const methods = Array.isArray(json?.signinMethods) ? json.signinMethods : [];
          if (methods.length > 0) anyMethods = true;
          if (json?.registered === true || methods.length > 0) {
            identities.push({
              // createAuthUri no expone localId: se usa el email como marcador.
              uid: '',
              email,
              providerIds: methods.map((m: unknown) => String(m || '').trim().toLowerCase()),
              hasPassword: methods.some((m: unknown) => String(m).toLowerCase() === 'password'),
            });
          }
        }
        // Sólo es evidencia VERIFICADA si se observó al menos un método. Un
        // conjunto vacío es compatible con protección contra enumeración.
        const verified = anyMethods;
        return {
          ok: true,
          verified,
          source: 'web-api-key',
          identities: verified ? identities : [],
          hasProviderData: false,
        };
      } catch {
        return {
          ok: false,
          verified: false,
          source: 'web-api-key',
          identities: [],
          hasProviderData: false,
          error: 'AUTH_LOOKUP_FAILED',
        };
      }
    },
  };
}

/** Selecciona la mejor fuente disponible. */
export function resolveAuthIdentityLookup(params: {
  adminSdk?: AuthIdentityLookup | null;
  ownerToken?: string | null;
  projectId?: string;
  fetchImpl?: typeof fetch;
  webApiKey?: string | null;
}): AuthIdentityLookup {
  if (params.adminSdk) return params.adminSdk;
  const token = String(params.ownerToken || '').trim();
  if (token && params.projectId) {
    return createOwnerOauthAuthIdentityLookup({
      projectId: params.projectId,
      accessToken: token,
      fetchImpl: params.fetchImpl,
    });
  }
  const apiKey = String(params.webApiKey || '').trim();
  if (apiKey) {
    return createWebApiKeyAuthIdentityLookup({ apiKey, fetchImpl: params.fetchImpl });
  }
  return unavailableAuthIdentityLookup;
}

/** Extrae la identidad de una sesión de login ya verificada por el servidor. */
export function identityFromVerifiedSession(params: {
  uid: string;
  email?: string | null;
  signInProvider?: string | null;
  disabled?: boolean;
}): AuthIdentityForLoginResolution | null {
  const uid = String(params.uid || '').trim();
  const email = String(params.email || '').trim().toLowerCase();
  if (!uid || !email) return null;
  const provider = String(params.signInProvider || '').trim().toLowerCase();
  const providerIds = provider ? [provider] : [];
  return {
    uid,
    email,
    disabled: params.disabled === true,
    providerIds,
    hasPassword:
      provider === 'password'
        ? true
        : provider
          ? false
          : undefined,
  };
}

export { identityHasPasswordCapability };
