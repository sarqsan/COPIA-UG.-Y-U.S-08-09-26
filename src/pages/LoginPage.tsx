import React, { useEffect, useState } from 'react';
import { useAuth } from '../firebase/context';
import {
  activarAccesoCuentaAdmin,
  loginViaServer,
  loginWithGoogleViaServer,
  changePasswordViaServer,
  type AuthSessionInfo,
} from '../services/authClientService';
import { validateStrongPassword, MIN_PASSWORD_LENGTH } from '../utils/passwordPolicy';
import { Cuenta } from '../types';
import {
  Shield,
  Lock,
  User,
  KeyRound,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  LogIn,
  LogOut,
  ShieldCheck,
  FileCheck2,
} from 'lucide-react';
import { ConsultaAvisoPrivacidadModal } from '../components/auth/ConsultaAvisoPrivacidadModal';
import { PROTECCION_DATOS_AVISO_VERSION } from '../constants/proteccionDatosAviso';

interface LoginPageProps {
  onLoginComplete?: () => void;
  forcedInitialAccount?: Cuenta | null;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  onLoginComplete,
  forcedInitialAccount = null,
}) => {
  const { completeAuthenticatedSession, logout, authError, isGoogleRecoverySession } = useAuth();

  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [mfaRequired, setMfaRequired] = useState(false);
  const [pendingGoogleIdToken, setPendingGoogleIdToken] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Flujo obligatorio de actualización de credenciales para primer acceso
  const [pendingAccount, setPendingAccount] = useState<Cuenta | null>(forcedInitialAccount);
  const [pendingCustomToken, setPendingCustomToken] = useState<string | null>(null);
  const [pendingDataProtection, setPendingDataProtection] = useState<any>(null);
  const [pendingSessionInfo, setPendingSessionInfo] = useState<AuthSessionInfo | null>(null);
  const [isAvisoPrivacidadOpen, setIsAvisoPrivacidadOpen] = useState(false);
  const [nuevoUsername, setNuevoUsername] = useState(forcedInitialAccount?.username || '');
  const [nuevaPassword, setNuevaPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [existingCollisionPassword, setExistingCollisionPassword] = useState('');
  const [collisionEmailExistsGuidance, setCollisionEmailExistsGuidance] = useState<string | null>(
    null
  );
  const [showNewPassword, setShowNewPassword] = useState(false);

  useEffect(() => {
    if (forcedInitialAccount) {
      setPendingAccount(forcedInitialAccount);
      setNuevoUsername(forcedInitialAccount.username || '');
    }
  }, [forcedInitialAccount]);

  const activePendingAccount = pendingAccount || forcedInitialAccount;
  const activePendingIsGoogleRecovery = Boolean(
    pendingSessionInfo?.isGoogleRecoverySession || isGoogleRecoverySession
  );

  const finishLoginResponse = async (res: Awaited<ReturnType<typeof loginViaServer>>) => {
    if (res.passwordChangeRequired || res.cuenta?.requiereCambioCredenciales) {
      setPendingAccount(res.cuenta!);
      setPendingCustomToken(res.firebaseCustomToken ?? null);
      setPendingDataProtection(res.proteccionDatos ?? null);
      setPendingSessionInfo(res.authSessionInfo ?? null);
      setNuevoUsername(res.cuenta!.username || '');
      setNuevaPassword('');
      setConfirmPassword('');
      setExistingCollisionPassword('');
      setCollisionEmailExistsGuidance(null);
      setPassword('');
      setPendingGoogleIdToken(null);
      setMfaRequired(false);
      setTotpCode('');
      return;
    }

    setPendingGoogleIdToken(null);
    setMfaRequired(false);
    setTotpCode('');
    await completeAuthenticatedSession(
      res.cuenta!,
      res.firebaseCustomToken,
      res.proteccionDatos ?? null,
      res.authSessionInfo ?? null
    );
    onLoginComplete?.();
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (pendingGoogleIdToken) {
      if (!totpCode.trim()) {
        setError('Introduce el código de verificación en dos pasos (TOTP).');
        return;
      }
      setGoogleLoading(true);
      try {
        const res = await loginWithGoogleViaServer({
          existingIdToken: pendingGoogleIdToken,
          totpCode: totpCode.trim(),
        });

        if (res.mfaRequired && !res.success) {
          setMfaRequired(true);
          setError(res.error || 'Código de verificación en dos pasos incorrecto o caducado.');
          return;
        }

        if (!res.success || !res.cuenta) {
          setPendingGoogleIdToken(null);
          setMfaRequired(false);
          setTotpCode('');
          setError(res.error || 'No se pudo completar el acceso con Google.');
          return;
        }

        await finishLoginResponse(res);
      } catch (err: any) {
        setPendingGoogleIdToken(null);
        setMfaRequired(false);
        setTotpCode('');
        setError(err?.message || 'Error verificando la sesión con el servidor.');
      } finally {
        setGoogleLoading(false);
      }
      return;
    }

    const cleanId = identifier.trim();
    if (!cleanId || !password) {
      setError('Introduce tu nombre de usuario y contraseña.');
      return;
    }

    setLoading(true);
    try {
      const res = await loginViaServer({
        identifier: cleanId,
        password,
        totpCode: mfaRequired ? totpCode.trim() : undefined,
      });

      if (res.mfaRequired && !res.success) {
        setMfaRequired(true);
        setError(res.error || 'Introduce el código TOTP de verificación en dos pasos.');
        return;
      }

      if (!res.success || !res.cuenta) {
        setError(res.error || 'Usuario o contraseña incorrectos.');
        return;
      }

      await finishLoginResponse(res);
    } catch (err: any) {
      setError(err?.message || 'Error verificando credenciales con el servidor.');
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    setError(null);
    setGoogleLoading(true);
    try {
      const res = await loginWithGoogleViaServer({
        existingIdToken: pendingGoogleIdToken || undefined,
        totpCode: pendingGoogleIdToken && totpCode.trim() ? totpCode.trim() : undefined,
      });

      if (res.mfaRequired && !res.success) {
        setPendingGoogleIdToken(res.firebaseIdToken || pendingGoogleIdToken);
        setMfaRequired(true);
        setError(res.error || 'Introduce el código TOTP de verificación en dos pasos.');
        return;
      }

      if (!res.success || !res.cuenta) {
        setPendingGoogleIdToken(null);
        setMfaRequired(false);
        setTotpCode('');
        setError(res.error || 'No se pudo completar el acceso con Google.');
        return;
      }

      await finishLoginResponse(res);
    } catch (err: any) {
      setPendingGoogleIdToken(null);
      setMfaRequired(false);
      setTotpCode('');
      setError(err?.message || 'Error verificando la identidad con el servidor.');
    } finally {
      setGoogleLoading(false);
    }
  };

  const handleCancelGoogleMfa = async () => {
    setError(null);
    setPendingGoogleIdToken(null);
    setMfaRequired(false);
    setTotpCode('');
    await logout();
  };

  const handleCompleteFirstLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePendingAccount) return;
    setError(null);

    const expectedUsername = activePendingAccount.username || activePendingAccount.uid;
    const policy = validateStrongPassword(nuevaPassword, {
      username: expectedUsername,
      nombre: activePendingAccount.nombre,
    });
    if (!policy.valid) {
      setError(policy.errors.join(' '));
      return;
    }

    if (nuevaPassword !== confirmPassword) {
      setError('Las contraseñas no coinciden.');
      return;
    }

    setLoading(true);
    try {
      // Si un ADMIN accedió por Google (recuperación) con cambio pendiente, JAMÁS modificar
      // la contraseña de su Gmail: activar/vincular la identidad técnica ordinaria de usuario y contraseña.
      if (activePendingIsGoogleRecovery && activePendingAccount.rol === 'ADMIN') {
        const mode = existingCollisionPassword.trim()
          ? 'LINK_EXISTING_WITH_KNOWN_PASSWORD'
          : 'ADMIN_SELF_PASSWORD';
        const actRes = await activarAccesoCuentaAdmin({
          cuentaUid: activePendingAccount.uid,
          mode,
          existingPassword: existingCollisionPassword.trim() || undefined,
          newPassword: nuevaPassword,
        });

        if (!actRes.success) {
          if (actRes.code === 'EMAIL_EXISTS') {
            setCollisionEmailExistsGuidance(
              actRes.guidance ||
                'Ya existe un registro previo en Firebase Authentication para este usuario. Introduce su contraseña anterior si la recuerdas para vincularlo y actualizarlo, o limpia solo esa entrada en Firebase Console sin tocar Firestore ni Google.'
            );
          }
          setError(actRes.error || 'No se pudo activar tu credencial ordinaria de administrador.');
          return;
        }

        const updatedCuenta: Cuenta = {
          ...activePendingAccount,
          requiereCambioCredenciales: false,
        };
        await completeAuthenticatedSession(
          updatedCuenta,
          pendingCustomToken,
          pendingDataProtection,
          pendingSessionInfo
        );
        setPendingAccount(null);
        setPendingCustomToken(null);
        setPendingDataProtection(null);
        setPendingSessionInfo(null);
        setNuevaPassword('');
        setConfirmPassword('');
        setExistingCollisionPassword('');
        setCollisionEmailExistsGuidance(null);
        onLoginComplete?.();
        return;
      }

      const res = await changePasswordViaServer({
        newPassword: nuevaPassword,
        expectedUsername,
      });

      if (!res.success || !res.cuenta) {
        setError(res.error || 'No se pudieron guardar tus nuevas credenciales.');
        return;
      }

      await completeAuthenticatedSession(
        res.cuenta,
        res.firebaseCustomToken ?? pendingCustomToken,
        res.proteccionDatos ?? pendingDataProtection,
        pendingSessionInfo
      );
      setPendingAccount(null);
      setPendingCustomToken(null);
      setPendingDataProtection(null);
      setPendingSessionInfo(null);
      setNuevaPassword('');
      setConfirmPassword('');
      onLoginComplete?.();
    } catch (err: any) {
      setError(err?.message || 'Error guardando las nuevas credenciales.');
    } finally {
      setLoading(false);
    }
  };

  const handleCancelInitialChange = async () => {
    setError(null);
    setPendingAccount(null);
    setPendingCustomToken(null);
    setPendingDataProtection(null);
    setPendingSessionInfo(null);
    setNuevaPassword('');
    setConfirmPassword('');
    setExistingCollisionPassword('');
    setCollisionEmailExistsGuidance(null);
    await logout();
  };

  if (activePendingAccount) {
    const policyPreview = validateStrongPassword(nuevaPassword, {
      username: nuevoUsername || activePendingAccount.username,
      nombre: activePendingAccount.nombre,
    });

    return (
      <div
        id="mandatory-password-change-page"
        className="min-h-screen flex items-center justify-center bg-slate-950 p-4"
      >
        <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="bg-slate-900 p-6 text-white flex items-center gap-3">
            <div className="p-2.5 bg-blue-500/20 rounded-xl text-blue-400">
              <KeyRound className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-lg font-black">Cambio Obligatorio de Contraseña</h2>
              <p className="text-xs text-slate-300">
                Primer acceso detectado — define una contraseña nueva antes de entrar en la aplicación (mínimo {MIN_PASSWORD_LENGTH} caracteres)
              </p>
            </div>
          </div>

          <form onSubmit={handleCompleteFirstLogin} className="p-6 space-y-4">
            {error && (
              <div
                role="alert"
                className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {activePendingIsGoogleRecovery && activePendingAccount.rol === 'ADMIN' && (
              <div className="p-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-xl text-xs text-blue-800 dark:text-blue-200 space-y-1">
                <p className="font-bold">Acceso de recuperación Google detectado</p>
                <p>
                  Tu cuenta de Google no será modificada. Esta contraseña se aplicará exclusivamente a
                  tu usuario ordinario <strong>{activePendingAccount.username || activePendingAccount.uid}</strong>{' '}
                  conservando tu cuenta histórica y el respaldo de Google.
                </p>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Nombre de usuario asignado (no modificable)
              </label>
              <input
                type="text"
                readOnly
                value={nuevoUsername || activePendingAccount.username || activePendingAccount.uid}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/80 px-3 py-2.5 text-sm font-mono font-bold text-slate-700 dark:text-slate-200 cursor-not-allowed"
              />
            </div>

            {collisionEmailExistsGuidance && (
              <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-800 dark:text-amber-200 space-y-2">
                <p className="font-bold">Identidad previa detectada en Firebase Authentication</p>
                <p>{collisionEmailExistsGuidance}</p>
                <div>
                  <label className="block text-[11px] font-bold mb-1">
                    Contraseña anterior de {activePendingAccount.username} (opcional, si la recuerdas):
                  </label>
                  <input
                    type="password"
                    value={existingCollisionPassword}
                    onChange={(e) => setExistingCollisionPassword(e.target.value)}
                    placeholder="Introduce la contraseña anterior para vincular y actualizar"
                    className="w-full rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}

            <div>
              <label
                htmlFor="initial-new-password"
                className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1"
              >
                Nueva contraseña personal
              </label>
              <div className="relative">
                <input
                  id="initial-new-password"
                  type={showNewPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  value={nuevaPassword}
                  onChange={(e) => setNuevaPassword(e.target.value)}
                  placeholder="Mínimo 12 caracteres (Mayús, minús, número y símbolo)"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2.5 pr-10 text-sm text-slate-900 dark:text-white"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPassword(!showNewPassword)}
                  className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  {showNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <div className="mt-2 text-[11px] space-y-1 text-slate-500">
                <p className={policyPreview.valid ? 'text-emerald-600 font-semibold' : ''}>
                  Requisitos: mínimo 12 caracteres, mayúscula, minúscula, número, símbolo especial y distinta de tu nombre de usuario.
                </p>
              </div>
            </div>

            <div>
              <label
                htmlFor="initial-confirm-password"
                className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1"
              >
                Confirmar nueva contraseña
              </label>
              <input
                id="initial-confirm-password"
                type={showNewPassword ? 'text' : 'password'}
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2.5 text-sm text-slate-900 dark:text-white"
              />
            </div>

            <button
              id="btn-save-initial-password"
              type="submit"
              disabled={loading || !policyPreview.valid}
              className="w-full py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow-lg transition disabled:opacity-50 cursor-pointer"
            >
              {loading ? 'Guardando nueva contraseña...' : 'Guardar y Acceder al Portal'}
            </button>

            <button
              type="button"
              onClick={handleCancelInitialChange}
              disabled={loading}
              className="w-full py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 font-semibold text-xs flex items-center justify-center gap-1.5 transition cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Cerrar sesión</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div id="login-page" className="min-h-screen flex items-center justify-center bg-slate-950 p-4">
      <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 p-6 text-white text-center space-y-2">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-blue-500/20 border border-blue-400/30 flex items-center justify-center">
            <Shield className="w-7 h-7 text-blue-400" />
          </div>
          <h1 className="text-xl font-black tracking-tight">Portal Operativo de Cuadrantes</h1>
          <p className="text-xs text-slate-300">
            Acceso mediante usuario y contraseña — Unidades U.G. y U.S.
          </p>
        </div>

        <form onSubmit={handleLogin} className="p-6 space-y-4">
          {(error || authError) && (
            <div
              role="alert"
              className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error || authError}</span>
            </div>
          )}

          <div>
            <label
              htmlFor="login-identifier"
              className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1"
            >
              Nombre de usuario
            </label>
            <div className="relative">
              <User className="absolute left-3 top-3 w-4 h-4 text-slate-400" />
              <input
                id="login-identifier"
                type="text"
                autoComplete="username"
                required={!pendingGoogleIdToken}
                disabled={Boolean(pendingGoogleIdToken)}
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="Introduce tu usuario"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 py-2.5 pl-10 pr-3 text-sm text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 disabled:opacity-50"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="login-password"
              className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1"
            >
              Contraseña
            </label>
            <div className="relative">
              <Lock className="absolute left-3 top-3 w-4 h-4 text-slate-400" />
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required={!pendingGoogleIdToken}
                disabled={Boolean(pendingGoogleIdToken)}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Introduce tu contraseña"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 py-2.5 pl-10 pr-10 text-sm text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 disabled:opacity-50"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-white p-0.5 cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {mfaRequired && (
            <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 space-y-2">
              <label
                htmlFor="login-totp"
                className="block text-xs font-bold text-blue-900 dark:text-blue-200 flex items-center gap-1.5"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>Código de Verificación en Dos Pasos (TOTP)</span>
              </label>
              <input
                id="login-totp"
                type="text"
                inputMode="numeric"
                maxLength={6}
                required
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                placeholder="000000"
                className="w-full rounded-xl border border-blue-300 dark:border-blue-700 bg-white dark:bg-slate-900 px-3 py-2 text-center font-mono text-base tracking-widest text-slate-900 dark:text-white"
              />
              {pendingGoogleIdToken && (
                <button
                  type="button"
                  onClick={handleCancelGoogleMfa}
                  disabled={googleLoading}
                  className="w-full text-[11px] font-semibold text-blue-700 dark:text-blue-300 hover:underline cursor-pointer"
                >
                  Cancelar verificación con Google
                </button>
              )}
            </div>
          )}

          <button
            id="btn-login-submit"
            type="submit"
            disabled={loading || googleLoading}
            className="w-full py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow-lg flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
          >
            <LogIn className="w-4 h-4" />
            <span>
              {loading || googleLoading
                ? 'Autenticando sesión...'
                : pendingGoogleIdToken
                  ? 'Verificar código y acceder'
                  : 'Iniciar Sesión'}
            </span>
          </button>

          {!pendingGoogleIdToken && (
            <div className="space-y-2.5 pt-1">
              <div className="relative flex items-center justify-center">
                <div className="w-full border-t border-slate-200 dark:border-slate-800" />
                <span className="bg-white dark:bg-slate-900 px-3 text-[11px] font-semibold text-slate-400 whitespace-nowrap">
                  acceso provisional / recuperación administrativa
                </span>
                <div className="w-full border-t border-slate-200 dark:border-slate-800" />
              </div>

              <button
                id="btn-login-google"
                type="button"
                onClick={handleGoogleLogin}
                disabled={loading || googleLoading}
                className="w-full py-2.5 px-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-750 text-slate-800 dark:text-slate-100 font-bold text-sm shadow-sm flex items-center justify-center gap-2.5 transition disabled:opacity-50 cursor-pointer"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.28 14.29A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.57.38-2.29v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.1C6.23 6.87 8.88 4.76 12 4.76z"
                  />
                </svg>
                <span>{googleLoading ? 'Verificando acceso con Google...' : 'Acceder con Google (solo recuperación ADMIN)'}</span>
              </button>
              <p className="text-[11px] text-center text-slate-400">
                Los usuarios de Rol 1 y Rol 2 acceden siempre con su nombre de usuario y contraseña (no necesitan cuenta de Google).
              </p>
            </div>
          )}

          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2 text-center">
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              <span>Sesión verificada en servidor · Bloqueo automático ante fuerza bruta</span>
            </div>
            <button
              id="btn-login-aviso-privacidad"
              type="button"
              onClick={() => setIsAvisoPrivacidadOpen(true)}
              className="inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 underline underline-offset-2 cursor-pointer"
            >
              <FileCheck2 className="w-3.5 h-3.5" />
              <span>Consultar Aviso de Privacidad ({PROTECCION_DATOS_AVISO_VERSION})</span>
            </button>
          </div>
        </form>
      </div>

      <ConsultaAvisoPrivacidadModal
        isOpen={isAvisoPrivacidadOpen}
        onClose={() => setIsAvisoPrivacidadOpen(false)}
      />
    </div>
  );
};
