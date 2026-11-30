import React, { useState } from 'react';
import {
  KeyRound,
  Lock,
  CheckCircle2,
  AlertCircle,
  X,
  Eye,
  EyeOff,
  ShieldCheck,
  AlertTriangle,
} from 'lucide-react';
import { useAuth } from '../../firebase/context';
import { actualizarCredencialesUsuario } from '../../services/cuentasService';
import { activarAccesoCuentaAdmin } from '../../services/authClientService';
import { validateStrongPassword, MIN_PASSWORD_LENGTH } from '../../utils/passwordPolicy';
import { getVisibleAlias } from '../../utils/aliasHelper';

interface CambiarPasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const CambiarPasswordModal: React.FC<CambiarPasswordModalProps> = ({ isOpen, onClose }) => {
  const { currentCuenta, currentPersona, isImpersonating, isGoogleRecoverySession, refreshProfile } =
    useAuth();

  const [currentPassword, setCurrentPassword] = useState('');
  const [existingCollisionPassword, setExistingCollisionPassword] = useState('');
  const [nuevaPassword, setNuevaPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collisionGuidance, setCollisionGuidance] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  if (!isOpen || !currentCuenta) return null;

  const aliasVisible = getVisibleAlias(currentPersona || currentCuenta);
  const historicalUsername = currentCuenta.username || currentCuenta.uid;
  const isAdminGoogleRecovery = isGoogleRecoverySession && currentCuenta.rol === 'ADMIN';

  const resetAndClose = () => {
    setSuccessMessage(null);
    setError(null);
    setCollisionGuidance(null);
    setCurrentPassword('');
    setExistingCollisionPassword('');
    setNuevaPassword('');
    setConfirmPassword('');
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isImpersonating) {
      setError('Acción bloqueada: el modo "Ver como usuario" es de solo lectura.');
      return;
    }

    const policy = validateStrongPassword(nuevaPassword, {
      username: historicalUsername,
      nombre: aliasVisible,
    });
    if (!policy.valid) {
      setError(policy.errors.join(' '));
      return;
    }

    if (nuevaPassword !== confirmPassword) {
      setError('Las contraseñas no coinciden.');
      return;
    }

    // Caso especial ADMIN conectado con Google (p. ej. ADMIN 1):
    // NUNCA tocar la contraseña de Gmail; activar/vincular la credencial técnica `<username>@grupo.local`
    // conservando intactos el cuentaUid histórico y el vínculo Google de recuperación.
    if (isAdminGoogleRecovery) {
      setLoading(true);
      setError(null);
      try {
        const mode = existingCollisionPassword.trim()
          ? 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
          : 'ADMIN_SELF_PASSWORD';
        const res = await activarAccesoCuentaAdmin({
          cuentaUid: currentCuenta.uid,
          mode,
          existingPassword: existingCollisionPassword.trim() || undefined,
          newPassword: nuevaPassword,
        });

        if (!res.success) {
          if (res.code === 'EMAIL_EXISTS') {
            setCollisionGuidance(
              res.guidance ||
                `Ya existe un registro previo para este usuario en Firebase Authentication. No se ha borrado ni sobrescrito nada automáticamente.`
            );
          }
          setError(res.error || 'No se pudo activar tu contraseña ordinaria de usuario.');
          return;
        }

        setCollisionGuidance(null);
        await refreshProfile().catch(() => {});
        setSuccessMessage(
          `¡Contraseña ordinaria activada y verificada para "${historicalUsername}"! Tu cuenta histórica y tu respaldo de Google se han conservado intactos. Cierra sesión e inicia con usuario "${historicalUsername}" y esta contraseña para comprobarlo.`
        );
      } catch (err: any) {
        setError(err?.message || 'Error al activar la contraseña ordinaria.');
      } finally {
        setLoading(false);
      }
      return;
    }

    // Sesión ordinaria no Google: si la sesión fuera externa en un usuario no ADMIN, bloquear aquí también
    if (isGoogleRecoverySession) {
      setError(
        'Has accedido con un proveedor externo y no con usuario y contraseña. Contacta con Administración para activar tu acceso ordinario.'
      );
      return;
    }

    if (!currentCuenta.requiereCambioCredenciales && !currentPassword) {
      setError('Debes introducir tu contraseña actual para confirmar el cambio.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      await actualizarCredencialesUsuario(
        currentCuenta.uid,
        historicalUsername,
        nuevaPassword,
        currentPassword || undefined,
        historicalUsername
      );
      setSuccessMessage(
        `¡Contraseña actualizada y verificada para "${historicalUsername}"! La contraseña anterior ha quedado invalidada.`
      );
    } catch (err: any) {
      setError(err?.message || 'Error al guardar la nueva contraseña.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-md w-full overflow-hidden flex flex-col">
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-500/20 text-blue-400 rounded-lg">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold">
                {isAdminGoogleRecovery
                  ? `Activar Contraseña Ordinaria (${historicalUsername})`
                  : 'Cambiar Contraseña'}
              </h3>
              <p className="text-xs text-slate-300">
                Política robusta: mínimo {MIN_PASSWORD_LENGTH} caracteres con complejidad
              </p>
            </div>
          </div>
          <button
            onClick={resetAndClose}
            className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {successMessage ? (
            <div className="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-xl text-center space-y-3">
              <CheckCircle2 className="w-9 h-9 text-emerald-600 mx-auto" />
              <p className="text-xs font-bold text-emerald-800 dark:text-emerald-200 leading-relaxed">
                {successMessage}
              </p>
              <button
                type="button"
                onClick={resetAndClose}
                className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Entendido
              </button>
            </div>
          ) : (
            <>
              {error && (
                <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {isAdminGoogleRecovery && (
                <div className="p-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-xl text-xs text-blue-800 dark:text-blue-200 flex items-start gap-2">
                  <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
                  <div className="space-y-1">
                    <p className="font-bold">Sesión de recuperación Google detectada</p>
                    <p>
                      Tu cuenta de Google <strong>no será modificada</strong>. Al guardar, se vinculará
                      la contraseña ordinaria para tu usuario <strong>{historicalUsername}</strong>{' '}
                      conservando intactos tu cuenta histórica y tu respaldo de Google.
                    </p>
                  </div>
                </div>
              )}

              {collisionGuidance && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-900 dark:text-amber-200 space-y-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                    <div>
                      <p className="font-bold">Registro previo detectado (sin borrado automático)</p>
                      <p className="mt-1 leading-relaxed">{collisionGuidance}</p>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold mb-1">
                      Contraseña anterior de {historicalUsername} (opcional, si la recuerdas):
                    </label>
                    <input
                      type="password"
                      value={existingCollisionPassword}
                      onChange={(e) => setExistingCollisionPassword(e.target.value)}
                      placeholder="Introdúcela aquí para vincular y sustituirla por la nueva"
                      className="w-full text-xs font-medium text-slate-900 dark:text-white bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 rounded-lg py-2 px-3 focus:outline-none focus:border-amber-500"
                    />
                  </div>
                </div>
              )}

              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 space-y-0.5">
                <p className="text-[10px] uppercase font-bold text-slate-400">Cuenta activa:</p>
                <p className="font-bold text-slate-900 dark:text-white">
                  Usuario: <span className="font-mono">{historicalUsername}</span> · Alias: {aliasVisible}
                </p>
                <p className="text-[11px] text-slate-500">
                  Para cambiar tu alias visible utiliza la opción «Mi Perfil / Alias».
                </p>
              </div>

              {!isAdminGoogleRecovery && !currentCuenta.requiereCambioCredenciales && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Contraseña actual:
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                    <input
                      type="password"
                      required
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      placeholder="Introduce tu contraseña actual"
                      className="w-full text-xs font-medium text-slate-900 dark:text-white bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl py-2 pl-9 pr-3 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  {isAdminGoogleRecovery
                    ? `Nueva Contraseña Ordinaria para ${historicalUsername} (mín. ${MIN_PASSWORD_LENGTH} caracteres):`
                    : `Nueva Contraseña (mín. ${MIN_PASSWORD_LENGTH} caracteres):`}
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={nuevaPassword}
                    onChange={(e) => setNuevaPassword(e.target.value)}
                    placeholder="Mayúscula, minúscula, número y símbolo"
                    className="w-full text-xs font-medium text-slate-900 dark:text-white bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl py-2 pl-9 pr-10 focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-2 text-slate-400 hover:text-slate-600 dark:hover:text-white p-1 cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Confirmar Nueva Contraseña:
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repite la nueva contraseña"
                    className="w-full text-xs font-medium text-slate-900 dark:text-white bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl py-2 pl-9 pr-3 focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={resetAndClose}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-xs font-bold rounded-xl transition cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={loading || isImpersonating}
                  className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-md transition disabled:opacity-50 cursor-pointer"
                >
                  {loading
                    ? 'Verificando y guardando...'
                    : isAdminGoogleRecovery
                      ? existingCollisionPassword.trim()
                        ? 'Vincular y Guardar'
                        : 'Activar Contraseña Ordinaria'
                      : 'Guardar Contraseña'}
                </button>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
};
