import crypto from 'node:crypto';
import { FirestoreRestClient, FirestoreRestError, type FirestoreRestWriteOp } from './firestoreRestClient.js';
import { getZeroIamAuthContext } from './firebaseRequestContext.js';
import { validarDatosContextoAcuerdo } from './confirmarAcuerdoCambio.js';
import { crearAceptacionAcuerdo, datosAcuerdoCambio, huellaAcuerdoCambio, verificarAceptacionAcuerdo, type ParteAcuerdo } from './aceptacionAcuerdoCambio.js';

type Identidad = { solicitudId: string; cuentaUid: string; firebaseUid: string };
const esId = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200 && !x.includes('/') && x !== '.' && x !== '..';
type Read = Awaited<ReturnType<FirestoreRestClient['getDocument']>>;
function verify(path: string, doc: Read): FirestoreRestWriteOp {
  if (doc.exists && !doc.updateTime) throw new Error('No se puede verificar la versión del documento.');
  return { type: 'verify', docPath: path, precondition: doc.exists ? { updateTime: doc.updateTime } : { exists: false } };
}

/** Confirmación condicionada a la versión de TODOS los documentos leídos. */
export function acuerdoCambioZeroIam(rest: FirestoreRestClient, params: Identidad): Promise<{ terminos: ReturnType<typeof datosAcuerdoCambio>; huellaAcuerdo: string; parte: ParteAcuerdo; confirmado: boolean }>;
export function acuerdoCambioZeroIam(rest: FirestoreRestClient, params: Identidad, huellaMostrada: string): Promise<{ parte: ParteAcuerdo; huellaAcuerdo: string }>;
export async function acuerdoCambioZeroIam(rest: FirestoreRestClient, params: Identidad, huellaMostrada?: string) {
  const ctx = getZeroIamAuthContext();
  if (!ctx || ctx.firebaseUid !== params.firebaseUid || ctx.cuentaUid !== params.cuentaUid ||
      !esId(params.firebaseUid) || !esId(params.cuentaUid) || !esId(params.solicitudId)) throw new Error('Identidad inválida.');
  if (huellaMostrada !== undefined && !/^[a-f0-9]{64}$/.test(huellaMostrada)) throw new Error('Huella inválida.');
  const token = ctx.firebaseIdToken;
  const solPath = `solicitudes_cambio/${params.solicitudId}`;
  // ABORTED/FAILED_PRECONDITION/ALREADY_EXISTS rechazan el commit atómico.
  // Los errores de red se notifican sin volver a emitir un posible commit.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const cuentaPath = `cuentas/${params.cuentaUid}`;
      const [sol, cuenta] = await Promise.all([rest.getDocument(solPath, token), rest.getDocument(cuentaPath, token)]);
      if (!sol.exists || !cuenta.exists || !esId(cuenta.data.personaId)) throw new Error('Solicitud o cuenta no disponible.');
      const checks = [verify(solPath, sol), verify(cuentaPath, cuenta)];
      if (params.firebaseUid !== params.cuentaUid) {
        const directPath = `cuentas/${params.firebaseUid}`;
        const linkPath = `auth_links/${params.firebaseUid}`;
        const [direct, link] = await Promise.all([rest.getDocument(directPath, token), rest.getDocument(linkPath, token)]);
        if (direct.exists || !link.exists || link.data.cuentaUid !== params.cuentaUid || link.data.activo === false) throw new Error('Vínculo inválido.');
        checks.push(verify(directPath, direct), verify(linkPath, link));
      }
      const personaPath = `personas/${cuenta.data.personaId}`;
      const persona = await rest.getDocument(personaPath, token);
      const { sol: solicitud, ahora, parte } = validarDatosContextoAcuerdo(params, sol.id, sol.data, cuenta.data, persona.exists ? persona.data : undefined);
      checks.push(verify(personaPath, persona));
      const key = parte === 'SOLICITANTE' ? 'solicitante' : 'destinatario';
      const currentPath = `${solPath}/aceptaciones_acuerdo/${key}`;
      const current = await rest.getDocument(currentPath, token);
      const confirmado = current.exists && current.data.cuentaUid === params.cuentaUid && verificarAceptacionAcuerdo(solicitud, parte, current.data, ahora);
      const huella = huellaAcuerdoCambio(solicitud);
      if (huellaMostrada === undefined) return { terminos: datosAcuerdoCambio(solicitud), huellaAcuerdo: huella, parte, confirmado };
      if (huella !== huellaMostrada) throw new Error('Los términos han cambiado.');
      const currentCondition = verify(currentPath, current).precondition;
      if (confirmado) {
        await rest.commitWrites([...checks, verify(currentPath, current)], token);
        return { parte, huellaAcuerdo: huella };
      }
      const aceptacion = crearAceptacionAcuerdo(solicitud, parte, cuenta.data.personaId, params.cuentaUid, ahora);
      const historyId = crypto.randomUUID();
      await rest.commitWrites([
        ...checks,
        { type: 'set', docPath: currentPath, data: aceptacion, precondition: currentCondition },
        { type: 'create', docPath: `${solPath}/historial_aceptaciones_acuerdo/${historyId}`, data: { id: historyId, ...aceptacion } },
      ], token);
      return { parte, huellaAcuerdo: huella };
    } catch (error) {
      if (error instanceof FirestoreRestError && ['ABORTED', 'FAILED_PRECONDITION', 'ALREADY_EXISTS'].includes(error.firestoreCode) && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error('No se pudo completar la operación.');
}
