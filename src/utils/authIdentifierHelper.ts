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
export const LEGACY_TECHNICAL_AUTH_DOMAINS = ['portal.local', 'portal.es'] as const;

export interface AccountIdentifierFields {
  uid?: string | null;
  username?: string | null;
  email?: string | null;
}

/**
 * Normaliza un nombre de usuario conservando sus caracteres históricos
 * (elimina tildes/diacríticos NFD, mayúsculas y espacios internos, sin eliminar
 * sufijos `rol1`/`rol2` ni renombrar identificadores).
 */
export function normalizeAccountUsername(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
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
 * Genera los identificadores técnicos heredados de solo lectura que pudo usar
 * una cuenta antes de la unificación canónica en `@grupo.local`
 * (dominios técnicos internos históricos y variante con punto `<apellido>.<rol>`).
 * Nunca se usan para crear nuevas cuentas; únicamente para compatibilidad de acceso
 * con identidades existentes en Firebase Authentication.
 */
export function buildLegacyTechnicalEmailCandidates(
  usernameOrRaw: string | null | undefined
): string[] {
  const clean = normalizeAccountUsername(usernameOrRaw);
  if (!clean) return [];
  const localPart = clean.includes('@') ? clean.split('@')[0] : clean;
  if (!localPart || !/^[a-z0-9._-]+$/.test(localPart)) return [];

  const canonical = `${localPart}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`;
  const candidates: string[] = [];
  const pushUnique = (email: string) => {
    if (email && email !== canonical && !candidates.includes(email)) {
      candidates.push(email);
    }
  };

  for (const domain of LEGACY_TECHNICAL_AUTH_DOMAINS) {
    pushUnique(`${localPart}@${domain}`);
  }

  // Variante histórica de 6c17fe0 / seedService: `<apellido>.<rol1|rol2>@grupo.local` / `@portal.es` / `@portal.local`
  const rolMatch = localPart.match(/^([a-z0-9_-]+?)(rol1|rol2)$/);
  if (rolMatch && rolMatch[1] && !rolMatch[1].endsWith('.')) {
    const dottedLocal = `${rolMatch[1]}.${rolMatch[2]}`;
    pushUnique(`${dottedLocal}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`);
    for (const domain of LEGACY_TECHNICAL_AUTH_DOMAINS) {
      pushUnique(`${dottedLocal}@${domain}`);
    }
  }

  // Variante inversa: si el identificador tiene punto (`garcia.rol1`), ofrecer también sin punto (`garciarol1`)
  const dottedRolMatch = localPart.match(/^([a-z0-9_-]+)\.(rol1|rol2)$/);
  if (dottedRolMatch && dottedRolMatch[1]) {
    const compactLocal = `${dottedRolMatch[1]}${dottedRolMatch[2]}`;
    pushUnique(`${compactLocal}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`);
    for (const domain of LEGACY_TECHNICAL_AUTH_DOMAINS) {
      pushUnique(`${compactLocal}@${domain}`);
    }
  }

  return candidates;
}

/**
 * Normaliza lo que teclea el usuario en el formulario de inicio de sesión y construye
 * el identificador canónico primario (`@grupo.local`) más los candidatos heredados de
 * solo lectura para compatibilidad con cuentas históricas ya existentes en Firebase Auth.
 */
export function buildLoginTechnicalIdentifierCandidates(rawIdentifier: string): {
  valid: boolean;
  rawInput: string;
  normalizedUsername: string;
  primaryTechnicalId: string;
  fallbackTechnicalIds: string[];
  usedInternalDomain: boolean;
} {
  const rawInput = String(rawIdentifier || '').trim();
  if (!rawInput) {
    return {
      valid: false,
      rawInput: '',
      normalizedUsername: '',
      primaryTechnicalId: '',
      fallbackTechnicalIds: [],
      usedInternalDomain: false,
    };
  }

  if (rawInput.includes('@')) {
    const parts = rawInput.split('@');
    if (parts.length !== 2) {
      return {
        valid: false,
        rawInput,
        normalizedUsername: '',
        primaryTechnicalId: '',
        fallbackTechnicalIds: [],
        usedInternalDomain: false,
      };
    }
    const domainPart = parts[1].trim().toLowerCase();
    const isInternalDomain =
      domainPart === CANONICAL_TECHNICAL_AUTH_DOMAIN ||
      (LEGACY_TECHNICAL_AUTH_DOMAINS as readonly string[]).includes(domainPart);
    const localPart = isInternalDomain
      ? normalizeAccountUsername(parts[0])
      : parts[0].trim().toLowerCase();
    const fullEmail = `${localPart}@${domainPart}`;
    const validInternal = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fullEmail);

    // Si el usuario introdujo explícitamente un dominio técnico interno (p. ej. `@portal.es` o `@portal.local`),
    // ofrecer respaldo de solo lectura hacia el dominio canónico `@grupo.local` y variantes internas equivalentes.
    const fallbackForInternalEmail: string[] = [];
    if (validInternal && isInternalDomain) {
      const canonicalCandidate = `${localPart}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`;
      const pushFallback = (email: string) => {
        if (email && email !== fullEmail && !fallbackForInternalEmail.includes(email)) {
          fallbackForInternalEmail.push(email);
        }
      };
      pushFallback(canonicalCandidate);
      for (const candidate of buildLegacyTechnicalEmailCandidates(localPart)) {
        pushFallback(candidate);
      }
    }

    return {
      valid: validInternal,
      rawInput,
      normalizedUsername: validInternal ? localPart : '',
      primaryTechnicalId: validInternal ? fullEmail : '',
      fallbackTechnicalIds: fallbackForInternalEmail,
      usedInternalDomain: validInternal && domainPart === CANONICAL_TECHNICAL_AUTH_DOMAIN,
    };
  }

  const normalizedUsername = normalizeAccountUsername(rawInput);
  const validUsername = /^[a-z0-9._-]+$/.test(normalizedUsername);
  if (!validUsername) {
    return {
      valid: false,
      rawInput,
      normalizedUsername: '',
      primaryTechnicalId: '',
      fallbackTechnicalIds: [],
      usedInternalDomain: false,
    };
  }

  return {
    valid: true,
    rawInput,
    normalizedUsername,
    primaryTechnicalId: `${normalizedUsername}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`,
    fallbackTechnicalIds: buildLegacyTechnicalEmailCandidates(normalizedUsername),
    usedInternalDomain: true,
  };
}

/**
 * Normaliza lo que teclea el usuario en el formulario de inicio de sesión:
 * - Si escribe un nombre de usuario ordinario (`Admin1`, `Admin 1`, `GarcíaRol1`, `ruizrol2`)
 *   -> `<username_normalizado>@grupo.local`.
 * - Si escribe explícitamente una dirección con `@` -> se normaliza a minúsculas.
 */
export function resolveLoginTechnicalIdentifier(rawIdentifier: string): {
  rawInput: string;
  normalizedInput: string;
  technicalId: string;
  usedInternalDomain: boolean;
} {
  const resolved = buildLoginTechnicalIdentifierCandidates(rawIdentifier);
  if (!resolved.valid) {
    const rawInput = String(rawIdentifier || '').trim();
    const fallbackNorm = normalizeAccountUsername(rawInput);
    return {
      rawInput,
      normalizedInput: fallbackNorm,
      technicalId: fallbackNorm ? `${fallbackNorm}@${CANONICAL_TECHNICAL_AUTH_DOMAIN}` : '',
      usedInternalDomain: Boolean(fallbackNorm && !rawInput.includes('@')),
    };
  }
  return {
    rawInput: resolved.rawInput,
    normalizedInput: resolved.rawInput.includes('@')
      ? resolved.primaryTechnicalId
      : resolved.normalizedUsername,
    technicalId: resolved.primaryTechnicalId,
    usedInternalDomain: resolved.usedInternalDomain,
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
 * Comprueba si el email de Firebase Auth corresponde a una identidad técnica interna
 * distinta de la canónica EXACTA pero igualmente ligada a ESTA cuenta (solo lectura /
 * compatibilidad histórica y de seed): formatos heredados `portal.local`/`portal.es`
 * y variante dotted del dominio canónico (`<apellido>.<rolN>@grupo.local`, formato del
 * semillero histórico). Siempre ligada a la propia cuenta: coincidencia por candidatos
 * derivados de su username histórico o con el email técnico histórico almacenado
 * (comparación exacta). Nunca reconoce correos ajenos/externos.
 */
export function isLegacyInternalTechnicalEmailForAccount(
  firebaseEmail: string | null | undefined,
  account: AccountIdentifierFields
): boolean {
  const cleanEmail = normalizeAccountUsername(firebaseEmail);
  if (!cleanEmail || !cleanEmail.includes('@')) return false;
  const domain = cleanEmail.split('@')[1] || '';
  if (!(INTERNAL_TECHNICAL_AUTH_DOMAINS as readonly string[]).includes(domain)) {
    return false;
  }
  const username = resolveHistoricalAccountUsername(account);
  const candidates = buildLegacyTechnicalEmailCandidates(username);
  if (candidates.includes(cleanEmail)) {
    return true;
  }
  const storedEmail = normalizeAccountUsername(account.email);
  return Boolean(storedEmail && storedEmail === cleanEmail);
}

/**
 * Comprueba si el email de Firebase Auth corresponde a una identidad técnica interna
 * de contraseña de la propia cuenta (canónica `@grupo.local` o dominio interno heredado).
 */
export function isInternalTechnicalEmailForAccount(
  firebaseEmail: string | null | undefined,
  account: AccountIdentifierFields
): boolean {
  return (
    isCanonicalTechnicalEmailForAccount(firebaseEmail, account) ||
    isLegacyInternalTechnicalEmailForAccount(firebaseEmail, account)
  );
}

/**
 * Determina si una sesión de Firebase Auth corresponde a un proveedor externo (p. ej. Google)
 * o a un correo no técnico distinto de las identidades internas de la cuenta.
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

  const isCanonicalDomain = email.endsWith(`@${CANONICAL_TECHNICAL_AUTH_DOMAIN}`);
  const isLegacyInternalDomain = LEGACY_TECHNICAL_AUTH_DOMAINS.some((d) =>
    email.endsWith(`@${d}`)
  );

  if (params.account) {
    // La clasificación de la identidad no depende de providerData ni de inferencias por
    // dominio. Google efectivo ya se rechazó arriba; si la identidad técnica coincide con
    // esta cuenta se considera interna, y el llamador exige por separado sign_in_provider=password
    // antes de permitir cualquier actualización.
    return !isInternalTechnicalEmailForAccount(email, params.account);
  }

  if (isCanonicalDomain) {
    return false;
  }
  if (provider === 'password' && isLegacyInternalDomain) {
    return false;
  }
  return true;
}

/**
 * Detecta si una cuenta histórica tenía un formato de correo técnico antiguo o desalineado
 * (`@portal.local`, `@portal.es`, formato con punto como `garcia.rol1@portal.local` o sin sufijo `rol1`/`rol2`).
 */
export function hasLegacyTechnicalEmailFormat(account: AccountIdentifierFields): boolean {
  const currentEmail = normalizeAccountUsername(account.email);
  const canonical = buildCanonicalTechnicalEmailForAccount(account);
  if (!canonical) return false;
  if (!currentEmail) return true;
  return currentEmail !== canonical;
}

/**
 * Dominios técnicos internos aceptados en toda la aplicación para identidades de acceso
 * por usuario y contraseña: canónico (`@grupo.local`) + heredados de solo lectura
 * (`@portal.local`, `@portal.es`). No omitir ninguno: una identidad interna heredada NO es
 * una sesión de recuperación externa solo por su dominio.
 */
export const INTERNAL_TECHNICAL_AUTH_DOMAINS: readonly string[] = [
  CANONICAL_TECHNICAL_AUTH_DOMAIN,
  ...LEGACY_TECHNICAL_AUTH_DOMAINS,
];

/**
 * true si el correo de Firebase Auth pertenece a un dominio técnico interno
 * (`@grupo.local` o heredados). Es SOLO una comprobación de dominio de solo lectura;
 * la titularidad real de la sesión frente a la cuenta la demuestra
 * `isExternalOrGoogleAuthSession` (y, en último término, el `sign_in_provider` del
 * ID Token verificado por el servidor).
 */
export function isInternalTechnicalAuthEmail(email: string | null | undefined): boolean {
  const clean = normalizeAccountUsername(email);
  if (!clean || !clean.includes('@')) return false;
  const domain = clean.split('@')[1] || '';
  return (INTERNAL_TECHNICAL_AUTH_DOMAINS as readonly string[]).includes(domain);
}

/**
 * Resuelve de forma única y conservadora si la sesión pendiente corresponde a una
 * recuperación externa (Google):
 * - Si el servidor ya demostró el proveedor de la sesión (ID Token RS256 verificado),
 *   su veredicto (`serverIsGoogleRecoverySession`) MANDA — nunca se contradice con una
 *   suposición local del navegador.
 * - El respaldo del contexto (consciente de dominios internos heredados) solo se aplica
 *   cuando el servidor no ha aportado el dato.
 * - Ante ausencia total de datos se asume NO externa (fail-open solo para la PRESENTACIÓN
 *   del formulario; la escritura final sigue vetada por `isExternalOrGoogleAuthSession`
 *   en cliente y servidor antes de cualquier updatePassword).
 */
export function resolvePendingActivationIsGoogleRecovery(params: {
  serverIsGoogleRecoverySession?: boolean | null;
  fallbackIsGoogleRecoverySession?: boolean | null;
}): boolean {
  if (typeof params.serverIsGoogleRecoverySession === 'boolean') {
    return params.serverIsGoogleRecoverySession;
  }
  return Boolean(params.fallbackIsGoogleRecoverySession);
}
