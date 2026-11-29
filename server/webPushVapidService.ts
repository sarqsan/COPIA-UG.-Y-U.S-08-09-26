import crypto from 'crypto';
import * as webpushModule from 'web-push';
import { getAuthSessionSecret } from './securityConfig.js';

const webpush: typeof webpushModule =
  (webpushModule as any).default && typeof (webpushModule as any).default.sendNotification === 'function'
    ? (webpushModule as any).default
    : webpushModule;

/**
 * Servicio Web Push estándar (RFC 8291 + RFC 8292 VAPID) Zero-IAM con coste 0 €.
 *
 * - NO requiere Firebase Admin SDK ni `FIREBASE_SERVICE_ACCOUNT_JSON`.
 * - Cifra las suscripciones Web Push (endpoint + keys.p256dh + keys.auth) en servidor
 *   con AES-256-GCM antes de persistirlas en `/push_buzones/{uid}`, garantizando que
 *   ningún cliente pueda leer ni extraer endpoints/claves push de otros usuarios.
 * - Valida estrictamente el formato HTTPS del endpoint (anti-SSRF).
 * - Conserva intacta la subcolección heredada `cuentas/{uid}/fcmTokens` sin pérdida de datos.
 */

export interface WebPushSubscriptionInput {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface WebPushDispatchPayload {
  titulo: string;
  mensaje: string;
  linkTab?: string;
  referenciaId?: string;
  notificacionId?: string;
  tipo?: string;
}

export interface WebPushMulticastResult {
  delivered: boolean;
  mode: 'web-push-vapid' | 'unconfigured';
  sentCount: number;
  failureCount: number;
  expiredSubscriptionIds: string[];
}

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export function getVapidConfig(): VapidConfig | null {
  const publicKey = (
    process.env.VAPID_PUBLIC_KEY ||
    process.env.VITE_VAPID_PUBLIC_KEY ||
    ''
  ).trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const rawSubject = (
    process.env.VAPID_SUBJECT ||
    process.env.EMAIL_FROM_ADDRESS ||
    'mailto:notificaciones@ug-us.local'
  ).trim();

  if (!publicKey || !privateKey) {
    return null;
  }

  const subject =
    rawSubject.startsWith('mailto:') || rawSubject.startsWith('https://')
      ? rawSubject
      : `mailto:${rawSubject}`;

  return { publicKey, privateKey, subject };
}

export function isVapidConfigured(): boolean {
  return getVapidConfig() !== null;
}

/**
 * Valida que el endpoint de suscripción Web Push sea estrictamente HTTPS público (anti-SSRF).
 */
export function validateWebPushSubscription(input: unknown): {
  valid: boolean;
  subscription?: WebPushSubscriptionInput;
  error?: string;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, error: 'Objeto de suscripción Web Push inválido.' };
  }
  const obj = input as Record<string, any>;
  const endpoint = typeof obj.endpoint === 'string' ? obj.endpoint.trim() : '';
  const p256dh = typeof obj.keys?.p256dh === 'string' ? obj.keys.p256dh.trim() : '';
  const auth = typeof obj.keys?.auth === 'string' ? obj.keys.auth.trim() : '';

  if (!endpoint || endpoint.length > 1024) {
    return { valid: false, error: 'Endpoint de suscripción Web Push ausente o demasiado largo.' };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    return { valid: false, error: 'URL de endpoint Web Push malformada.' };
  }
  if (parsedUrl.protocol !== 'https:') {
    return { valid: false, error: 'El endpoint Web Push debe utilizar exclusivamente HTTPS.' };
  }

  const host = parsedUrl.hostname.toLowerCase();
  const blockedHostPatterns = [
    /^localhost$/,
    /\.local$/,
    /\.internal$/,
    /^127\./,
    /^10\./,
    /^192\.168\./,
    /^169\.254\./,
    /^172\.(1[6-9]|2\d|3[0-1])\./,
    /^0\.0\.0\.0$/,
    /^\[?::1\]?$/,
    /^\[?fc[0-9a-f]{2}:/i,
    /^\[?fd[0-9a-f]{2}:/i,
    /^\[?fe80:/i,
  ];
  if (blockedHostPatterns.some((re) => re.test(host))) {
    return { valid: false, error: 'Destino de endpoint Web Push no permitido.' };
  }

  if (!p256dh || !/^[A-Za-z0-9_-]{20,200}$/.test(p256dh)) {
    return { valid: false, error: 'Clave pública p256dh de suscripción inválida.' };
  }
  if (!auth || !/^[A-Za-z0-9_-]{10,80}$/.test(auth)) {
    return { valid: false, error: 'Secreto auth de suscripción inválido.' };
  }

  return {
    valid: true,
    subscription: {
      endpoint,
      expirationTime:
        typeof obj.expirationTime === 'number' ? obj.expirationTime : null,
      keys: { p256dh, auth },
    },
  };
}

export function computeSubscriptionId(endpoint: string): string {
  return `wp-${crypto.createHash('sha256').update(endpoint, 'utf8').digest('hex').slice(0, 28)}`;
}

function derivePushEnvelopeKey(): Buffer {
  const baseSecret =
    process.env.PUSH_ENCRYPTION_SECRET?.trim() ||
    process.env.VAPID_PRIVATE_KEY?.trim() ||
    getAuthSessionSecret();
  return crypto
    .createHash('sha256')
    .update(`ug-us-webpush-envelope-v1:${baseSecret}`, 'utf8')
    .digest();
}

/**
 * Cifra una suscripción Web Push con AES-256-GCM en servidor (formato `v1:<iv>:<tag>:<ct>`).
 */
export function encryptWebPushSubscription(sub: WebPushSubscriptionInput): string {
  const key = derivePushEnvelopeKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(sub);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/**
 * Descifra una suscripción Web Push almacenada cifrada en `/push_buzones/{uid}`.
 */
export function decryptWebPushSubscription(blob: string): WebPushSubscriptionInput | null {
  if (typeof blob !== 'string' || !blob.startsWith('v1:')) return null;
  const parts = blob.split(':');
  if (parts.length !== 4) return null;
  try {
    const key = derivePushEnvelopeKey();
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ct = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    const check = validateWebPushSubscription(parsed);
    return check.valid ? check.subscription! : null;
  } catch {
    return null;
  }
}

export type WebPushSendFn = (
  subscription: WebPushSubscriptionInput,
  payloadJson: string,
  options: { vapidDetails: { subject: string; publicKey: string; privateKey: string }; TTL?: number }
) => Promise<any>;

/**
 * Envía una notificación Web Push estándar firmada con VAPID a todas las suscripciones válidas.
 */
export async function sendWebPushVapidMulticast(
  subscriptions: Array<{ id: string; subscription: WebPushSubscriptionInput }>,
  payload: WebPushDispatchPayload,
  options?: {
    vapidConfigOverride?: VapidConfig | null;
    sendNotificationFn?: WebPushSendFn;
  }
): Promise<WebPushMulticastResult> {
  const vapid =
    options?.vapidConfigOverride !== undefined ? options.vapidConfigOverride : getVapidConfig();
  if (!vapid) {
    return {
      delivered: false,
      mode: 'unconfigured',
      sentCount: 0,
      failureCount: subscriptions.length,
      expiredSubscriptionIds: [],
    };
  }

  if (subscriptions.length === 0) {
    return {
      delivered: true,
      mode: 'web-push-vapid',
      sentCount: 0,
      failureCount: 0,
      expiredSubscriptionIds: [],
    };
  }

  const sendFn: WebPushSendFn =
    options?.sendNotificationFn ||
    ((sub, body, opts) => webpush.sendNotification(sub as any, body, opts));

  const payloadJson = JSON.stringify({
    title: payload.titulo,
    body: payload.mensaje,
    data: {
      linkTab: payload.linkTab || 'cuadrantes',
      referenciaId: payload.referenciaId || '',
      notificacionId: payload.notificacionId || '',
      tipo: payload.tipo || 'AVISO_IMPORTANTE',
    },
  });

  let sentCount = 0;
  let failureCount = 0;
  const expiredSubscriptionIds: string[] = [];

  await Promise.all(
    subscriptions.map(async (item) => {
      try {
        await sendFn(item.subscription, payloadJson, {
          vapidDetails: {
            subject: vapid.subject,
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
          TTL: 3600,
        });
        sentCount++;
      } catch (err: any) {
        failureCount++;
        const statusCode = Number(err?.statusCode || err?.status || 0);
        if (statusCode === 404 || statusCode === 410) {
          expiredSubscriptionIds.push(item.id);
        }
      }
    })
  );

  return {
    delivered: sentCount > 0,
    mode: 'web-push-vapid',
    sentCount,
    failureCount,
    expiredSubscriptionIds,
  };
}
