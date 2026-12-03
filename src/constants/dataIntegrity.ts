/**
 * Señales de integridad de datos operativos compartidas por servidor y cliente.
 *
 * Una proyección de `/directorio_operativo` puede existir y ser legible pero
 * seguir teniendo una identidad degradada («Usuario U.G.»/«Usuario U.S.»).
 * En ese caso la lectura NO es un éxito funcional: cuadrantes y permutas no
 * pueden presentar esa etiqueta como si fuera un compañero identificado.
 */

/** Código estable, sin PII, de directorio legible pero con identidad degradada. */
export const DIRECTORY_DEGRADED_CODE = 'DIRECTORIO_DEGRADADO';

/** Mensaje seguro para usuario ordinario cuando hay fichas sin identidad utilizable. */
export const DIRECTORY_DEGRADED_MESSAGE =
  'Hay fichas del personal sin identificación válida. Los datos mostrados pueden estar incompletos; reintenta y, si continúa, avisa al administrador.';

/**
 * Versión del contrato de proyecciones. Se incorpora a la clave de
 * mantenimiento ADMIN para que una sesión abierta vuelva a sincronizar tras
 * desplegar una corrección del directorio, sin esperar a una mutación manual.
 */
export const DIRECTORY_PROJECTION_CONTRACT_VERSION = '2026-12-03-identidad-v2';
/**
 * Estado de identidad registrado por la sincronización ADMIN en cada
 * proyección de `directorio_operativo`.
 *
 * - `ok`: la ficha origen tenía alias/nombre utilizable y la proyección lo
 *   refleja (alias o nombre enmascarado).
 * - `sin_datos`: la ficha origen no tenía alias ni nombre. La etiqueta neutra
 *   es legítima y verificada, no una proyección degradada por herencia.
 *
 * Una proyección neutra SIN este campo procede de datos antiguos o de una
 * escritura no verificada: debe tratarse como identidad degradada.
 */
export type ProjectedIdentityState = 'ok' | 'sin_datos';

export const PROJECTED_IDENTITY_STATE_FIELD = 'identidadEstado';
