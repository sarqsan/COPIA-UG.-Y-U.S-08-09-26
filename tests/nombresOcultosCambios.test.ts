import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthContext } from '../src/firebase/context';
import { VerDocumentoCambioModal } from '../src/components/cambios/VerDocumentoCambioModal';
import { DetalleAprobacionCambioModal } from '../src/components/cambios/DetalleAprobacionCambioModal';
import { ResponderContraofertaModal } from '../src/components/cambios/ResponderContraofertaModal';
import { SelectorTransparenteCandidatosUS } from '../src/components/cambios/SelectorTransparenteCandidatosUS';
import { generarCopiaCambioTexto } from '../src/utils/documentoCambioText';

const a = { id: 'sintetico-a', nombre: 'NOMBRE LARGO PRIMERO', alias: 'ALIAS LARGO PRIMERO', empleo: 'ROL 1', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true } as any;
const b = { ...a, id: 'sintetico-b', nombre: 'NOMBRE LARGO SEGUNDO', alias: 'ALIAS LARGO SEGUNDO' };
const admin = 'ADMIN LARGO SINTETICO';
const solicitud = { id: 'sintetico-sol', estado: 'APROBADA_ADMIN', solicitantePersonaId: a.id, solicitanteNombre: a.nombre, solicitanteEmpleo: 'ROL 1', solicitanteGrupo: 'US_SEGURIDAD', destinatarioPersonaId: b.id, destinatarioNombre: b.nombre, destinatarioEmpleo: 'ROL 1', destinatarioGrupo: 'US_SEGURIDAD', fechaServicio: '2026-09-01', motivo: `Motivo de ${a.nombre}`, adminResolucionNombre: admin, tipoCambio: 'SERVICIO' } as any;
const doc = { id: 'sintetico-doc', codigoVerificacion: 'CSV-SINTETICO', fechaEmision: '2026-09-01T00:00:00Z', fechaServicioA: '2026-09-01', motivo: `Motivo de ${a.nombre}`, personaA: { ...a, fechaFirma: '2026-09-01T00:00:00Z', firma: 'hash-a' }, personaB: { ...b, fechaFirma: '2026-09-01T00:00:00Z', firma: 'hash-b' }, autorizacionAdmin: { adminNombre: admin, fechaAutorizacion: '2026-09-01T00:00:00Z' } } as any;
const before = JSON.stringify({ a, b, solicitud, doc });
const ctx = { personas: [a, b], isAdmin: true, currentPersona: a } as any;
const render = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(AuthContext.Provider, { value: ctx }, element));
const modales = [
  render(React.createElement(VerDocumentoCambioModal, { isOpen: true, onClose: () => {}, documentoDirecto: doc })),
  render(React.createElement(DetalleAprobacionCambioModal, { isOpen: true, onClose: () => {}, solicitud, adminInfo: { uid: 'sintetico-admin', nombre: admin }, personas: [a, b] })),
  render(React.createElement(ResponderContraofertaModal, { isOpen: true, onClose: () => {}, solicitud, currentPersona: b, servicios: [], onSuccess: () => {} })),
  render(React.createElement(SelectorTransparenteCandidatosUS, { modalidad: 'CAMBIO_INDIVIDUAL', resultado: { compatibles: [{ persona: a, serviciosViables: [] }, { persona: { ...b, alias: a.alias }, serviciosViables: [] }], sinReciprocidad: [], incompatibles: [], totalEvaluados: 2 } as any, destinatarioSeleccionadoId: a.id, onSelectDestinatario: () => {} })),
  generarCopiaCambioTexto(doc, a.nombre, b.nombre, admin),
];
for (const output of modales) {
  for (const secret of [a.nombre, a.alias, b.nombre, b.alias, admin]) assert.ok(!output.includes(secret), `Salida incluye ${secret}`);
  assert.ok(output.includes('ALI') || output.includes('ADM'), 'Se mantiene una etiqueta parcial utilizable');
}
assert.ok(modales[3].includes('(1)') && modales[3].includes('(2)'), 'Los alias enmascarados idénticos se distinguen');
assert.ok(modales[4].includes('Copia informativa con datos parcialmente ocultos'));
assert.ok(modales[4].includes('[ ] AUTORIZACIÓN ADMINISTRACIÓN'), 'No inventa una firma que no consta');
assert.equal(JSON.stringify({ a, b, solicitud, doc }), before, 'La presentación no altera los originales');
console.log('[PASS] Diligencias, respuesta y selector: nombres parcialmente ocultos; datos sintéticos intactos.');
