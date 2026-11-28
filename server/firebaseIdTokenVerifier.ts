import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * Verificador criptográfico Zero-IAM de Firebase ID Tokens (JWT RS256).
 *
 * - NO utiliza Firebase Admin SDK ni requiere ninguna clave privada de cuenta de servicio.
 * - Descarga y cachea los certificados X.509 públicos oficiales de Google:
 *   https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com
 * - Verifica obligatoriamente:
 *   1. Estructura JWT de 3 segmentos y cabecera `alg === 'RS256'` + `kid` válido.
 *   2. Firma RSA-SHA256 verificada contra el certificado público oficial para ese `kid`.
 *   3. `aud === projectId` (coincidencia exacta con el proyecto Firebase configurado).
 *   4. `iss === https://securetoken.google.com/{projectId}`.
 *   5. `sub` no vacío (1..128 caracteres).
 *   6. `exp > now - clockSkew` (rechaza tokens expirados).
 *   7. `iat <= now + clockSkew` y `auth_time <= now + clockSkew`.
 */

export const GOOGLE_SECURETOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const MIN_CERT_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_CERT_CACHE_TTL_MS = 60 * 60 * 1000;

export interface VerifiedFirebaseIdToken {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  iat: number;
  exp: number;
  authTime: number;
  iss: string;
  aud: string;
  signInProvider: string | null;
  tokenHash: string;
  claims: Record<string, any>;
}

export class FirebaseIdTokenVerificationError extends Error {
  readonly code:
    | 'MALFORMED_TOKEN'
    | 'INVALID_ALGORITHM'
    | 'UNKNOWN_KID'
    | 'INVALID_SIGNATURE'
    | 'INVALID_ISSUER'
    | 'INVALID_AUDIENCE'
    | 'INVALID_SUBJECT'
    | 'TOKEN_EXPIRED'
    | 'INVALID_TIMESTAMPS'
    | 'CERTS_UNAVAILABLE';

  constructor(
    code: FirebaseIdTokenVerificationError['code'],
    message: string
  ) {
    super(message);
    this.name = 'FirebaseIdTokenVerificationError';
    this.code = code;
  }
}

export interface VerifyFirebaseIdTokenOptions {
  projectId?: string;
  nowMs?: number;
  clockSkewSeconds?: number;
  /** Exclusivo para pruebas automatizadas aisladas (inyecta claves públicas PEM por kid) */
  publicKeysOverride?: Record<string, string | crypto.KeyObject>;
  /** Exclusivo para pruebas automatizadas aisladas (inyecta fetch de certificados) */
  fetchImpl?: typeof fetch;
}

let cachedProjectId: string | null = null;

export function getConfiguredFirebaseProjectId(): string {
  const fromEnv =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    process.env.GCLOUD_PROJECT?.trim();
  if (fromEnv) return fromEnv;
  if (cachedProjectId) return cachedProjectId;

  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof parsed?.projectId === 'string' && parsed.projectId.trim()) {
        cachedProjectId = parsed.projectId.trim();
        return cachedProjectId;
      }
    }
  } catch {
    // Continuar al valor canónico conocido del proyecto
  }

  cachedProjectId = 'startup-sanctuary-sln7n';
  return cachedProjectId;
}

export function getConfiguredFirebaseWebApiKey(): string {
  const fromEnv =
    process.env.FIREBASE_WEB_API_KEY?.trim() ||
    process.env.VITE_FIREBASE_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof parsed?.apiKey === 'string' && parsed.apiKey.trim()) {
        return parsed.apiKey.trim();
      }
    }
  } catch {
    // Ignorar error de lectura
  }

  return '';
}

interface CertCacheEntry {
  certs: Record<string, string>;
  expiresAtMs: number;
}

let googleCertsCache: CertCacheEntry | null = null;

export function clearGoogleCertsCache(): void {
  googleCertsCache = null;
}

function parseCacheControlMaxAgeMs(headerValue: string | null): number {
  if (!headerValue) return DEFAULT_CERT_CACHE_TTL_MS;
  const match = headerValue.match(/max-age\s*=\s*(\d+)/i);
  if (!match) return DEFAULT_CERT_CACHE_TTL_MS;
  const seconds = Number.parseInt(match[1], 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return MIN_CERT_CACHE_TTL_MS;
  return Math.max(MIN_CERT_CACHE_TTL_MS, seconds * 1000);
}

async function fetchGooglePublicCerts(
  forceRefresh: boolean,
  fetchImpl: typeof fetch = fetch
): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && googleCertsCache && now < googleCertsCache.expiresAtMs) {
    return googleCertsCache.certs;
  }

  try {
    const resp = await fetchImpl(GOOGLE_SECURETOKEN_CERTS_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const body = (await resp.json()) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Respuesta de certificados públicos inválida');
    }
    const certs: Record<string, string> = {};
    for (const [kid, pem] of Object.entries(body)) {
      if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
        certs[kid] = pem;
      }
    }
    if (Object.keys(certs).length === 0) {
      throw new Error('Mapa de certificados públicos vacío');
    }

    const ttlMs = parseCacheControlMaxAgeMs(resp.headers?.get?.('cache-control') || null);
    googleCertsCache = {
      certs,
      expiresAtMs: now + ttlMs,
    };
    return certs;
  } catch (err: any) {
    if (googleCertsCache && Object.keys(googleCertsCache.certs).length > 0) {
      return googleCertsCache.certs;
    }
    throw new FirebaseIdTokenVerificationError(
      'CERTS_UNAVAILABLE',
      `No se pudieron obtener las claves públicas oficiales de Firebase Auth (${err?.message || 'red'}).`
    );
  }
}

function decodeBase64UrlJson(segment: string): Record<string, any> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const decoded = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, any>;
  } catch {
    return null;
  }
}

export function computeIdTokenHash(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex').slice(0, 48);
}

/**
 * Verifica criptográficamente un Firebase ID Token (RS256) sin Admin SDK ni clave privada.
 */
export async function verifyFirebaseIdTokenZeroIam(
  rawToken: string,
  options: VerifyFirebaseIdTokenOptions = {}
): Promise<VerifiedFirebaseIdToken> {
  if (typeof rawToken !== 'string' || !rawToken.trim()) {
    throw new FirebaseIdTokenVerificationError('MALFORMED_TOKEN', 'Token vacío.');
  }

  const parts = rawToken.trim().split('.');
  if (parts.length !== 3) {
    throw new FirebaseIdTokenVerificationError(
      'MALFORMED_TOKEN',
      'Formato JWT inválido: se esperan 3 segmentos.'
    );
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!signatureB64 || !/^[A-Za-z0-9_-]+$/.test(signatureB64)) {
    throw new FirebaseIdTokenVerificationError('MALFORMED_TOKEN', 'Firma JWT ausente o malformada.');
  }

  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    throw new FirebaseIdTokenVerificationError('MALFORMED_TOKEN', 'Cabecera o carga JWT ilegible.');
  }

  // 1. Algoritmo estricto RS256 (bloquea alg:none, HS256 y ataques de confusión de algoritmo)
  if (header.alg !== 'RS256') {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_ALGORITHM',
      `Algoritmo JWT no permitido (${String(header.alg || 'ausente')}); se requiere RS256.`
    );
  }

  const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
  if (!kid) {
    throw new FirebaseIdTokenVerificationError('UNKNOWN_KID', 'Cabecera kid ausente en ID Token.');
  }

  // 2. Validar claims de emisor, audiencia, sujeto y marcas temporales
  const expectedProjectId = (options.projectId || getConfiguredFirebaseProjectId()).trim();
  const expectedIssuer = `https://securetoken.google.com/${expectedProjectId}`;

  if (payload.aud !== expectedProjectId) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_AUDIENCE',
      'La audiencia (aud) del token no corresponde al proyecto autorizado.'
    );
  }

  if (payload.iss !== expectedIssuer) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_ISSUER',
      'El emisor (iss) del token no corresponde al proyecto autorizado.'
    );
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub || sub.length > 128) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_SUBJECT',
      'El sujeto (sub) del token es inválido o excede 128 caracteres.'
    );
  }

  if (payload.user_id !== undefined && String(payload.user_id) !== sub) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_SUBJECT',
      'Inconsistencia entre sub y user_id en el token.'
    );
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const skew = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;

  const exp = Number(payload.exp);
  const iat = Number(payload.iat);
  const authTime =
    payload.auth_time !== undefined ? Number(payload.auth_time) : iat;

  if (!Number.isFinite(exp) || !Number.isFinite(iat) || !Number.isFinite(authTime)) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_TIMESTAMPS',
      'Marcas temporales exp/iat/auth_time inválidas.'
    );
  }

  if (exp <= nowSec - skew) {
    throw new FirebaseIdTokenVerificationError('TOKEN_EXPIRED', 'El Firebase ID Token ha expirado.');
  }

  if (iat > nowSec + skew || authTime > nowSec + skew || exp <= iat) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_TIMESTAMPS',
      'Marcas temporales iat/auth_time incoherentes o futuras.'
    );
  }

  // 3. Obtener certificado/clave pública y verificar firma RSA-SHA256
  let keyMaterial: string | crypto.KeyObject | undefined;
  if (options.publicKeysOverride) {
    keyMaterial = options.publicKeysOverride[kid];
  } else {
    let certs = await fetchGooglePublicCerts(false, options.fetchImpl);
    keyMaterial = certs[kid];
    if (!keyMaterial) {
      certs = await fetchGooglePublicCerts(true, options.fetchImpl);
      keyMaterial = certs[kid];
    }
  }

  if (!keyMaterial) {
    throw new FirebaseIdTokenVerificationError(
      'UNKNOWN_KID',
      'Identificador de clave pública (kid) no reconocido por Firebase Auth.'
    );
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = Buffer.from(signatureB64, 'base64url');

  let signatureValid = false;
  try {
    signatureValid = crypto.verify('RSA-SHA256', signingInput, keyMaterial, signature);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    throw new FirebaseIdTokenVerificationError(
      'INVALID_SIGNATURE',
      'Firma criptográfica RS256 inválida.'
    );
  }

  const signInProvider =
    typeof payload?.firebase?.sign_in_provider === 'string'
      ? payload.firebase.sign_in_provider
      : null;

  return {
    uid: sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: payload.email_verified === true,
    iat,
    exp,
    authTime,
    iss: payload.iss,
    aud: payload.aud,
    signInProvider,
    tokenHash: computeIdTokenHash(rawToken.trim()),
    claims: payload,
  };
}
