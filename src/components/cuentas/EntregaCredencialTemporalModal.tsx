import React, { useEffect, useState } from 'react';
import {
  ShieldAlert,
  KeyRound,
  Eye,
  EyeOff,
  Copy,
  Check,
  Clock,
  AlertTriangle,
  CheckCircle2,
  X,
} from 'lucide-react';

export interface CredencialTemporalItem {
  cuentaUid: string;
  username: string;
  nombre: string;
  rol: 'ADMIN' | 'USUARIO';
  empleo?: string | null;
  temporaryPassword: string;
  preservedGoogleRecovery?: boolean;
  normalizedLegacyEmail?: boolean;
}

export interface IncidenciaActivacionItem {
  cuentaUid: string;
  username: string;
  nombre: string;
  status: string;
  code?: string;
  error?: string;
  guidance?: string;
}

interface EntregaCredencialTemporalModalProps {
  isOpen: boolean;
  credentials: CredencialTemporalItem[];
  incidents?: IncidenciaActivacionItem[];
  onCloseAndWipe: () => void;
}

const AUTO_WIPE_SECONDS = 180;

export const EntregaCredencialTemporalModal: React.FC<EntregaCredencialTemporalModalProps> = ({
  isOpen,
  credentials,
  incidents = [],
  onCloseAndWipe,
}) => {
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number>(AUTO_WIPE_SECONDS);

  useEffect(() => {
    if (!isOpen) return;
    setRevealedIds({});
    setCopiedId(null);
    setSecondsLeft(AUTO_WIPE_SECONDS);

    const interval = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(interval);
          onCloseAndWipe();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(interval);
  }, [isOpen, credentials.length, onCloseAndWipe]);

  if (!isOpen) return null;

  const baseUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://copia-ug-y-us.vercel.app/';

  const toggleReveal = (cuentaUid: string) => {
    setRevealedIds((prev) => ({ ...prev, [cuentaUid]: !prev[cuentaUid] }));
  };

  const handleCopySafeMessage = async (item: CredencialTemporalItem) => {
    const rolLabel = item.rol === 'ADMIN' ? 'ADMIN' : item.empleo || 'USUARIO';
    const text = `Acceso activado al Portal de Cuadrantes (${rolLabel})
URL de acceso: ${baseUrl}
Usuario: ${item.username}
Contraseña temporal de primer acceso (un solo uso): ${item.temporaryPassword}

Al entrar por primera vez deberás establecer tu contraseña personal definitiva (mínimo 12 caracteres con mayúscula, minúscula, número y símbolo). Esta contraseña temporal quedará invalidada automáticamente en cuanto la cambies.`;

    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(item.cuentaUid);
      window.setTimeout(() => setCopiedId(null), 2200);
    } catch {
      // Silencioso si el navegador bloquea el portapapeles
    }
  };

  const mins = Math.floor(secondsLeft / 60);
  const secs = String(secondsLeft % 60).padStart(2, '0');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-xs p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-2xl w-full max-h-[90vh] overflow-hidden flex flex-col">
        {/* Cabecera */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-emerald-500/20 text-emerald-400 rounded-lg">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold">
                Entrega Controlada de Credenciales Temporales
              </h3>
              <p className="text-xs text-slate-300">
                Visualización única en memoria · No se almacenan en Firestore ni en registros
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/20 text-amber-300 text-xs font-mono font-bold">
              <Clock className="w-3.5 h-3.5" />
              {mins}:{secs}
            </span>
            <button
              type="button"
              onClick={onCloseAndWipe}
              className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition cursor-pointer"
              title="Cerrar y limpiar de memoria"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Cuerpo */}
        <div className="p-5 overflow-y-auto space-y-4">
          <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
            <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold">Protección obligatoria de contraseñas temporales:</p>
              <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                <li>
                  Estas contraseñas <strong>NO se guardan en Firestore, ni en logs, ni en exportaciones</strong> y no podrán volver a consultarse al cerrar esta ventana.
                </li>
                <li>
                  Entrégalas únicamente al titular correspondiente por canal directo autorizado (nunca en grupos abiertos ni correos sin protección).
                </li>
                <li>
                  En el primer acceso, el usuario quedará obligado a definir su contraseña personal definitiva (&gt;=12 caracteres), invalidando automáticamente la temporal.
                </li>
              </ul>
            </div>
          </div>

          {credentials.length > 0 && (
            <div className="space-y-2.5">
              <h4 className="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" />
                Cuentas activadas ({credentials.length})
              </h4>

              {credentials.map((item) => {
                const isRevealed = Boolean(revealedIds[item.cuentaUid]);
                const isCopied = copiedId === item.cuentaUid;
                return (
                  <div
                    key={item.cuentaUid}
                    className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-bold text-slate-900 dark:text-white">
                          {item.nombre}{' '}
                          <span className="text-xs font-mono text-indigo-600 dark:text-indigo-400">
                            ({item.username})
                          </span>
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200">
                            {item.rol === 'ADMIN' ? 'ADMIN' : item.empleo || 'USUARIO'}
                          </span>
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
                            Cambio obligatorio en 1er acceso
                          </span>
                          {item.preservedGoogleRecovery && (
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300">
                              Respaldo Google conservado
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => toggleReveal(item.cuentaUid)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                        >
                          {isRevealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          {isRevealed ? 'Ocultar' : 'Mostrar'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCopySafeMessage(item)}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                            isCopied
                              ? 'bg-emerald-600 text-white'
                              : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                          }`}
                        >
                          {isCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          {isCopied ? 'Copiado' : 'Copiar entrega'}
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700">
                      <span className="text-[11px] font-semibold text-slate-500">
                        Contraseña temporal:
                      </span>
                      <code className="text-xs font-mono font-bold tracking-wider text-slate-900 dark:text-emerald-300 select-all">
                        {isRevealed ? item.temporaryPassword : '••••••••••••••••'}
                      </code>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {incidents.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <h4 className="text-xs font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" />
                Cuentas detenidas / omitidas sin sobrescribir nada ({incidents.length})
              </h4>
              {incidents.map((inc, idx) => (
                <div
                  key={`${inc.cuentaUid}-${idx}`}
                  className="p-3 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 text-xs space-y-1"
                >
                  <p className="font-bold text-slate-900 dark:text-white">
                    {inc.nombre || inc.cuentaUid}{' '}
                    {inc.username && (
                      <span className="font-mono text-amber-700 dark:text-amber-300">
                        ({inc.username})
                      </span>
                    )}{' '}
                    — <span className="uppercase text-[10px]">{inc.code || inc.status}</span>
                  </p>
                  {inc.error && (
                    <p className="text-slate-700 dark:text-slate-300">{inc.error}</p>
                  )}
                  {inc.guidance && (
                    <p className="text-[11px] text-amber-900 dark:text-amber-200 bg-white/70 dark:bg-slate-900/60 p-2 rounded-lg border border-amber-200/70 dark:border-amber-800/50">
                      {inc.guidance}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Pie */}
        <div className="px-6 py-4 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <p className="text-[11px] text-slate-500">
            Al pulsar confirmar, todas las contraseñas temporales se borrarán de la memoria del navegador.
          </p>
          <button
            type="button"
            onClick={onCloseAndWipe}
            className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-700 text-white text-xs font-bold rounded-xl transition cursor-pointer shrink-0"
          >
            Confirmar entrega y borrar de pantalla
          </button>
        </div>
      </div>
    </div>
  );
};
