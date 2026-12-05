import crypto from 'node:crypto';
import type { SolicitudCambio } from '../src/types/index.js';
import { canonicalizeServerJson, getCsvHmacSecret } from './securityConfig.js';

export type ParteAcuerdo = 'SOLICITANTE' | 'DESTINATARIO';
export interface AceptacionAcuerdo {
  version: 1;
  solicitudId: string;
  personaId: string;
  cuentaUid: string;
  parte: ParteAcuerdo;
  huellaAcuerdo: string;
  aceptadoEn: string;
  sello: string;
}

/** Solo datos que ambas partes deben acordar; no incluye etiquetas personales. */
export function datosAcuerdoCambio(s: SolicitudCambio) {
  return {
    version: 1, solicitudId: s.id, tipoServicio: s.tipoServicio ?? null,
    cuadranteId: s.cuadranteId, servicioId: s.servicioId, fechaServicio: s.fechaServicio,
    puesto: s.puesto ?? null, slotTipo: s.slotTipo, tipoCambio: s.tipoCambio ?? null, modalidad: s.modalidad ?? null,
    solicitantePersonaId: s.solicitantePersonaId, destinatarioPersonaId: s.destinatarioPersonaId,
    servicioDevolucionId: s.servicioDevolucionId ?? null,
    servicioDevolucionCuadranteId: s.servicioDevolucionCuadranteId ?? null,
    servicioDevolucionFecha: s.servicioDevolucionFecha ?? null,
    servicioDevolucionSlot: s.servicioDevolucionSlot ?? null,
    servicioDevolucionTipo: s.servicioDevolucionTipo ?? null,
    motivo: s.motivo ?? null,
  };
}
export function huellaAcuerdoCambio(s: SolicitudCambio): string {
  return crypto.createHash('sha256').update(canonicalizeServerJson(datosAcuerdoCambio(s)), 'utf8').digest('hex');
}
function mac(data: Omit<AceptacionAcuerdo, 'sello'>): string {
  // Separación de dominio respecto al sellado de documentos.
  return crypto.createHmac('sha256', getCsvHmacSecret()).update('aceptacion-cambio-v1\n' + canonicalizeServerJson(data), 'utf8').digest('hex');
}
/** Uso interno exclusivo de un flujo autenticado de confirmación explícita. */
export function crearAceptacionAcuerdo(s: SolicitudCambio, parte: ParteAcuerdo, personaId: string, cuentaUid: string, aceptadoEn: string): AceptacionAcuerdo {
  if (!s.id || !personaId || !cuentaUid || !Number.isFinite(Date.parse(aceptadoEn)) ||
      (parte === 'SOLICITANTE' ? s.solicitantePersonaId !== personaId : parte === 'DESTINATARIO' ? s.destinatarioPersonaId !== personaId : true)) {
    throw new Error('No se puede emitir una aceptación sin identidad y acuerdo verificables.');
  }
  const data = { version: 1 as const, solicitudId: s.id, personaId, cuentaUid, parte, huellaAcuerdo: huellaAcuerdoCambio(s), aceptadoEn };
  return { ...data, sello: mac(data) };
}

/** Las marcas históricas de texto no prueban que se aceptaron estos términos. */
export function verificarAceptacionAcuerdo(s: SolicitudCambio, parte: ParteAcuerdo, input: unknown, ahora: string): boolean {
  if (!input || typeof input !== 'object') return false;
  const r = input as Partial<AceptacionAcuerdo>;
  const personaId = parte === 'SOLICITANTE' ? s.solicitantePersonaId : s.destinatarioPersonaId;
  if (r.version !== 1 || r.solicitudId !== s.id || r.parte !== parte || r.personaId !== personaId ||
      typeof r.cuentaUid !== 'string' || !r.cuentaUid || r.huellaAcuerdo !== huellaAcuerdoCambio(s) ||
      typeof r.aceptadoEn !== 'string' || !Number.isFinite(Date.parse(r.aceptadoEn)) ||
      !Number.isFinite(Date.parse(ahora)) || Date.parse(r.aceptadoEn) > Date.parse(ahora) ||
      typeof r.sello !== 'string' || !/^[a-f0-9]{64}$/.test(r.sello)) return false;
  const data = { version: 1 as const, solicitudId: r.solicitudId, personaId: r.personaId, cuentaUid: r.cuentaUid,
    parte, huellaAcuerdo: r.huellaAcuerdo, aceptadoEn: r.aceptadoEn };
  const expected = Buffer.from(mac(data), 'hex');
  const supplied = Buffer.from(r.sello, 'hex');
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}
