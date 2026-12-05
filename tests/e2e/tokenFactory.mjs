/**
 * Fábrica de tokens RS256 de PRUEBA para el E2E sobre emulador.
 *
 * Genera un par de claves desechable en cada ejecución y firma ID Tokens con la misma
 * estructura que emitiría Firebase Auth en producción (alg=RS256, iss/aud del proyecto,
 * sub=uid, claims firebase.*). El servidor de pruebas verifica estos tokens con la clave
 * pública efímera inyectada vía `publicKeysOverride` — es decir, ejerce el MISMO código
 * de verificación que producción (RS256 estricto, emisor, audiencia, exp/iat/auth_time),
 * sustituyendo únicamente la raíz de confianza por una clave de un solo uso. Nada de esto
 * se usa fuera de las pruebas ni con datos reales.
 */
import crypto from 'crypto';
import { E2E_PROJECT_ID, E2E_KEY_ID, E2E_ACCOUNTS } from './accounts.mjs';

const b64url = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function generateTestKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function mintIdToken(privateKeyPem, account, { expiresInSeconds = 8 * 3600 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: E2E_KEY_ID };
  const payload = {
    iss: `https://securetoken.google.com/${E2E_PROJECT_ID}`,
    aud: E2E_PROJECT_ID,
    auth_time: now,
    user_id: account.uid,
    sub: account.uid,
    email: account.email,
    email_verified: true,
    iat: now,
    exp: now + expiresInSeconds,
    firebase: {
      identities: { email: [account.email] },
      sign_in_provider: 'password',
    },
    name: account.nombre,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKeyPem);
  return `${signingInput}.${b64url(signature)}`;
}

export function buildTokenSet(privateKeyPem) {
  const out = {};
  for (const a of E2E_ACCOUNTS) {
    out[a.username] = {
      uid: a.uid,
      email: a.email,
      password: a.password,
      username: a.username,
      idToken: mintIdToken(privateKeyPem, a),
      refreshToken: `e2e-refresh-${a.uid}`,
      nombre: a.nombre,
      rol: a.rol,
      tipoServicio: a.tipoServicio,
      accesoSuspendido: a.accesoSuspendido === true,
    };
  }
  // Segundo ADMIN sintético para verificar que el rol por sí solo no concede acceso.
  const other = { uid: 'e2e-uid-admin-otro', email: 'e2eotro@grupo.local', password: 'SoloPrueba#2026!', username: 'e2eotheradmin', nombre: 'ZZ E2E Otro Admin', rol: 'ADMIN', tipoServicio: 'GUARDIA' };
  out.e2eotheradmin = { ...other, idToken: mintIdToken(privateKeyPem, other), refreshToken: `e2e-refresh-${other.uid}` };
  return out;
}
