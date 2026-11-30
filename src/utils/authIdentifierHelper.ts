/**
 * Unificación única y canónica de identificadores técnicos de autenticación (Zero-IAM).
 *
 * Criterio único en toda la aplicación (cliente + servidor):
 *   `<username_normalizado>@grupo.local`
 *
 * - El usuario final SIEMPRE escribe únicamente su nombre de usuario histórico
 *   (ej. `Admin1`, `Admin2`, `garciarol1`, `ruizrol2`) y su contraseña.
 * - Nunca necesita recordar ni escribir direcciones de correo ni dominios técnicos.
 * - Jamás modifica silenciosamente nombres de usuario históricos.
 */

export const CANONICAL_TECHNICAL_AUTH_DOMAIN = 'grupo.local' as const;
export const LEGACY_TECHNICAL_AUTH_DOMAINS = ['portal.local'] as const;

export interface AccountIdentifierFields {
  uid?: string | null;
  username?: string | null;
  email?: string | null;
}

/**
 * Normaliza un nombre de usuario conservando sus caracteres históricos
 * (sin eliminar sufijos `rol1`/`rol2` ni renombrar identificadores).
 */
export function normalizeAccountUsername(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

/**
 * Obtiene el nombre de usuario histórico de una cuenta sin alterarlo.
 * Solo recurre al email/uid si la cuenta heredada careciera por completo de `username`.
 */
export function resolveHistoricalAccountUsername(account: AccountIdentifierFields): string {
  const fromUsername = normalizeAccountUsername(account.username);
  if (fromUsername) {
    return fromUsername.includes('@') ? fromUsername.split('@')[0] : fromUsername;
  }
  const fromEmail = normalizeAccountUsername(account.email);
  if (fromEmail) {
    return fromEmail.includes('@') ? fromEmail.split('@')[0] : fromEmail;
  }
  return normalizeAccountUsername(account.uid);
}

/**
 * Construye el identificador técnico canónico para Firebase Authentication:
 *   `<username_normalizado>@grupo.local`
 */
export function buildCanonicalTechnicalEmail(usernameOrRaw: string | null | undefined): string {
  const clean = normalizeAccountUsername(usernameOrRaw);
  if (!clean) return '';
  const localPart = clean.includes('@') ? clean.split('@')[0] : clean;
  if (!localPart) return '';
  return `${localPart}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`;
}

/**
 * Construye el identificador técnico canónico para una cuenta histórica de Firestore.
 */
export function buildCanonicalTechnicalEmailForAccount(account: AccountIdentifierFields): string {
  const username = resolveHistoricalAccountUsername(account);
  return buildCanonicalTechnicalEmail(username);
}

/**
 * Normaliza lo que teclea el usuario en el formulario de inicio de sesión:
 * - Si escribe un nombre de usuario ordinario (`Admin1`, `garciarol1`, `ruizrol2`)
 *   -> `<username_normalizado>@grupo.local`.
 * - Si escribe explícitamente una dirección con `@` -> se normaliza a minúsculas.
 */
export function resolveLoginTechnicalIdentifier(rawIdentifier: string): {
  rawInput: string;
  normalizedInput: string;
  technicalId: string;
  usedInternalDomain: boolean;
} {
  const rawInput = String(rawIdentifier || '').trim();
  const normalizedInput = rawInput.toLowerCase();
  if (!normalizedInput) {
    return {
      rawInput,
      normalizedInput: '',
      technicalId: '',
      usedInternalDomain: false,
    };
  }
  if (normalizedInput.includes('@')) {
    return {
      rawInput,
      normalizedInput,
      technicalId: normalizedInput,
      usedInternalDomain: normalizedInput.endsWith(`@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`),
    };
  }
  const cleanLocal = normalizedInput.replace(/\s+/g, '');
  return {
    rawInput,
    normalizedInput: cleanLocal,
    technicalId: `${cleanLocal}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`,
    usedInternalDomain: true,
  };
}

/**
 * Comprueba si el email de Firebase Auth coincide exactamente con la identidad técnica
 * canónica `<username_normalizado>@grupo.local` de la cuenta.
 */
export function isCanonicalTechnicalEmailForAccount(
  firebaseEmail: string | null | undefined,
  account: AccountIdentifierFields
): boolean {
  const cleanEmail = normalizeAccountUsername(firebaseEmail);
  const expected = buildCanonicalTechnicalEmailForAccount(account);
  if (!cleanEmail || !expected) return false;
  return cleanEmail === expected;
}

/**
 * Determina si una sesión de Firebase Auth corresponde a un proveedor externo (p. ej. Google)
 * o a un correo no canónico distinto de `<username>@grupo.local`.
 */
export function isExternalOrGoogleAuthSession(params: {
  firebaseEmail?: string | null;
  signInProvider?: string | null;
  account?: AccountIdentifierFields | null;
}): boolean {
  const provider = String(params.signInProvider || '').trim().toLowerCase();
  if (provider === 'google.com') {
    return true;
  }
  const email = normalizeAccountUsername(params.firebaseEmail);
  if (!email) {
    return false;
  }
  if (!email.endsWith(`@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`)) {
    return true;
  }
  if (params.account) {
    const expected = buildCanonicalTechnicalEmailForAccount(params.account);
    if (expected && email !== expected) {
      return true;
    }
  }
  return false;
}

/**
 * Detecta si una cuenta histórica tenía un formato de correo técnico antiguo o desalineado
 * (`@portal.local`, formato con punto como `garcia.rol1@portal.local` o sin sufijo `rol1`/`rol2`).
 */
export function hasLegacyTechnicalEmailFormat(account: AccountIdentifierFields): boolean {
  const currentEmail = normalizeAccountUsername(account.email);
  const canonical = buildCanonicalTechnicalEmailForAccount(account);
  if (!canonical) return false;
  if (!currentEmail) return true;
  return currentEmail !== canonical;
}
