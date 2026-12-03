/**
 * Resolución DETERMINISTA de la identidad Firebase Auth que debe recibir un
 * restablecimiento administrativo de contraseña y del estado real de acceso de
 * una cuenta histórica.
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
 *   - ausencia de identidad con contraseña verificada.
 *
 * No realiza red ni escrituras: son funciones puras y auditables.
 */

export interface AuthIdentityForLoginResolution {
  uid: string;
  email: string;
  disabled?: boolean;
  /** IDs de proveedor (`password`, `google.com`, ...). */
  providerIds?: string[];
  /**
   * true si la fuente acredita contraseña (proveedor password o hash exportado).
   * `undefined` = desconocido; NUNCA se afirma que exista contraseña sin verificarla.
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

/**
 * Devuelve true SÓLO cuando la fuente acredita el proveedor `password` (o un
 * hash de contraseña exportado). Una proyección sin datos de proveedor no
 * acredita contraseña: fail-closed para no afirmar un acceso inexistente.
 */
export function identityHasPasswordCapability(
  identity: Pick<AuthIdentityForLoginResolution, 'providerIds' | 'hasPassword'>
): boolean {
  if (identity.hasPassword === true) return true;
  if (identity.hasPassword === false) return false;
  const providers = (identity.providerIds || []).map((p) => String(p || '').trim().toLowerCase());
  if (providers.length === 0) return false;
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

// ===========================================================================
// ESTADO COMPARTIDO DE ACCESO (login / activación / estado visual / reset)
// ===========================================================================

export type AccountAuthAccessState =
  | 'PENDING_ACTIVATION'
  | 'ACTIVATED'
  | 'NOT_FOUND'
  | 'CONFLICT';

export type AccountAuthAccessCode =
  | 'PASSWORD_IDENTITY_VERIFIED'
  | 'NO_PASSWORD_IDENTITY'
  | 'NO_AUTH_IDENTITY'
  | 'AUTH_IDENTITY_DISABLED'
  | 'DUPLICATE_PASSWORD_LINKS'
  | 'STALE_AUTH_LINK'
  | 'IDENTITY_ACCOUNT_MISMATCH'
  | 'UNLINKED_AUTH_IDENTITY'
  | 'IDENTITY_LINK_CONFLICT'
  | 'CANONICAL_EMAIL_OCCUPIED_BY_NON_PASSWORD'
  | 'AUTH_LINK_UNVERIFIED'
  | 'AUTH_IDENTITY_UNVERIFIED';

export interface AuthLinkForAccessResolution {
  firebaseUid: string;
  cuentaUid?: string | null;
  personaId?: string | null;
  authMethod?: string | null;
  technicalEmail?: string | null;
}

export type AuthIdentityVerification = 'VERIFIED' | 'UNVERIFIED';

export interface AccountAuthAccessResolution {
  state: AccountAuthAccessState;
  /** VERIFIED sólo cuando la fuente aportó identidades reales de Auth. */
  verification: AuthIdentityVerification;
  code: AccountAuthAccessCode;
  /** Mensaje único y no contradictorio para administración/UI. */
  message: string;
  /** Identidad que el login usaría para contraseña, si está verificada. */
  passwordIdentity?: AuthIdentityForLoginResolution;
  matchedCandidate?: string;
  loginCandidateIndex?: number;
  correspondence?: 'AUTH_UID_IGUAL_CUENTA_UID' | 'VINCULO_AUTH_LINKS_VERIFICADO';
  /** UIDs de vínculos que se presentan como PASSWORD_LOCAL (no acredita por sí solo). */
  passwordLinkUids: string[];
  /** Identidades Auth localizadas para candidatos y vínculos. */
  identities: AuthIdentityForLoginResolution[];
  /** true sólo si no hay identidad de contraseña utilizable ni conflicto. */
  canActivateInitial: boolean;
  /** true sólo si hay identidad de contraseña verificada y utilizable por login. */
  canResetPassword: boolean;
}

export type AuthLinkClassification =
  | 'PASSWORD_LOCAL'
  | 'GOOGLE_RECOVERY'
  | 'EXTERNAL_EMAIL'
  | 'LEGACY_UNCLASSIFIED';

/**
 * Clasificación de un vínculo por metadatos. IMPORTANTE: `PASSWORD_LOCAL` aquí
 * sólo significa «el vínculo se presenta como contraseña»; NO acredita que
 * Firebase Auth tenga proveedor `password`. La acreditación exige cruzar con la
 * identidad real (ver `resolveAccountAuthAccess`).
 */
export function classifyAuthLinkForAccess(
  link: AuthLinkForAccessResolution,
  canonicalEmail: string
): AuthLinkClassification {
  const method = String(link.authMethod || '').trim().toUpperCase();
  if (method === 'PASSWORD_LOCAL') return 'PASSWORD_LOCAL';
  if (method === 'GOOGLE_RECOVERY') return 'GOOGLE_RECOVERY';
  if (method === 'EXTERNAL_EMAIL') return 'EXTERNAL_EMAIL';

  const linkEmail = String(link.technicalEmail || '').trim().toLowerCase();
  const canonical = String(canonicalEmail || '').trim().toLowerCase();
  if (linkEmail && canonical && linkEmail === canonical) return 'PASSWORD_LOCAL';
  if (linkEmail) {
    const [localPart, domain = ''] = linkEmail.split('@');
    // Los dominios técnicos heredados del portal (portal.local/portal.es) son
    // identificadores internos de contraseña, no recuperaciones Google. Sin
    // authMethod explícito se clasifican por su dominio, no como OAuth externo.
    const isKnownTechnicalDomain =
      domain === 'grupo.local' || domain === 'portal.local' || domain === 'portal.es';
    if (isKnownTechnicalDomain) {
      // Una variante interna desconocida no acredita contraseña sin contrastarla.
      return localPart && canonical && linkEmail === canonical
        ? 'PASSWORD_LOCAL'
        : 'LEGACY_UNCLASSIFIED';
    }
    return 'GOOGLE_RECOVERY';
  }
  return 'LEGACY_UNCLASSIFIED';
}

function dedupeLower(values: Array<string | null | undefined>): string[] {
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

/**
 * Resuelve el estado de acceso de una cuenta a partir de:
 *   - candidatos de login (canónico + heredados, en orden),
 *   - identidades Auth REALES localizadas (por email y por UID),
 *   - vínculos `/auth_links` (que por sí solos no acreditan contraseña).
 *
 * Estados mutuamente excluyentes:
 *   - ACTIVATED: login por contraseña llegaría a una identidad de esta cuenta.
 *   - PENDING_ACTIVATION: no hay contraseña utilizable; puede activarse sin
 *     duplicar ni alterar identidades/vínculos (p. ej. sólo Google).
 *   - NOT_FOUND: no existe identidad Auth ni vínculo para la cuenta.
 *   - CONFLICT: identidad/vínculo contradictorio, ajeno, deshabilitado o
 *     duplicado; no se crea ni modifica nada automáticamente.
 */
export function resolveAccountAuthAccess(params: {
  cuentaUid: string;
  loginCandidateEmails: string[];
  identities: AuthIdentityForLoginResolution[];
  links: AuthLinkForAccessResolution[];
  /**
   * VERIFIED: `identities` procede de una consulta real de Firebase Auth
   * (Admin SDK o token OAuth propietario). UNVERIFIED (por defecto): solo hay
   * metadatos de vínculos; un vínculo PASSWORD_LOCAL NO acredita contraseña y
   * jamás produce estado ACTIVATED.
   */
  verification?: AuthIdentityVerification;
}): AccountAuthAccessResolution {
  const cuentaUid = String(params.cuentaUid || '').trim();
  const verification: AuthIdentityVerification =
    params.verification === 'VERIFIED' ? 'VERIFIED' : 'UNVERIFIED';
  const candidates = dedupeLower(params.loginCandidateEmails);
  const canonicalEmail = candidates[0] || '';

  const byEmail = new Map<string, AuthIdentityForLoginResolution>();
  const byUid = new Map<string, AuthIdentityForLoginResolution>();
  for (const raw of params.identities || []) {
    const uid = String(raw?.uid || '').trim();
    const email = String(raw?.email || '').trim().toLowerCase();
    if (!uid || !email) continue;
    const identity = { ...raw, uid, email };
    if (!byEmail.has(email)) byEmail.set(email, identity);
    if (!byUid.has(uid)) byUid.set(uid, identity);
  }
  const identities = Array.from(byUid.values());

  const links = Array.isArray(params.links) ? params.links : [];
  const classified = links.map((link) => ({
    link,
    kind: classifyAuthLinkForAccess(link, canonicalEmail),
  }));
  const passwordLinkUids = Array.from(
    new Set(
      classified
        .filter((c) => c.kind === 'PASSWORD_LOCAL')
        .map((c) => String(c.link.firebaseUid || '').trim())
        .filter(Boolean)
    )
  );

  // Primera identidad con contraseña VERIFICADA en el orden exacto del login.
  let selected: {
    identity: AuthIdentityForLoginResolution;
    matchedCandidate: string;
    loginCandidateIndex: number;
  } | null = null;
  const nonPasswordAtCandidate: AuthIdentityForLoginResolution[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const identity = byEmail.get(candidate);
    if (!identity) continue;
    if (identity.disabled === true) {
      return {
        state: 'CONFLICT',
        verification,
        code: 'AUTH_IDENTITY_DISABLED',
        message:
          'La identidad de Firebase Authentication que utilizaría este usuario está deshabilitada. Reactívala conscientemente antes de continuar.',
        passwordLinkUids,
        identities,
        canActivateInitial: false,
        canResetPassword: false,
      };
    }
    if (!identityHasPasswordCapability(identity)) {
      nonPasswordAtCandidate.push(identity);
      continue;
    }
    selected = { identity, matchedCandidate: candidate, loginCandidateIndex: i };
    break;
  }

  if (passwordLinkUids.length > 1) {
    return {
      state: 'CONFLICT',
      verification,
      code: 'DUPLICATE_PASSWORD_LINKS',
      message:
        'La cuenta tiene varios vínculos de contraseña diferentes en /auth_links. No se crea ni modifica ninguna identidad hasta resolver el conflicto.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  // Sin lectura real de Firebase Auth no se puede afirmar que un vínculo
  // PASSWORD_LOCAL tenga proveedor de contraseña utilizable. Se detiene la
  // decisión automática y se pide verificación (evita el bucle reset↔activación).
  if (verification === 'UNVERIFIED' && passwordLinkUids.length > 0) {
    return {
      state: 'CONFLICT',
      verification,
      code: 'AUTH_LINK_UNVERIFIED',
      message:
        'El acceso por contraseña consta únicamente en un vínculo histórico y no se ha verificado contra Firebase Authentication. Verifica el estado real antes de activar o restablecer; no se ha modificado nada.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  if (selected) {
    const ownUid = selected.identity.uid === cuentaUid;
    const linkedUid = passwordLinkUids.includes(selected.identity.uid);
    if (ownUid || linkedUid) {
      return {
        state: 'ACTIVATED',
        verification,
        code: 'PASSWORD_IDENTITY_VERIFIED',
        message:
          'La cuenta ya tiene una identidad con contraseña verificada y utilizable por el login. Usa «Restablecer contraseña» si el usuario olvidó sus credenciales.',
        passwordIdentity: selected.identity,
        matchedCandidate: selected.matchedCandidate,
        loginCandidateIndex: selected.loginCandidateIndex,
        correspondence: ownUid
          ? 'AUTH_UID_IGUAL_CUENTA_UID'
          : 'VINCULO_AUTH_LINKS_VERIFICADO',
        passwordLinkUids,
        identities,
        canActivateInitial: false,
        canResetPassword: true,
      };
    }
    return {
      state: 'CONFLICT',
      verification,
      code: passwordLinkUids.length > 0 ? 'IDENTITY_LINK_CONFLICT' : 'IDENTITY_ACCOUNT_MISMATCH',
      message:
        passwordLinkUids.length > 0
          ? 'La identidad con contraseña que utilizaría el login no coincide con el vínculo verificado de la cuenta. No se ha modificado ninguna credencial: revisa el vínculo antes de continuar.'
          : 'La identidad con contraseña que utilizaría el login pertenece a otra cuenta histórica. Operación detenida sin modificar nada.',
      passwordIdentity: selected.identity,
      matchedCandidate: selected.matchedCandidate,
      loginCandidateIndex: selected.loginCandidateIndex,
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  if (verification === 'UNVERIFIED') {
    // FAIL-CLOSED: sin lectura real de Firebase Auth NO se puede afirmar que
    // una identidad no exista. Aunque los vínculos locales sean compatibles
    // con una activación (o no haya ninguno), la creación queda bloqueada
    // hasta verificar con Admin SDK o token OAuth del propietario.
    const hasUnsafeLink = classified.some(
      (c) => c.kind === 'PASSWORD_LOCAL' || c.kind === 'LEGACY_UNCLASSIFIED'
    );
    if (hasUnsafeLink) {
      return {
        state: 'CONFLICT',
        verification,
        code: 'AUTH_IDENTITY_UNVERIFIED',
        message:
          'No se ha podido verificar la identidad real en Firebase Authentication. Verifica el estado real con el token de propietario antes de activar o restablecer; no se ha modificado nada.',
        passwordLinkUids,
        identities,
        canActivateInitial: false,
        canResetPassword: false,
      };
    }
    const canonicalLinked = classified.some(
      (c) =>
        (c.kind === 'GOOGLE_RECOVERY' || c.kind === 'EXTERNAL_EMAIL') &&
        String(c.link.technicalEmail || '').trim().toLowerCase() === canonicalEmail
    );
    if (canonicalLinked) {
      return {
        state: 'CONFLICT',
        verification,
        code: 'CANONICAL_EMAIL_OCCUPIED_BY_NON_PASSWORD',
        message:
          'El identificador canónico está ocupado por una identidad vinculada sin contraseña. No se puede crear otra: verifica el estado real con credenciales privilegiadas o token de propietario.',
        passwordLinkUids,
        identities,
        canActivateInitial: false,
        canResetPassword: false,
      };
    }
    if (classified.length > 0) {
      return {
        state: 'PENDING_ACTIVATION',
        verification,
        code: 'AUTH_IDENTITY_UNVERIFIED',
        message:
          'Consta únicamente acceso externo de recuperación, pero no se ha verificado Firebase Authentication. Verifica el estado real con el token de propietario antes de crear el acceso ordinario; no se ha modificado nada.',
        passwordLinkUids,
        identities,
        canActivateInitial: false,
        canResetPassword: false,
      };
    }
    return {
      state: 'NOT_FOUND',
      verification,
      code: 'AUTH_IDENTITY_UNVERIFIED',
      message:
        'No consta identidad vinculada, pero tampoco se ha verificado Firebase Authentication. No puede afirmarse que la identidad no exista: verifica el estado real con el token de propietario antes de activar; no se ha modificado nada.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  // Sin identidad de contraseña en el camino del login. Comprobar si algún
  // vínculo apunta a una identidad real que el login NO puede utilizar: en ese
  // caso no se debe crear otra identidad (duplicado) ni afirmar activación.
  const linkUids = Array.from(
    new Set(links.map((l) => String(l.firebaseUid || '').trim()).filter(Boolean))
  );
  const linkedIdentities = linkUids
    .map((uid) => byUid.get(uid))
    .filter((u): u is AuthIdentityForLoginResolution => Boolean(u));
  // Un vínculo Google/externo conserva el acceso de recuperación aunque la
  // consulta no devuelva esa identidad (p. ej. proveedor federado externo):
  // no debe bloquear la activación legítima de una contraseña independiente.
  // Sólo los vínculos que AFIRMAN contraseña/legado sin clasificar exigen una
  // correspondencia real verificada; si falta, se detiene la operación.
  const missingBlockingLinkUids = classified
    .filter(
      (c) =>
        (c.kind === 'PASSWORD_LOCAL' || c.kind === 'LEGACY_UNCLASSIFIED') &&
        !byUid.has(c.link.firebaseUid)
    )
    .map((c) => c.link.firebaseUid);
  if (missingBlockingLinkUids.length > 0) {
    return {
      state: 'CONFLICT',
      verification,
      code: 'STALE_AUTH_LINK',
      message:
        'Existe un vínculo de contraseña o legado cuya identidad no está disponible en Firebase Authentication. No se crea otra identidad ni se modifica el vínculo hasta revisarlo.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  const linkedPasswordIdentity = linkedIdentities.find((identity) =>
    identityHasPasswordCapability(identity)
  );
  if (linkedPasswordIdentity) {
    // Existe contraseña en una identidad vinculada, pero su correo no está en
    // los candidatos del login: no es utilizable y crear otra sería duplicar.
    return {
      state: 'CONFLICT',
      verification,
      code: 'IDENTITY_LINK_CONFLICT',
      message:
        'La identidad vinculada con contraseña no coincide con ningún identificador que pruebe el login. No se crea otra identidad ni se modifica el vínculo: revisa la correspondencia.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  // Si la identidad canónica existe sin contraseña, crear una identidad con ese
  // mismo correo colisionaría (EMAIL_EXISTS): es conflicto, no activación.
  const canonicalIdentity = canonicalEmail ? byEmail.get(canonicalEmail) : undefined;
  if (canonicalIdentity && !identityHasPasswordCapability(canonicalIdentity)) {
    return {
      state: 'CONFLICT',
      verification,
      code: 'CANONICAL_EMAIL_OCCUPIED_BY_NON_PASSWORD',
      message:
        'El identificador canónico ya existe en Firebase Authentication con otro proveedor y sin contraseña. No se puede crear otra cuenta con ese correo: usa el acceso existente o una vinculación verificada.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  const hasAnyIdentity = identities.length > 0 || nonPasswordAtCandidate.length > 0;
  const hasAnyLink = links.length > 0;
  if (!hasAnyIdentity && !hasAnyLink) {
    return {
      state: 'NOT_FOUND',
      verification,
      code: 'NO_AUTH_IDENTITY',
      message:
        'La cuenta no tiene identidad en Firebase Authentication. Usa «Activación inicial» para crear el acceso por usuario y contraseña.',
      passwordLinkUids,
      identities,
      canActivateInitial: true,
      canResetPassword: false,
    };
  }

  // Identidades Auth verificadas que no tienen ningún vínculo local con esta
  // cuenta ni con su persona. Si existe alguna, no se crea otra identidad: se
  // muestra el conflicto para resolver la correspondencia manualmente.
  const linkedUidSet = new Set(linkUids);
  const unlinkedIdentities = identities.filter((identity) => !linkedUidSet.has(identity.uid));
  if (unlinkedIdentities.length > 0) {
    return {
      state: 'CONFLICT',
      verification,
      code: 'UNLINKED_AUTH_IDENTITY',
      message:
        'Existe una identidad en Firebase Authentication sin vínculo local que no corresponde a los identificadores de login de esta cuenta. No se crea otra identidad ni se modifica ningún vínculo: revisa la correspondencia antes de continuar.',
      passwordLinkUids,
      identities,
      canActivateInitial: false,
      canResetPassword: false,
    };
  }

  return {
    state: 'PENDING_ACTIVATION',
    verification,
    code: 'NO_PASSWORD_IDENTITY',
    message:
      'La cuenta todavía no tiene una identidad con contraseña utilizable por el login. Usa «Activación inicial» para crear el acceso ordinario; se conservarán los vínculos existentes.',
    passwordLinkUids,
    identities,
    canActivateInitial: true,
    canResetPassword: false,
  };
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
  const hasPassword =
    providerIds.length > 0
      ? providerIds.includes('password')
      : typeof raw.passwordHash === 'string' && raw.passwordHash.length > 0;
  return {
    uid,
    email,
    disabled: raw.disabled === true,
    providerIds,
    hasPassword,
  };
}
