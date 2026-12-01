import React, { useMemo, useState } from 'react';
import {
  restauracionCredencialesAnalisis,
  restauracionCredencialesAplicar,
  type RestauracionAnalisisResult,
  type RestauracionPlanEntryDTO,
  type RestauracionAplicarResult,
} from '../../services/authClientService';
import {
  ShieldAlert,
  KeyRound,
  Download,
  Loader2,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  ListChecks,
} from 'lucide-react';

/**
 * Panel administrativo — «Restaurar acceso original» (apellido + rol1/rol2) para TODAS las cuentas Rol 1/Rol 2 (y administradores).
 *
 * Flujo en 3 pasos, sellado en servidor:
 *  1. El propietario pega un token OAuth2 de corta duración (Google OAuth 2.0 Playground,
 *     scope https://www.googleapis.com/auth/identitytoolkit) — SOLO en este navegador, SOLO en memoria.
 *  2. «Analizar (solo lectura)»: el servidor lee inventario con ese token (cero escrituras) y devuelve
 *     el plan revisable (cuenta a cuenta) + respaldo JSON descargable. Nada se aplica todavía.
 *  3. Descarga del respaldo + confirmación expresa (frase exacta y 2 casillas) → «Aplicar restauración»:
 *     sobrescribe SOLO la contraseña (UID conservado), invalida sesiones y fuerza cambio en el próximo acceso.
 *
 * Exclusiones fail-closed (se muestran y NO se tocan): ambigüedades, inactivas, email destino ocupado,
 * cuentas sin persona, empleos no ROL 1/ROL 2 y administradores salvo modo 'identifier' (decisión del propietario).
 * El token NUNCA se persiste en storage ni se envía a ningún otro sitio.
 */

const CONFIRM_PHRASE = 'RESTAURAR ACCESO ORIGINAL';
const ADMIN_MODE: 'identifier' = 'identifier'; // Decisión del propietario (2026-12-01): contraseña = identificador histórico + cambio obligatorio

const kindLabel: Record<string, { label: string; tone: 'ok' | 'create' | 'warn' | 'blocked' | 'neutral' }> = {
  RESTORE_READY: { label: 'Sobrescribir contraseña (identidad canónica existente)', tone: 'ok' },
  RESTORE_CREATE_IDENTITY: { label: 'Crear identidad histórica ausente (UID conservado)', tone: 'create' },
  RENAMED_IDENTIFIER: { label: 'Renombrada — se restaura al identificador original', tone: 'warn' },
  AMBIGUOUS_CANDIDATE: { label: 'AMBIGUA — NO se toca', tone: 'blocked' },
  EMAIL_TAKEN_OTHER_UID: { label: 'Email destino ocupado por otra identidad — NO se toca', tone: 'blocked' },
  INACTIVE_ACCOUNT: { label: 'Inactiva — NO se toca', tone: 'blocked' },
  NO_PERSONA: { label: 'Sin persona vinculada — NO se toca', tone: 'blocked' },
  NO_DERIVATION: { label: 'Empleo no ROL 1/ROL 2 — NO se toca', tone: 'blocked' },
  ADMIN_DECISION: { label: 'Administrador (contraseña = identificador histórico)', tone: 'create' },
};

const toneClasses: Record<string, string> = {
  ok: 'text-emerald-700 dark:text-emerald-300',
  create: 'text-blue-700 dark:text-blue-300',
  warn: 'text-amber-800 dark:text-amber-300',
  blocked: 'text-rose-700 dark:text-rose-300',
  neutral: 'text-slate-600 dark:text-slate-300',
};

export const RestauracionCredencialesPanel: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [ownerToken, setOwnerToken] = useState('');
  const [phase, setPhase] = useState<'idle' | 'analyzing' | 'review' | 'applying' | 'done'>('idle');
  const [analysis, setAnalysis] = useState<RestauracionAnalisisResult | null>(null);
  const [applyResult, setApplyResult] = useState<RestauracionAplicarResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backupDownloaded, setBackupDownloaded] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [phrase, setPhrase] = useState('');

  const resetFlow = () => {
    setOwnerToken('');
    setPhase('idle');
    setAnalysis(null);
    setApplyResult(null);
    setError(null);
    setBackupDownloaded(false);
    setUnderstood(false);
    setPhrase('');
  };

  const handleAnalizar = async () => {
    setError(null);
    if (ownerToken.trim().length < 20) {
      setError('Pega un token OAuth2 válido (de Google OAuth 2.0 Playground, scope https://www.googleapis.com/auth/identitytoolkit).');
      return;
    }
    setPhase('analyzing');
    const res = await restauracionCredencialesAnalisis({ ownerOauthToken: ownerToken.trim(), includeRenamed: true });
    if (!res.success || !res.entries || !res.summary || !res.planSha256) {
      setError(res.error || 'No se pudo completar el análisis. Ninguna cuenta ha sido modificada.');
      setOwnerToken('');
      setPhase('idle');
      return;
    }
    setAnalysis(res);
    setPhase('review');
  };

  const downloadBackup = () => {
    if (!analysis?.backup) return;
    const blob = new Blob([JSON.stringify(analysis.backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = analysis.backup.fileName || 'respaldo_restauracion.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const applying = phase === 'applying';
  const canApply =
    phase === 'review' &&
    backupDownloaded &&
    understood &&
    phrase.trim() === CONFIRM_PHRASE &&
    ownerToken.trim().length >= 20;

  const handleAplicar = async () => {
    if (!analysis?.entries || !analysis.planSha256) return;
    setError(null);
    setPhase('applying');
    const res = await restauracionCredencialesAplicar({
      ownerOauthToken: ownerToken.trim(),
      plan: {
        version: 1,
        generatedAt: analysis.generatedAt,
        baseCommit: analysis.baseCommit,
        includeRenamed: analysis.includeRenamed === true,
        entries: analysis.entries,
        planSha256: analysis.planSha256,
      },
      confirmPhrase: phrase.trim(),
      backupDownloaded: true,
      adminMode: ADMIN_MODE,
    });
    setOwnerToken(''); // el token NUNCA sobrevive a la operación
    setApplyResult(res);
    setPhase('done');
    if (!res.success) setError(res.error || 'La restauración no se completó.');
  };

  const groups = useMemo(() => {
    const map = new Map<string, RestauracionPlanEntryDTO[]>();
    for (const e of analysis?.entries || []) {
      const arr = map.get(e.kind) || [];
      arr.push(e);
      map.set(e.kind, arr);
    }
    return [...map.entries()];
  }, [analysis]);

  return (
    <div className="rounded-2xl border-2 border-red-300 dark:border-red-900 bg-white dark:bg-slate-900 shadow-sm overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 bg-red-50/80 dark:bg-red-950/30 hover:bg-red-50 dark:hover:bg-red-950/50 transition-colors cursor-pointer text-left"
        aria-expanded={open}
        id="btn-toggle-restauracion-credenciales"
      >
        <div className="flex items-center gap-3">
          <ShieldAlert className="h-5 w-5 text-red-600 dark:text-red-400 shrink-0" />
          <div>
            <p className="text-sm font-black text-red-900 dark:text-red-200 leading-tight">
              Restaurar acceso original (apellido + rol1/rol2) — TODAS las cuentas Rol 1 y Rol 2
            </p>
            <p className="text-[11px] text-red-800/80 dark:text-red-300/80 mt-0.5">
              Operación global sellada: conserva UID, vínculos, rol, unidad e históricos. Cambio de contraseña obligatorio en el próximo acceso. Requiere token OAuth2 del propietario.
            </p>
          </div>
        </div>
        {open ? <ChevronUp className="h-5 w-5 text-red-700 dark:text-red-300 shrink-0" /> : <ChevronDown className="h-5 w-5 text-red-700 dark:text-red-300 shrink-0" />}
      </button>

      {open && (
        <div className="px-4 sm:px-5 py-4 space-y-4">
          {/* Aviso persistente */}
          <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40 p-3 flex items-start gap-2 text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>
              Sobrescribe la contraseña actual de las cuentas Rol 1/Rol 2 (la contraseña inicial = apellido + rol vuelve a funcionar) y de los administradores (contraseña = identificador histórico, según tu decisión).
              Las sesiones previas quedan invalidadas y el próximo acceso exige establecer una contraseña personal. No se tocan cuadrantes, servicios, solicitudes ni históricos; las ambigüedades y exclusiones se muestran antes de aplicar y NO se modifican.
            </span>
          </div>

          {phase === 'idle' && (
            <div className="space-y-3">
              <label htmlFor="restauracion-owner-token" className="text-xs font-bold text-slate-700 dark:text-slate-200">
                1 · Token OAuth2 del propietario (de corta duración, solo en memoria)
              </label>
              <input
                id="restauracion-owner-token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={ownerToken}
                onChange={(e) => setOwnerToken(e.target.value)}
                placeholder="Pega aquí el access token (scope: https://www.googleapis.com/auth/identitytoolkit)"
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-red-400"
              />
              <details className="text-[11px] text-slate-500 dark:text-slate-400">
                <summary className="cursor-pointer font-semibold">Cómo obtener el token (sin Cloud Shell, sin cuenta de servicio)</summary>
                <ol className="list-decimal ml-4 mt-1.5 space-y-1">
                  <li>Abre <span className="font-mono">developers.google.com/oauthplayground</span> en tu navegador con tu cuenta propietaria de Google.</li>
                  <li>En el engranaje (arriba a la derecha) activa «Use your own OAuth credentials» solo si el token del Playground no basta; con el cliente de Google normalmente basta.</li>
                  <li>En «Input your own scopes» escribe: <span className="font-mono break-all">https://www.googleapis.com/auth/identitytoolkit</span> y pulsa «Authorize APIs».</li>
                  <li>Intercambia el código por tokens y copia el <span className="font-semibold">Access token</span> (caduca en ~1 hora).</li>
                  <li>Vuelve a esta página, pégalo arriba y pulsa «Analizar». El token no se guarda en ningún sitio.</li>
                </ol>
              </details>
              <button
                type="button"
                id="btn-analizar-restauracion"
                onClick={handleAnalizar}
                disabled={ownerToken.trim().length < 20}
                className="inline-flex items-center gap-2 rounded-xl bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-bold text-white dark:text-slate-900 shadow hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <KeyRound className="h-4 w-4" />
                2 · Analizar (solo lectura) y ver el plan completo
              </button>
              {error && <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">{error}</p>}
            </div>
          )}

          {phase === 'analyzing' && (
            <div className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300 py-3">
              <Loader2 className="h-5 w-5 animate-spin" /> Leyendo inventario y construyendo el plan (solo lectura, ningún cambio)…
            </div>
          )}

          {(phase === 'review' || phase === 'applying') && analysis?.summary && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-xs font-black text-slate-700 dark:text-slate-200">
                <ListChecks className="h-4 w-4" /> Plan de restauración (revísalo cuenta por cuenta)
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
                {[
                  { n: analysis.summary.restoreReady + analysis.summary.restoreCreate, label: 'Restaurables', tone: 'text-emerald-700 dark:text-emerald-300' },
                  { n: analysis.summary.renamed, label: 'Renombradas (incluidas)', tone: 'text-amber-700 dark:text-amber-300' },
                  { n: analysis.summary.ambiguous, label: 'AMBIGUAS (no se tocan)', tone: 'text-rose-700 dark:text-rose-300' },
                  { n: analysis.summary.inactive + analysis.summary.emailTakenOtherUid + analysis.summary.noPersona + analysis.summary.noDerivation, label: 'Excluidas', tone: 'text-slate-600 dark:text-slate-300' },
                  { n: analysis.summary.adminDecision, label: 'Administradores', tone: 'text-blue-700 dark:text-blue-300' },
                ].map((s, i) => (
                  <div key={i} className="rounded-xl border border-slate-200 dark:border-slate-700 py-2 px-1 bg-slate-50 dark:bg-slate-800/60">
                    <p className={`text-lg font-black ${s.tone}`}>{s.n}</p>
                    <p className="text-[10px] leading-tight text-slate-500 dark:text-slate-400">{s.label}</p>
                  </div>
                ))}
              </div>

              <div className="max-h-64 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-100 dark:divide-slate-800 text-[11px]">
                {groups.map(([kind, list]) => (
                  <div key={kind} className="p-2">
                    <p className={`font-bold ${toneClasses[kindLabel[kind]?.tone || 'neutral']}`}>
                      {kindLabel[kind]?.label || kind} — {list.length}
                    </p>
                    <ul className="mt-1 space-y-0.5">
                      {list.map((e) => (
                        <li key={e.uid} className="font-mono text-slate-600 dark:text-slate-300">
                          {e.cuentaUsername || e.displayName || '(sin usuario)'} → {e.targetEmail || '(sin email)'}
                          {e.reason ? <span className="block font-sans text-[10px] text-slate-400">{e.reason}</span> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  id="btn-descargar-respaldo-restauracion"
                  onClick={downloadBackup}
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Download className="h-4 w-4" /> Descargar respaldo (JSON, privado)
                </button>
                <span className="text-[10px] text-slate-400">Contiene inventario completo. Guárdalo fuera de Git. Es tu única vía de reversión.</span>
              </div>

              <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                <input type="checkbox" className="mt-0.5" checked={backupDownloaded} onChange={(e) => setBackupDownloaded(e.target.checked)} />
                He descargado y guardo el respaldo privado (lo necesitaré para cualquier reversión).
              </label>
              <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                <input type="checkbox" className="mt-0.5" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
                Entiendo que se sobrescriben contraseñas actuales, se invalidan las sesiones y el próximo acceso obliga a establecer una contraseña personal. Las ambigüedades y exclusiones no se tocarán.
              </label>
              <label htmlFor="restauracion-confirm-phrase" className="text-[11px] font-bold text-slate-700 dark:text-slate-200 block">
                Escribe exactamente <span className="font-mono bg-slate-100 dark:bg-slate-800 px-1 rounded">{CONFIRM_PHRASE}</span>
              </label>
              <input
                id="restauracion-confirm-phrase"
                type="text"
                autoComplete="off"
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-red-400"
                placeholder={CONFIRM_PHRASE}
              />

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  id="btn-aplicar-restauracion"
                  onClick={handleAplicar}
                  disabled={!canApply || applying}
                  className="inline-flex items-center gap-2 rounded-xl bg-red-700 hover:bg-red-800 disabled:opacity-40 disabled:cursor-not-allowed px-4 py-2.5 text-xs font-black text-white shadow cursor-pointer"
                >
                  {applying ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                  3 · Aplicar restauración (irreversible sin respaldo)
                </button>
                <button type="button" onClick={resetFlow} className="px-3 py-2 text-[11px] text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 cursor-pointer">
                  Cancelar y limpiar
                </button>
              </div>
              {error && <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">{error}</p>}
            </div>
          )}

          {phase === 'done' && applyResult && (
            <div className="space-y-3">
              {applyResult.success ? (
                <div className="rounded-xl border border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40 p-3 text-[11px] text-emerald-900 dark:text-emerald-200 space-y-1.5">
                  <p className="font-black text-sm flex items-center gap-2"><CheckCircle2 className="h-4 w-4" /> Restauración aplicada</p>
                  <p>Restauradas: <b>{applyResult.restored}</b> · Creadas: <b>{applyResult.created}</b> · Renombradas revertidas: <b>{applyResult.rebased}</b> · Administradores: <b>{applyResult.adminsRestored}</b> · Omitidas/excluidas: <b>{applyResult.skipped}</b> · Fallidas: <b>{applyResult.failed?.length ?? 0}</b></p>
                  <p>Todas las cuentas procesadas entran en su próximo acceso con el identificador original (apellido + rol) y la contraseña inicial; la aplicación les exigirá establecer una contraseña personal.</p>
                  <p className="font-semibold">Verificación testigo: entra tú con 1 Rol 1 y 1 Rol 2 de cada unidad y ADMIN2 antes de anunciarlo; revisa que el cuadrante carga correctamente.</p>
                </div>
              ) : (
                <div className="rounded-xl border border-rose-300 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40 p-3 text-[11px] text-rose-800 dark:text-rose-200 space-y-1.5">
                  <p className="font-black text-sm flex items-center gap-2"><XCircle className="h-4 w-4" /> La restauración no se completó</p>
                  <p>{error || applyResult.error || 'Error desconocido.'}</p>
                </div>
              )}
              {(applyResult.failed?.length ?? 0) > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40 p-2 text-[10px] text-amber-900 dark:text-amber-200">
                  <p className="font-bold mb-1">Fallidas (NO modificadas; revísalas individualmente):</p>
                  <ul className="font-mono space-y-0.5 max-h-40 overflow-y-auto">
                    {applyResult.failed!.map((f) => (
                      <li key={f.uid}>{f.uid}: {f.reason}</li>
                    ))}
                  </ul>
                </div>
              )}
              <button type="button" onClick={resetFlow} className="inline-flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2 text-[11px] font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                Cerrar y limpiar el panel
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
