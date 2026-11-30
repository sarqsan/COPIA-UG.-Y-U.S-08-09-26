import React, { useState } from 'react';
import { Empleo, Grupo, Persona } from '../../types';
import { provisionarCuentaZeroIamAdmin } from '../../services/authClientService';
import { normalizarApellidoParaLogin, getRolSuffixParaLogin } from '../../utils/credencialesHelper';
import type { CredencialTemporalItem } from './EntregaCredencialTemporalModal';
import {
  Link2,
  Copy,
  Check,
  X,
  ShieldCheck,
  KeyRound,
  MessageSquareShare,
  UserPlus,
  AlertCircle,
} from 'lucide-react';

interface CompartirEnlaceAltaModalProps {
  isOpen: boolean;
  onClose: () => void;
  personasSinCuenta?: Persona[];
  onProvisionedCredential?: (credential: CredencialTemporalItem) => void;
  onRefreshAfterProvision?: () => Promise<void>;
}

export const CompartirEnlaceAltaModal: React.FC<CompartirEnlaceAltaModalProps> = ({
  isOpen,
  onClose,
  personasSinCuenta = [],
  onProvisionedCredential,
  onRefreshAfterProvision,
}) => {
  const [activeTab, setActiveTab] = useState<'acceso' | 'alta'>('acceso');
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>('');
  const [grupo, setGrupo] = useState<Grupo>('U.G.');
  const [empleo, setEmpleo] = useState<Empleo>('ROL 2');
  const [nombre, setNombre] = useState<string>('');
  const [username, setUsername] = useState<string>('');
  const [provisioning, setProvisioning] = useState<boolean>(false);
  const [provisionError, setProvisionError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedMsg, setCopiedMsg] = useState(false);

  if (!isOpen) return null;

  const baseUrl =
    typeof window !== 'undefined'
      ? window.location.origin + window.location.pathname
      : 'https://copia-ug-y-us.vercel.app/';

  const mensajeWhatsApp = `PORTAL DE PERSONAL (U.G. / U.S.)
Accede a tus cuadrantes, guardias e imaginarias en:
${baseUrl}

Inicia sesión con tu nombre de usuario y tu contraseña personal.
Si es tu primer acceso, utiliza la contraseña temporal entregada por Administración y define inmediatamente tu contraseña personal (>=12 caracteres).`;

  const handleSelectPersona = (personaId: string) => {
    setSelectedPersonaId(personaId);
    setProvisionError(null);
    const p = personasSinCuenta.find((x) => x.id === personaId);
    if (p) {
      setNombre(p.nombre);
      setGrupo(p.grupo || (p.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'));
      setEmpleo(p.empleo || 'ROL 2');
      const suggested = `${normalizarApellidoParaLogin(p.nombre)}${getRolSuffixParaLogin(p.empleo)}`;
      setUsername(suggested);
    }
  };

  const handleProvisionZeroIam = async (e: React.FormEvent) => {
    e.preventDefault();
    setProvisionError(null);
    const cleanUser = username.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (!cleanUser || cleanUser.length < 4) {
      setProvisionError('Introduce un nombre de usuario válido (mínimo 4 caracteres).');
      return;
    }

    setProvisioning(true);
    try {
      const res = await provisionarCuentaZeroIamAdmin({
        username: cleanUser,
        generateTemporaryPassword: true,
        nombre: nombre.trim() || undefined,
        grupo,
        empleo,
        personaId: selectedPersonaId || null,
      });

      if (!res.success || !res.temporaryPassword || !res.cuenta) {
        setProvisionError(
          res.error || 'No se pudo dar de alta y activar la cuenta en Firebase Authentication.'
        );
        return;
      }

      if (onRefreshAfterProvision) {
        await onRefreshAfterProvision().catch(() => {});
      }

      const credential: CredencialTemporalItem = {
        cuentaUid: res.cuenta.uid,
        username: cleanUser,
        nombre: res.cuenta.nombre || nombre.trim() || cleanUser,
        rol: 'USUARIO',
        empleo,
        temporaryPassword: res.temporaryPassword,
      };

      setSelectedPersonaId('');
      setNombre('');
      setUsername('');
      onClose();
      onProvisionedCredential?.(credential);
    } catch (err: any) {
      setProvisionError(err?.message || 'Error conectando con el servidor.');
    } finally {
      setProvisioning(false);
    }
  };

  const handleCopyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
    } catch {
      // Silencioso
    }
  };

  const handleCopyWhatsAppMessage = async () => {
    try {
      await navigator.clipboard.writeText(mensajeWhatsApp);
      setCopiedMsg(true);
      setTimeout(() => setCopiedMsg(false), 2500);
    } catch {
      // Silencioso
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4">
      <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-lg w-full overflow-hidden flex flex-col my-6">
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-500/20 text-blue-400 rounded-xl">
              <Link2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold">Acceso y Alta Segura de Usuarios (Zero-IAM)</h3>
              <p className="text-xs text-slate-400">
                Sin enlaces caducables ni contraseñas en URLs · Activación directa con contraseña temporal
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 p-1.5 gap-1.5">
          <button
            type="button"
            onClick={() => setActiveTab('acceso')}
            className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer ${
              activeTab === 'acceso'
                ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-xs border border-slate-200 dark:border-slate-700'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>Enlace Limpio del Portal</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('alta')}
            className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer ${
              activeTab === 'alta'
                ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-xs border border-slate-200 dark:border-slate-700'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Alta Rápida Zero-IAM</span>
          </button>
        </div>

        <div className="p-6 space-y-4 max-h-[75vh] overflow-y-auto">
          {activeTab === 'acceso' ? (
            <>
              <div className="p-3.5 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/60 rounded-2xl text-xs text-blue-950 dark:text-blue-200 space-y-1.5">
                <div className="font-bold flex items-center gap-1.5 text-blue-900 dark:text-blue-300">
                  <ShieldCheck className="w-4 h-4 text-blue-600" />
                  <span>Enlace Oficial de Acceso (Sin Credenciales en la URL)</span>
                </div>
                <p className="text-[11px] leading-relaxed opacity-95">
                  Comparte este enlace limpio con el personal. Para cuentas históricas existentes, activa su
                  acceso desde la tabla principal («Activar acceso» o «Activar pendientes por lote») y entrega
                  la contraseña temporal únicamente al titular.
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  URL del Portal:
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={baseUrl}
                    className="w-full text-xs font-mono text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-2.5 select-all"
                  />
                  <button
                    type="button"
                    onClick={() => handleCopyLink(baseUrl)}
                    className={`px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-1.5 transition shrink-0 shadow-xs cursor-pointer ${
                      copiedLink ? 'bg-emerald-600 text-white' : 'bg-blue-600 hover:bg-blue-700 text-white'
                    }`}
                  >
                    {copiedLink ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                    <span>{copiedLink ? 'Copiado' : 'Copiar'}</span>
                  </button>
                </div>
              </div>

              <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                  Mensaje Informativo Seguro (sin contraseñas):
                </label>
                <div className="p-3 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-xl text-[11px] font-mono text-slate-700 dark:text-slate-300 whitespace-pre-wrap leading-relaxed">
                  {mensajeWhatsApp}
                </div>
                <button
                  type="button"
                  onClick={handleCopyWhatsAppMessage}
                  className={`w-full py-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-2 transition cursor-pointer ${
                    copiedMsg
                      ? 'bg-emerald-600 text-white'
                      : 'bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-700 text-white'
                  }`}
                >
                  {copiedMsg ? <Check className="w-4 h-4" /> : <MessageSquareShare className="w-4 h-4" />}
                  <span>{copiedMsg ? 'Mensaje copiado' : 'Copiar Mensaje de Acceso'}</span>
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={handleProvisionZeroIam} className="space-y-4">
              <div className="p-3.5 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-2xl text-xs text-emerald-950 dark:text-emerald-200 space-y-1">
                <p className="font-bold">Alta Administrativa Compatible con Zero-IAM (Spark 0 €)</p>
                <p className="text-[11px] leading-relaxed">
                  Sustituye los antiguos enlaces de invitación: crea directamente la cuenta operativa, su
                  identidad en Firebase Auth y su vínculo en <code>/auth_links</code> con una contraseña
                  temporal aleatoria de 16 caracteres (cambio obligatorio en primer acceso).
                </p>
              </div>

              {provisionError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{provisionError}</span>
                </div>
              )}

              {personasSinCuenta.length > 0 && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Seleccionar persona existente sin cuenta (opcional):
                  </label>
                  <select
                    value={selectedPersonaId}
                    onChange={(e) => handleSelectPersona(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  >
                    <option value="">-- Nueva persona / alta manual --</option>
                    {personasSinCuenta.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.nombre} ({p.empleo} · {p.grupo === 'US_SEGURIDAD' ? 'U.S.' : 'U.G.'})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Unidad:
                  </label>
                  <select
                    value={grupo}
                    disabled={Boolean(selectedPersonaId)}
                    onChange={(e) => setGrupo(e.target.value as Grupo)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white disabled:opacity-70"
                  >
                    <option value="U.G.">U.G. (24h)</option>
                    <option value="US_SEGURIDAD">U.S. (12h)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Rol Operativo:
                  </label>
                  <select
                    value={empleo}
                    disabled={Boolean(selectedPersonaId)}
                    onChange={(e) => setEmpleo(e.target.value as Empleo)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white disabled:opacity-70"
                  >
                    <option value="ROL 1">ROL 1</option>
                    <option value="ROL 2">ROL 2</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Nombre visible:
                </label>
                <input
                  type="text"
                  required
                  value={nombre}
                  onChange={(e) => setNombre(e.target.value)}
                  placeholder="Ej: GARCÍA"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-900 dark:text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Nombre de usuario para login:
                </label>
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Ej: garciarol1 o ruizrol2"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs font-mono text-slate-900 dark:text-white"
                />
              </div>

              <button
                type="submit"
                disabled={provisioning}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-md transition disabled:opacity-50 cursor-pointer"
              >
                {provisioning
                  ? 'Creando y activando cuenta...'
                  : 'Crear Cuenta y Generar Contraseña Temporal Segura'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
