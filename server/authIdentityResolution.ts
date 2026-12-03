/**
 * Resolución DETERMINISTA de la identidad Firebase Auth que debe recibir un
 * restablecimiento administrativo de contraseña.
 *
 * El login del portal prueba los identificadores en un orden exacto:
 *   1) canónico `<usuario>@grupo.local`
 *   2) candidatos técnicos heredados de sólo lectura.
 * La primera identidad EXISTENTE que tenga proveedor `password` es la que
 * puede validar la contraseña. Si se cambia otra, la temporal no sirve.
 *
 * Este módulo reproduce esa semántica y falla cerrado ante:
 *   - identidad deshabilitada en Firebase Auth (login = ACCOUNT_DISABLED),
 *   - identidad de contraseña perteneciente a otra cuenta,
 *   - contradicción entre el UID directo y un vínculo PASSWORD_LOCAL verificado,
 *   - ausencia de identidad con contraseña.
 *
 * No realiza red ni escrituras: es una función pura y auditable.
 */

export interface AuthIdentityForLoginResolution {
  uid: string;
  email: string;
  disabled?: boolean;
  /** IDs de proveedor (`password`, `google.com`, ...). */
  providerIds?: string[];
  /**
   * true si la fuente acredita contraseña (proveedor password o hash exportado).
   * `undefined` = desconocido; se considera potencialmente utilizable para no
   * descartar una identidad real por una proyección incompleta.
   */
  hasPassword?: boolean;
}

export type AuthIdentityResolution =
  | {
      kind: 'SELECTED';
      identity: AuthIdentityForLoginResolution;
      matchedCandidate: string;
      /** Posición 0-based en el orden exacto del login. */
      loginCandidateIndex: number;
      correspondence: 'AUTH_UID_IGUAL_CUENTA_UID' | 'VINCULO_AUTH_LINKS_VERIFICADO';
    }
  | {
      kind: 'AUTH_IDENTITY_NOT_FOUND';
      /** Hubo identidades en los candidatos, pero ninguna con contraseña usable. */
      existingWithoutPassword: AuthIdentityForLoginResolution[];
    }
  | { kind: 'AUTH_IDENTITY_DISABLED'; identity: AuthIdentityForLoginResolution }
  | { kind: 'IDENTITY_ACCOUNT_MISMATCH'; identity: AuthIdentityForLoginResolution }
  | {
      kind: 'IDENTITY_LINK_CONFLICT';
      identity: AuthIdentityForLoginResolution;
      verifiedLinkUid: string;
      accountUid: string;
    };

export function identityHasPasswordCapability(
  identity: Pick<AuthIdentityForLoginResolution, 'providerIds' | 'hasPassword'>
): boolean {
  if (identity.hasPassword === true) return true;
  if (identity.hasPassword === false) return false;
  const providers = (identity.providerIds || []).map((p) => String(p || '').trim().toLowerCase());
  if (providers.length === 0) return true; // desconocido: no descartar
  return providers.includes('password');
}

export function resolveLoginIdentityForPasswordReset(params: {
  /** Orden EXACTO de candidatos que probaría el formulario (canónico + fallbacks). */
  loginCandidateEmails: string[];
  /** Identidades existentes en Auth para esos candidatos (como mucho una por email). */
  existingIdentities: AuthIdentityForLoginResolution[];
  cuentaUid: string;
  /** UID del único vínculo PASSWORD_LOCAL verificado, si existe. */
  verifiedPasswordLinkUid?: string | null;
}): AuthIdentityResolution {
  const seen = new Set<string>();
  const orderedCandidates: string[] = [];
  for (const raw of params.loginCandidateEmails) {
    const email = String(raw || '').trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    orderedCandidates.push(email);
  }

  const byEmail = new Map<string, AuthIdentityForLoginResolution>();
  for (const identity of params.existingIdentities) {
    const email = String(identity.email || '').trim().toLowerCase();
    if (!email || !identity.uid) continue;
    if (!byEmail.has(email)) byEmail.set(email, { ...identity, email });
  }

  const existingWithoutPassword: AuthIdentityForLoginResolution[] = [];
  const verifiedLinkUid =
    typeof params.verifiedPasswordLinkUid === 'string' && params.verifiedPasswordLinkUid.trim()
      ? params.verifiedPasswordLinkUid.trim()
      : null;

  for (let index = 0; index < orderedCandidates.length; index += 1) {
    const candidate = orderedCandidates[index];
    const identity = byEmail.get(candidate);
    if (!identity) continue;

    if (identity.disabled === true) {
      return { kind: 'AUTH_IDENTITY_DISABLED', identity };
    }
    if (!identityHasPasswordCapability(identity)) {
      existingWithoutPassword.push(identity);
      continue;
    }

    const ownUid = identity.uid === params.cuentaUid;
    const linkedUid = Boolean(verifiedLinkUid && identity.uid === verifiedLinkUid);

    // El UID directo de la cuenta es la correspondencia más fuerte: aunque
    // exista un vínculo antiguo hacia otra identidad, NO se toca ese vínculo
    // y la contraseña se aplica a la identidad canónica propietaria.
    if (ownUid) {
      return {
        kind: 'SELECTED',
        identity,
        matchedCandidate: candidate,
        loginCandidateIndex: index,
        correspondence: 'AUTH_UID_IGUAL_CUENTA_UID',
      };
    }
    if (linkedUid) {
      return {
        kind: 'SELECTED',
        identity,
        matchedCandidate: candidate,
        loginCandidateIndex: index,
        correspondence: 'VINCULO_AUTH_LINKS_VERIFICADO',
      };
    }
    if (verifiedLinkUid) {
      return {
        kind: 'IDENTITY_LINK_CONFLICT',
        identity,
        verifiedLinkUid,
        accountUid: params.cuentaUid,
      };
    }
    return { kind: 'IDENTITY_ACCOUNT_MISMATCH', identity };
  }

  return { kind: 'AUTH_IDENTITY_NOT_FOUND', existingWithoutPassword };
}

export function normalizeAuthIdentityFromProviderData(raw: {
  uid?: string | null;
  email?: string | null;
  disabled?: boolean;
  providerData?: Array<{ providerId?: string | null }> | null;
  providerUserInfo?: Array<{ providerId?: string | null }> | null;
  passwordHash?: string | null;
}): AuthIdentityForLoginResolution | null {
  const uid = String(raw.uid || '').trim();
  const email = String(raw.email || '').trim().toLowerCase();
  if (!uid || !email) return null;
  const providerSource = Array.isArray(raw.providerData)
    ? raw.providerData
    : Array.isArray(raw.providerUserInfo)
      ? raw.providerUserInfo
      : null;
  const providerIds = providerSource
    ? providerSource.map((p) => String(p?.providerId || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const hasPassword = providerIds.includes('password')
    ? true
    : providerIds.length > 0
      ? false
      : typeof raw.passwordHash === 'string' && raw.passwordHash.length > 0
        ? true
        : undefined;
  return {
    uid,
    email,
    disabled: raw.disabled === true,
    providerIds,
    hasPassword,
  };
}
