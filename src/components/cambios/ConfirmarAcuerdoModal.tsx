import React, { useEffect, useState } from 'react';
import { consultarAcuerdoCambioViaServer, confirmarAcuerdoCambioViaServer, type AcuerdoCambioParaConfirmar } from '../../services/authClientService';

const labels: Record<string, string> = {
  version: 'Versión', solicitudId: 'Solicitud', tipoServicio: 'Unidad', cuadranteId: 'Cuadrante principal',
  servicioId: 'Servicio principal', fechaServicio: 'Fecha principal', puesto: 'Puesto', slotTipo: 'Asignación principal',
  tipoCambio: 'Tipo de cambio', modalidad: 'Modalidad original', solicitantePersonaId: 'Persona solicitante (ID)',
  destinatarioPersonaId: 'Persona destinataria (ID)', servicioDevolucionId: 'Servicio de devolución',
  servicioDevolucionCuadranteId: 'Cuadrante de devolución', servicioDevolucionFecha: 'Fecha de devolución',
  servicioDevolucionSlot: 'Asignación de devolución', servicioDevolucionTipo: 'Tipo de devolución', motivo: 'Motivo',
};

export function ConfirmarAcuerdoModal({ solicitudId, onClose }: { solicitudId: string; onClose: () => void }) {
  const [data, setData] = useState<AcuerdoCambioParaConfirmar | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    let active = true;
    setData(null); setError(null); setDone(false); setChecked(false);
    consultarAcuerdoCambioViaServer(solicitudId).then(value => { if (active) setData(value); })
      .catch(err => { if (active) setError(err?.message || 'No se han podido consultar los términos.'); });
    return () => { active = false; };
  }, [solicitudId]);
  const confirmar = async () => {
    if (!data || !checked || busy) return;
    setBusy(true); setError(null);
    try { await confirmarAcuerdoCambioViaServer(solicitudId, data.huellaAcuerdo); setDone(true); }
    catch (err: any) { setError(err?.message || 'No se pudo confirmar el acuerdo.'); }
    finally { setBusy(false); }
  };
  return <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="acuerdo-title">
    <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white dark:bg-slate-900 p-5 shadow-xl text-slate-900 dark:text-white">
      <h2 id="acuerdo-title" className="text-lg font-bold">Revisar y confirmar los términos</h2>
      <p className="text-sm mt-2">Esta confirmación es nueva; no modifica el histórico ni autoriza el cambio. Revisa todos los datos antes de continuar.</p>
      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
      {!data && !error && <p className="mt-3 text-sm">Consultando el acuerdo en el servidor…</p>}
      {data && <>
        <dl className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
          {Object.entries(data.terminos).map(([key, value]) => <div key={key} className="rounded-lg bg-slate-100 dark:bg-slate-800 p-2 break-words">
            <dt className="font-semibold">{labels[key] || key}</dt><dd>{value === null || value === '' ? 'No indicado' : String(value)}</dd>
          </div>)}
        </dl>
        {(done || data.confirmado) ? <p className="mt-4 text-sm font-semibold text-emerald-700">Tu confirmación para estos términos está registrada. La autorización administrativa sigue pendiente.</p> : <label className="mt-4 flex gap-2 text-sm">
          <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
          He revisado y acepto todos los términos mostrados para esta solicitud.
        </label>}
        {!done && !data.confirmado && <button type="button" disabled={!checked || busy} onClick={confirmar}
          className="mt-4 rounded-lg bg-blue-700 px-4 py-2 text-white disabled:opacity-50">{busy ? 'Confirmando…' : 'Confirmar estos términos'}</button>}
      </>}
      <button type="button" onClick={onClose} disabled={busy} className="mt-4 ml-3 rounded-lg border px-4 py-2">Cerrar</button>
    </div>
  </div>;
}
