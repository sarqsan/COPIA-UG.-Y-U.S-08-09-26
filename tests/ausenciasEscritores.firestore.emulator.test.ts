// Solo emulador local, datos sintéticos. No se conectan recursos reales.
import assert from 'node:assert/strict';
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Se requiere emulador local.');
process.env.VITE_USE_FIREBASE_EMULATORS = 'true';
process.env.VITE_FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST!;
process.env.VITE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
const almacenamiento = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => almacenamiento.get(k) ?? null, setItem: (k: string, v: string) => almacenamiento.set(k, v), removeItem: (k: string) => almacenamiento.delete(k) };
async function main() {
  const { db } = await import('../src/firebase/config');
  const { doc, setDoc, getDoc, getDocs, collection, terminate } = await import('firebase/firestore');
  const { confirmarRecepcionAvisoImaginaria, resolverIncidenciaAdmin } = await import('../src/services/ausenciasService');
  const { sincronizarAusenciaEnCuadrantesUS, modificarServicioManual, modificarServicioUSManual } = await import('../src/services/cuadranteService');
  const { resolverSolicitudAusenciaUS, modificarSolicitudAusenciaUS, reintentarSincronizacionAusenciaUS, reintentarSincronizacionesPendientesUS } = await import('../src/services/ausenciasUSService');
  const key = `sintetico-escritores-${Date.now()}`;
  const inc = { id: `${key}-inc`, cuadranteId: `${key}-ug`, servicioId: 'srv', fechaServicio: '2099-01-10', puesto: 'ROL 1',
    tipoAusencia: 'AUSENCIA_SOBREVENIDA', estado: 'COMUNICADA_PENDIENTE_COBERTURA', titularPersonaId: `${key}-titular`,
    titularNombre: 'Sintético', slotTipo: 'rol1_1', imaginariaNotificadaPersonaId: `${key}-imag` };
  await setDoc(doc(db, 'incidencias_ausencia', inc.id), inc);
  const imag = { id: `${key}-imag`, empleo: 'ROL 1', nombre: 'Imaginaria Sintética', activo: true, grupo: 'U.G.', tipoServicio: 'GUARDIA' } as any;
  const [one, two] = await Promise.all([
    confirmarRecepcionAvisoImaginaria({ incidenciaId: inc.id, imaginariaPersona: imag }),
    confirmarRecepcionAvisoImaginaria({ incidenciaId: inc.id, imaginariaPersona: imag }),
  ]);
  assert.equal([one, two].filter(x => x.success).length, 1);
  assert.equal((await getDoc(doc(db, 'incidencias_ausencia', inc.id))).data()?.estado, 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN');
  const notices = await getDocs(collection(db, 'notificaciones'));
  assert.equal(notices.docs.filter(d => d.data().referenciaId === inc.id).length, 2);
  await setDoc(doc(db, 'personas', imag.id), imag);
  await setDoc(doc(db, 'cuadrantes', inc.cuadranteId), { id: inc.cuadranteId, estado: 'CONFIRMADO', tipoServicio: 'GUARDIA', fechaInicio: inc.fechaServicio, fechaFin: inc.fechaServicio });
  await setDoc(doc(db, 'cuadrantes', inc.cuadranteId, 'servicios', inc.servicioId), { id: inc.servicioId, fecha: inc.fechaServicio,
    titulares: { rol1: [{ personaIdReal: inc.titularPersonaId, personaIdOriginal: inc.titularPersonaId }], rol2: [] }, imaginarias: { rol1: { personaIdReal: imag.id } } });
  const ratificacion = await resolverIncidenciaAdmin({ incidenciaId: inc.id, aprobada: true, adminInfo: { uid: 'admin-test', nombre: 'Admin' }, personas: [imag] });
  assert.equal(ratificacion.success, true, ratificacion.message);
  assert.equal((await getDoc(doc(db, 'incidencias_ausencia', inc.id))).data()?.estado, 'RESUELTA_APROBADA');
  assert.equal((await getDoc(doc(db, 'cuadrantes', inc.cuadranteId, 'servicios', inc.servicioId))).data()?.titulares.rol1[0].personaIdReal, imag.id);
  const incDesfasada = { ...inc, id: `${key}-inc-desfasada`, estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN', imaginariaAceptantePersonaId: imag.id };
  await setDoc(doc(db, 'incidencias_ausencia', incDesfasada.id), incDesfasada);
  const stale = await resolverIncidenciaAdmin({ incidenciaId: incDesfasada.id, aprobada: true, adminInfo: { uid: 'admin-test', nombre: 'Admin' }, personas: [imag] });
  assert.equal(stale.success, false);
  assert.match(stale.message, /titular real/i);
  assert.equal((await getDoc(doc(db, 'incidencias_ausencia', incDesfasada.id))).data()?.estado, 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN');
  assert.equal((await getDoc(doc(db, 'cuadrantes', inc.cuadranteId, 'servicios', inc.servicioId))).data()?.titulares.rol1[0].personaIdReal, imag.id);

  const relevo = { id: `${key}-relevo`, nombre: 'Relevo sintético', empleo: 'ROL 1', activo: true, grupo: 'U.G.', tipoServicio: 'GUARDIA' } as any;
  await setDoc(doc(db, 'personas', relevo.id), relevo);
  const cambioUG = await modificarServicioManual({ cuadranteId: inc.cuadranteId, servicioId: inc.servicioId, slotTipo: 'rol1_1',
    nuevaPersonaId: relevo.id, motivo: 'Prueba sintética', personas: [imag, relevo], adminInfo: { uid: 'admin-test', nombre: 'Admin' } });
  assert.equal(cambioUG.success, true, cambioUG.message);
  assert.equal((await getDoc(doc(db, 'cuadrantes', inc.cuadranteId, 'servicios', inc.servicioId))).data()?.titulares.rol1[0].personaIdReal, relevo.id);

  const cid = `${key}-us`; const sid = 'servicio';
  const old = { id: `${key}-aus`, personaId: `${key}-p`, estado: 'APROBADA', tipoAusencia: 'VACACIONES', fechaInicio: '2099-01-10', fechaFin: '2099-01-10', fechasAfectadas: ['2099-01-10'] };
  const nueva = { ...old, tipoAusencia: 'PERMISO', personaNombre: 'Sintético' };
  await setDoc(doc(db, 'cuadrantes', cid), { id: cid, tipoServicio: 'US', estado: 'CONFIRMADO', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' });
  await setDoc(doc(db, 'cuadrantes', cid, 'servicios', sid), { id: sid, fecha: '2099-01-10', diurno: { titulares: [{ personaIdReal: 'permuta-nueva' }] },
    ausencias: [{ personaId: old.personaId, solicitudId: old.id, tipo: 'V' }, { personaId: old.personaId, solicitudId: 'otro', tipo: 'P' }] });
  await setDoc(doc(db, 'ausencias_us', old.id), nueva);
  await sincronizarAusenciaEnCuadrantesUS({ tipoAccion: 'MODIFICAR', solicitudId: old.id, solicitudAnterior: old, solicitudNueva: nueva });
  const srv = (await getDoc(doc(db, 'cuadrantes', cid, 'servicios', sid))).data()!;
  assert.equal(srv.diurno.titulares[0].personaIdReal, 'permuta-nueva');
  assert.equal(srv.ausencias.find((x: any) => x.solicitudId === old.id).tipo, 'P');
  assert.ok(srv.ausencias.some((x: any) => x.solicitudId === 'otro'));
  const personaUS = { id: `${key}-us-p`, nombre: 'Persona US sintética', empleo: 'ROL 1', activo: true, grupo: 'US_SEGURIDAD', tipoServicio: 'US' } as any;
  await setDoc(doc(db, 'personas', personaUS.id), personaUS);
  const baseUS = { ...srv, id: sid, cuadranteId: cid, nocturno: { titulares: [] }, imaginaria: null, presentes: [] };
  await setDoc(doc(db, 'cuadrantes', cid, 'servicios', sid), baseUS);
  const editUS = { ...baseUS, diurno: { titulares: [{ personaIdReal: personaUS.id, personaIdOriginal: 'permuta-nueva' }] }, ultimaActualizacion: '2099-01-01T00:00:00Z' };
  const edited = await modificarServicioUSManual({ cuadranteId: cid, servicioOriginal: baseUS, servicioActualizado: editUS,
    personasUS: [personaUS], adminInfo: { uid: 'admin-test', nombre: 'Admin', rol: 'ADMIN' } });
  assert.equal(edited.success, true, edited.message);
  const staleEdit = await modificarServicioUSManual({ cuadranteId: cid, servicioOriginal: baseUS, servicioActualizado: editUS,
    personasUS: [personaUS], adminInfo: { uid: 'admin-test', nombre: 'Admin', rol: 'ADMIN' } });
  assert.equal(staleEdit.success, false);
  assert.equal((await getDoc(doc(db, 'cuadrantes', cid, 'servicios', sid))).data()?.diurno.titulares[0].personaIdReal, personaUS.id);
  await setDoc(doc(db, 'ausencias_us', old.id), { ...nueva, fechaFin: '2099-01-11' });
  await assert.rejects(sincronizarAusenciaEnCuadrantesUS({ tipoAccion: 'MODIFICAR', solicitudId: old.id, solicitudAnterior: old, solicitudNueva: nueva }), /ausencia cambió/i);
  const solicitud = { id: `${key}-pendiente`, personaId: `${key}-persona`, personaNombre: 'Persona Sintética', estado: 'PENDIENTE_ADMIN',
    tipoAusencia: 'PERMISO', fechaInicio: '2099-03-03', fechaFin: '2099-03-03', fechasAfectadas: ['2099-03-03'], fechaSolicitud: '2099-01-01T00:00:00Z',
    sincronizacionCuadrantePendiente: true, sincronizacionCuadranteUS: { revision: 'antigua-forjada', personaId: `${key}-persona`, fechas: ['2099-01-10'] } };
  await setDoc(doc(db, 'ausencias_us', solicitud.id), solicitud);
  const resolved = await resolverSolicitudAusenciaUS({ solicitudId: solicitud.id, aprobada: true, adminInfo: { uid: 'admin-test', nombre: 'Admin sintético' } });
  assert.equal(resolved.success, true, resolved.message);
  assert.equal((await getDoc(doc(db, 'ausencias_us', solicitud.id))).data()?.estado, 'APROBADA');
  assert.equal((await getDoc(doc(db, 'ausencias_us', solicitud.id))).data()?.sincronizacionCuadrantePendiente, false);
  const revised = await modificarSolicitudAusenciaUS({ solicitudId: solicitud.id, adminInfo: { uid: 'admin-test', nombre: 'Admin sintético', rol: 'ADMIN' },
    fechaInicio: '2099-03-04', fechaFin: '2099-03-04', tipoAusencia: 'PERMISO' });
  assert.equal(revised.success, true, revised.message);
  const confirmada = (await getDoc(doc(db, 'ausencias_us', solicitud.id))).data()!;
  assert.equal(confirmada.fechaInicio, '2099-03-04');
  assert.equal(confirmada.sincronizacionCuadrantePendiente, false);

  // Simula una interrupción después del commit de la ausencia y antes de
  // sincronizar el servicio: el trabajo debe sobrevivir y ser reintentable.
  const trabajo = { revision: 'revision-prueba', personaId: old.personaId, fechas: ['2099-01-10'] };
  await setDoc(doc(db, 'ausencias_us', old.id), { ...nueva, sincronizacionCuadrantePendiente: true, sincronizacionCuadranteUS: trabajo });
  const archivado = `${key}-us-archivado`;
  await setDoc(doc(db, 'cuadrantes', archivado), { id: archivado, tipoServicio: 'US', estado: 'ARCHIVADO', eliminadoLogico: true });
  const historial = { id: sid, fecha: '2099-01-10', ausencias: [{ personaId: old.personaId, solicitudId: old.id, tipo: 'V' }] };
  await setDoc(doc(db, 'cuadrantes', archivado, 'servicios', sid), historial);
  await setDoc(doc(db, 'cuadrantes', cid, 'servicios', sid), { ...baseUS, ausencias: [
    { personaId: old.personaId, solicitudId: old.id, tipo: 'V' },
    { personaId: old.personaId, solicitudId: 'otro', tipo: 'P' },
  ] });
  // Una ausencia histórica sin ID es ambigua: el reintento no debe borrarla
  // ni marcar completada la cola aunque la ausencia principal esté confirmada.
  await setDoc(doc(db, 'cuadrantes', cid, 'servicios', sid), { ...baseUS, ausencias: [
    { personaId: old.personaId, tipo: 'V' }, { personaId: old.personaId, solicitudId: 'otro', tipo: 'P' },
  ] });
  await assert.rejects(reintentarSincronizacionAusenciaUS(old.id), /sin identificador inequívoco/);
  assert.equal((await getDoc(doc(db, 'ausencias_us', old.id))).data()?.sincronizacionCuadrantePendiente, true);
  const todaviaAmbigua = (await getDoc(doc(db, 'cuadrantes', cid, 'servicios', sid))).data()!;
  assert.equal(todaviaAmbigua.ausencias.length, 2);
  // Tras la revisión administrativa, vuelve a ser posible completar.
  await setDoc(doc(db, 'cuadrantes', cid, 'servicios', sid), { ...baseUS, ausencias: [
    { personaId: old.personaId, solicitudId: old.id, tipo: 'V' },
    { personaId: old.personaId, solicitudId: 'otro', tipo: 'P' },
  ] });
  const reparacion = await reintentarSincronizacionesPendientesUS();
  assert.ok(reparacion.completadas >= 1);
  assert.equal((await getDoc(doc(db, 'ausencias_us', old.id))).data()?.sincronizacionCuadrantePendiente, false);
  const servicioReparado = (await getDoc(doc(db, 'cuadrantes', cid, 'servicios', sid))).data()!;
  assert.equal(servicioReparado.ausencias.find((x: any) => x.solicitudId === old.id).tipo, 'P');
  assert.ok(servicioReparado.ausencias.some((x: any) => x.solicitudId === 'otro'));
  assert.equal(servicioReparado.diurno.titulares[0].personaIdReal, 'permuta-nueva');
  assert.deepEqual((await getDoc(doc(db, 'cuadrantes', archivado, 'servicios', sid))).data(), historial, 'La recuperación no modifica cuadrantes archivados');
  assert.equal(await reintentarSincronizacionAusenciaUS(old.id), 'sin-pendiente');
  await setDoc(doc(db, 'ausencias_us', old.id), { ...nueva, estado: 'ANULADA', eliminadoLogico: true,
    sincronizacionCuadrantePendiente: true, sincronizacionCuadranteUS: { ...trabajo, revision: 'revision-anulada' } });
  assert.equal(await reintentarSincronizacionAusenciaUS(old.id), 'completada');
  const servicioAnulado = (await getDoc(doc(db, 'cuadrantes', cid, 'servicios', sid))).data()!;
  assert.ok(!servicioAnulado.ausencias.some((x: any) => x.solicitudId === old.id));
  assert.ok(servicioAnulado.ausencias.some((x: any) => x.solicitudId === 'otro'));
  const allNotices = await getDocs(collection(db, 'notificaciones'));
  assert.equal(allNotices.docs.filter(d => d.data().referenciaId === solicitud.id && d.data().esParaAdmin).length, 2);
  await terminate(db);
  console.log('[PASS] Confirmación concurrente, resolución y sincronización de ausencias.');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
