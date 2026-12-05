import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { createServerApp } from '../server';
import { sanitizePersonaForUser } from '../src/services/personasService';
import { SolicitarCambioModal } from '../src/components/cambios/SolicitarCambioModal';
import { SelectorTransparenteCandidatosUS } from '../src/components/cambios/SelectorTransparenteCandidatosUS';

async function main() {
  process.env.AUTH_SESSION_SECRET = 'directorio-test-secret-0123456789abcdef';
  process.env.CSV_HMAC_SECRET = 'directorio-test-csv-0123456789abcdef';
  const mk = (id: string, nombre: string, unit: 'US' | 'GUARDIA', extra: any = {}) => ({
    id, nombre, tipoServicio: unit, grupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.', empleo: 'ROL 1', activo: true,
    telefono: '600123456', notas: 'Nota privada', ...extra,
  } as any);
  const personas = [mk('ug-self', 'Solicitante Guardia', 'GUARDIA'), mk('ug-one', 'Mariana Prueba', 'GUARDIA'),
    mk('ug-two', 'Mariana Pruebo', 'GUARDIA'), mk('ug-account', '', 'GUARDIA'),
    mk('ug-duplicada', 'Duplicada Prueba', 'GUARDIA'), mk('ug-short', 'Ana', 'GUARDIA'), mk('ug-account-name', '', 'GUARDIA'), mk('us-self', 'Solicitante Seguridad', 'US'),
    mk('us-one', 'Leonor Prueba', 'US'), mk('us-two', 'Leonor Pruebo', 'US'), mk('us-missing', '', 'US')];
  const account = (uid: string, personaId: string, tipoServicio: 'US' | 'GUARDIA', extra: any = {}) => ({
    uid, id: uid, personaId, tipoServicio, rol: 'USUARIO', activo: true, nombre: 'Cuenta sintetica', username: uid,
    email: `${uid}@example.test`, requiereCambioCredenciales: false, ...extra,
  } as any);
  const accounts = [account('ug-token', 'ug-self', 'GUARDIA'), account('us-token', 'us-self', 'US'),
    account('alias-uid', 'ug-account', 'GUARDIA', { alias: 'Faro Sintetico', aliasPendiente: 'NO PUBLICAR' }),
    account('name-uid', 'ug-account-name', 'GUARDIA', { nombre: 'Fabiana Sintetica' }),
    account('dup-1', 'ug-duplicada', 'GUARDIA', { alias: 'Alias Uno' }),
    account('dup-2', 'ug-duplicada', 'GUARDIA', { alias: 'Alias Dos' })];
  const store = createInMemoryServerStore({ personas, accounts });
  store.isFirebaseAdminReady = true;
  store.verifyNativeFirebaseIdToken = async (token) => {
    const now = Math.floor(Date.now() / 1000);
    if (!['ug-token', 'us-token'].includes(token)) throw new Error('bad token');
    return { uid: token, email: `${token}@example.test`, signInProvider: 'password', authTime: now, issuedAt: now, expiresAt: now + 3600 } as any;
  };
  const { app } = await createServerApp({ store, firebaseClientAuth: true, disableRateLimit: true, enableFrontendMiddleware: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const unit of ['ug', 'us'] as const) {
      const response = await fetch(`${base}/api/personas/directorio-operativo`, { headers: { Authorization: `Bearer ${unit}-token` } });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.ok(body.personas.every((p: any) => p.tipoServicio === (unit === 'us' ? 'US' : 'GUARDIA')));
      const str = JSON.stringify(body);
      for (const secret of ['Mariana Prueba', 'Mariana Pruebo', 'Leonor Prueba', 'Leonor Pruebo', '600123456', 'Nota privada', 'NO PUBLICAR', '@example.test']) assert.ok(!str.includes(secret), secret);
      const clientPeople = body.personas.map((p: any) => sanitizePersonaForUser(p, `${unit}-self`));
      if (unit === 'ug') {
        assert.equal(body.directorioDegradadoCount, 0);
        assert.equal(clientPeople.find((p: any) => p.id === 'ug-account').alias, 'Faro Sintetico');
        assert.equal(clientPeople.find((p: any) => p.id === 'ug-duplicada').alias, undefined);
        assert.equal(body.personas.find((p: any) => p.id === 'ug-short').nombre, 'An*');
        assert.ok(body.personas.find((p: any) => p.id === 'ug-account-name').nombre.startsWith('Fab'));
        assert.ok(!str.includes('Fabiana Sintetica'));
        assert.ok(clientPeople.find((p: any) => p.id === 'ug-one').nombre.startsWith('Mar'));
        const servicio = (id: string, fecha: string, personaId: string) => ({ id, cuadranteId: 'test-cuadrante', fecha,
          titulares: { rol1: [{ personaIdReal: personaId, personaIdOriginal: personaId }], rol2: [] }, imaginarias: {} });
        const servicios = [servicio('self', '2099-05-01', 'ug-self'), servicio('uno', '2099-05-10', 'ug-one'), servicio('dos', '2099-05-20', 'ug-two')];
        const html = renderToStaticMarkup(React.createElement(SolicitarCambioModal, {
          isOpen: true, onClose: () => {}, cuadranteId: 'test-cuadrante', currentPersona: clientPeople.find((p: any) => p.id === 'ug-self'),
          personas: clientPeople, servicios: servicios as any, preselectedServicioId: 'self', onSuccess: () => {},
        }));
        assert.ok(html.includes('value="ug-one"') && html.includes('value="ug-two"'), 'ambas personas U.G. son seleccionables');
        assert.ok(html.includes('Mar') && html.includes('(2)'), 'máscaras idénticas diferenciadas');
        assert.ok(!html.includes('Mariana Prueba') && !html.includes('Mariana Pruebo'));

      } else {
        assert.equal(body.directorioDegradadoCount, 1, 'identidad ausente es señalada');
        const candidates = clientPeople.filter((p: any) => p.id === 'us-one' || p.id === 'us-two');
        const html = renderToStaticMarkup(React.createElement(SelectorTransparenteCandidatosUS, {
          modalidad: 'CAMBIO_INDIVIDUAL', resultado: { compatibles: candidates.map((persona: any) => ({ persona, serviciosViables: [] })), sinReciprocidad: [], incompatibles: [], totalEvaluados: 2 } as any,
          destinatarioSeleccionadoId: 'us-one', onSelectDestinatario: () => {},
        }));
        assert.ok(html.includes('Leo') && html.includes('(1)') && html.includes('(2)'));
        assert.ok(!html.includes('Leonor Prueba') && !html.includes('Leonor Pruebo'));
      }
    }
    const original = store.listAccountIdentityHints!;
    store.listAccountIdentityHints = async () => { throw new Error('Fallo sintetico de lectura privada'); };
    const failed = await fetch(`${base}/api/personas/directorio-operativo`, { headers: { Authorization: 'Bearer ug-token' } });
    assert.notEqual(failed.status, 200, 'un fallo de lectura no se convierte en directorio completo');
    assert.ok(!(await failed.text()).includes('Fallo sintetico de lectura privada'));
    store.listAccountIdentityHints = original;
    assert.equal((await store.getPersonaById('ug-one'))?.nombre, 'Mariana Prueba', 'lectura sin alterar datos fuente');
    const anonymous = await fetch(`${base}/api/personas/directorio-operativo`);
    assert.equal(anonymous.status, 401);
  } finally { server.closeAllConnections?.(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  console.log('[PASS] Directorio Admin: identidades sintéticas, aislamiento, duplicados y selectores U.G./U.S.');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
