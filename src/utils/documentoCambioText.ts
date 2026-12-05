import type { DocumentoCambioFirmado } from '../types';
import { maskPersonalLabel } from './personalDisplayPrivacy';

/** Copia informativa: redacta etiquetas y no modifica la diligencia original. */
export function generarCopiaCambioTexto(
  doc: DocumentoCambioFirmado,
  nombreVisibleA: string,
  nombreVisibleB: string,
  nombreVisibleAdmin: string,
): string {
  nombreVisibleA = maskPersonalLabel(nombreVisibleA) || 'Usuario';
  nombreVisibleB = maskPersonalLabel(nombreVisibleB) || 'Usuario';
  nombreVisibleAdmin = maskPersonalLabel(nombreVisibleAdmin) || 'Administración';
  return `================================================================================
PORTAL DE PERSONAL • UNIDAD DE GESTIÓN (U.G.)
DILIGENCIA DE AUTORIZACIÓN DE CAMBIO DE SERVICIO / IMAGINARIA
================================================================================
CÓDIGO CSV: ${doc.codigoVerificacion}
FECHA EMISIÓN: ${new Date(doc.fechaEmision).toLocaleString('es-ES')}
REF DOCUMENTO: ${doc.id}

1. DATOS DEL SERVICIO Y PERSONAL INTERVINIENTE:
--------------------------------------------------------------------------------
SOLICITANTE (Cede el servicio):
- Alias: ${nombreVisibleA}
- Rol: ${doc.personaA.empleo} | Grupo: ${doc.personaA.grupo}
- Fecha cedida: ${doc.fechaServicioA}

DESTINATARIO (Realiza el servicio):
- Alias: ${nombreVisibleB}
- Rol: ${doc.personaB.empleo} | Grupo: ${doc.personaB.grupo}
- Devolución acordada: ${doc.fechaServicioB ? `${doc.fechaServicioB}` : 'Sin devolución fijada'}

MOTIVO DECLARADO:
${doc.motivo ? 'Motivo omitido en esta copia' : 'Sin motivo registrado'}

2. REGISTRO DE FIRMAS ELECTRÓNICAS Y RESOLUCIÓN DE ADMINISTRACIÓN:
--------------------------------------------------------------------------------
${doc.personaA.firma ? '[x]' : '[ ]'} FIRMA SOLICITANTE: ${nombreVisibleA} (Fecha: ${new Date(doc.personaA.fechaFirma).toLocaleString('es-ES')})
${doc.personaB.firma ? '[x]' : '[ ]'} CONFORMIDAD COMPAÑERO: ${nombreVisibleB} (Fecha: ${new Date(doc.personaB.fechaFirma).toLocaleString('es-ES')})
${doc.autorizacionAdmin.firma ? '[x]' : '[ ]'} AUTORIZACIÓN ADMINISTRACIÓN: ${nombreVisibleAdmin} (Fecha: ${new Date(doc.autorizacionAdmin.fechaAutorizacion).toLocaleString('es-ES')})
    ESTADO: AUTORIZADO Y RATIFICADO EN CUADRANTE

================================================================================
Copia informativa con datos parcialmente ocultos. Consulte la constancia original para su verificación.
================================================================================`;
}
