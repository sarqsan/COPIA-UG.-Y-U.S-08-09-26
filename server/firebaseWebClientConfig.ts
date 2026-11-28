import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export interface FirebaseWebClientConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

/**
 * Configuración pública del cliente web Firebase (identificadores no secretos,
 * idénticos a `firebase-applet-config.json` ya incluidos en el bundle público web).
 * Se usa únicamente como último fallback si no existen variables de entorno ni
 * es accesible `firebase-applet-config.json` en disco en entornos serverless (Vercel).
 */
export const FIREBASE_WEB_CLIENT_FALLBACK_CONFIG: Readonly<FirebaseWebClientConfig> = Object.freeze({
  projectId: 'startup-sanctuary-sln7n',
  apiKey: 'AIzaSyBxspQVfcvexPuyioGwNLiWxxLYnDuY58M',
  firestoreDatabaseId: 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13',
});

let cachedFileConfig: Partial<FirebaseWebClientConfig> | null = null;

function readAppletConfigFileOnce(): Partial<FirebaseWebClientConfig> {
  if (cachedFileConfig) return cachedFileConfig;

  const candidatePaths: string[] = [path.resolve(process.cwd(), 'firebase-applet-config.json')];
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    candidatePaths.push(path.resolve(thisDir, '..', 'firebase-applet-config.json'));
  } catch {
    // Ignorar si import.meta.url no es file:// en algún bundler
  }

  for (const cfgPath of candidatePaths) {
    try {
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cachedFileConfig = {
          projectId:
            typeof parsed?.projectId === 'string' && parsed.projectId.trim()
              ? parsed.projectId.trim()
              : undefined,
          apiKey:
            typeof parsed?.apiKey === 'string' && parsed.apiKey.trim()
              ? parsed.apiKey.trim()
              : undefined,
          firestoreDatabaseId:
            typeof parsed?.firestoreDatabaseId === 'string' && parsed.firestoreDatabaseId.trim()
              ? parsed.firestoreDatabaseId.trim()
              : undefined,
        };
        return cachedFileConfig;
      }
    } catch {
      // Probar siguiente ruta candidata
    }
  }

  cachedFileConfig = {};
  return cachedFileConfig;
}

export function resolveFirebaseWebClientConfig(): FirebaseWebClientConfig {
  const fileCfg = readAppletConfigFileOnce();
  return {
    projectId: fileCfg.projectId || FIREBASE_WEB_CLIENT_FALLBACK_CONFIG.projectId,
    apiKey: fileCfg.apiKey || FIREBASE_WEB_CLIENT_FALLBACK_CONFIG.apiKey,
    firestoreDatabaseId:
      fileCfg.firestoreDatabaseId || FIREBASE_WEB_CLIENT_FALLBACK_CONFIG.firestoreDatabaseId,
  };
}
