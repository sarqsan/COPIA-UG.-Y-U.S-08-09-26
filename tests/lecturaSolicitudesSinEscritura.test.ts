import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

// Protección estática de esta ruta de lectura. No sustituye una prueba de
// concurrencia ni garantiza frescura/completitud de la caché.
const path = 'src/services/cambiosService.ts';
const source = ts.createSourceFile(path, fs.readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
let reader: ts.ArrowFunction | undefined;
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'getSolicitudesCambio' && node.initializer && ts.isArrowFunction(node.initializer)) reader = node.initializer;
  ts.forEachChild(node, visit);
}
visit(source);
assert.ok(reader, 'Debe existir getSolicitudesCambio');
const forbidden = new Set(['setDoc', 'updateDoc', 'addDoc', 'deleteDoc', 'writeBatch', 'runTransaction']);
function check(node: ts.Node) {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    assert.ok(!forbidden.has(node.expression.text), `Una lectura no debe llamar ${node.expression.text}`);
  }
  ts.forEachChild(node, check);
}
check(reader);
console.log('PASS: la lectura de solicitudes no llama directamente a operaciones de escritura Firestore');
