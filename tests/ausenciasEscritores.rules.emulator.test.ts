// Operaciones reales del cliente contra el emulador oficial y reglas activas.
// Todo usa proyecto ficticio, token sintético y servidor loopback.
import assert from 'node:assert/strict';
import { initializeApp as initWeb } from 'firebase/app';
import { connectFirestoreEmulator, getFirestore as webFirestore, terminate } from 'firebase/firestore';
import { initializeApp as initAdmin, deleteApp } from 'firebase-admin/app';
import { getFirestore as adminFirestore } from 'firebase-admin/firestore';

async function main() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Se requiere un emulador loopback.');
  process.env.VITE_USE_FIREBASE_EMULATORS = 'true';
  process.env.VITE_FIRESTORE_EMULATOR_HOST = host;
  process.env.VITE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const projectId = process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test';
  if (!projectId.startsWith('demo-')) throw new Error('Se requiere un proyecto sintético demo.');
  const [hostname, port] = host.split(':');
  const app = initWeb({ projectId, apiKey: 'sintetica', appId: 'sintetica' });
  const client = webFirestore(app);
  connectFirestoreEmulator(client, hostname, Number(port), { mockUserToken: { sub: 'admin-escritores', user_id: 'admin-escritores' } });
  const adminApp = initAdmin({ projectId }, 'semilla-escritores');
  const store = adminFirestore(adminApp);
  const almacenamiento = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => almacenamiento.get(k) ?? null, setItem: (k: string, v: string) => almacenamiento.set(k, v), removeItem: (k: string) => almacenamiento.delete(k) };
  try {
    await store.collection('cuentas').doc('admin-escritores').set({ uid: 'admin-escritores', rol: 'ADMIN', activo: true, tipoServicio: 'GUARDIA' });
    const titular = { id: 'ug-titular-reglas', nombre: 'Titular sintético', empleo: 'ROL 1', activo: true, grupo: 'U.G.', tipoServicio: 'GUARDIA' };
    const imaginaria = { id: 'ug-imag-reglas', nombre: 'Imaginaria sintética', empleo: 'ROL 1', activo: true, grupo: 'U.G.', tipoServicio: 'GUARDIA' };
    await Promise.all([titular, imaginaria].map(p => store.collection('personas').doc(p.id).set(p)));
    const master = store.collection('cuadrantes').doc('ug-reglas');
    await master.set({ id: 'ug-reglas', tipoServicio: 'GUARDIA', estado: 'CONFIRMADO', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' });
    await master.collection('servicios').doc('srv').set({ id: 'srv', cuadranteId: 'ug-reglas', fecha: '2099-01-10',
      titulares: { rol1: [{ personaIdReal: titular.id, personaIdOriginal: titular.id }], rol2: [] },
      imaginarias: { rol1: { personaIdReal: imaginaria.id, personaIdOriginal: imaginaria.id } } });
    const incRef = store.collection('incidencias_ausencia').doc('inc-reglas');
    await incRef.set({ id: 'inc-reglas', cuadranteId: 'ug-reglas', servicioId: 'srv', fechaServicio: '2099-01-10',
      puesto: 'ROL 1', tipoAusencia: 'AUSENCIA_SOBREVENIDA', estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN',
      titularPersonaId: titular.id, titularNombre: titular.nombre, slotTipo: 'rol1_1',
      imaginariaNotificadaPersonaId: imaginaria.id, imaginariaAceptantePersonaId: imaginaria.id });
    const { resolverIncidenciaAdmin } = await import('../src/services/ausenciasService');
    const ratificacion = await resolverIncidenciaAdmin({ incidenciaId: 'inc-reglas', aprobada: true, adminInfo: { uid: 'admin-escritores', nombre: 'Admin sintético' }, personas: [titular as any, imaginaria as any] });
    assert.equal(ratificacion.success, true, ratificacion.message);
    assert.equal((await incRef.get()).data()?.estado, 'RESUELTA_APROBADA');
    assert.equal((await master.collection('servicios').doc('srv').get()).data()?.titulares.rol1[0].personaIdReal, imaginaria.id);

    const cUS = store.collection('cuadrantes').doc('us-reglas');
    await cUS.set({ id: 'us-reglas', tipoServicio: 'US', estado: 'CONFIRMADO', fechaInicio: '2099-02-01', fechaFin: '2099-02-01' });
    await cUS.collection('servicios').doc('srv').set({ id: 'srv', cuadranteId: 'us-reglas', fecha: '2099-02-01',
      diurno: { titulares: [{ personaIdReal: 'conservado' }] }, nocturno: { titulares: [] },
      ausencias: [{ personaId: 'p-us-reglas', solicitudId: 'aus-reglas', tipo: 'V' }, { personaId: 'otro', solicitudId: 'otro', tipo: 'P' }] });
    const ausRef = store.collection('ausencias_us').doc('aus-reglas');
    await ausRef.set({ id: 'aus-reglas', personaId: 'p-us-reglas', personaNombre: 'Persona sintética', estado: 'APROBADA',
      tipoAusencia: 'VACACIONES', fechaInicio: '2099-02-01', fechaFin: '2099-02-01', fechasAfectadas: ['2099-02-01'], fechaSolicitud: '2099-01-01T00:00:00Z' });
    const { modificarSolicitudAusenciaUS, eliminarSolicitudAusenciaUS } = await import('../src/services/ausenciasUSService');
    const adminInfo = { uid: 'admin-escritores', nombre: 'Admin sintético', rol: 'ADMIN' };
    const mod = await modificarSolicitudAusenciaUS({ solicitudId: 'aus-reglas', adminInfo, fechaInicio: '2099-02-01', fechaFin: '2099-02-01', tipoAusencia: 'PERMISO' });
    assert.equal(mod.success, true, mod.message);
    assert.equal((await ausRef.get()).data()?.sincronizacionCuadrantePendiente, false, mod.message);
    let srv = (await cUS.collection('servicios').doc('srv').get()).data()!;
    assert.equal(srv.ausencias.find((x: any) => x.solicitudId === 'aus-reglas')?.tipo, 'P');
    assert.equal(srv.diurno.titulares[0].personaIdReal, 'conservado');
    const cancel = await eliminarSolicitudAusenciaUS({ solicitudId: 'aus-reglas', adminInfo });
    assert.equal(cancel.success, true, cancel.message);
    assert.equal((await ausRef.get()).data()?.sincronizacionCuadrantePendiente, false, cancel.message);
    srv = (await cUS.collection('servicios').doc('srv').get()).data()!;
    assert.ok(!srv.ausencias.some((x: any) => x.solicitudId === 'aus-reglas'));
    assert.ok(srv.ausencias.some((x: any) => x.solicitudId === 'otro'));
    console.log('[PASS] Reglas oficiales: ratificación U.G. y modificación/anulación U.S. reales con ADMIN.');
  } finally { await terminate(client); await deleteApp(adminApp); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
