import type { IncomingMessage, ServerResponse } from 'http';
import { createServerApp } from '../server.js';

/**
 * Adaptador serverless único para Vercel (api/index.ts):
 * Todas las rutas /api/* (incluyendo rutas multi-segmento como /api/auth/login,
 * /api/auth/me, /api/proteccion-datos/aceptar o /api/admin/indices/sincronizar)
 * llegan aquí vía rewrite en vercel.json conservando la ruta original para Express.
 *
 * Mantiene arquitectura Zero-IAM (Firebase ID Token RS256 + Firestore REST bajo
 * firestore.rules), bloqueo de protección de datos y fail-fast en producción/preview,
 * sin cargar Vite en serverless ni cachear arranques fallidos.
 */

let cachedAppPromise: Promise<Awaited<ReturnType<typeof createServerApp>>['app']> | null = null;

function getApp() {
  if (!cachedAppPromise) {
    cachedAppPromise = createServerApp({ enableFrontendMiddleware: false })
      .then((r) => r.app)
      .catch((err) => {
        // No cachear un arranque fallido (p. ej. falta de secretos en producción/preview)
        cachedAppPromise = null;
        throw err;
      });
  }
  return cachedAppPromise;
}

/**
 * Restaura la ruta /api/* original únicamente si alguna capa intermedia reescribió
 * req.url a /api o /api/index manteniendo la URL original en cabecera.
 * En el flujo normal de Vercel con rewrite "/api/(.*) -> /api", req.url ya llega
 * intacto (p. ej. "/api/auth/login") y no se altera.
 */
function normalizeIncomingApiUrl(req: IncomingMessage): void {
  const currentUrl = typeof req.url === 'string' ? req.url : '';
  const pathOnly = currentUrl.split('?')[0];
  if (pathOnly !== '/api' && pathOnly !== '/api/index' && pathOnly !== '/') {
    return;
  }

  const candidateHeaders = [
    req.headers['x-vercel-original-url'],
    req.headers['x-forwarded-uri'],
    req.headers['x-original-url'],
  ];
  for (const rawHeader of candidateHeaders) {
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof headerVal === 'string' && headerVal.startsWith('/api/')) {
      req.url = headerVal;
      return;
    }
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  normalizeIncomingApiUrl(req);
  try {
    const app = await getApp();
    return app(req as any, res as any);
  } catch (err: any) {
    // El diagnóstico técnico (nombres de variables faltantes, nunca valores) se registra solo en el log del servidor
    console.error('[Vercel API Bootstrap Error]', err?.message || 'Error de inicialización del servidor.');
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    // 3.H: Nunca exponer al cliente nombres de variables de entorno ni detalles internos de configuración
    res.end(
      JSON.stringify({
        success: false,
        code: 'SERVER_CONFIG_INCOMPLETE',
        error: 'Servicio temporalmente no disponible por configuración incompleta del servidor.',
      })
    );
  }
}
