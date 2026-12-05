// Datos sintéticos; nunca usa credenciales ni recursos de producción.
import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { aprobarCambioTransaccional } from '../server/aprobacionCambioTransaccional';
import { conAislamientoRestauracion } from '../server/aislamientoRestauracion';
import { verifyCambioDocumentIntegrity } from '../server/securityConfig';
import { altaAusenciaUSConCobertura } from '../server/altaAusenciaUSConCobertura';
import { crearAceptacionAcuerdo, huellaAcuerdoCambio } from '../server/aceptacionAcuerdoCambio';
import { confirmarAcuerdoCambio, consultarAcuerdoCambio } from '../server/confirmarAcuerdoCambio';

const host = process.env.FIRESTORE_EMULATOR_HOST || '';
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Solo se permite el emulador Firestore local.');
const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test' }, 'aprobacion-atomica-test');
const db = getFirestore(app);
const actor = { uid: 'atomico-admin', nombre: 'Admin Sintético', firebaseUid: 'atomico-admin' };
const slot = (id: string) => ({ personaIdOriginal: id, personaIdReal: id, empleoRequerido: 'ROL 1', tipoOrigen: 'GENERADO_AUTOMATICO', estadoAsignacion: 'PROGRAMADO' });
async function seed(unit: 'GUARDIA' | 'US', key: string) {
  const prefix = `atomico-${key}`;
  const cid = `${prefix}-cuad`;
  const persona = (id: string) => ({ id: `${prefix}-${id}`, nombre: `Sintético ${id}`, telefono: '', activo: true, grupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.', empleo: 'ROL 1', tipoServicio: unit });
  const batch = db.batch();
  batch.set(db.collection('cuentas').doc(actor.uid), { uid: actor.uid, rol: 'ADMIN', activo: true });
  for (const id of ['a','b','c']) batch.set(db.collection('personas').doc(`${prefix}-${id}`), persona(id));
  batch.set(db.collection('cuadrantes').doc(cid), { id: cid, tipoServicio: unit, estado: 'CONFIRMADO', fechaInicio: '2099-01-09', fechaFin: '2099-01-15' });
  for (let n = 9; n <= 15; n++) {
    const sid = `${prefix}-s${n}`;
    const data = unit === 'US' ? { diurno: { titulares: [slot(n === 10 ? `${prefix}-a` : n === 14 ? `${prefix}-b` : '')] }, nocturno: { titulares: [] }, imaginaria: slot(''), presentes: [] }
      : { titulares: { rol1: [slot(n === 10 ? `${prefix}-a` : n === 14 ? `${prefix}-b` : '')], rol2: [] }, imaginarias: { rol1: slot(''), rol2: slot('') } };
    batch.set(db.collection('cuadrantes').doc(cid).collection('servicios').doc(sid), { id: sid, cuadranteId: cid, fecha: `2099-01-${String(n).padStart(2, '0')}`, ...data });
  }
  const solId = `${prefix}-sol`;
  const sol = { id: solId, estado: 'PENDIENTE_ADMIN', tipoServicio: unit, modalidad: 'PERMUTA', cuadranteId: cid,
    servicioId: `${prefix}-s10`, fechaServicio: '2099-01-10', slotTipo: unit === 'US' ? 'diurno_1' : 'rol1_1', tipoCambio: 'SERVICIO',
    solicitantePersonaId: `${prefix}-a`, destinatarioPersonaId: `${prefix}-b`, firmaSolicitante: 'firma-a', firmaDestinatario: 'firma-b',
    fechaFirmaSolicitante: '2026-01-01T00:00:00Z', fechaFirmaDestinatario: '2026-01-01T00:00:00Z', fechaExpiracion: '2098-12-31T00:00:00Z',
    servicioDevolucionFecha: '2099-01-14', servicioDevolucionId: `${prefix}-s14`, servicioDevolucionSlot: unit === 'US' ? 'diurno_1' : 'rol1_1', servicioDevolucionTipo: 'SERVICIO' };
  const ref = db.collection('solicitudes_cambio').doc(solId);
  batch.set(ref, sol);
  batch.set(ref.collection('aceptaciones_acuerdo').doc('solicitante'), crearAceptacionAcuerdo(sol as any, 'SOLICITANTE', `${prefix}-a`, `${prefix}-uid-a`, '2026-01-01T00:00:00Z'));
  batch.set(ref.collection('aceptaciones_acuerdo').doc('destinatario'), crearAceptacionAcuerdo(sol as any, 'DESTINATARIO', `${prefix}-b`, `${prefix}-uid-b`, '2026-01-01T00:00:00Z'));
  await batch.commit();
  return { cid, solId, prefix };
}
async function clear() {
  for (const name of ['cuadrantes', 'personas', 'cuentas', 'solicitudes_cambio', 'documentos_cambios_firmados', 'notificaciones', 'auditLogs', 'ausencias_us', 'incidencias_ausencia', 'operaciones_criticas']) {
    const snapshot = await db.collection(name).get();
    for (const d of snapshot.docs) {
      if (name === 'cuadrantes') { const sub = await d.ref.collection('servicios').get(); await Promise.all(sub.docs.map(x => x.ref.delete())); }
      if (name === 'solicitudes_cambio') { for (const col of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) { const sub = await d.ref.collection(col).get(); await Promise.all(sub.docs.map(x => x.ref.delete())); } }
      await d.ref.delete();
    }
  }
}
async function main() {
  try {
    // Históricos: los textos de firma por sí solos no bastan. Ambas personas
    // deben confirmar la misma versión; se conservan los recibos anteriores.
    await clear();
    const historic = await seed('US', 'historica');
    const histRef = db.collection('solicitudes_cambio').doc(historic.solId);
    await Promise.all(['solicitante', 'destinatario'].map(key => histRef.collection('aceptaciones_acuerdo').doc(key).delete()));
    const histSol = { ...(await histRef.get()).data()!, id: historic.solId } as any;
    const digest = huellaAcuerdoCambio(histSol);
    await db.collection('cuentas').doc('historic-a').set({ uid: 'historic-a', personaId: `${historic.prefix}-a`, activo: true, rol: 'USUARIO' });
    await db.collection('cuentas').doc('historic-b').set({ uid: 'historic-b', personaId: `${historic.prefix}-b`, activo: true, rol: 'USUARIO' });
    await db.collection('cuentas').doc('historic-other').set({ uid: 'historic-other', personaId: `${historic.prefix}-c`, activo: true, rol: 'USUARIO' });
    await assert.rejects(aprobarCambioTransaccional(db, historic.solId, actor), /nueva confirmación/i);
    await assert.rejects(confirmarAcuerdoCambio(db, { solicitudId: historic.solId, cuentaUid: 'historic-other', firebaseUid: 'historic-other', huellaMostrada: digest }), /no participa/i);
    await assert.rejects(confirmarAcuerdoCambio(db, { solicitudId: historic.solId, cuentaUid: 'historic-a', firebaseUid: 'historic-a', huellaMostrada: '0'.repeat(64) }), /términos han cambiado/i);
    const identityA = { solicitudId: historic.solId, cuentaUid: 'historic-a', firebaseUid: 'historic-a' };
    assert.equal((await consultarAcuerdoCambio(db, identityA)).confirmado, false);
    await confirmarAcuerdoCambio(db, { ...identityA, huellaMostrada: digest });
    await confirmarAcuerdoCambio(db, { ...identityA, huellaMostrada: digest });
    assert.equal((await histRef.collection('historial_aceptaciones_acuerdo').get()).size, 1, 'Un reintento conserva el historial sin duplicados.');
    assert.equal((await consultarAcuerdoCambio(db, identityA)).confirmado, true);
    await histRef.update({ motivo: 'Términos modificados' });
    assert.equal((await consultarAcuerdoCambio(db, identityA)).confirmado, false);
    await assert.rejects(confirmarAcuerdoCambio(db, { ...identityA, huellaMostrada: digest }), /términos han cambiado/i);
    await assert.rejects(aprobarCambioTransaccional(db, historic.solId, actor), /nueva confirmación/i);
    await histRef.update({ motivo: 'Términos modificados de nuevo' });
    const revisedDigest = (await consultarAcuerdoCambio(db, identityA)).huellaAcuerdo;
    await confirmarAcuerdoCambio(db, { ...identityA, huellaMostrada: revisedDigest });
    await assert.rejects(aprobarCambioTransaccional(db, historic.solId, actor), /nueva confirmación/i);
    await confirmarAcuerdoCambio(db, { solicitudId: historic.solId, cuentaUid: 'historic-b', firebaseUid: 'historic-b', huellaMostrada: revisedDigest });
    assert.equal((await histRef.collection('historial_aceptaciones_acuerdo').get()).size, 3);
    await aprobarCambioTransaccional(db, historic.solId, actor);
    assert.equal((await histRef.get()).data()?.estado, 'APROBADA_ADMIN');

    // El turno nocturno del día 10 alcanza el día 11. Una ausencia entonces
    // debe impedir la aprobación sin crear documentos ni notificaciones.
    await clear();
    const night = await seed('US', 'ausencia-dia-siguiente');
    const nightRef = db.collection('solicitudes_cambio').doc(night.solId);
    const nightService = db.collection('cuadrantes').doc(night.cid).collection('servicios').doc(`${night.prefix}-s14`);
    await nightService.update({ 'diurno.titulares': [], 'nocturno.titulares': [slot(`${night.prefix}-b`)] });
    await nightRef.update({ servicioDevolucionSlot: 'nocturno_1' });
    const nightSol = { ...(await nightRef.get()).data()!, id: night.solId } as any;
    await nightRef.collection('aceptaciones_acuerdo').doc('solicitante').set(crearAceptacionAcuerdo(nightSol, 'SOLICITANTE', `${night.prefix}-a`, `${night.prefix}-uid-a`, '2026-01-01T00:00:00Z'));
    await nightRef.collection('aceptaciones_acuerdo').doc('destinatario').set(crearAceptacionAcuerdo(nightSol, 'DESTINATARIO', `${night.prefix}-b`, `${night.prefix}-uid-b`, '2026-01-01T00:00:00Z'));
    await db.collection('ausencias_us').doc('atomico-ausencia-noche').set({ personaId: `${night.prefix}-a`, estado: 'APROBADA', fechaInicio: '2099-01-15', fechaFin: '2099-01-15' });
    await assert.rejects(aprobarCambioTransaccional(db, night.solId, actor), /ausencia/i);
    assert.equal((await nightRef.get()).data()?.estado, 'PENDIENTE_ADMIN');
    assert.equal((await db.collection('documentos_cambios_firmados').get()).size, 0);
    assert.equal((await db.collection('notificaciones').get()).size, 0);
    assert.equal((await nightService.get()).data()?.nocturno.titulares[0].personaIdReal, `${night.prefix}-b`);

    for (const unit of ['GUARDIA', 'US'] as const) {
      await clear();
      const { cid, solId, prefix } = await seed(unit, unit.toLowerCase());
      const concurrent = await Promise.allSettled([aprobarCambioTransaccional(db, solId, actor), aprobarCambioTransaccional(db, solId, actor)]);
      assert.equal(concurrent.filter(x => x.status === 'fulfilled').length, 1, `${unit}: solo un intento puede confirmar`);
      const success = concurrent.find(x => x.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof aprobarCambioTransaccional>>>;
      const sol = (await db.collection('solicitudes_cambio').doc(solId).get()).data()!;
      assert.equal(sol.estado, 'APROBADA_ADMIN'); assert.equal(sol.documentoFirmadoId, success.value.documentoId);
      const doc = (await db.collection('documentos_cambios_firmados').doc(sol.documentoFirmadoId).get()).data()!;
      assert.equal(verifyCambioDocumentIntegrity(doc).valido, true);
      const srvA = (await db.collection('cuadrantes').doc(cid).collection('servicios').doc(`${prefix}-s10`).get()).data()!;
      const srvB = (await db.collection('cuadrantes').doc(cid).collection('servicios').doc(`${prefix}-s14`).get()).data()!;
      const slotA = unit === 'US' ? srvA.diurno.titulares[0] : srvA.titulares.rol1[0];
      const slotB = unit === 'US' ? srvB.diurno.titulares[0] : srvB.titulares.rol1[0];
      assert.equal(slotA.personaIdReal, `${prefix}-b`); assert.equal(slotA.personaIdOriginal, `${prefix}-a`);
      assert.equal(slotB.personaIdReal, `${prefix}-a`); assert.equal(slotB.personaIdOriginal, `${prefix}-b`);
      assert.equal((await db.collection('notificaciones').where('referenciaId', '==', solId).get()).size, 3);
      assert.equal((await db.collection('auditLogs').where('accion', '==', 'APROBAR_PERMUTA').get()).size, 1);

      await clear();
      const failed = await seed(unit, `${unit.toLowerCase()}-error`);
      // Conflicto inmutable preexistente obliga a abortar al confirmar; se
      // comprueba que ninguna de las demás escrituras haya quedado aplicada.
      const crypto = await import('node:crypto');
      const hash = crypto.createHash('sha256').update(failed.solId).digest('hex').slice(0, 32);
      await db.collection('documentos_cambios_firmados').doc(`doc-cambio-${hash}`).create({ id: 'preexistente' });
      await assert.rejects(aprobarCambioTransaccional(db, failed.solId, actor));
      assert.equal((await db.collection('solicitudes_cambio').doc(failed.solId).get()).data()?.estado, 'PENDIENTE_ADMIN');
      const unchanged = (await db.collection('cuadrantes').doc(failed.cid).collection('servicios').doc(`${failed.prefix}-s10`).get()).data()!;
      assert.equal((unit === 'US' ? unchanged.diurno.titulares[0] : unchanged.titulares.rol1[0]).personaIdReal, `${failed.prefix}-a`);
      assert.equal((await db.collection('notificaciones').get()).size, 0);
      assert.equal((await db.collection('auditLogs').get()).size, 0);

      await clear();
      const cross = await seed(unit, `${unit.toLowerCase()}-dos-cuadrantes`);
      const first = db.collection('cuadrantes').doc(cross.cid);
      const second = db.collection('cuadrantes').doc(`${cross.prefix}-cuad2`);
      const batch = db.batch();
      batch.update(first, { fechaFin: '2099-01-12' });
      batch.set(second, { id: second.id, tipoServicio: unit, estado: 'CONFIRMADO', fechaInicio: '2099-01-13', fechaFin: '2099-01-15' });
      for (const n of [13,14,15]) {
        const old = first.collection('servicios').doc(`${cross.prefix}-s${n}`);
        const oldData = (await old.get()).data()!;
        batch.set(second.collection('servicios').doc(old.id), { ...oldData, cuadranteId: second.id });
        batch.delete(old);
      }
      const crossRef = db.collection('solicitudes_cambio').doc(cross.solId);
      const crossSol = { ...(await crossRef.get()).data()!, servicioDevolucionCuadranteId: second.id };
      batch.update(crossRef, { servicioDevolucionCuadranteId: second.id });
      batch.set(crossRef.collection('aceptaciones_acuerdo').doc('solicitante'), crearAceptacionAcuerdo(crossSol as any, 'SOLICITANTE', `${cross.prefix}-a`, `${cross.prefix}-uid-a`, '2026-01-01T00:00:00Z'));
      batch.set(crossRef.collection('aceptaciones_acuerdo').doc('destinatario'), crearAceptacionAcuerdo(crossSol as any, 'DESTINATARIO', `${cross.prefix}-b`, `${cross.prefix}-uid-b`, '2026-01-01T00:00:00Z'));
      await batch.commit();
      const across = await aprobarCambioTransaccional(db, cross.solId, actor);
      assert.deepEqual(new Set(across.cuadrantesAfectados), new Set([first.id, second.id]));
      const returned = (await second.collection('servicios').doc(`${cross.prefix}-s14`).get()).data()!;
      assert.equal((unit === 'US' ? returned.diurno.titulares[0] : returned.titulares.rol1[0]).personaIdReal, `${cross.prefix}-a`);
    }
    // El prototipo de alta mira los puestos actuales en la misma transacción:
    // tras una permuta conserva la ausencia y abre revisión, y si la ausencia
    // se registra primero la aprobación debe rechazar el conflicto.
    await clear();
    const after = await seed('US', 'ausencia-despues');
    await aprobarCambioTransaccional(db, after.solId, actor);
    const afterAbsence = { id: 'ausencia-despues', personaId: `${after.prefix}-b`, estado: 'APROBADA', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' };
    const covered = await altaAusenciaUSConCobertura(db, afterAbsence);
    assert.equal(covered.revisionNecesaria, true);
    assert.ok(covered.afectados.some(x => x.servicioId === `${after.prefix}-s10` && x.puesto === 'diurno_1'));
    assert.equal((await db.collection('ausencias_us').doc(afterAbsence.id).get()).data()?.revisionCoberturaPendiente, true);
    assert.equal((await db.collection('notificaciones').where('referenciaId', '==', afterAbsence.id).get()).size, 1);
    assert.equal((await db.collection('solicitudes_cambio').doc(after.solId).get()).data()?.estado, 'APROBADA_ADMIN');

    await clear();
    const before = await seed('US', 'ausencia-antes');
    await altaAusenciaUSConCobertura(db, { id: 'ausencia-antes', personaId: `${before.prefix}-b`, estado: 'APROBADA', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' });
    await assert.rejects(aprobarCambioTransaccional(db, before.solId, actor), /ausencia|permiso/i);
    assert.equal((await db.collection('solicitudes_cambio').doc(before.solId).get()).data()?.estado, 'PENDIENTE_ADMIN');
    assert.equal((await db.collection('documentos_cambios_firmados').get()).size, 0);

    await clear();
    const together = await seed('US', 'ausencia-simultanea');
    const concurrentAbs = { id: 'ausencia-simultanea', personaId: `${together.prefix}-b`, estado: 'APROBADA', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' };
    const [aprobacion, ausencia] = await Promise.allSettled([
      aprobarCambioTransaccional(db, together.solId, actor), altaAusenciaUSConCobertura(db, concurrentAbs),
    ]);
    assert.equal(ausencia.status, 'fulfilled', 'La ausencia debe registrarse también cuando coincide con una permuta.');
    assert.equal((await db.collection('ausencias_us').doc(concurrentAbs.id).get()).exists, true);
    if (aprobacion.status === 'fulfilled') {
      assert.ok((ausencia as PromiseFulfilledResult<Awaited<ReturnType<typeof altaAusenciaUSConCobertura>>>).value.afectados.some(x => x.servicioId === `${together.prefix}-s10`));
      assert.equal((await db.collection('notificaciones').where('referenciaId', '==', concurrentAbs.id).get()).size, 1);
    } else {
      assert.equal((await db.collection('solicitudes_cambio').doc(together.solId).get()).data()?.estado, 'PENDIENTE_ADMIN');
      assert.equal((await db.collection('documentos_cambios_firmados').get()).size, 0);
    }

    // Carrera contra alta de ausencia que no existía en la consulta inicial.
    // Si la inserción termina antes del commit, aprobar con la instantánea
    // anterior sería inseguro: la transacción debe abortar o volver a leer.
    await clear();
    const race = await seed('US', 'us-carrera-ausencia');
    let ready!: () => void, release!: () => void;
    const snapshotReady = new Promise<void>(r => { ready = r; });
    const releaseTx = new Promise<void>(r => { release = r; });
    let attempts = 0;
    const pending = aprobarCambioTransaccional(db, race.solId, actor, { despuesDeLeer: async () => {
      if (++attempts === 1) { ready(); await releaseTx; }
    }});
    await snapshotReady;
    let inserted = false;
    const writing = db.collection('ausencias_us').doc('atomico-race-ausencia').create({
      personaId: `${race.prefix}-b`, estado: 'APROBADA', fechaInicio: '2099-01-10', fechaFin: '2099-01-10',
    }).then(() => { inserted = true; });
    await new Promise(resolve => setTimeout(resolve, 1000));
    const insertedBeforeRelease = inserted;
    release();
    const approval = await Promise.allSettled([pending]);
    await writing;
    if (insertedBeforeRelease) {
      assert.equal(approval[0].status, 'rejected', 'No se debe confirmar tras el alta concurrente de una ausencia ignorada.');
      assert.equal((await db.collection('solicitudes_cambio').doc(race.solId).get()).data()?.estado, 'PENDIENTE_ADMIN');
      assert.equal((await db.collection('notificaciones').get()).size, 0);
    }
    console.log(`::notice title=Carrera de ausencia::Insertada antes de liberar la transacción: ${insertedBeforeRelease}; aprobación: ${approval[0].status}; reintentos: ${attempts}.`);

    // Dos instancias quedan coordinadas por el documento transaccional, no
    // por un mutex del proceso. La aprobación no puede atravesar una restauración.
    await clear();
    const locked = await seed('US', 'restauracion-activa');
    let notifyLock!: () => void, finishRestore!: () => void;
    const lockEntered = new Promise<void>(r => { notifyLock = r; });
    const finish = new Promise<void>(r => { finishRestore = r; });
    const restoring = conAislamientoRestauracion(db, 'respaldo-sintetico', actor, async () => { notifyLock(); await finish; });
    await lockEntered;
    await assert.rejects(aprobarCambioTransaccional(db, locked.solId, actor), /restauración en curso/i);
    await assert.rejects(altaAusenciaUSConCobertura(db, { id: 'ausencia-durante-restauracion', personaId: `${locked.prefix}-b`, estado: 'APROBADA', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' }), /restauración en curso/i);
    await assert.rejects(confirmarAcuerdoCambio(db, { solicitudId: locked.solId, cuentaUid: 'cualquiera', firebaseUid: 'cualquiera', huellaMostrada: '0'.repeat(64) }), /restauración en curso/i);
    assert.equal((await db.collection('ausencias_us').doc('ausencia-durante-restauracion').get()).exists, false);
    await assert.rejects(conAislamientoRestauracion(db, 'otro-respaldo', actor, async () => {}), /restauración en curso/i);
    assert.equal((await db.collection('solicitudes_cambio').doc(locked.solId).get()).data()?.estado, 'PENDIENTE_ADMIN');
    finishRestore(); await restoring;
    await aprobarCambioTransaccional(db, locked.solId, actor);
    assert.equal((await db.collection('solicitudes_cambio').doc(locked.solId).get()).data()?.estado, 'APROBADA_ADMIN');

    // Orden inverso: si la aprobación ya leyó el control, la adquisición
    // concurrente no puede permitir que ambos commits pasen simultáneamente.
    await clear();
    const inversa = await seed('GUARDIA', 'restauracion-inversa');
    let aprobacionLista!: () => void, seguirAprobacion!: () => void, seguirRestauracion!: () => void;
    const leida = new Promise<void>(r => { aprobacionLista = r; });
    const liberarAprobacion = new Promise<void>(r => { seguirAprobacion = r; });
    const liberarRestauracion = new Promise<void>(r => { seguirRestauracion = r; });
    let visitas = 0;
    const aprobacionEnCurso = aprobarCambioTransaccional(db, inversa.solId, actor, { despuesDeLeer: async () => {
      if (++visitas === 1) { aprobacionLista(); await liberarAprobacion; }
    }});
    await leida;
    let estadoAlEntrar: string | undefined;
    const restauracionEnCurso = conAislamientoRestauracion(db, 'inversa', actor, async () => {
      estadoAlEntrar = (await db.collection('solicitudes_cambio').doc(inversa.solId).get()).data()?.estado;
      await liberarRestauracion;
    });
    await new Promise(r => setTimeout(r, 500));
    seguirAprobacion();
    const resultadoInverso = await Promise.allSettled([aprobacionEnCurso]);
    seguirRestauracion();
    await restauracionEnCurso;
    if (estadoAlEntrar === 'PENDIENTE_ADMIN') {
      assert.equal(resultadoInverso[0].status, 'rejected', 'La aprobación no puede confirmar durante una restauración ya adquirida');
    } else {
      assert.equal(estadoAlEntrar, 'APROBADA_ADMIN', 'La restauración solo comienza después de la aprobación confirmada');
      assert.equal(resultadoInverso[0].status, 'fulfilled');
    }

    // Un fallo parcial mantiene el cierre hasta recuperar el respaldo exacto;
    // un fallo confirmado anterior a modificar datos sí libera el bloqueo.
    const partial = Object.assign(new Error('fallo parcial sintético'), { code: 'RESTORE_PARTIAL_FAILURE', backupEmergenciaId: 'emergencia-sintetica' });
    await assert.rejects(conAislamientoRestauracion(db, 'original', actor, async () => { throw partial; }), /fallo parcial/);
    assert.equal((await db.collection('operaciones_criticas').doc('restauracion').get()).data()?.estado, 'RECUPERACION');
    await assert.rejects(conAislamientoRestauracion(db, 'respaldo-ajeno', actor, async () => {}), /restauración en curso/i);
    const falloRecuperacion = Object.assign(new Error('no hay respaldo previo'), { code: 'EMERGENCY_BACKUP_FAILED' });
    await assert.rejects(conAislamientoRestauracion(db, 'emergencia-sintetica', actor, async () => { throw falloRecuperacion; }), /respaldo previo/);
    assert.equal((await db.collection('operaciones_criticas').doc('restauracion').get()).data()?.estado, 'RECUPERACION');
    const parcialRecuperacion = Object.assign(new Error('recuperación parcial'), { code: 'RESTORE_PARTIAL_FAILURE', backupEmergenciaId: 'resguardo-de-datos-parciales' });
    await assert.rejects(conAislamientoRestauracion(db, 'emergencia-sintetica', actor, async () => { throw parcialRecuperacion; }), (err: any) => {
      assert.equal(err.backupEmergenciaId, 'emergencia-sintetica');
      assert.equal(err.restauracionYaParcial, true);
      return /recuperación parcial/.test(err.message);
    });
    assert.equal((await db.collection('operaciones_criticas').doc('restauracion').get()).data()?.backupEmergenciaId, 'emergencia-sintetica');
    await assert.rejects(conAislamientoRestauracion(db, 'resguardo-de-datos-parciales', actor, async () => {}), /restauración en curso/i);
    await conAislamientoRestauracion(db, 'emergencia-sintetica', actor, async () => {});
    assert.equal((await db.collection('operaciones_criticas').doc('restauracion').get()).exists, false);
    const emergency = Object.assign(new Error('emergencia sintética'), { code: 'EMERGENCY_BACKUP_FAILED' });
    await assert.rejects(conAislamientoRestauracion(db, 'original', actor, async () => { throw emergency; }), /emergencia/);
    assert.equal((await db.collection('operaciones_criticas').doc('restauracion').get()).exists, false);
    await assert.rejects(conAislamientoRestauracion(db, 'original', actor, async () => { throw new Error('resultado incierto'); }), /resultado incierto/);
    assert.equal((await db.collection('operaciones_criticas').doc('restauracion').get()).data()?.estado, 'ESTADO_INCIERTO');
    await assert.rejects(conAislamientoRestauracion(db, 'original', actor, async () => {}), /restauración en curso/i);
    // Limpieza exclusiva del emulador; en un entorno real exige revisión operativa.
    await db.collection('operaciones_criticas').doc('restauracion').delete();
    console.log('[PASS] Exclusión distribuida entre restauraciones y aprobación; fallo parcial recuperable.');

    // Ruta HTTP auténtica con almacenamiento de identidad sintético y el
    // mismo motor transaccional conectado al emulador. El cliente no envía
    // puestos ni identidades: se leen del servidor.
    await clear();
    const api = await seed('US', 'ruta-http');
    const { createServerApp } = await import('../server');
    const { createInMemoryServerStore } = await import('../server/firebaseAdminStore');
    const { signSessionToken } = await import('../server/securityConfig');
    const http = await import('node:http');
    const store: any = createInMemoryServerStore({ accounts: [
      { uid: actor.uid, id: actor.uid, nombre: actor.nombre, username: 'admin-test', rol: 'ADMIN', activo: true,
        tipoServicio: 'US', requiereCambioCredenciales: false } as any,
      { uid: 'ruta-user', id: 'ruta-user', nombre: 'Usuario sintético', username: 'usuario-test', rol: 'USUARIO', activo: true,
        tipoServicio: 'US', requiereCambioCredenciales: false } as any,
    ] });
    store.storeMode = 'firebase-admin';
    store.aprobarCambioTransaccional = (id: string, session: any) => aprobarCambioTransaccional(db, id, session);
    const { app: expressApp } = await createServerApp({ store, enableFrontendMiddleware: false, disableRateLimit: true });
    const web = http.createServer(expressApp);
    await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve));
    try {
      const port = (web.address() as import('node:net').AddressInfo).port;
      const url = `http://127.0.0.1:${port}/api/admin/cambios/${api.solId}/aprobar`;
      const session = (uid: string, rol: 'ADMIN' | 'USUARIO') => signSessionToken({ uid, rol, personaId: null,
        tipoServicio: 'US', nombre: rol === 'ADMIN' ? actor.nombre : 'Usuario sintético', username: 'test' }).token;
      const call = (token?: string) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: '{}' });
      assert.equal((await call()).status, 401);
      assert.equal((await call(session('ruta-user', 'USUARIO'))).status, 403);
      const approved = await call(session(actor.uid, 'ADMIN'));
      const body = await approved.json() as any;
      assert.equal(approved.status, 200, JSON.stringify(body));
      assert.equal(body.success, true);
      assert.equal(body.solicitud.estado, 'APROBADA_ADMIN');
      assert.equal(body.solicitud.documentoFirmadoId, body.documentoId);
      assert.equal((await db.collection('documentos_cambios_firmados').doc(body.documentoId).get()).exists, true);
      assert.equal((await call(session(actor.uid, 'ADMIN'))).status, 409);
    } finally { await new Promise<void>((resolve, reject) => web.close(err => err ? reject(err) : resolve())); }
    console.log('[PASS] HTTP autenticada U.S.: autorización atómica y rechazo del reintento.');

    console.log('[PASS] Emulador Firestore: aprobación U.G./U.S., rollback y carrera de alta de ausencia.');
  } finally { await clear(); await deleteApp(app); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
