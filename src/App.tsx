import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth } from './firebase/context';
import { AdminLayout } from './components/layout/AdminLayout';
import { UserPortalPage } from './pages/UserPortalPage';
import { LoginPage } from './pages/LoginPage';
import { AltaPublicaView } from './components/auth/AltaPublicaView';
import { AvisoProteccionDatosModal } from './components/auth/AvisoProteccionDatosModal';
import { BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO } from './constants/featureFlags';
import { MAINTENANCE_MODE } from './constants/maintenance';
import { MaintenanceView } from './components/auth/MaintenanceView';
import { ErrorBoundary } from './components/common/ErrorBoundary';

const AppContent: React.FC = () => {
  const {
    currentCuenta,
    loading,
    isAdmin,
    isUsuario,
    isImpersonating,
    dataProtectionAccepted,
    logout,
    exitReadOnlyImpersonation,
  } = useAuth();
  const [showAdminMaintenanceLogin, setShowAdminMaintenanceLogin] = useState(false);
  const [isAltaRoute, setIsAltaRoute] = useState<boolean>(() => {
    return window.location.hash.startsWith('#alta') || window.location.search.includes('alta=true');
  });

  useEffect(() => {
    const handleHashChange = () => {
      setIsAltaRoute(
        window.location.hash.startsWith('#alta') || window.location.search.includes('alta=true')
      );
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  // Si el mantenimiento se activa mientras un ADMIN estaba en "Ver como usuario",
  // restaurar su sesión administrativa para que no quede atrapado fuera.
  useEffect(() => {
    if (MAINTENANCE_MODE && isImpersonating) {
      void exitReadOnlyImpersonation();
    }
  }, [isImpersonating, exitReadOnlyImpersonation]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-white">
        <div className="text-center space-y-3">
          <div className="mx-auto h-9 w-9 animate-spin rounded-full border-3 border-slate-700 border-t-blue-500" />
          <p className="text-xs font-semibold text-slate-400">
            Cargando Portal U.G. / U.S....
          </p>
        </div>
      </div>
    );
  }

  // Mantenimiento Modalidad 2: los usuarios ordinarios quedan fuera aunque
  // conserven una sesión abierta. La administración sí puede acceder.
  if (MAINTENANCE_MODE && currentCuenta && !isAdmin) {
    return (
      <MaintenanceView
        authenticated
        onAdminAccess={() => {}}
        onLogout={() => void logout()}
      />
    );
  }

  if (isAltaRoute && !MAINTENANCE_MODE) {
    return <AltaPublicaView onComplete={() => setIsAltaRoute(false)} />;
  }

  if (MAINTENANCE_MODE && !currentCuenta && !showAdminMaintenanceLogin) {
    return <MaintenanceView onAdminAccess={() => setShowAdminMaintenanceLogin(true)} />;
  }

  if (!currentCuenta) {
    return <LoginPage />;
  }

  // Bloqueo obligatorio en frontend mientras la cuenta tenga pendiente el cambio
  // inicial de contraseña (no eludible por recarga, hash ni perfil ADMIN/U.G./U.S.).
  if (currentCuenta.requiereCambioCredenciales) {
    return <LoginPage forcedInitialAccount={currentCuenta} />;
  }

  // BLOQUE 4 (REVERSIÓN TEMPORAL por orden expresa del propietario):
  // la pantalla bloqueante con la elección obligatoria del alias y la constancia del Aviso
  // de Privacidad queda desactivada hasta nueva orden expresa. El trabajo técnico se conserva.
  if (BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO && !dataProtectionAccepted) {
    return <AvisoProteccionDatosModal />;
  }

  if (isAdmin) {
    return <AdminLayout />;
  }

  if (isUsuario || currentCuenta.rol !== 'ADMIN') {
    return <UserPortalPage />;
  }

  return <LoginPage />;
};

export function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AppContent />
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;
