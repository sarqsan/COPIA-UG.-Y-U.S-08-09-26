import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CrearPatrullaModal } from '../src/components/patrullas/CrearPatrullaModal';
import { SustituirPatrullaModal } from '../src/components/patrullas/SustituirPatrullaModal';
import { PatrullaDetalleModal } from '../src/components/patrullas/PatrullaDetalleModal';

const nombres = ['PERSONA SINTETICA ALFA', 'PERSONA SINTETICA BETA', 'ADMIN SINTETICO GAMMA', 'AUTOR SINTETICO DELTA'];
const personas = [
  { id: 'p-1', nombre: nombres[0], empleo: 'ROL 2', grupo: 'U.G.', activo: true },
  { id: 'p-2', nombre: nombres[1], empleo: 'ROL 2', grupo: 'U.G.', activo: true },
] as any[];
const patrulla = {
  id: 'patrulla-1', numeroSecuencial: 1, fecha: '2026-12-01', hora: '17:00', tipoJornada: 'NOCHE',
  horasComputables: 0, personaId: 'p-1', personaNombre: nombres[0], personaEmpleo: 'ROL 2',
  estado: 'REALIZADA', origenAsignacion: 'MANUAL_ADMIN', creadoPorUid: 'admin-1', creadoPorNombre: nombres[3],
  fechaCreacion: '2026-12-01T12:00:00Z', personaOriginalId: 'p-2', personaOriginalNombre: nombres[1],
  personaOriginalEmpleo: 'ROL 2', personaSustitutaNombre: nombres[0], modificadoPorNombre: nombres[2],
  fechaModificacion: '2026-12-01T12:00:00Z',
} as any;
const adminInfo = { uid: 'admin-1', nombre: nombres[2], rol: 'ADMIN' };
const original = JSON.stringify({ personas, patrulla, adminInfo });
const noop = () => {};
const outputs = [
  renderToStaticMarkup(React.createElement(PatrullaDetalleModal, {
    isOpen: true, onClose: noop, patrulla, puedeGestionar: true, adminInfo, onSustituirClick: noop, onSuccess: noop,
  })),
  renderToStaticMarkup(React.createElement(SustituirPatrullaModal, {
    isOpen: true, onClose: noop, patrulla, personas, patrullasHistoricas: [], adminInfo, cuenta: { rol: 'ADMIN' }, onSuccess: noop,
  })),
  renderToStaticMarkup(React.createElement(CrearPatrullaModal, {
    isOpen: true, onClose: noop, personas, patrullasHistoricas: [], siguienteNumero: 1, adminInfo, cuenta: { rol: 'ADMIN' }, onSuccess: noop,
  })),
];
for (const html of outputs) {
  for (const nombre of nombres) assert.ok(!html.includes(nombre), `Nombre completo visible: ${nombre}`);
}
assert.ok(outputs[0].includes('PER***'), 'El detalle debe presentar una etiqueta parcialmente oculta');
assert.equal(JSON.stringify({ personas, patrulla, adminInfo }), original, 'El render debe conservar nombres e IDs');
console.log('[PASS] Detalle y formularios de patrullas: nombres parcialmente ocultos sin modificar identidades sintéticas.');

// La auditoría histórica puede contener nombres en campos de texto libre.
// Su pantalla y su buscador no deben exponerlos ni modificarlos.
import { PatrullaAuditContenido, coincideFiltroAuditoriaPatrulla } from '../src/components/patrullas/PatrullasAuditModal';
const audit = {
  id: 'audit-sintetico', numeroSecuencial: 731, accion: 'SUSTITUCION',
  usuarioNombre: nombres[2], detalles: `Sustituyó ${nombres[0]} por ${nombres[1]}`,
  motivo: `Petición de ${nombres[3]}`, fecha: '2026-12-01T12:00:00Z',
} as any;
const auditOriginal = JSON.stringify(audit);
const auditHtml = renderToStaticMarkup(React.createElement(PatrullaAuditContenido, { log: audit }));
for (const nombre of nombres) assert.ok(!auditHtml.includes(nombre), 'La auditoría no debe exponer nombres libres');
assert.ok(auditHtml.includes('Motivo libre oculto'));
assert.equal(coincideFiltroAuditoriaPatrulla(audit, nombres[0]), false);
assert.equal(coincideFiltroAuditoriaPatrulla(audit, nombres[3]), false);
assert.equal(coincideFiltroAuditoriaPatrulla(audit, '731'), true);
assert.equal(JSON.stringify(audit), auditOriginal);
console.log('[PASS] Auditoría de patrullas: detalles y motivos libres ocultos también en la búsqueda.');
