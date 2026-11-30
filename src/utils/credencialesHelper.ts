import { Persona, Cuenta, Empleo } from '../types';
import { getApellidoUG } from './ugNomenclatura';
import { buildCanonicalTechnicalEmail } from './authIdentifierHelper';

/**
 * Normaliza el apellido para sugerencia de identificador de usuario (NUNCA usado como contraseña).
 * Remediación R-13 + Unificación Zero-IAM:
 * - Identificador técnico único: `<username_normalizado>@grupo.local`
 * - Nunca incrusta contraseñas ni parámetros personales en URLs.
 */
export const normalizarApellidoParaLogin = (apellidoOrNombre: string): string => {
  if (!apellidoOrNombre) return '';
  const limpio = getApellidoUG(apellidoOrNombre);
  return limpio
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^(rol1|rol2)/g, '')
    .replace(/[^a-z0-9]/g, '');
};

export const getRolSuffixParaLogin = (empleo: Empleo | string): string => {
  const norm = (empleo || '').toUpperCase();
  if (norm === 'ROL 1' || norm === 'ROL1' || norm === '1') {
    return 'rol1';
  }
  return 'rol2';
};

export interface CredencialesGeneradas {
  usernameInicial: string;
  emailInicial: string;
  urlAccesoDirecto: string;
  mensajeWhatsApp: string;
  requiereCambio: boolean;
}

/**
 * Genera el mensaje operativo seguro sin contraseñas en claro ni parámetros ?p=<personaId> (R-13).
 * En arquitectura Zero-IAM, la URL de acceso es siempre limpia (`#login`), sin tokens ni contraseñas,
 * y las credenciales temporales de primer acceso solo se entregan de forma separada y controlada.
 */
export const getCredencialesParaPersona = (
  persona: Persona,
  cuenta?: Cuenta | null,
  inviteToken?: string
): CredencialesGeneradas => {
  const cleanApellido = normalizarApellidoParaLogin(persona.nombre);
  const rolSuffix = getRolSuffixParaLogin(persona.empleo);
  const usernameInicial = (cuenta?.username || `${cleanApellido}${rolSuffix}`).trim().toLowerCase();
  const emailInicial = buildCanonicalTechnicalEmail(usernameInicial);

  const baseUrl =
    typeof window !== 'undefined'
      ? window.location.origin + window.location.pathname
      : 'https://copia-ug-y-us.vercel.app/';

  // Nunca incrustar ?p=<personaId> ni contraseñas en URLs (R-13)
  const urlAccesoDirecto = inviteToken
    ? `${baseUrl}#alta?token=${encodeURIComponent(inviteToken)}`
    : baseUrl;

  const unidadTexto = persona.grupo === 'US_SEGURIDAD' ? 'U.S.' : 'U.G.';
  const rolTexto = persona.empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2';
  const nombreDisplay = persona.nombre.toUpperCase();

  const mensajeWhatsApp = inviteToken
    ? `Hola ${nombreDisplay} (${rolTexto} · ${unidadTexto}), aquí tienes tu invitación personal de un solo uso (válida 24h) para activar tu acceso al Portal de Cuadrantes:

Enlace seguro de activación:
${urlAccesoDirecto}

Al abrir el enlace podrás definir una contraseña segura personal (mínimo 12 caracteres con mayúsculas, minúsculas, número y símbolo). No compartas este enlace con terceros.`
    : `Hola ${nombreDisplay} (${rolTexto} · ${unidadTexto}), puedes acceder al Portal de Cuadrantes en:

${urlAccesoDirecto}

Nombre de usuario: ${usernameInicial}

Introduce tu nombre de usuario y tu contraseña (en tu primer acceso con contraseña temporal, la aplicación te pedirá establecer tu contraseña personal definitiva de al menos 12 caracteres).`;

  const requiereCambio = cuenta ? cuenta.requiereCambioCredenciales !== false : true;

  return {
    usernameInicial,
    emailInicial,
    urlAccesoDirecto,
    mensajeWhatsApp,
    requiereCambio,
  };
};
