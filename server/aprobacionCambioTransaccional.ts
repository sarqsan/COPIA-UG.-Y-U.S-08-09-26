import { RESTAURACION_LOCK_COLLECTION, RESTAURACION_LOCK_ID } from './aislamientoRestauracion.js';
import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { Persona, SolicitudCambio } from '../src/types/index.js';
import { getCuadranteDisplayAlias } from '../src/utils/cuadranteDisplayHelper.js';
import { sanitizeForFirestore } from '../src/utils/firestoreSanitizer.js';
import { calcularMetricasCuadrante } from '../src/services/cuadranteMetricsService.js';
import { calcularMetricasCuadranteUS } from '../src/services/cuadranteUSMetricsService.js';
import { sealCambioDocumentServer } from './securityConfig.js';
import { AprobacionCambioError, fechaValida, fechasNecesarias, planificarAprobacionCambio } from './planAprobacionCambio.js';
import { verificarAceptacionAcuerdo } from './aceptacionAcuerdoCambio.js';

export interface ActorAprobacion { uid: string; nombre: string; firebaseUid?: string; }
export interface AprobacionConfirmada { solicitud: SolicitudCambio; documentoId: string; cuadrantesAfectados: string[]; }
const MAX_DOCS = 2000;
const fail = (message: string): never => { throw new AprobacionCambioError(message); };
const esId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200 && !id.includes('/');
const hashId = (id: string) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);

/** Todas las lecturas se realizan en la misma transacción que todas las escrituras.
 * Las colecciones acotadas se rechazan si exceden el límite: nunca se valida con una lista parcial.
 */
export async function aprobarCambioTransaccional(db: Firestore, solicitudId: string, actor: ActorAprobacion,
  opcionesPrueba?: { despuesDeLeer?: () => Promise<void> }): Promise<AprobacionConfirmada> {
  if (!esId(solicitudId) || !esId(actor.uid) || !actor.nombre?.trim()) fail('Identificador de solicitud o administrador no válido.');
  return db.runTransaction(async tx => {
    const solRef = db.collection('solicitudes_cambio').doc(solicitudId);
    const cuentaRef = db.collection('cuentas').doc(actor.uid);
    const [solSnap, cuentaSnap, restauracion] = await Promise.all([
      tx.get(solRef), tx.get(cuentaRef), tx.get(db.collection(RESTAURACION_LOCK_COLLECTION).doc(RESTAURACION_LOCK_ID)),
    ]);
    if (restauracion.exists) fail('Hay una restauración en curso o pendiente de recuperación; inténtalo cuando finalice.');
    if (!solSnap.exists) fail('La solicitud no existe.');
    const cuenta = cuentaSnap.data();
    if (!cuenta || cuenta.rol !== 'ADMIN' || cuenta.activo !== true || cuenta.accesoSuspendido === true) fail('La cuenta administradora ya no está activa.');
    if (actor.firebaseUid && actor.firebaseUid !== actor.uid) {
      if (!esId(actor.firebaseUid)) fail('Identidad de administrador no válida.');
      const link = await tx.get(db.collection('auth_links').doc(actor.firebaseUid));
      if (!link.exists || link.data()?.cuentaUid !== actor.uid || link.data()?.activo === false) fail('El vínculo de la cuenta administradora ha cambiado.');
    }
    const sol = { ...solSnap.data(), id: solSnap.id } as SolicitudCambio;
    if (sol.estado !== 'PENDIENTE_ADMIN') fail('La solicitud ya no está pendiente de autorización; comprueba su estado antes de reintentar.');
    if (!esId(sol.solicitantePersonaId) || !esId(sol.destinatarioPersonaId) || sol.solicitantePersonaId === sol.destinatarioPersonaId || !esId(sol.cuadranteId) || !esId(sol.servicioId)) fail('La solicitud no identifica correctamente las personas y el servicio.');
    const fechas = fechasNecesarias(sol);
    // Las firmas históricas de texto no acreditan por sí mismas que ambas
    // personas aceptaron los términos actuales. Las constancias solo pueden
    // emitirse mediante un flujo autenticado y se verifican en esta transacción.
    const [aceptacionA, aceptacionB] = await Promise.all([
      tx.get(solRef.collection('aceptaciones_acuerdo').doc('solicitante')),
      tx.get(solRef.collection('aceptaciones_acuerdo').doc('destinatario')),
    ]);
    const ahoraVerificacion = new Date().toISOString();
    if (!aceptacionA.exists || !aceptacionB.exists ||
        !verificarAceptacionAcuerdo(sol, 'SOLICITANTE', aceptacionA.data(), ahoraVerificacion) ||
        !verificarAceptacionAcuerdo(sol, 'DESTINATARIO', aceptacionB.data(), ahoraVerificacion)) {
      fail('No se puede acreditar la aceptación de ambos participantes para los términos actuales; se requiere una nueva confirmación.');
    }
    // Lecturas completas, acotadas y dentro de transacción. No se usan cachés ni parámetros de cliente.
    const [personasSnap, cuadrantesSnap, ausenciasSnap, incidenciasSnap] = await Promise.all([
      tx.get(db.collection('personas').limit(MAX_DOCS + 1)),
      tx.get(db.collection('cuadrantes').limit(MAX_DOCS + 1)),
      tx.get(db.collection('ausencias_us').where('personaId', 'in', [sol.solicitantePersonaId, sol.destinatarioPersonaId]).limit(MAX_DOCS + 1)),
      tx.get(db.collection('incidencias_ausencia').where('titularPersonaId', 'in', [sol.solicitantePersonaId, sol.destinatarioPersonaId]).limit(MAX_DOCS + 1)),
    ]);
    if ([personasSnap, cuadrantesSnap, ausenciasSnap, incidenciasSnap].some(x => x.size > MAX_DOCS)) fail('La información necesaria excede el límite seguro; es necesaria una revisión.');
    const personas = personasSnap.docs.map(d => ({ ...d.data(), id: d.id } as Persona));
    const a = personas.find(x => x.id === sol.solicitantePersonaId);
    const b = personas.find(x => x.id === sol.destinatarioPersonaId);
    if (!a || !b) fail('Faltan fichas de las personas participantes.');
    const unidad = a!.tipoServicio === 'US' || a!.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA';
    const candidatos = cuadrantesSnap.docs.filter(d => {
      const c = d.data();
      const tipo = c.tipoServicio === 'US' || c.grupo === 'US_SEGURIDAD' || c.configuracionUS ? 'US' : 'GUARDIA';
      if (c.estado !== 'CONFIRMADO' || tipo !== unidad) return false;
      if (!fechaValida(c.fechaInicio) || !fechaValida(c.fechaFin) || c.fechaInicio > c.fechaFin) fail('Hay un cuadrante confirmado con fechas incompletas; es necesaria una revisión.');
      return fechas.some(f => f >= c.fechaInicio && f <= c.fechaFin);
    });
    for (const f of fechas) {
      if (candidatos.filter(d => d.data().fechaInicio <= f && d.data().fechaFin >= f).length !== 1) fail(`No existe un único cuadrante confirmado para ${f}.`);
    }
    const serviciosPorCuadrante = await Promise.all(candidatos.map(d => tx.get(d.ref.collection('servicios').limit(MAX_DOCS + 1))));
    if (serviciosPorCuadrante.some(x => x.size > MAX_DOCS)) fail('El cuadrante contiene demasiados servicios para verificarlo íntegramente.');
    const servicios: any[] = serviciosPorCuadrante.flatMap((snap, index) => snap.docs.map(d => {
      const data = d.data();
      const cid = candidatos[index].id;
      if ((data.id && data.id !== d.id) || (data.cuadranteId && data.cuadranteId !== cid) || !fechaValida(data.fecha)) fail('Hay un servicio con identificadores o fecha incoherentes.');
      if (data.fecha < candidatos[index].data().fechaInicio || data.fecha > candidatos[index].data().fechaFin) fail('Hay un servicio fuera del periodo de su cuadrante.');
      return { ...data, id: d.id, cuadranteId: cid };
    }));
    // La devolución antigua sin cuadrante solo se acepta cuando la fecha y el ID
    // identifican un único servicio; nunca se elige una alternativa por parecido.
    if (sol.servicioDevolucionFecha && !sol.servicioDevolucionCuadranteId) {
      const matches = servicios.filter(x => x.fecha === sol.servicioDevolucionFecha && x.id === sol.servicioDevolucionId);
      if (matches.length !== 1) fail('La devolución histórica no identifica un cuadrante inequívoco.');
      sol.servicioDevolucionCuadranteId = matches[0].cuadranteId;
    }
    // Gancho de pruebas inyectado únicamente por el llamador interno: no lo
    // expone la API. Permite reproducir escrituras concurrentes reales.
    if (opcionesPrueba?.despuesDeLeer) await opcionesPrueba.despuesDeLeer();
    const now = new Date().toISOString();
    const idHash = hashId(solicitudId);
    const documentoId = `doc-cambio-${idHash}`;
    const firmaAdmin = `AUTORIZACION_ADMIN_${actor.uid}_${now}`;
    const documentoBase = sanitizeForFirestore({
      id: documentoId, solicitudId, codigoVerificacion: '', tipoCambio: sol.tipoCambio || (sol.slotTipo?.includes('imag') ? 'IMAGINARIA' : 'SERVICIO'),
      tipoServicio: unidad, cuadranteId: sol.cuadranteId, fechaEmision: now, fechaServicioA: sol.fechaServicio, slotTipoA: sol.slotTipo,
      personaA: { id: a!.id, nombre: getCuadranteDisplayAlias(a!, unidad), empleo: a!.empleo, grupo: a!.grupo, firma: sol.firmaSolicitante, fechaFirma: sol.fechaFirmaSolicitante },
      fechaServicioB: sol.servicioDevolucionFecha, slotTipoB: sol.servicioDevolucionSlot,
      personaB: { id: b!.id, nombre: getCuadranteDisplayAlias(b!, unidad), empleo: b!.empleo, grupo: b!.grupo, firma: sol.firmaDestinatario, fechaFirma: sol.fechaFirmaDestinatario },
      autorizacionAdmin: { adminUid: actor.uid, adminNombre: actor.nombre, firma: firmaAdmin, fechaAutorizacion: now, resolucion: 'AUTORIZADO' },
      detalles: `Cambio de servicio para ${sol.fechaServicio}.${sol.servicioDevolucionFecha ? ` Devolución: ${sol.servicioDevolucionFecha}.` : ''}`,
      motivo: sol.motivo || 'Acuerdo de servicio entre partes', versionDocumento: 2,
    });
    const documento = { ...documentoBase, ...sealCambioDocumentServer(documentoBase, unidad === 'US' ? 'US-CSV' : 'CSV') };
    const plan = planificarAprobacionCambio({ solicitud: sol, personas, servicios,
      ausenciasUS: ausenciasSnap.docs.map(d => d.data()), incidenciasUG: incidenciasSnap.docs.map(d => d.data()),
      ahora: now, actorUid: actor.uid, codigo: documento.codigoVerificacion });
    const cuadrantesAfectados = [...new Set(plan.serviciosActualizados.map(x => x.cuadranteId as string))];
    // Las métricas se recalculan solo con periodos completos y fichas de la misma unidad.
    const personasUnidad = personas.filter(x => unidad === 'US' ? x.tipoServicio === 'US' || x.grupo === 'US_SEGURIDAD' : x.tipoServicio !== 'US' && x.grupo !== 'US_SEGURIDAD');
    const metricas = cuadrantesAfectados.map(cid => {
      const cuadrante = candidatos.find(c => c.id === cid);
      if (!cuadrante) fail('El cuadrante de un servicio afectado no está confirmado.');
      const c = cuadrante!.data();
      const ms = Date.parse(`${c.fechaFin}T00:00:00Z`) - Date.parse(`${c.fechaInicio}T00:00:00Z`);
      const diasEsperados = ms / 86400000 + 1;
      if (!Number.isInteger(diasEsperados) || diasEsperados < 1 || diasEsperados > 366) fail('Periodo del cuadrante no verificable.');
      const dias = servicios.filter(x => x.cuadranteId === cid).map(x => plan.serviciosActualizados.find(y => y.cuadranteId === cid && y.id === x.id) || x);
      if (dias.length !== diasEsperados || new Set(dias.map(x => x.fecha)).size !== diasEsperados) fail('El cuadrante está incompleto o tiene fechas duplicadas; no se pueden calcular las métricas.');
      // El cálculo necesita nombres reales para resolver registros históricos;
      // solo se guardan etiquetas ordinario-seguras en la colección legible.
      const calculadas = unidad === 'US' ? calcularMetricasCuadranteUS(dias as any, personasUnidad, c.configuracionUS?.ajusteHoras) : calcularMetricasCuadrante(dias as any, personasUnidad);
      for (const persona of personasUnidad) {
        const detalle = calculadas.detallePorPersona?.[persona.id];
        if (detalle) detalle.nombre = getCuadranteDisplayAlias(persona, unidad);
      }
      const resultado = unidad === 'US' ? { metricasEquilibrioUS: calculadas } : { metricasEquilibrio: calculadas };
      return { ref: cuadrante!.ref, data: sanitizeForFirestore({ ...resultado, fechaModificacion: now, modificadoPorUid: actor.uid }) };
    });
    const actualizada: SolicitudCambio = { ...sol, estado: 'APROBADA_ADMIN', fechaResolucionAdmin: now, adminResolucionUid: actor.uid,
      adminResolucionNombre: actor.nombre, firmaAdmin, fechaFirmaAdmin: now, documentoFirmadoId: documentoId };
    const baseNotificacion = { tipo: 'SOLICITUD_APROBADA_ADMIN', tipoServicio: unidad, titulo: 'Cambio autorizado por Administración',
      mensaje: `Cambio autorizado y aplicado. Documento: ${documento.codigoVerificacion}.`, fechaCreacion: now, leida: false, leidoPor: [],
      linkTab: 'mis-servicios', referenciaId: solicitudId, cuadranteId: sol.cuadranteId, servicioId: sol.servicioId, esParaTodos: false };
    // Primera escritura solo después de completar todas las lecturas y validaciones.
    tx.create(db.collection('documentos_cambios_firmados').doc(documentoId), documento);
    for (const srv of plan.serviciosActualizados) tx.update(db.collection('cuadrantes').doc(srv.cuadranteId).collection('servicios').doc(srv.id), sanitizeForFirestore(srv));
    for (const m of metricas) tx.update(m.ref, m.data);
    tx.update(solRef, sanitizeForFirestore({ estado: actualizada.estado, fechaResolucionAdmin: now, adminResolucionUid: actor.uid,
      adminResolucionNombre: actor.nombre, firmaAdmin, fechaFirmaAdmin: now, documentoFirmadoId: documentoId,
      ...(sol.servicioDevolucionCuadranteId ? { servicioDevolucionCuadranteId: sol.servicioDevolucionCuadranteId } : {}) }));
    for (const [suffix, recipient] of [['a', a!.id], ['b', b!.id]] as const) {
      const id = `notif-aprobacion-${idHash}-${suffix}`;
      tx.create(db.collection('notificaciones').doc(id), { ...baseNotificacion, id, destinatarioPersonaId: recipient, esParaAdmin: false });
    }
    const adminNotif = `notif-aprobacion-${idHash}-admin`;
    tx.create(db.collection('notificaciones').doc(adminNotif), { ...baseNotificacion, id: adminNotif, esParaAdmin: true, linkTab: 'cuadrantes' });
    const auditId = `audit-aprobacion-${idHash}`;
    tx.create(db.collection('auditLogs').doc(auditId), { id: auditId, timestamp: now, adminUid: actor.uid, adminNombre: actor.nombre,
      accion: sol.servicioDevolucionFecha ? 'APROBAR_PERMUTA' : 'APROBAR_CAMBIO_INDIVIDUAL', cuadranteId: sol.cuadranteId,
      fechaAfectada: sol.fechaServicio, personaIdOriginal: a!.id, personaIdReal: b!.id,
      detalles: `Aprobación atómica de ${solicitudId}. Documento: ${documento.codigoVerificacion}.` });
    return { solicitud: actualizada, documentoId, cuadrantesAfectados };
  });
}
