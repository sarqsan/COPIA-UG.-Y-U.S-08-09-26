// Solo datos sintéticos; jamás conecta a producción.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, getDocs, collection, setDoc, updateDoc, type Firestore } from 'firebase/firestore';
import { crearMotorTransicionFirestore, responderSolicitudCompanero, aceptarContraofertaSolicitante, cancelarSolicitudCambio, resolverSolicitudAdmin } from '../src/services/cambiosService';

async function main() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Emulador local obligatorio');
  const [hostname, port] = host.split(':');
  const env = await initializeTestEnvironment({ projectId: process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test', firestore: { host: hostname, port: Number(port), rules: fs.readFileSync('firestore.rules', 'utf8') } });
  const client = (uid: string) => env.authenticatedContext(uid).firestore() as unknown as Firestore;
  const a = client('synthetic-a');
  const b = client('synthetic-b');
  const other = client('synthetic-other');
  const admin = client('synthetic-admin');
  const ma = crearMotorTransicionFirestore(a), mb = crearMotorTransicionFirestore(b), mo = crearMotorTransicionFirestore(other), mad = crearMotorTransicionFirestore(admin);
  const solicitud = (id: string, tipoServicio = 'GUARDIA') => ({ id, tipoServicio, cuadranteId: 'c', servicioId: 's', fechaServicio: '2099-01-01', puesto: 'ROL 1', slotTipo: 'rol1_1', solicitantePersonaId: 'p-a', destinatarioPersonaId: 'p-b', solicitanteNombre: 'A', destinatarioNombre: 'B', solicitanteGrupo: tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.', destinatarioGrupo: tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.', estado: 'PENDIENTE_COMPAÑERO', fechaSolicitud: new Date().toISOString(), fechaExpiracion: '2099-01-01T00:00:00.000Z' });
  const seed = async (data: any) => env.withSecurityRulesDisabled(async (ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, 'solicitudes_cambio', data.id), data));
  const read = async (id: string) => (await getDoc(doc(a, 'solicitudes_cambio', id))).data()!;
  const count = async (id: string) => { let value = 0; await env.withSecurityRulesDisabled(async (ctx) => { value = (await getDocs(collection(ctx.firestore() as unknown as Firestore, 'notificaciones'))).docs.filter(d => d.data().referenciaId === id).length; }); return value; };
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore() as unknown as Firestore;
      for (const [uid, personaId, rol] of [['synthetic-a', 'p-a', 'USUARIO'], ['synthetic-b', 'p-b', 'USUARIO'], ['synthetic-other', 'p-other', 'USUARIO'], ['synthetic-admin', '', 'ADMIN']])
        await setDoc(doc(db, 'cuentas', uid), { uid, personaId, rol, tipoServicio: 'GUARDIA', activo: true });
    });
    await seed(solicitud('race'));
    const [cancel, accept] = await Promise.all([
      cancelarSolicitudCambio({ solicitudId: 'race', personaInfo: { id: 'p-a', nombre: 'A' } }, ma),
      responderSolicitudCompanero({ solicitudId: 'race', aceptada: true, firmaDestinatario: 'firma', personaInfo: { id: 'p-b', nombre: 'B' } }, mb),
    ]);
    assert.equal(Number(cancel.success) + Number(accept.success), 1, 'solo una transición concurrente debe confirmar');
    const state = (await read('race')).estado;
    assert.ok(state === 'CANCELADA' || state === 'PENDIENTE_ADMIN');
    assert.equal(await count('race'), state === 'CANCELADA' ? 0 : 3);

    // Un destinatario no puede modificar la devolución y aceptar en una sola
    // operación, ni un ADMIN alterar unilateralmente los términos acordados.
    await seed({ ...solicitud('manipulada'), servicioDevolucionFecha: '2099-02-01', servicioDevolucionId: 'original', servicioDevolucionSlot: 'rol1_1' });
    await assertFails(updateDoc(doc(b, 'solicitudes_cambio', 'manipulada'), {
      estado: 'PENDIENTE_ADMIN', servicioDevolucionFecha: '2099-03-01',
      firmaDestinatario: 'firma-b', fechaFirmaDestinatario: '2098-01-01T00:00:00Z',
    }));
    assert.equal((await read('manipulada')).estado, 'PENDIENTE_COMPAÑERO');
    await assertFails(updateDoc(doc(admin, 'solicitudes_cambio', 'manipulada'), { servicioDevolucionFecha: '2099-03-01' }));
    await assertFails(setDoc(doc(a, 'solicitudes_cambio', 'firma-ajena'), {
      ...solicitud('firma-ajena'), firmaDestinatario: 'firma-forjada', fechaFirmaDestinatario: '2098-01-01T00:00:00Z',
    }));
    await assertFails(setDoc(doc(admin, 'solicitudes_cambio', 'suplantacion-admin'), solicitud('suplantacion-admin')));

    await seed(solicitud('wrong'));
    const wrong = await responderSolicitudCompanero({ solicitudId: 'wrong', aceptada: true, firmaDestinatario: 'firma', personaInfo: { id: 'p-b', nombre: 'B' } }, mo);
    assert.equal(wrong.success, false); assert.equal((await read('wrong')).estado, 'PENDIENTE_COMPAÑERO'); assert.equal(await count('wrong'), 0);
    await assertFails(updateDoc(doc(a, 'solicitudes_cambio', 'wrong'), { estado: 'PENDIENTE_ADMIN' }));
    await seed({ ...solicitud('expired'), fechaExpiracion: '2001-01-01T00:00:00.000Z' });
    assert.equal((await responderSolicitudCompanero({ solicitudId: 'expired', aceptada: false, personaInfo: { id: 'p-b', nombre: 'B' } }, mb)).success, false);
    assert.equal((await read('expired')).estado, 'PENDIENTE_COMPAÑERO');
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore() as unknown as Firestore;
      await setDoc(doc(db, 'cuadrantes', 'c-dev'), { id: 'c-dev', tipoServicio: 'GUARDIA' });
      await setDoc(doc(db, 'cuadrantes', 'c-dev', 'servicios', 's-dev'), {
        id: 's-dev', cuadranteId: 'c-dev', fecha: '2099-02-01', imaginarias: { rol2: { personaIdOriginal: 'p-other', personaIdReal: 'p-b' } },
      });
    });
    const datosContra = { accion: 'CONTRAOFERTA' as const, contraofertaCuadranteId: 'c-dev', contraofertaServicioId: 's-dev', contraofertaFecha: '2099-02-01', contraofertaSlot: 'imaginaria_rol2' as const, firmaDestinatario: 'firma-b', personaInfo: { id: 'p-b', nombre: 'B' } };
    await seed(solicitud('counter-wrong-slot'));
    const wrongSlot = await responderSolicitudCompanero({ ...datosContra, solicitudId: 'counter-wrong-slot', contraofertaSlot: 'rol1_1' }, mb);
    assert.equal(wrongSlot.success, false); assert.equal((await read('counter-wrong-slot')).estado, 'PENDIENTE_COMPAÑERO'); assert.equal(await count('counter-wrong-slot'), 0);
    await seed(solicitud('counter-stale'));
    await env.withSecurityRulesDisabled(async ctx => updateDoc(doc(ctx.firestore() as unknown as Firestore, 'cuadrantes', 'c-dev', 'servicios', 's-dev'), { 'imaginarias.rol2.personaIdReal': 'p-other' }));
    const stale = await responderSolicitudCompanero({ ...datosContra, solicitudId: 'counter-stale' }, mb);
    assert.equal(stale.success, false); assert.match(stale.message, /ya no está asignado/); assert.equal((await read('counter-stale')).estado, 'PENDIENTE_COMPAÑERO'); assert.equal(await count('counter-stale'), 0);
    await env.withSecurityRulesDisabled(async ctx => updateDoc(doc(ctx.firestore() as unknown as Firestore, 'cuadrantes', 'c-dev', 'servicios', 's-dev'), { 'imaginarias.rol2.personaIdReal': 'p-b' }));
    await seed(solicitud('counter'));
    const counter = await responderSolicitudCompanero({ ...datosContra, solicitudId: 'counter' }, mb);
    assert.equal(counter.success, true, counter.message); assert.equal((await read('counter')).servicioDevolucionTipo, 'IMAGINARIA'); assert.equal((await read('counter')).servicioDevolucionCuadranteId, 'c-dev'); assert.equal(await count('counter'), 1);
    await env.withSecurityRulesDisabled(async ctx => updateDoc(doc(ctx.firestore() as unknown as Firestore, 'cuadrantes', 'c-dev', 'servicios', 's-dev'), { 'imaginarias.rol2.personaIdReal': 'p-other' }));
    const rejectStaleAccept = await aceptarContraofertaSolicitante({ solicitudId: 'counter', firmaSolicitante: 'firma-a', personaInfo: { id: 'p-a', nombre: 'A' } }, ma);
    assert.equal(rejectStaleAccept.success, false); assert.equal((await read('counter')).estado, 'CONTRAOFERTA_COMPAÑERO'); assert.equal(await count('counter'), 1);
    await env.withSecurityRulesDisabled(async ctx => updateDoc(doc(ctx.firestore() as unknown as Firestore, 'cuadrantes', 'c-dev', 'servicios', 's-dev'), { 'imaginarias.rol2.personaIdReal': 'p-b' }));
    const accepted = await aceptarContraofertaSolicitante({ solicitudId: 'counter', firmaSolicitante: 'firma-a', personaInfo: { id: 'p-a', nombre: 'A' } }, ma);
    assert.equal(accepted.success, true, accepted.message); assert.equal(await count('counter'), 2);
    const rejected = await resolverSolicitudAdmin({ solicitudId: 'counter', aprobada: false, adminInfo: { uid: 'synthetic-admin', nombre: 'Admin' }, personas: [] }, mad);
    assert.equal(rejected.success, true, rejected.message); assert.equal((await read('counter')).estado, 'RECHAZADA_ADMIN'); assert.equal(await count('counter'), 4);
    const again = await resolverSolicitudAdmin({ solicitudId: 'counter', aprobada: false, adminInfo: { uid: 'synthetic-admin', nombre: 'Admin' }, personas: [] }, mad);
    assert.equal(again.success, false); assert.equal(await count('counter'), 4);
    await seed({ ...solicitud('us', 'US') });
    // Una cuenta de otra unidad no puede crear avisos U.S.: todo el lote debe rechazarse.
    const failUs = await responderSolicitudCompanero({ solicitudId: 'us', aceptada: true, firmaDestinatario: 'firma', personaInfo: { id: 'p-b', nombre: 'B' } }, mb);
    assert.equal(failUs.success, false); assert.equal((await read('us')).estado, 'PENDIENTE_COMPAÑERO'); assert.equal(await count('us'), 0);
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore() as unknown as Firestore;
      for (const [uid, personaId] of [['us-a', 'p-a'], ['us-b', 'p-b']])
        await setDoc(doc(db, 'cuentas', uid), { uid, personaId, rol: 'USUARIO', tipoServicio: 'US', activo: true });
    });
    const usMotor = crearMotorTransicionFirestore(client('us-b'));
    const usAccepted = await responderSolicitudCompanero({ solicitudId: 'us', aceptada: true, firmaDestinatario: 'firma', personaInfo: { id: 'p-b', nombre: 'B' } }, usMotor);
    assert.equal(usAccepted.success, true, usAccepted.message); assert.equal((await read('us')).estado, 'PENDIENTE_ADMIN'); assert.equal(await count('us'), 3);
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore() as unknown as Firestore;
      await setDoc(doc(db, 'cuadrantes', 'c-us'), { id: 'c-us', tipoServicio: 'US' });
      await setDoc(doc(db, 'cuadrantes', 'c-us', 'servicios', 'srv-us'), { id: 'srv-us', cuadranteId: 'c-us', fecha: '2099-02-02', diurno: { titulares: [{ personaIdReal: 'p-other' }, { personaIdReal: 'p-b' }] }, nocturno: { titulares: [] } });
    });
    await seed(solicitud('us-counter', 'US'));
    const usCounter = await responderSolicitudCompanero({ solicitudId: 'us-counter', accion: 'CONTRAOFERTA', contraofertaCuadranteId: 'c-us', contraofertaServicioId: 'srv-us', contraofertaFecha: '2099-02-02', contraofertaSlot: 'diurno_2', firmaDestinatario: 'firma-b', personaInfo: { id: 'p-b', nombre: 'B' } }, usMotor);
    assert.equal(usCounter.success, true, usCounter.message); assert.equal((await read('us-counter')).servicioDevolucionSlot, 'diurno_2');
    const usCounterAccept = await aceptarContraofertaSolicitante({ solicitudId: 'us-counter', firmaSolicitante: 'firma-a', personaInfo: { id: 'p-a', nombre: 'A' } }, crearMotorTransicionFirestore(client('us-a')));
    assert.equal(usCounterAccept.success, true, usCounterAccept.message); assert.equal(await count('us-counter'), 2);

    console.log('[PASS] Transiciones Firestore: concurrencia, actores, expiración, contraoferta, rechazo admin y rollback por reglas.');
  } finally { await env.cleanup(); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
