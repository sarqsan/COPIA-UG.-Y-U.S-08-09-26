/** No anuncia una solicitud hasta que el servidor haya aceptado su escritura. */
export async function publicarTrasPersistencia(
  persistir: () => Promise<void>,
  publicarLocalmente: () => void,
): Promise<void> {
  await persistir();
  publicarLocalmente();
}
