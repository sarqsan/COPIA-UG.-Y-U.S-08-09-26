/**
 * En 6c17fe0 el cambio inicial bloqueaba a usuarios, no a administradores.
 * Conservar el indicador almacenado sin modificarlo: este helper solo decide
 * si se interrumpe la sesión, no cambia contraseñas, cuentas ni vínculos.
 * Ante un rol desconocido se conserva el bloqueo.
 */
export function requiresInitialCredentialChange(account?: {
  rol?: string | null;
  requiereCambioCredenciales?: boolean | null;
} | null): boolean {
  return account?.rol !== 'ADMIN' && account?.requiereCambioCredenciales === true;
}
