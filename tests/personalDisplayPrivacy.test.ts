import assert from 'node:assert/strict';
import { maskPersonalLabel, personalLabelOnScreen, personalLabelForScheduleOutput } from '../src/utils/personalDisplayPrivacy';

// Valores sintéticos; nunca se alteran los datos originales.
const person = { nombre: 'Nombre Apellido Sintetico', alias: 'Nombre Apellido Sintetico' };
const initial = JSON.stringify(person);
assert.equal(personalLabelOnScreen(person), 'Nom**********************');
assert.equal(personalLabelForScheduleOutput(person), personalLabelOnScreen(person));
assert.equal(personalLabelForScheduleOutput(person, { isVerifiedAdmin: false, isAdminScheduleExport: true }), personalLabelOnScreen(person));
assert.equal(personalLabelForScheduleOutput(person, { isVerifiedAdmin: true, isAdminScheduleExport: false }), personalLabelOnScreen(person));
assert.equal(personalLabelForScheduleOutput(person, { isVerifiedAdmin: true, isAdminScheduleExport: true }), person.nombre);
assert.equal(JSON.stringify(person), initial);

// El alias también puede contener el nombre real y no debe servir de bypass.
assert.equal(personalLabelOnScreen({ nombre: 'Diferente', alias: 'Nombre Sintetico' }), 'Nom*************');
assert.equal(personalLabelForScheduleOutput({ nombre: 'Nombre Sintetico', alias: 'Otro Alias' }, { isVerifiedAdmin: true, isAdminScheduleExport: true }), 'Nombre Sintetico');
// Si no hay nombre completo disponible, la salida no inventa ni expone el alias.
assert.equal(personalLabelForScheduleOutput({ alias: 'Alias Sintetico' }, { isVerifiedAdmin: true, isAdminScheduleExport: true }), 'Ali************');
assert.equal(maskPersonalLabel('Ana'), 'An*');
assert.equal(maskPersonalLabel('Al'), 'A*');
assert.equal(maskPersonalLabel('A'), '*');
assert.equal(maskPersonalLabel('Ángel'), 'Áng**');
assert.equal(maskPersonalLabel('An*'), 'An*');
assert.equal(maskPersonalLabel('Nom******'), 'Nom******');
assert.equal(maskPersonalLabel('Usuario U.S.'), 'Usuario U.S.');
assert.equal(personalLabelOnScreen(null), 'Usuario');
console.log('[PASS] Política aislada de presentación: nombres parcialmente ocultos y excepción explícita de exportación ADMIN.');

// Los formularios de edición no utilizan la máscara como nombre persistente.
const { resolveReplacementName } = await import('../src/utils/personalDisplayPrivacy');
assert.equal(resolveReplacementName('Nombre Original', ''), 'Nombre Original');
assert.equal(resolveReplacementName(' Nombre Existente ', '  '), ' Nombre Existente ');
assert.equal(resolveReplacementName('Nombre Original', '  Nombre Nuevo  '), 'Nombre Nuevo');
assert.equal(resolveReplacementName(null, ''), '');
