/**
 * Cliente de autenticación, protección de datos y llamadas autenticadas al backend
 * - Almacena el token de sesión en memoria y sessionStorage (nunca en localStorage['app_active_uid']).
 * - Adjunta automáticamente Authorization: Bearer <token> a llamadas protegidas.
 * - Gestiona login, logout con revocación persistente, renovación de Firebase Custom Token,
 *   cambio de contraseña, invitaciones de un solo uso, sellado CSV, restauración administrativa
 *   y aceptación obligatoria del Aviso de Protección de Datos (Bloque 4).
 */

import type { Cuenta, DocumentoCambioFirmado, Grupo, Persona } from '../types';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
  type AliasDecisionOrigin,
  type AliasDecisionRecord,
  type AliasDecisionType,
  type AliasProposalRecord,
  type DataProtectionStatus,
} from '../constants/proteccionDatosAviso';

export interface PerfilAliasState {
  aliasActual: string | null;
  aliasVisible?: string;
  tieneAlias: boolean;
  camposEditables: string[];
  propuestaPendiente?: AliasProposalRecord | null;
  ultimaPropuesta?: AliasProposalRecord | null;
  ultimaDecisionAlias: AliasDecisionRecord | null;
}

const SESSION_TOKEN_KEY = 'app_session_token';

let inMemorySessionToken: string | null = null;

export function getAuthSessionToken(): string | null {
  if (inMemorySessionToken) return inMemorySessionToken;
  if (typeof sessionStorage !== 'undefined') {
    try {
      const stored = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (stored) {
        inMemorySessionToken = stored;
        return stored;
      }
    } catch {
      // Ignorar restricciones de almacenamiento
    }
  }
  return null;
}

export function setAuthSessionToken(token: string | null): void {
  inMemorySessionToken = token;
  if (typeof sessionStorage !== 'undefined') {
    try {
      if (token) {
        sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      } else {
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
      }
    } catch {
      // Ignorar restricciones de almacenamiento
    }
  }
}

export function buildAuthenticatedHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(extra || {}),
  };
  const token = getAuthSessionToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function loginViaServer(params: {
  identifier: string;
  password: string;
  totpCode?: string;
}): Promise<{
  success: boolean;
  authMode?: 'firebase-id-token' | 'session-token';
  sessionToken?: string;
  firebaseIdToken?: string | null;
  firebaseRefreshToken?: string | null;
  firebaseCustomToken?: string | null;
  cuenta?: Cuenta;
  proteccionDatos?: DataProtectionStatus;
  mfaRequired?: boolean;
  hashUpgraded?: boolean;
  error?: string;
  networkUnavailable?: boolean;
}> {
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return {
        success: false,
        mfaRequired: Boolean(data?.mfaRequired),
        error: data?.error || `Error de autenticación (${res.status})`,
      };
    }
    if (data.sessionToken) {
      setAuthSessionToken(data.sessionToken);
    }
    // En modo Zero-IAM (sin Custom Token de Admin SDK), autenticar también el cliente
    // Firebase Auth nativo para habilitar lecturas Firestore bajo firestore.rules y
    // renovación automática del ID Token antes de expirar.
    if (data.authMode === 'firebase-id-token' && !data.firebaseCustomToken) {
      try {
        const [{ signInWithEmailAndPassword }, { auth }] = await Promise.all([
          import('firebase/auth'),
          import('../firebase/config'),
        ]);
        const cleanId = params.identifier.trim().toLowerCase();
        const candidateEmail = cleanId.includes('@') ? cleanId : `${cleanId}@grupo.local`;
        await signInWithEmailAndPassword(auth, candidateEmail, params.password);
      } catch (clientAuthErr: any) {
        console.warn('[authClientService] Sincronización Firebase Auth cliente diferida:', clientAuthErr?.message || clientAuthErr);
      }
    }
    return {
      success: true,
      authMode: data.authMode,
      sessionToken: data.sessionToken,
      firebaseIdToken: data.firebaseIdToken ?? null,
      firebaseRefreshToken: data.firebaseRefreshToken ?? null,
      firebaseCustomToken: data.firebaseCustomToken ?? null,
      cuenta: data.cuenta,
      proteccionDatos: data.proteccionDatos,
      hashUpgraded: Boolean(data.hashUpgraded),
    };
  } catch {
    return {
      success: false,
      networkUnavailable: true,
      error: 'Servidor de autenticación no accesible en este entorno.',
    };
  }
}

export async function logoutViaServer(): Promise<void> {
  const token = getAuthSessionToken();
  setAuthSessionToken(null);
  if (!token) return;
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    // Revocación mejor esfuerzo sin conexión
  }
}

export interface ServerSessionBundle {
  cuenta: Cuenta;
  persona?: Persona | null;
  proteccionDatos: DataProtectionStatus;
  perfilAlias?: PerfilAliasState | null;
  firebaseCustomToken: string | null;
}

export async function fetchCurrentSessionBundleViaServer(): Promise<ServerSessionBundle | null> {
  const token = getAuthSessionToken();
  if (!token) return null;
  try {
    const res = await fetch('/api/auth/me', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) setAuthSessionToken(null);
      return null;
    }
    const data = await res.json();
    if (!data?.success || !data.cuenta) return null;
    return {
      cuenta: data.cuenta as Cuenta,
      persona: (data.persona as Persona) ?? null,
      proteccionDatos: data.proteccionDatos as DataProtectionStatus,
      perfilAlias: (data.perfilAlias as PerfilAliasState) ?? null,
      firebaseCustomToken: data.firebaseCustomToken ?? null,
    };
  } catch {
    return null;
  }
}

export async function fetchCurrentSessionViaServer(): Promise<Cuenta | null> {
  const bundle = await fetchCurrentSessionBundleViaServer();
  return bundle ? bundle.cuenta : null;
}

export async function refreshFirebaseCustomTokenViaServer(): Promise<{
  firebaseCustomToken: string | null;
  proteccionDatos: DataProtectionStatus | null;
}> {
  const token = getAuthSessionToken();
  if (!token) return { firebaseCustomToken: null, proteccionDatos: null };
  try {
    const res = await fetch('/api/auth/firebase-token', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
    });
    if (!res.ok) return { firebaseCustomToken: null, proteccionDatos: null };
    const data = await res.json();
    return {
      firebaseCustomToken: data?.firebaseCustomToken ?? null,
      proteccionDatos: data?.proteccionDatos ?? null,
    };
  } catch {
    return { firebaseCustomToken: null, proteccionDatos: null };
  }
}

export async function fetchDataProtectionStatusViaServer(): Promise<DataProtectionStatus | null> {
  const token = getAuthSessionToken();
  if (!token) return null;
  try {
    const res = await fetch('/api/proteccion-datos/estado', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.success) return null;
    return {
      aceptadoVigente: Boolean(data.aceptadoVigente),
      versionVigente: data.versionVigente,
      textoIdVigente: data.textoIdVigente,
      aceptacionActual: data.aceptacionActual || null,
      historialAceptaciones: Array.isArray(data.historialAceptaciones)
        ? data.historialAceptaciones
        : undefined,
    };
  } catch {
    return null;
  }
}

export async function acceptDataProtectionNoticeViaServer(): Promise<{
  success: boolean;
  proteccionDatos?: DataProtectionStatus;
  firebaseCustomToken?: string | null;
  error?: string;
}> {
  try {
    const res = await fetch('/api/proteccion-datos/aceptar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({
        aceptado: true,
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return {
        success: false,
        error: data?.error || 'No se pudo registrar la aceptación del aviso.',
      };
    }
    return {
      success: true,
      proteccionDatos: data.proteccionDatos,
      firebaseCustomToken: data.firebaseCustomToken ?? null,
    };
  } catch {
    return {
      success: false,
      error: 'Servidor no accesible para registrar la constancia de aceptación.',
    };
  }
}

export async function changePasswordViaServer(params: {
  currentPassword?: string;
  newPassword: string;
  newUsername?: string;
}): Promise<{
  success: boolean;
  message?: string;
  error?: string;
  cuenta?: Cuenta;
  firebaseCustomToken?: string | null;
  proteccionDatos?: DataProtectionStatus;
}> {
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: buildAuthenticatedHeaders(),
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    return { success: false, error: data?.error || 'No se pudo cambiar la contraseña.' };
  }
  if (data.sessionToken) {
    setAuthSessionToken(data.sessionToken);
  }
  // En modo Zero-IAM, resincronizar el cliente Firebase Auth nativo con la nueva contraseña
  // para que el refresh token y las lecturas Firestore del navegador no queden revocados.
  if (data.firebaseIdToken && !data.firebaseCustomToken && data.cuenta) {
    try {
      const [{ signInWithEmailAndPassword }, { auth }] = await Promise.all([
        import('firebase/auth'),
        import('../firebase/config'),
      ]);
      const rawEmail = String(data.cuenta.email || '').trim().toLowerCase();
      const rawUser = String(data.cuenta.username || data.cuenta.uid || '').trim().toLowerCase();
      const candidateEmail = rawEmail.includes('@') ? rawEmail : `${rawUser}@grupo.local`;
      await signInWithEmailAndPassword(auth, candidateEmail, params.newPassword);
    } catch (clientAuthErr: any) {
      console.warn(
        '[authClientService] Resincronización Firebase Auth cliente tras cambio de contraseña diferida:',
        clientAuthErr?.message || clientAuthErr
      );
    }
  }
  return {
    success: true,
    message: data.message,
    cuenta: data.cuenta,
    firebaseCustomToken: data.firebaseCustomToken ?? null,
    proteccionDatos: data.proteccionDatos,
  };
}

export async function createSingleUseInviteViaServer(params: {
  grupo: Grupo;
  personaId?: string | null;
  ttlHours?: number;
}): Promise<{
  success: boolean;
  token?: string;
  tokenId?: string;
  fechaExpiracion?: string;
  error?: string;
}> {
  try {
    const res = await fetch('/api/auth/invitaciones', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo generar la invitación.' };
    }
    return {
      success: true,
      token: data.token,
      tokenId: data.tokenId,
      fechaExpiracion: data.fechaExpiracion,
    };
  } catch {
    return {
      success: false,
      error: 'Servidor no disponible para generar invitaciones de un solo uso.',
    };
  }
}

export async function validateInviteTokenViaServer(token: string): Promise<{
  valid: boolean;
  grupo?: Grupo;
  tipoServicio?: 'GUARDIA' | 'US';
  personaVinculada?: boolean;
  fechaExpiracion?: string;
  error?: string;
}> {
  try {
    const res = await fetch(
      `/api/auth/invitaciones/validar?token=${encodeURIComponent(token)}`,
      { method: 'GET' }
    );
    const data = await res.json();
    if (!res.ok || !data.valid) {
      return { valid: false, error: data?.error || 'Enlace de invitación inválido o caducado.' };
    }
    return data;
  } catch {
    return {
      valid: false,
      error: 'No se pudo validar el enlace de invitación con el servidor.',
    };
  }
}

export async function completeInviteRegistrationViaServer(params: {
  token: string;
  alias?: string;
  nombre?: string;
  empleo: 'ROL 1' | 'ROL 2';
  username: string;
  password: string;
}): Promise<{
  success: boolean;
  sessionToken?: string;
  firebaseCustomToken?: string | null;
  proteccionDatos?: DataProtectionStatus;
  cuenta?: Cuenta;
  error?: string;
}> {
  try {
    const res = await fetch('/api/auth/invitaciones/completar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'Error completando el alta.' };
    }
    if (data.sessionToken) {
      setAuthSessionToken(data.sessionToken);
    }
    return data;
  } catch {
    return {
      success: false,
      error: 'No se pudo conectar con el servidor para completar el registro.',
    };
  }
}

export async function sealDocumentoViaServer(
  documento: DocumentoCambioFirmado,
  prefijo: 'CSV' | 'US-CSV' = 'CSV'
): Promise<{
  success: boolean;
  documento?: DocumentoCambioFirmado;
  error?: string;
}> {
  try {
    const res = await fetch('/api/documentos/sellar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ documento, prefijo }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'Error sellando documento en servidor.' };
    }
    return { success: true, documento: data.documento };
  } catch {
    return { success: false, error: 'Servidor de sellado no disponible en este entorno.' };
  }
}

export async function verifyDocumentoViaServer(documento: DocumentoCambioFirmado): Promise<{
  valido: boolean;
  modoVerificacion?: string;
  integridadContenidoOk?: boolean;
  selloServidorOk?: boolean;
  coincideConServidor?: boolean | null;
  errores?: string[];
  advertencias?: string[];
}> {
  try {
    const res = await fetch('/api/documentos/verificar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ documento }),
    });
    const data = await res.json();
    return data;
  } catch {
    return {
      valido: false,
      errores: ['No se pudo conectar con el verificador independiente del servidor.'],
    };
  }
}

export interface ServerBackupRestoreResult {
  success: boolean;
  httpStatus?: number;
  code?: string;
  datosModificados?: boolean;
  networkError?: boolean;
  tipoServicio?: 'GUARDIA' | 'US';
  backupEmergenciaId?: string;
  backupEmergenciaAlmacenamiento?: 'INLINE' | 'FRAGMENTADO';
  backupEmergenciaFragmentos?: number;
  cuadrantesRestaurados?: number;
  serviciosRestaurados?: number;
  personasRestauradas?: number;
  compensacionesRestauradas?: number;
  mensaje?: string;
  error?: string;
}

const SENSITIVE_ERROR_PATTERN =
  /(\/home\/|\/var\/|\/usr\/|\/tmp\/|[a-zA-Z]:\\|FIREBASE_SERVICE_ACCOUNT|AUTH_SESSION_SECRET|CSV_HMAC_SECRET|BEGIN PRIVATE KEY|firestore\.googleapis\.com|ECONNREFUSED|ETIMEDOUT|\bat\s+\S+\s*\(|TypeError:|ReferenceError:|SyntaxError:|Error:\s)/i;

function getSafeRestoreFallbackMessage(httpStatus: number, code?: string): string {
  if (httpStatus === 422 || code === 'BACKUP_INTEGRITY_ERROR') {
    return 'El respaldo seleccionado no supera la verificación obligatoria de integridad. La restauración no se ha iniciado y no se ha modificado ningún dato.';
  }
  if (httpStatus === 401) {
    return 'Sesión administrativa no válida o caducada. Inicia sesión nuevamente para restaurar respaldos.';
  }
  if (httpStatus === 403) {
    return 'Acceso denegado: solo una cuenta administradora autorizada puede restaurar respaldos.';
  }
  if (httpStatus === 404) {
    return 'El respaldo seleccionado no existe en el servidor. No se ha modificado ningún dato.';
  }
  if (httpStatus === 503) {
    if (code === 'EMERGENCY_BACKUP_FAILED') {
      return 'Restauración detenida antes de modificar datos: no se pudo almacenar o verificar el respaldo previo de emergencia.';
    }
    return 'El servicio administrativo de restauración no está disponible temporalmente. No se ha modificado ningún dato.';
  }
  if (httpStatus >= 500) {
    return 'El servidor no pudo completar la restauración solicitada. La operación se ha detenido sin aplicar cambios desde el navegador.';
  }
  return 'El servidor rechazó la solicitud de restauración. No se ha modificado ningún dato.';
}

function sanitizeServerRestoreError(
  rawError: unknown,
  httpStatus: number,
  code?: string
): string {
  const fallback = getSafeRestoreFallbackMessage(httpStatus, code);
  if (typeof rawError !== 'string') return fallback;
  const trimmed = rawError.trim();
  if (!trimmed || trimmed.length > 360 || SENSITIVE_ERROR_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export async function restoreBackupViaAdminServer(
  backupId: string
): Promise<ServerBackupRestoreResult> {
  try {
    const res = await fetch('/api/admin/respaldos/restaurar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      credentials: 'include',
      body: JSON.stringify({ backupId }),
    });

    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    const code = typeof data?.code === 'string' ? data.code : undefined;

    if (!res.ok || !data?.success) {
      return {
        success: false,
        httpStatus: res.status,
        code: code || `HTTP_${res.status}`,
        datosModificados: data?.datosModificados === false ? false : undefined,
        networkError: false,
        error: sanitizeServerRestoreError(data?.error, res.status, code),
      };
    }

    return {
      ...data,
      success: true,
      httpStatus: res.status,
      networkError: false,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || /timeout/i.test(String(err?.message || ''));
    return {
      success: false,
      httpStatus: 0,
      code: isAbort ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR',
      datosModificados: false,
      networkError: true,
      error: isAbort
        ? 'La conexión con el servidor administrativo agotó el tiempo de espera. Restauración abortada sin modificar ningún dato.'
        : 'No se pudo conectar con el servidor administrativo para validar y ejecutar la restauración. Operación abortada sin modificar ningún dato.',
    };
  }
}

// =========================================================================
// DIRECTORIO OPERATIVO MINIMIZADO DE PERSONAS (SIN DATOS PERSONALES DE TERCEROS)
// =========================================================================

export async function fetchOperationalPersonasDirectoryViaServer(options?: {
  activoOnly?: boolean;
  tipoServicio?: 'GUARDIA' | 'US';
}): Promise<{
  success: boolean;
  proyeccionMinima?: boolean;
  personas?: any[];
  error?: string;
}> {
  try {
    const params = new URLSearchParams();
    if (options?.activoOnly) params.set('activoOnly', 'true');
    if (options?.tipoServicio) params.set('tipoServicio', options.tipoServicio);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/personas/directorio-operativo${qs}`, {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
      credentials: 'include',
    });
    const data = await res.json();
    if (!res.ok || !data?.success || !Array.isArray(data.personas)) {
      return {
        success: false,
        error: data?.error || 'No se pudo cargar el directorio operativo.',
      };
    }
    return {
      success: true,
      proyeccionMinima: Boolean(data.proyeccionMinima),
      personas: data.personas,
    };
  } catch {
    return {
      success: false,
      error: 'Servidor no accesible para cargar el directorio operativo.',
    };
  }
}

// =========================================================================
// PERFIL CON ALIAS LIBRE, PROPUESTAS Y REVISIÓN ADMINISTRATIVA
// =========================================================================

export async function fetchMyProfileViaServer(): Promise<{
  success: boolean;
  perfil?: {
    uid: string;
    personaId: string | null;
    rol: 'ADMIN' | 'USUARIO';
    tipoServicio: 'GUARDIA' | 'US';
    empleo: string | null;
    aliasActual: string | null;
    aliasVisible: string;
    tieneAlias: boolean;
    aliasActualizadoEn: string | null;
    camposEditables: string[];
    propuestaPendiente: AliasProposalRecord | null;
    ultimaPropuesta: AliasProposalRecord | null;
    ultimaDecisionAlias: AliasDecisionRecord | null;
  };
  error?: string;
}> {
  try {
    const res = await fetch('/api/perfil', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo obtener el perfil.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Servidor de perfil no disponible.' };
  }
}

export async function submitAliasDecisionViaServer(params: {
  decision: AliasDecisionType;
  nuevoAlias?: string;
  origen?: AliasDecisionOrigin;
}): Promise<{
  success: boolean;
  estado?: 'MANTENIDO' | 'PENDIENTE_REVISION';
  message?: string;
  aliasActual?: string | null;
  aliasVisible?: string;
  propuesta?: AliasProposalRecord | null;
  propuestaPendiente?: AliasProposalRecord | null;
  decisionAlias?: AliasDecisionRecord;
  cuenta?: Cuenta;
  persona?: Persona | null;
  error?: string;
}> {
  try {
    const payload: Record<string, unknown> = {
      decision: params.decision,
      origen: params.origen || 'CONSENTIMIENTO_ACCESO',
    };
    if (params.nuevoAlias !== undefined) {
      payload.nuevoAlias = params.nuevoAlias;
    }
    const res = await fetch('/api/perfil/alias/decision', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo registrar la decisión sobre el alias.' };
    }
    return data;
  } catch {
    return { success: false, error: 'No se pudo conectar con el servidor para registrar el alias.' };
  }
}

export async function updateMyAliasViaServer(alias: string): Promise<{
  success: boolean;
  estado?: 'PENDIENTE_REVISION';
  message?: string;
  aliasActual?: string | null;
  aliasVisible?: string;
  propuesta?: AliasProposalRecord | null;
  propuestaPendiente?: AliasProposalRecord | null;
  decisionAlias?: AliasDecisionRecord;
  cuenta?: Cuenta;
  persona?: Persona | null;
  error?: string;
}> {
  try {
    const res = await fetch('/api/perfil/alias', {
      method: 'PUT',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ alias }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo enviar la propuesta de alias.' };
    }
    return data;
  } catch {
    return { success: false, error: 'No se pudo conectar con el servidor para enviar la propuesta.' };
  }
}

export async function fetchAdminAliasProposalsViaServer(): Promise<{
  success: boolean;
  policyVersion?: string;
  totalPendientes?: number;
  totalHistorial?: number;
  pendientes?: AliasProposalRecord[];
  historial?: AliasProposalRecord[];
  propuestas?: AliasProposalRecord[];
  categoriasRechazo?: Record<string, string>;
  error?: string;
}> {
  try {
    const res = await fetch('/api/admin/alias/propuestas', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudieron cargar las propuestas de alias.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Servidor administrativo no disponible.' };
  }
}

export async function approveAliasProposalViaServer(proposalId: string): Promise<{
  success: boolean;
  message?: string;
  propuesta?: AliasProposalRecord;
  error?: string;
}> {
  try {
    const res = await fetch(`/api/admin/alias/propuestas/${encodeURIComponent(proposalId)}/aprobar`, {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo aprobar la propuesta.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Error de conexión al aprobar la propuesta.' };
  }
}

export async function rejectAliasProposalViaServer(
  proposalId: string,
  motivoCategoria: string
): Promise<{
  success: boolean;
  message?: string;
  propuesta?: AliasProposalRecord;
  error?: string;
}> {
  try {
    const res = await fetch(`/api/admin/alias/propuestas/${encodeURIComponent(proposalId)}/rechazar`, {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ motivoCategoria }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return { success: false, error: data?.error || 'No se pudo rechazar la propuesta.' };
    }
    return data;
  } catch {
    return { success: false, error: 'Error de conexión al rechazar la propuesta.' };
  }
}

/**
 * C-02: Obtiene el resumen operativo proyectado de ausencias U.S. a través del servidor
 * (solicitudes propias completas + proyección mínima de cupos de terceros sin motivos ni datos históricos).
 */
export async function fetchOperationalAusenciasUSViaServer(): Promise<{
  success: boolean;
  solicitudes?: any[];
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/ausencias-us/resumen-operativo', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success || !Array.isArray(data.solicitudes)) {
      return { success: false, error: data?.error || 'No se pudo consultar el resumen operativo de ausencias U.S.' };
    }
    return { success: true, solicitudes: data.solicitudes };
  } catch {
    return { success: false, error: 'Error de conexión al consultar ausencias U.S.' };
  }
}

/**
 * Obtiene la clave pública VAPID para registrar notificaciones Web Push RFC 8291/8292 (0 €).
 */
export async function fetchVapidPublicKeyViaServer(): Promise<{
  configured: boolean;
  publicKey: string | null;
}> {
  if (!getAuthSessionToken()) {
    return { configured: false, publicKey: null };
  }
  try {
    const res = await fetch('/api/push/vapid-public-key', {
      method: 'GET',
      headers: buildAuthenticatedHeaders(),
    });
    if (!res.ok) return { configured: false, publicKey: null };
    const data = await res.json();
    return {
      configured: Boolean(data?.configured && data?.publicKey),
      publicKey: typeof data?.publicKey === 'string' ? data.publicKey : null,
    };
  } catch {
    return { configured: false, publicKey: null };
  }
}

/**
 * Registra una suscripción PushSubscription del navegador en el buzón cifrado del servidor.
 */
export async function registerWebPushSubscriptionViaServer(
  subscription: PushSubscriptionJSON
): Promise<{ success: boolean; subscriptionId?: string; error?: string }> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify({ subscription }),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || 'No se pudo registrar la suscripción Web Push.' };
    }
    return { success: true, subscriptionId: data.subscriptionId };
  } catch {
    return { success: false, error: 'Error de conexión al registrar suscripción Web Push.' };
  }
}

/**
 * ADMIN Zero-IAM: sincroniza las proyecciones operativas mínimas desde los datos maestros.
 */
export async function sincronizarIndicesZeroIamAdmin(): Promise<{
  success: boolean;
  directorioCount?: number;
  matriculasCount?: number;
  ausenciasCuposCount?: number;
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/indices/sincronizar', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || 'No se pudieron sincronizar los índices.' };
    }
    return {
      success: true,
      directorioCount: data.directorioCount,
      matriculasCount: data.matriculasCount,
      ausenciasCuposCount: data.ausenciasCuposCount,
    };
  } catch {
    return { success: false, error: 'Error de conexión al sincronizar índices.' };
  }
}

/**
 * ADMIN Zero-IAM: vincula una cuenta heredada con Firebase Auth conservando uid y personaId históricos.
 */
export async function vincularCuentaHeredadaAdmin(params: {
  cuentaUid: string;
  firebaseUid?: string;
  email?: string;
  password?: string;
}): Promise<{
  success: boolean;
  cuentaUidPreservado?: string;
  personaIdPreservado?: string | null;
  error?: string;
}> {
  if (!getAuthSessionToken()) {
    return { success: false, error: 'Sesión no autenticada.' };
  }
  try {
    const res = await fetch('/api/admin/cuentas/vincular-firebase-auth', {
      method: 'POST',
      headers: buildAuthenticatedHeaders(),
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || 'No se pudo vincular la cuenta heredada.' };
    }
    return {
      success: true,
      cuentaUidPreservado: data.cuentaUidPreservado,
      personaIdPreservado: data.personaIdPreservado,
    };
  } catch {
    return { success: false, error: 'Error de conexión al vincular la cuenta heredada.' };
  }
}

