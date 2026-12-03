/**
 * SERVICIO PRIVILEGIADO DE RESTABLECIMIENTO ADMINISTRATIVO DE CONTRASEÑAS
 * ==========================================================================
 *
 * Capacidad que la arquitectura Zero-IAM NO puede ofrecer por sí sola
 * (el servidor no posee un Admin SDK capaz de tocar identidades ajenas):
 * sobrescribir la contraseña de una identidad Firebase Auth YA existente
 * cuya contraseña olvidó el usuario.
 *
 * Este módulo encapsula DOS rutas, con límites estrictos:
 *
 *   A) ADMIN SDK (`FIREBASE_SERVICE_ACCOUNT_JSON` o `GOOGLE_APPLICATION_CREDENTIALS`)
 *      - Verifica que la identidad Auth EXISTE y corresponde a la cuenta histórica
 *        (Auth uid === cuenta.uid, o vínculo verificado en /auth_links) antes de escribir.
 *      - Actualiza ÚNICAMENTE el password de esa identidad existente.
 *      - Nunca crea usuarios, nunca toca /auth_links, roles, unidades ni históricos.
 *      - Coste: 0 € (Admin SDK es gratuito en el plan Spark; a efectos de facturación, módulo estándar).
 *      - Sin credenciales configuradas → error tipificado ADMIN_SDK_NOT_CONFIGURED (fail-closed, 503).
 *
 *   B) Utilidades puras de "credenciales iniciales" (apellido + rol1/rol2)
 *      - Sin credenciales privilegiadas (derivación determinista e histórica).
 *      - Usadas por el flujo de ACTIVACIÓN INICIAL de cuentas aún no activadas.
 *
 * Ninguna función de este módulo registra, loguea ni devuelve la contraseña
 * salvo en el resultado directo de la operación solicitada por el administrador
 * (entrega efímera, igual que el flujo existente de contraseña temporal).
 */

import { normalizeAccountUsername } from '../src/utils/authIdentifierHelper.js';
import {
  normalizeAuthIdentityFromProviderData,
  resolveLoginIdentityForPasswordReset,
  type AuthIdentityForLoginResolution,
} from './authIdentityResolution.js';

export type AdminPasswordResetErrorCode =
  | 'ADMIN_SDK_NOT_CONFIGURED'
  | 'AUTH_IDENTITY_NOT_FOUND'
  | 'AUTH_IDENTITY_DISABLED'
  | 'IDENTITY_ACCOUNT_MISMATCH'
  | 'IDENTITY_LINK_CONFLICT'
  | 'AUTH_OPERATION_FAILED';

export class AdminPasswordResetError extends Error {
  readonly code: AdminPasswordResetErrorCode;
  constructor(code: AdminPasswordResetErrorCode, message: string) {
    super(message);
    this.name = 'AdminPasswordResetError';
    this.code = code;
  }
}

export interface PrivilegedPasswordResetResult {
  /** UID de Firebase Auth de la identidad actualizada (sin cambios). */
  uid: string;
  /** Correo técnico de la identidad encontrada (canónico o heredado). Identificador interno, nunca sensible. */
  email: string;
  /** true si la identidad existía y la correspondencia cuenta↔identidad quedó verificada. */
  preservedCorrespondence: boolean;
}

export interface PrivilegedPasswordResetService {
  readonly mode: 'admin-sdk' | 'unconfigured';
  /**
   * Lectura puntual de identidades reales para estado/activación coherente.
   * Opcional: las implementaciones de prueba antiguas no la declaran.
   */
  lookupAuthIdentities?(request: {
    emails?: string[];
    uids?: string[];
  }): Promise<import('./authIdentityLookup.js').AuthIdentityLookupResult>;
  /**
   * Sobrescribe la contraseña de la PRIMERA identidad EXISTENTE entre `candidateEmails`
   * (canónico primero y luego heredados, en orden de confianza).
   * Verifica la correspondencia con `cuentaUid` (auth uid === cuenta.uid, o
   * vínculo verificado `authLinkFirebaseUid === auth uid`). Fail-closed.
   * NUNCA crea usuarios. Nunca sobrescribe una identidad que corresponda a otra cuenta.
   */
  setPasswordForExistingIdentity(params: {
    cuentaUid: string;
    candidateEmails: string[];
    newPassword: string;
    authLinkFirebaseUid?: string | null;
  }): Promise<PrivilegedPasswordResetResult>;
}

interface FirebaseAdminAuthLike {
  getUserByEmail(email: string): Promise<{
    uid: string;
    email?: string | null;
    disabled?: boolean;
    providerData?: Array<{ providerId?: string | null }>;
  }>;
  getUsers(identifiers: Array<{ uid: string } | { email: string }>): Promise<{
    users: Array<{
      uid: string;
      email?: string | null;
      disabled?: boolean;
      providerData?: Array<{ providerId?: string | null }>;
    }>;
    notFound: unknown[];
  }>;
  updateUser(uid: string, properties: { password?: string }): Promise<{ uid: string }>;
}

async function createAdminSdkAuth(): Promise<FirebaseAdminAuthLike | null> {
  const serviceAccountJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const hasAdc = Boolean((process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());
  if (!serviceAccountJson && !hasAdc) return null;
  try {
    const appMod = await import('firebase-admin/app');
    const authMod = await import('firebase-admin/auth');
    const appName = 'admin-password-reset';
    const existing = appMod.getApps().find((a) => a.name === appName);
    const app =
      existing ||
      (serviceAccountJson
        ? appMod.initializeApp(
            { credential: appMod.cert(JSON.parse(serviceAccountJson)) },
            appName
          )
        : appMod.initializeApp({ credential: appMod.applicationDefault() }, appName));
    return authMod.getAuth(app) as unknown as FirebaseAdminAuthLike;
  } catch (err: any) {
    throw new AdminPasswordResetError(
      'ADMIN_SDK_NOT_CONFIGURED',
      'No se pudo inicializar Firebase Admin SDK: credenciales inválidas o ausentes en el servidor.'
    );
  }
}

/**
 * Servicio real (runtime): Admin SDK si hay credenciales; de lo contrario
 * `unconfigured` (fail-closed: la operación A devuelve 503 con instrucciones,
 * nunca finge éxito ni borra/recrea identidades).
 */
export function createAdminPasswordResetServiceFromEnv(): PrivilegedPasswordResetService {
  let authPromise: Promise<FirebaseAdminAuthLike | null> | null = null;
  const getAuth = () => {
    if (!authPromise) authPromise = createAdminSdkAuth();
    return authPromise;
  };

  return {
    mode: process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
      ? 'admin-sdk'
      : 'unconfigured',

    async lookupAuthIdentities(request) {
      const { createAdminSdkAuthIdentityLookup } = await import('./authIdentityLookup.js');
      const lookup = createAdminSdkAuthIdentityLookup({
        getAuth: async () => (await getAuth()) as any,
      });
      return lookup.lookup(request);
    },

    async setPasswordForExistingIdentity({ cuentaUid, candidateEmails, newPassword, authLinkFirebaseUid }) {
      const auth = await getAuth();
      if (!auth) {
        throw new AdminPasswordResetError(
          'ADMIN_SDK_NOT_CONFIGURED',
          'El restablecimiento administrativo sobre una identidad ya existente requiere credenciales privilegiadas del servidor (FIREBASE_SERVICE_ACCOUNT_JSON o GOOGLE_APPLICATION_CREDENTIALS). No se ha configurado ninguna: el restablecimiento NO se ha aplicado y ningún dato ha sido modificado.'
        );
      }
      const candidates = Array.from(
        new Set(candidateEmails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))
      );

      // Lectura de TODAS las identidades de los candidatos, en el orden exacto
      // que probaría el formulario. No se detiene en la primera existente: debe
      // poder detectar una identidad deshabilitada/ajena y no escribir a ciegas.
      const existingIdentities: AuthIdentityForLoginResolution[] = [];
      for (const email of candidates) {
        try {
          const user = await auth.getUserByEmail(email);
          const normalized = normalizeAuthIdentityFromProviderData({
            uid: user.uid,
            email: user.email || email,
            disabled: user.disabled === true,
            providerData: user.providerData,
          });
          if (normalized) existingIdentities.push(normalized);
        } catch (err: any) {
          const code = String(err?.code || '');
          const message = String(err?.message || '');
          if (code.includes('auth/user-not-found') || /user.?not.?found/i.test(message)) {
            continue; // Candidato inexistente: equivale al fallo de credencial del login.
          }
          throw new AdminPasswordResetError(
            'AUTH_OPERATION_FAILED',
            'No se pudo consultar la identidad en Firebase Authentication.'
          );
        }
      }

      const resolution = resolveLoginIdentityForPasswordReset({
        loginCandidateEmails: candidates,
        existingIdentities,
        cuentaUid,
        verifiedPasswordLinkUid: authLinkFirebaseUid,
      });
      if (resolution.kind === 'AUTH_IDENTITY_NOT_FOUND') {
        throw new AdminPasswordResetError(
          'AUTH_IDENTITY_NOT_FOUND',
          'No existe una identidad con contraseña en Firebase Authentication para este usuario histórico. Utiliza «Activación inicial» para el primer acceso.'
        );
      }
      if (resolution.kind === 'AUTH_IDENTITY_DISABLED') {
        throw new AdminPasswordResetError(
          'AUTH_IDENTITY_DISABLED',
          'La identidad de Firebase Authentication que utilizaría este usuario está deshabilitada. Reactívala conscientemente antes de restablecer la contraseña.'
        );
      }
      if (resolution.kind === 'IDENTITY_ACCOUNT_MISMATCH') {
        throw new AdminPasswordResetError(
          'IDENTITY_ACCOUNT_MISMATCH',
          'La identidad de Firebase Authentication no corresponde a esta cuenta histórica (ni por UID ni por vínculo verificado). Operación detenida sin modificar nada.'
        );
      }
      if (resolution.kind === 'IDENTITY_LINK_CONFLICT') {
        throw new AdminPasswordResetError(
          'IDENTITY_LINK_CONFLICT',
          'La primera identidad con contraseña del usuario no coincide con el vínculo PASSWORD_LOCAL verificado de su cuenta. No se ha modificado ninguna credencial: revisa el vínculo antes de reintentar.'
        );
      }
      try {
        await auth.updateUser(resolution.identity.uid, { password: newPassword });
      } catch {
        throw new AdminPasswordResetError(
          'AUTH_OPERATION_FAILED',
          'Firebase Authentication rechazó el restablecimiento de la contraseña.'
        );
      }
      return {
        uid: resolution.identity.uid,
        email: resolution.matchedCandidate,
        preservedCorrespondence: true,
      };
    },
  };
}

// ============================================================================
// B) CREDENCIALES INICIALES DETERMINISTAS (apellido + rol1/rol2) — funciones puras
// ============================================================================

export interface DerivedInitialCredentials {
  /** Identificador inicial en minúsculas alfanumérico: `<apellido_norm><rolN>`. */
  derivedUsername: string;
  /** Contraseña inicial: la misma combinación (mecanismo histórico de primera activación). */
  derivedPassword: string;
  /** Sufijo aplicado ('rol1' | 'rol2') o null si el empleo no es ROL 1/ROL 2. */
  suffix: 'rol1' | 'rol2' | null;
}

/**
 * Deriva las credenciales iniciales históricas a partir de la persona vinculada.
 * Determinista, sin datos personales más allá del apellido operativo.
 * No aplica política fuerte (mecanismo de primer acceso, cambio obligatorio inmediato),
 * pero exige longitud mínima compatible con Firebase (>= 6).
 */
export function deriveInitialCredentialsFromPersona(persona: {
  nombre?: string | null;
  empleo?: string | null;
}): DerivedInitialCredentials {
  const empleo = String(persona?.empleo || '').trim().toUpperCase();
  const suffix: 'rol1' | 'rol2' | null = empleo.startsWith('ROL 1')
    ? 'rol1'
    : empleo.startsWith('ROL 2')
      ? 'rol2'
      : null;
  // Histórico: SIEMPRE el apellido de la ficha (campo `nombre`), nunca el alias libre.
  let raw = String(persona?.nombre || '').trim();
  if (raw.includes('—')) raw = raw.split('—')[0].trim();
  if (raw.includes(' - ')) raw = raw.split(' - ')[0].trim();
  raw = raw.replace(/^(rol\s*1\s*u\.s\.|rol\s*2\s*u\.s\.|rol\s*1|rol\s*2|r1|r2)\s+/i, '').trim();
  const clean = normalizeAccountUsername(raw);
  const derivedUsername = suffix ? `${clean}${suffix}` : '';
  return {
    derivedUsername,
    derivedPassword: derivedUsername,
    suffix,
  };
}
