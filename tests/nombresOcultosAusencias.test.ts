import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SolicitarAusenciaUSModal } from '../src/components/ausencias/SolicitarAusenciaUSModal';
import { DetalleDiasConsumidosModal } from '../src/components/ausencias/DetalleDiasConsumidosModal';
import { AdminAusenciasUSModal } from '../src/components/ausencias/AdminAusenciasUSModal';

const persona = { id: 'us-sintetico', nombre: 'NOMBRE COMPLETO SINTETICO', alias: 'ALIAS COMPLETO SINTETICO', empleo: 'ROL 1', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true } as any;
const fecha = `${new Date().getFullYear()}-02-02`;
const solicitud = { id: 'ausencia-sintetica', personaId: persona.id, personaNombre: persona.nombre, tipoAusencia: 'VACACIONES', estado: 'APROBADA', fechaInicio: fecha, fechaFin: fecha, fechasAfectadas: [fecha], motivo: `Motivo de ${persona.nombre}` } as any;
const original = JSON.stringify({ persona, solicitud });
const salidas = [
  renderToStaticMarkup(React.createElement(SolicitarAusenciaUSModal, { persona, onClose: () => {}, onSuccess: () => {} })),
  ...[true, false].map(isAdmin => renderToStaticMarkup(React.createElement(DetalleDiasConsumidosModal, { persona, solicitudes: [solicitud], isOpen: true, isAdmin, onClose: () => {} }))),
  renderToStaticMarkup(React.createElement(AdminAusenciasUSModal, { personasUS: [persona], adminInfo: { uid: 'admin-sintetico', nombre: 'ADMIN' }, onClose: () => {}, onUpdate: () => {} })),
];
for (const html of salidas) {
  assert.ok(!html.includes(persona.nombre), 'No debe mostrarse el nombre completo');
  assert.ok(!html.includes(persona.alias), 'El alias también puede ser identificativo');
}
assert.ok(salidas[1].includes('Motivo registrado; oculto en pantalla'));
assert.equal(JSON.stringify({ persona, solicitud }), original, 'El render no modifica la ficha ni la solicitud');
const adminSrc = fs.readFileSync('src/components/ausencias/AdminAusenciasUSModal.tsx', 'utf8');
assert.ok(adminSrc.includes('motivo: reemplazarMotivo ? editMotivo : undefined'), 'Sin acción explícita se conserva el motivo actualizado por el servicio');
assert.ok(adminSrc.includes('Reemplazar el motivo guardado'));
console.log('[PASS] Solicitud y detalle U.S.: etiquetas ocultas, datos sintéticos intactos y reemplazo explícito.');
