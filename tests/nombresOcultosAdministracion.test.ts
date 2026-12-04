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
