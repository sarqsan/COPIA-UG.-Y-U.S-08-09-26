import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CuadranteUSTableView } from '../src/components/cuadrante/CuadranteUSTableView';
import { CuadranteUSEdicionManualModal } from '../src/components/cuadrante/CuadranteUSEdicionManualModal';
import { CuadranteUSMetricasPanel } from '../src/components/cuadrante/CuadranteUSMetricasPanel';

const persona = { id: 'persona-sintetica', nombre: 'Nombre Completo Sintetico', alias: 'Alias Completo Sintetico', empleo: 'ROL 1', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true, ordenRotacion: 1 } as any;
const slot = { personaIdOriginal: persona.id, personaIdReal: persona.id, estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO' };
const servicio = { id: 'servicio-sintetico', fecha: '2026-11-02', esLaborable: true, esFinDeSemana: false,
  diurno: { titulares: [slot] }, nocturno: { titulares: [] }, imaginaria: null,
  presentes: [slot], ausencias: [{ personaId: persona.id, personaNombre: persona.nombre, tipo: 'V', motivo: `Motivo de ${persona.nombre}` }] } as any;
const cuadrante = { id: 'cuadrante-sintetico', horasMaximasPeriodo: 7 } as any;
const before = JSON.stringify({ persona, servicio });
const comprobar = (html: string) => {
  assert.ok(!html.includes(persona.nombre), 'No debe renderizar el nombre completo');
  assert.ok(!html.includes(persona.alias), 'El alias puede coincidir con un nombre y tampoco debe aparecer completo');
  assert.ok(html.includes('Ali*********************') || html.includes('Nom**********************'), 'Debe haber una etiqueta parcialmente oculta');
};
for (const isAdmin of [true, false, undefined]) {
  comprobar(renderToStaticMarkup(React.createElement(CuadranteUSTableView, { cuadrante, serviciosUS: [servicio], personasUS: [persona], isAdmin })));
}
const persona2 = { ...persona, id: 'otra-persona-sintetica', nombre: 'Nombre Completo Distinto', alias: persona.alias, ordenRotacion: 2 };
const htmlModal = renderToStaticMarkup(React.createElement(CuadranteUSEdicionManualModal, { servicio, personasUS: [persona, persona2], onClose: () => {}, onSave: () => {} }));
comprobar(htmlModal);
assert.ok(htmlModal.includes('Motivo registrado; oculto en pantalla'), 'El texto libre histórico no debe exponerse en el modal');
assert.ok(htmlModal.includes('Ali********************* (2)'), 'Las colisiones visuales se distinguen sin revelar datos adicionales');
assert.ok(htmlModal.includes('value="persona-sintetica"') && htmlModal.includes('value="otra-persona-sintetica"'), 'La selección conserva identificadores originales');
const met = { personaId: persona.id, nombre: persona.nombre, empleo: persona.empleo, ordenRotacion: 1, horasServicios: 0, totalHorasComputables: 0, diferenciaHorasRespectoMaximo: 0 };
comprobar(renderToStaticMarkup(React.createElement(CuadranteUSMetricasPanel, { metricas: { detallePorPersona: { [persona.id]: met } } as any, personas: [persona] })));
assert.equal(JSON.stringify({ persona, servicio }), before, 'El renderizado no puede modificar los datos originales');
console.log('[PASS] Vistas U.S. sintéticas: etiquetas parcialmente ocultas para ADMIN, usuarios y rol indeterminado.');
