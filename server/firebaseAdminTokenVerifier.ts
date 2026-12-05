import { computeIdTokenHash, FirebaseIdTokenVerificationError, type VerifiedFirebaseIdToken } from './firebaseIdTokenVerifier.js';

/** Verifica el ID token con Admin SDK y conserva la identidad Firebase necesaria
 * para resolver la cuenta histórica. La cuenta y su estado se comprueban aparte. */
export async function verifyFirebaseIdTokenWithAdmin(
  token: string,
  auth: { verifyIdToken(token: string): Promise<Record<string, any>> },
  projectId: string
): Promise<VerifiedFirebaseIdToken> {
  let decoded: Record<string, any>;
  try {
    decoded = await auth.verifyIdToken(token);
  } catch (error: any) {
    const code = String(error?.code || '');
    if (code === 'auth/id-token-expired') {
      throw new FirebaseIdTokenVerificationError('TOKEN_EXPIRED', 'Token de Firebase expirado.');
    }
    if (code === 'auth/argument-error' || code === 'auth/invalid-id-token' || code === 'auth/id-token-revoked' || code === 'auth/user-disabled' || code === 'auth/user-not-found') {
      throw new FirebaseIdTokenVerificationError('INVALID_SIGNATURE', 'Token de Firebase inválido.');
    }
    throw new FirebaseIdTokenVerificationError('CERTS_UNAVAILABLE', 'No se pudo verificar el token con Firebase Admin.');
  }
  if (decoded.aud !== projectId || decoded.iss !== `https://securetoken.google.com/${projectId}` ||
      typeof decoded.uid !== 'string' || !decoded.uid || typeof decoded.iat !== 'number' ||
      typeof decoded.exp !== 'number' || typeof decoded.auth_time !== 'number') {
    throw new FirebaseIdTokenVerificationError('INVALID_SIGNATURE', 'Token de otro proyecto o incompleto.');
  }
  return {
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email : null,
    emailVerified: decoded.email_verified === true,
    iat: decoded.iat,
    exp: decoded.exp,
    authTime: decoded.auth_time,
    iss: decoded.iss,
    aud: decoded.aud,
    signInProvider: typeof decoded.firebase?.sign_in_provider === 'string' ? decoded.firebase.sign_in_provider : null,
    tokenHash: computeIdTokenHash(token),
    claims: decoded,
  };
}
