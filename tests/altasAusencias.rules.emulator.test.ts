// Altas reales de clientes ordinarios contra el emulador oficial y reglas activas.
import assert from 'node:assert/strict';
import { initializeApp as initWeb } from 'firebase/app';
import { connectFirestoreEmulator, getFirestore as webFirestore, terminate } from 'firebase/firestore';
import { initializeApp as initAdmin, deleteApp } from 'firebase-admin/app';
import { getFirestore as adminFirestore } from 'firebase-admin/firestore';

async function main() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Emulador loopback requerido.');
  const unit = process.argv[2];
  if (unit !== 'UG' && unit !== 'US') throw new Error('Indicar UG o US.');
  const projectId = process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test';
  if (!projectId.startsWith('demo-')) throw new Error('Proyecto sintético requerido.');
  process.env.VITE_USE_FIREBASE_EMULATORS = 'true';
  process.env.VITE_FIRESTORE_EMULATOR_HOST = host;
  process.env.VITE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  const uid = `usuario-${unit.toLowerCase()}-alta`;
  const personaId = `persona-${unit.toLowerCase()}-alta`;
  const app = initWeb({ projectId, apiKey: 'sintetica', appId: 'sintetica' });
  const client = webFirestore(app);
  const [hostname, port] = host.split(':');
  connectFirestoreEmulator(client, hostname, Number(port), { mockUserToken: { sub: uid, user_id: uid } });
  const adminApp = initAdmin({ projectId }, `semilla-alta-${unit}`);
  const store = adminFirestore(adminApp);
  const almacenamiento = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => almacenamiento.get(k) ?? null, setItem: (k: string, v: string) => almacenamiento.set(k, v), removeItem: (k: string) => almacenamiento.delete(k) };
  try {
    await store.collection('cuentas').doc(uid).set({ uid, rol: 'USUARIO', personaId, activo: true, tipoServicio: unit === 'UG' ? 'GUARDIA' : 'US' });
    const persona: any = { id: personaId, nombre: 'Persona sintética', empleo: 'ROL 1', activo: true,
      grupo: unit === 'UG' ? 'U.G.' : 'US_SEGURIDAD', tipoServicio: unit === 'UG' ? 'GUARDIA' : 'US', diasPermisoAsignados: 10 };
    await store.collection('personas').doc(persona.id).set(persona);
    if (unit === 'UG') {
      const imag: any = { id: 'imaginaria-sintetica', nombre: 'Imaginaria sintética', empleo: 'ROL 1', activo: true, grupo: 'U.G.', tipoServicio: 'GUARDIA' };
      await store.collection('personas').doc(imag.id).set(imag);
      const servicio: any = { id: 'srv', cuadranteId: 'cuad', fecha: '2099-03-10', titulares: { rol1: [{ personaIdReal: personaId }], rol2: [] }, imaginarias: { rol1: { personaIdReal: imag.id } } };
      const { comunicarAusencia } = await import('../src/services/ausenciasService');
      const params = { cuadranteId: 'cuad', servicioId: 'srv', fechaServicio: servicio.fecha, titular: persona,
        slotTipo: 'rol1_1' as const, servicioDia: servicio, personas: [persona, imag], todosLosServicios: [servicio] };
      const alta = await comunicarAusencia(params);
      assert.equal(alta.success, true, alta.message);
      assert.ok((await store.collection('incidencias_ausencia').doc(alta.incidencia!.id).get()).exists);
      const avisos = (await store.collection('notificaciones').where('referenciaId', '==', alta.incidencia!.id).get()).docs.map(d => d.data());
      assert.ok(avisos.some(n => n.esParaAdmin === true));
      assert.ok(avisos.some(n => n.destinatarioPersonaId === imag.id));
      const totalIncidencias = (await store.collection('incidencias_ausencia').get()).size;
      const totalAvisos = (await store.collection('notificaciones').get()).size;
      const invalida = await comunicarAusencia({ ...params, titular: { ...persona, id: 'otra-persona' } });
      assert.equal(invalida.success, false, 'No se permite crear una incidencia para otro titular');
      assert.equal((await store.collection('incidencias_ausencia').get()).size, totalIncidencias);
      assert.equal((await store.collection('notificaciones').get()).size, totalAvisos, 'El aviso tampoco se guarda si falla el alta');
    } else {
      const { solicitarAusenciaUS } = await import('../src/services/ausenciasUSService');
      // El resumen de cupo se inyecta porque esta prueba solo levanta Firestore;
      // la escritura, la ausencia y el aviso usan el cliente real con reglas.
      const leerCupoSintetico = async () => [];
      const params = { persona, tipoAusencia: 'PERMISO' as const, fechaInicio: '2099-03-10', fechaFin: '2099-03-10' };
      const alta = await solicitarAusenciaUS(params, undefined, leerCupoSintetico);
      assert.equal(alta.success, true, alta.message);
      assert.ok((await store.collection('ausencias_us').doc(alta.solicitud!.id).get()).exists);
      const avisos = (await store.collection('notificaciones').where('referenciaId', '==', alta.solicitud!.id).get()).docs.map(d => d.data());
      assert.ok(avisos.some(n => n.esParaAdmin === true));
      const totalAusencias = (await store.collection('ausencias_us').get()).size;
      const totalAvisos = (await store.collection('notificaciones').get()).size;
      const invalida = await solicitarAusenciaUS({ ...params, persona: { ...persona, id: 'otra-persona' } }, undefined, leerCupoSintetico);
      assert.equal(invalida.success, false, 'No se permite crear una ausencia para otra persona');
      assert.equal((await store.collection('ausencias_us').get()).size, totalAusencias);
      assert.equal((await store.collection('notificaciones').get()).size, totalAvisos, 'El aviso tampoco se guarda si falla el alta');
    }
    console.log(`[PASS] Reglas oficiales: alta ${unit} y aviso atómicos, sin suplantación.`);
  } finally { await terminate(client); await deleteApp(adminApp); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
