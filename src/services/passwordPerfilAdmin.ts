import {
  activacionInicialCuentaAdmin,
  restablecerPasswordCuentaAdmin,
} from './authClientService';

/** Un solo gesto para el administrador. Solo se intenta el alta si el reset ha
 * confirmado que no existe identidad con contraseña o falta identificador; el alta verifica conflictos. */
export async function guardarPasswordPerfil(
  cuentaUid: string,
  password: string,
  services = { restablecer: restablecerPasswordCuentaAdmin, activar: activacionInicialCuentaAdmin }
): Promise<{ success: boolean; error?: string }> {
  const params = {
    cuentaUid,
    mode: 'MANUAL' as const,
    temporaryPassword: password,
    passwordPermanente: true,
    confirm: true as const,
  };
  const reset = await services.restablecer(params);
  if (reset.success) return { success: true };
  if (reset.code !== 'AUTH_IDENTITY_NOT_FOUND' && reset.code !== 'INVALID_ACCOUNT_USERNAME') {
    return { success: false, error: [reset.error, reset.guidance].filter(Boolean).join(' ') };
  }
  const activation = await services.activar(params);
  return activation.success
    ? { success: true }
    : { success: false, error: [activation.error, activation.guidance].filter(Boolean).join(' ') };
}
