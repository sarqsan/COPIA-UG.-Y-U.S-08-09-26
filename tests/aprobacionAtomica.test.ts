import assert from 'node:assert/strict';
import { aprobarCambioTransaccional } from '../server/aprobacionCambioTransaccional';
import { verifyCambioDocumentIntegrity } from '../server/securityConfig';
import { crearAceptacionAcuerdo } from '../server/aceptacionAcuerdoCambio';

type Data = Record<string, any>;
class Ref {
  constructor(public path: string) {}
  doc(id: string) { return new Ref(`${this.path}/${id}`); }
  collection(id: string) { return new Ref(`${this.path}/${id}`); }
  limit(n: number) { return new Q(this.path, n); }
  where(key: string, op: string, value: any) { return new Q(this.path, 2001, [key, op, value]); }
  get id() { return this.path.split('/').at(-1)!; }
}
class Q {
  constructor(public path: string, public n: number, public filter?: [string, string, any]) {}
  limit(n: number) { this.n = n; return this; }
}
class MockDb {
  docs = new Map<string, Data>();
  tail = Promise.resolve();
  failCommit = false;
  collection(p: string) { return new Ref(p); }
  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const prev = this.tail; let release!: () => void;
    this.tail = new Promise<void>(r => { release = r; });
    await prev;
    try {
      const staged: Array<[string, string, any]> = [];
      let wrote = false;
      const tx = {
        get: async (r: Ref | Q) => {
          assert.equal(wrote, false, 'Firestore exige leer antes de escribir');
          if (r instanceof Q) {
            const docs = [...this.docs.entries()].filter(([path, data]) => path.startsWith(r.path + '/') && path.slice(r.path.length + 1).indexOf('/') === -1 && (!r.filter || (r.filter[1] === 'in' && r.filter[2].includes(data[r.filter[0]])))).slice(0, r.n).map(([path, data]) => ({ id: path.split('/').at(-1), ref: new Ref(path), data: () => structuredClone(data) }));
            return { docs, size: docs.length };
          }
          const data = this.docs.get(r.path);
          return { id: r.id, exists: !!data, data: () => data && structuredClone(data) };
        },
        create: (r: Ref, value: any) => { wrote = true; staged.push(['create', r.path, value]); },
        update: (r: Ref, value: any) => { wrote = true; staged.push(['update', r.path, value]); },
      };
      const result = await fn(tx);
      const next = structuredClone(this.docs);
      for (const [op, path, value] of staged) {
        if (op === 'create' && next.has(path)) throw new Error('already exists');
        if (op === 'update' && !next.has(path)) throw new Error('not found');
        next.set(path, op === 'update' ? { ...next.get(path), ...structuredClone(value) } : structuredClone(value));
      }
      if (this.failCommit) throw new Error('fallo simulado al confirmar');
      this.docs = next;
      return result;
    } finally { release(); }
  }
}
const actor = { uid: 'admin', nombre: 'Admin', firebaseUid: 'admin' };
function fixture(unit: 'GUARDIA' | 'US', sameDay = false) {
  const db = new MockDb();
  const grupo = unit === 'US' ? 'US_SEGURIDAD' : 'U.G.';
  const persona = (id: string) => ({ id, nombre: `Nombre ${id}`, telefono: '', activo: true, grupo, empleo: 'ROL 1', tipoServicio: unit });
  for (const id of ['a', 'b', 'c', 'd']) db.docs.set(`personas/${id}`, persona(id));
  db.docs.set('cuentas/admin', { uid: 'admin', rol: 'ADMIN', activo: true });
  db.docs.set('cuadrantes/cuad', { id: 'cuad', tipoServicio: unit, estado: 'CONFIRMADO', fechaInicio: '2099-01-09', fechaFin: '2099-01-15' });
  const slot = (id: string) => ({ personaIdOriginal: id, personaIdReal: id, empleoRequerido: 'ROL 1', tipoOrigen: 'GENERADO_AUTOMATICO', estadoAsignacion: 'PROGRAMADO' });
  for (let n = 9; n <= 15; n++) {
    const fecha = `2099-01-${String(n).padStart(2, '0')}`;
    const content = unit === 'US'
      ? { diurno: { titulares: [slot(n === 10 ? 'a' : n === 14 && !sameDay ? 'b' : '')] }, nocturno: { titulares: [slot(n === 10 && sameDay ? 'b' : '')] }, imaginaria: slot('') }
      : { titulares: { rol1: [slot(n === 10 ? 'a' : n === 14 ? 'b' : '')], rol2: [] }, imaginarias: { rol1: slot(''), rol2: slot('') } };
    db.docs.set(`cuadrantes/cuad/servicios/s${n}`, { id: `s${n}`, cuadranteId: 'cuad', fecha, ...content });
  }
  const sol: any = { id: 'sol', estado: 'PENDIENTE_ADMIN', tipoServicio: unit, modalidad: 'PERMUTA', cuadranteId: 'cuad', servicioId: 's10',
    fechaServicio: '2099-01-10', slotTipo: unit === 'US' ? 'diurno_1' : 'rol1_1', tipoCambio: 'SERVICIO',
    solicitantePersonaId: 'a', destinatarioPersonaId: 'b', firmaSolicitante: 'A', firmaDestinatario: 'B',
    fechaFirmaSolicitante: '2026-01-01T00:00:00Z', fechaFirmaDestinatario: '2026-01-01T00:00:00Z', fechaExpiracion: '2098-12-31T00:00:00Z',
    servicioDevolucionFecha: sameDay ? '2099-01-10' : '2099-01-14', servicioDevolucionId: sameDay ? 's10' : 's14',
    servicioDevolucionSlot: sameDay ? 'nocturno_1' : unit === 'US' ? 'diurno_1' : 'rol1_1', servicioDevolucionTipo: 'SERVICIO' };
  db.docs.set('solicitudes_cambio/sol', sol);
  firmarFixture(db, 'sol');
  return db;
}
function firmarFixture(db: MockDb, id: string) {
  const sol = db.docs.get(`solicitudes_cambio/${id}`)! as any;
  db.docs.set(`solicitudes_cambio/${id}/aceptaciones_acuerdo/solicitante`, crearAceptacionAcuerdo(sol, 'SOLICITANTE', sol.solicitantePersonaId, `uid-${sol.solicitantePersonaId}`, '2026-01-01T00:00:00Z'));
  db.docs.set(`solicitudes_cambio/${id}/aceptaciones_acuerdo/destinatario`, crearAceptacionAcuerdo(sol, 'DESTINATARIO', sol.destinatarioPersonaId, `uid-${sol.destinatarioPersonaId}`, '2026-01-01T00:00:00Z'));
}
const run = (db: MockDb, id = 'sol') => aprobarCambioTransaccional(db as any, id, actor);
async function main() {
  for (const unit of ['GUARDIA', 'US'] as const) {
    const db = fixture(unit);
    const before = structuredClone(db.docs);
    const [ok, duplicate] = await Promise.allSettled([run(db), run(db)]);
    assert.equal(ok.status, 'fulfilled'); assert.equal(duplicate.status, 'rejected');
    const res = ok.value;
    assert.equal(db.docs.get('solicitudes_cambio/sol')?.estado, 'APROBADA_ADMIN');
    assert.equal(db.docs.get('solicitudes_cambio/sol')?.documentoFirmadoId, res.documentoId);
    const principal = db.docs.get('cuadrantes/cuad/servicios/s10')!;
    const dev = db.docs.get('cuadrantes/cuad/servicios/s14')!;
    const a = unit === 'US' ? principal.diurno.titulares[0] : principal.titulares.rol1[0];
    const b = unit === 'US' ? dev.diurno.titulares[0] : dev.titulares.rol1[0];
    assert.equal(a.personaIdReal, 'b'); assert.equal(a.personaIdOriginal, 'a');
    assert.equal(b.personaIdReal, 'a'); assert.equal(b.personaIdOriginal, 'b');
    const doc = db.docs.get(`documentos_cambios_firmados/${res.documentoId}`)!;
    assert.equal(verifyCambioDocumentIntegrity(doc).valido, true);
    assert.equal([...db.docs.keys()].filter(k => k.startsWith('notificaciones/')).length, 3);
    assert.equal([...db.docs.keys()].filter(k => k.startsWith('auditLogs/')).length, 1);
    assert.ok(db.docs.get('cuadrantes/cuad')?.[unit === 'US' ? 'metricasEquilibrioUS' : 'metricasEquilibrio']);
    const metrics = db.docs.get('cuadrantes/cuad')![unit === 'US' ? 'metricasEquilibrioUS' : 'metricasEquilibrio'];
    assert.notEqual(metrics.detallePorPersona.a.nombre, 'Nombre a', 'Las métricas visibles no deben exponer el nombre real.');
    assert.notDeepEqual(db.docs, before);
    const failing = fixture(unit); const initial = structuredClone(failing.docs); failing.failCommit = true;
    await assert.rejects(run(failing), /fallo simulado/); assert.deepEqual(failing.docs, initial);
    const stale = fixture(unit); const srv = stale.docs.get('cuadrantes/cuad/servicios/s10')!;
    (unit === 'US' ? srv.diurno.titulares[0] : srv.titulares.rol1[0]).personaIdReal = 'c';
    const staleBefore = structuredClone(stale.docs);
    await assert.rejects(run(stale), /puesto principal/i); assert.deepEqual(stale.docs, staleBefore);
    const missing = fixture(unit); missing.docs.delete('cuadrantes/cuad/servicios/s9');
    const missingBefore = structuredClone(missing.docs);
    await assert.rejects(run(missing), /único servicio/i); assert.deepEqual(missing.docs, missingBefore);
    const individual = fixture(unit);
    const individualSol = individual.docs.get('solicitudes_cambio/sol')!;
    individualSol.modalidad = 'CAMBIO_INDIVIDUAL';
    delete individualSol.servicioDevolucionFecha; delete individualSol.servicioDevolucionId;
    delete individualSol.servicioDevolucionSlot; delete individualSol.servicioDevolucionTipo;
    // El destinatario no tiene un servicio adyacente ni el día principal.
    firmarFixture(individual, 'sol');
    await run(individual);
    assert.equal(individual.docs.get('solicitudes_cambio/sol')?.estado, 'APROBADA_ADMIN');
    const conflict = fixture(unit);
    const original = conflict.docs.get('solicitudes_cambio/sol')!;
    conflict.docs.set('solicitudes_cambio/sol-2', { ...structuredClone(original), id: 'sol-2', destinatarioPersonaId: 'c', modalidad: 'CAMBIO_INDIVIDUAL',
      servicioDevolucionFecha: undefined, servicioDevolucionId: undefined, servicioDevolucionSlot: undefined, servicioDevolucionTipo: undefined });
    firmarFixture(conflict, 'sol-2');
    const decisions = await Promise.allSettled([run(conflict), run(conflict, 'sol-2')]);
    assert.equal(decisions.filter(x => x.status === 'fulfilled').length, 1, 'Dos solicitudes no pueden ocupar el mismo puesto.');
    const noSign = fixture(unit); delete noSign.docs.get('solicitudes_cambio/sol')!.firmaDestinatario;
    const noSignBefore = structuredClone(noSign.docs);
    await assert.rejects(run(noSign), /aceptaciones/i); assert.deepEqual(noSign.docs, noSignBefore);
    for (const [field, value] of [['modalidad', 'OTRA'], ['tipoCambio', 'INVALIDO'], ['servicioDevolucionTipo', 'INVALIDO']] as const) {
      const invalid = fixture(unit);
      invalid.docs.get('solicitudes_cambio/sol')![field] = value;
      firmarFixture(invalid, 'sol');
      const invalidBefore = structuredClone(invalid.docs);
      await assert.rejects(run(invalid), /no (es válida|es válido)/i);
      assert.deepEqual(invalid.docs, invalidBefore);
    }
    const contraSinAceptar = fixture(unit);
    const contra = contraSinAceptar.docs.get('solicitudes_cambio/sol')!;
    contra.esContraoferta = true;
    contra.fechaFirmaSolicitante = '2026-01-01T00:00:00Z';
    contra.fechaFirmaDestinatario = '2026-01-02T00:00:00Z';
    const contraBefore = structuredClone(contraSinAceptar.docs);
    await assert.rejects(run(contraSinAceptar), /aceptación posterior/i);
    assert.deepEqual(contraSinAceptar.docs, contraBefore);
    const incomplete = fixture(unit);
    incomplete.docs.get('solicitudes_cambio/sol')!.modalidad = 'CAMBIO_INDIVIDUAL';
    delete incomplete.docs.get('solicitudes_cambio/sol')!.servicioDevolucionFecha;
    firmarFixture(incomplete, 'sol');
    const incompleteBefore = structuredClone(incomplete.docs);
    await assert.rejects(run(incomplete), /devolución está incompleta/i);
    assert.deepEqual(incomplete.docs, incompleteBefore);
    const historical = fixture(unit);
    historical.docs.delete('solicitudes_cambio/sol/aceptaciones_acuerdo/solicitante');
    historical.docs.delete('solicitudes_cambio/sol/aceptaciones_acuerdo/destinatario');
    const historicalBefore = structuredClone(historical.docs);
    await assert.rejects(run(historical), /nueva confirmación/i); assert.deepEqual(historical.docs, historicalBefore);
    const changedTerms = fixture(unit);
    changedTerms.docs.get('solicitudes_cambio/sol')!.motivo = 'términos alterados';
    const changedBefore = structuredClone(changedTerms.docs);
    await assert.rejects(run(changedTerms), /nueva confirmación/i); assert.deepEqual(changedTerms.docs, changedBefore);
    const forged = fixture(unit);
    forged.docs.get('solicitudes_cambio/sol/aceptaciones_acuerdo/destinatario')!.sello = '0'.repeat(64);
    const forgedBefore = structuredClone(forged.docs);
    await assert.rejects(run(forged), /nueva confirmación/i); assert.deepEqual(forged.docs, forgedBefore);
    const absence = fixture(unit);
    absence.docs.set(unit === 'US' ? 'ausencias_us/aus' : 'incidencias_ausencia/aus', unit === 'US'
      ? { personaId: 'b', estado: 'APROBADA', fechaInicio: '2099-01-10', fechaFin: '2099-01-10' }
      : { titularPersonaId: 'b', estado: 'COMUNICADA_PENDIENTE_COBERTURA', fechaServicio: '2099-01-10' });
    const absenceBefore = structuredClone(absence.docs);
    await assert.rejects(run(absence), /ausencia|incidencia/i); assert.deepEqual(absence.docs, absenceBefore);
  }
  for (const unit of ['GUARDIA', 'US'] as const) {
    const cross = fixture(unit);
    cross.docs.get('cuadrantes/cuad')!.fechaFin = '2099-01-12';
    cross.docs.set('cuadrantes/cuad2', { id: 'cuad2', tipoServicio: unit, estado: 'CONFIRMADO', fechaInicio: '2099-01-13', fechaFin: '2099-01-15' });
    for (const n of [13, 14, 15]) {
      const source = `cuadrantes/cuad/servicios/s${n}`;
      const service = cross.docs.get(source)!; cross.docs.delete(source);
      cross.docs.set(`cuadrantes/cuad2/servicios/s${n}`, { ...service, cuadranteId: 'cuad2' });
    }
    cross.docs.get('solicitudes_cambio/sol')!.servicioDevolucionCuadranteId = 'cuad2';
    firmarFixture(cross, 'sol');
    const result = await run(cross);
    assert.deepEqual(new Set(result.cuadrantesAfectados), new Set(['cuad', 'cuad2']));
    assert.equal((unit === 'US' ? cross.docs.get('cuadrantes/cuad2/servicios/s14')!.diurno.titulares[0] : cross.docs.get('cuadrantes/cuad2/servicios/s14')!.titulares.rol1[0]).personaIdReal, 'a');
    assert.ok(cross.docs.get('cuadrantes/cuad2')?.[unit === 'US' ? 'metricasEquilibrioUS' : 'metricasEquilibrio']);
  }
  // El segundo día de una guardia/nocturno también debe estar libre.
  const overnightUS = fixture('US', true);
  overnightUS.docs.set('ausencias_us/overnight', { personaId: 'a', estado: 'APROBADA', fechaInicio: '2099-01-11', fechaFin: '2099-01-11' });
  const overnightBefore = structuredClone(overnightUS.docs);
  await assert.rejects(run(overnightUS), /ausencia/i);
  assert.deepEqual(overnightUS.docs, overnightBefore, 'Una ausencia en el día siguiente aborta sin escrituras.');
  const dayUS = fixture('US');
  dayUS.docs.set('ausencias_us/next-day', { personaId: 'b', estado: 'APROBADA', fechaInicio: '2099-01-11', fechaFin: '2099-01-11' });
  await run(dayUS);
  assert.equal(dayUS.docs.get('solicitudes_cambio/sol')?.estado, 'APROBADA_ADMIN', 'Una ausencia posterior no bloquea un turno diurno ya terminado.');
  const overnightUG = fixture('GUARDIA');
  overnightUG.docs.set('incidencias_ausencia/overnight', { titularPersonaId: 'b', estado: 'COMUNICADA_PENDIENTE_COBERTURA', fechaServicio: '2099-01-11' });
  const ugBefore = structuredClone(overnightUG.docs);
  await assert.rejects(run(overnightUG), /incidencia/i);
  assert.deepEqual(overnightUG.docs, ugBefore, 'Una incidencia el día siguiente impide comprometer una guardia de 24 horas.');

  const same = fixture('US', true); await run(same);
  assert.equal(same.docs.get('cuadrantes/cuad/servicios/s10')?.diurno.titulares[0].personaIdReal, 'b');
  assert.equal(same.docs.get('cuadrantes/cuad/servicios/s10')?.nocturno.titulares[0].personaIdReal, 'a');
  console.log('[PASS] Aprobación transaccional sintética: U.G./U.S., mismo día, puestos, ausencias, rollback y concurrencia.');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
