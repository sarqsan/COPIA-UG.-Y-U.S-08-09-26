import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PersonaTable } from '../src/components/personal/PersonaTable';
import { PersonaFormModal } from '../src/components/personal/PersonaFormModal';
import { CuentaTable } from '../src/components/cuentas/CuentaTable';
import { CuentaModal } from '../src/components/cuentas/CuentaModal';

const persona = { id: 'sintetico-p1', nombre: 'Nombre Completo Sintetico', alias: 'Alias Completo Sintetico', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true, telefono: '', fechaCreacion: '', fechaActualizacion: '' } as any;
const cuenta = { uid: 'sintetico-u1', id: 'sintetico-u1', personaId: persona.id, nombre: persona.nombre, username: 'usuario-test', email: 'test@example.invalid', rol: 'USUARIO', activo: true } as any;
const before = JSON.stringify({ persona, cuenta });
const personaTable = renderToStaticMarkup(React.createElement(PersonaTable, { personas: [persona], cuentas: [cuenta], onOpenDetail: () => {}, onEdit: () => {}, onToggleActive: () => {}, onOpenWhatsApp: () => {} }));
const cuentaTable = renderToStaticMarkup(React.createElement(CuentaTable, { cuentas: [cuenta], personas: [persona], onToggleActive: () => {}, onEditCuenta: () => {}, onDeleteCuenta: () => {} }));
const personaForm = renderToStaticMarkup(React.createElement(PersonaFormModal, { isOpen: true, personaEditar: persona, onClose: () => {}, onSave: async () => {} }));
const cuentaForm = renderToStaticMarkup(React.createElement(CuentaModal, { isOpen: true, cuentaToEdit: cuenta, personas: [persona], onClose: () => {}, onSave: async () => {} }));
for (const [label, html] of Object.entries({ personaTable, cuentaTable, personaForm, cuentaForm })) {
  assert.ok(!html.includes(persona.nombre), `${label} no debe mostrar el nombre completo`);
  assert.ok(!html.includes(persona.alias), `${label} no debe mostrar un alias completo que podría coincidir con un nombre`);
}
assert.ok(!personaForm.includes('id="input-persona-nombre"'), 'El reemplazo se habilita solo por acción explícita');
assert.ok(!cuentaForm.includes('id="input-cuenta-nombre"'), 'El reemplazo se habilita solo por acción explícita');
assert.ok(personaForm.includes('Reemplazar el nombre guardado'));
assert.ok(cuentaForm.includes('Reemplazar el nombre guardado'));
assert.equal(JSON.stringify({ persona, cuenta }), before, 'Renderizar no modifica los datos originales');
console.log('[PASS] Tablas y formularios ADMIN sintéticos ocultan nombres y no modifican identidades.');

import { AdminDashboardPage, nombreVisibleAdminDash } from '../src/pages/AdminDashboardPage';
import { PersonaDetailPage } from '../src/pages/PersonaDetailPage';
const audit = { id: 'sintetico-log', personaId: persona.id, personaNombre: persona.nombre, adminNombre: 'ADMIN SINTETICO COMPLETO', detalles: `Detalle ${persona.nombre}`, accion: 'MODIFICAR_PERSONA', timestamp: '2026-01-01T00:00:00Z' } as any;
const extendPersona = { ...persona, notas: `Nota ${persona.nombre}` };
const noop = () => {};
const noopAsync = async () => {};
const detail = renderToStaticMarkup(React.createElement(PersonaDetailPage, { persona: extendPersona, cuentas: [cuenta], auditLogs: [audit], onBack: noop, onUpdatePersona: noopAsync, onTogglePersonaActive: noopAsync, onToggleCuentaActive: noopAsync, onCreateCuentaForPersona: noopAsync }));
const stats = { totalPersonal: 1, personalActivo: 1, personalInactivo: 0, rol1Activos: 1, rol2Activos: 0, cuentasActivas: 1, cuentasPendientes: 0, cuentasDesactivadas: 0, totalCuentas: 1 };
const dashboard = renderToStaticMarkup(React.createElement(AdminDashboardPage, { personas: [extendPersona], cuentas: [cuenta], stats, recentLogs: [audit], onSelectTab: noop, onOpenNewPersonaModal: noop, adminInfo: { uid: 'synthetic', nombre: 'ADMIN SINTETICO COMPLETO' } }));
for (const [label, html] of Object.entries({ detail, dashboard })) {
  for (const nombre of [persona.nombre, persona.alias, audit.adminNombre]) assert.ok(!html.includes(nombre), `${label} revela ${nombre}`);
}
assert.notEqual(nombreVisibleAdminDash([persona], persona.id, '', false), persona.alias);
assert.notEqual(nombreVisibleAdminDash([], 'ausente', persona.nombre, true), persona.nombre);
assert.equal(extendPersona.notas, `Nota ${persona.nombre}`);
console.log('[PASS] Panel y ficha ADMIN muestran nombres parciales y ocultan detalles libres.');
