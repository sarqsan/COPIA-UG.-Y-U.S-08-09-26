import assert from 'node:assert/strict';
import { requiresInitialCredentialChange } from '../src/utils/initialCredentialPolicy';

const admin = { rol: 'ADMIN', requiereCambioCredenciales: true };
const user = { rol: 'USUARIO', requiereCambioCredenciales: true };
const before = JSON.stringify({ admin, user });
assert.equal(requiresInitialCredentialChange(admin), false, 'El ADMIN accede como en el commit histórico');
assert.equal(requiresInitialCredentialChange(user), true, 'El primer acceso de un usuario continúa protegido');
assert.equal(requiresInitialCredentialChange({ rol: 'USUARIO', requiereCambioCredenciales: false }), false);
assert.equal(requiresInitialCredentialChange({ requiereCambioCredenciales: true }), true, 'El rol desconocido no obtiene la excepción ADMIN');
assert.equal(JSON.stringify({ admin, user }), before, 'La política no modifica las cuentas');
console.log('[PASS] Política histórica de primer acceso: ADMIN sin bloqueo; usuario sí; sin mutar datos.');
