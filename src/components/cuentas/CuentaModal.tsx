import { maskPersonalLabel, personalLabelOnScreen, resolveReplacementName } from '../../utils/personalDisplayPrivacy';
import React, { useState, useEffect } from 'react';
import { Modal } from '../common/Modal';
import { Persona, Cuenta, RolUsuario, Grupo, Empleo } from '../../types';
import { getApellidoUG, getRolUG } from '../../utils/ugNomenclatura';
import {
  buildCanonicalTechnicalEmail,
  normalizeAccountUsername,
} from '../../utils/authIdentifierHelper';
import { validateStrongPassword, MIN_PASSWORD_LENGTH } from '../../utils/passwordPolicy';
import { Shield, User, KeyRound, Lock, Info } from 'lucide-react';

export interface CuentaModalSaveData {
  nombre: string;
  email: string;
  username?: string;
  password?: string;
  generateTemporaryPassword?: boolean;
  rol: RolUsuario;
  personaId: string | null;
  grupo?: Grupo;
  empleo?: Empleo;
  activo?: boolean;
}

interface CuentaModalProps {
  isOpen: boolean;
  onClose: () => void;
  personas: Persona[];
  cuentaToEdit?: Cuenta | null;
  isPasswordAuthActive?: boolean;
  onSave: (data: CuentaModalSaveData) => Promise<void>;
}

export const CuentaModal: React.FC<CuentaModalProps> = ({
  isOpen,
  onClose,
  personas,
  cuentaToEdit,
  isPasswordAuthActive = false,
  onSave,
}) => {
  const [nombre, setNombre] = useState('');
  const [reemplazarNombre, setReemplazarNombre] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [autoGenerateTempPassword, setAutoGenerateTempPassword] = useState(true);
  const [rol, setRol] = useState<RolUsuario>('USUARIO');
  const [personaId, setPersonaId] = useState<string>('');
  const [grupo, setGrupo] = useState<Grupo>('U.G.');
  const [empleo, setEmpleo] = useState<Empleo>('ROL 2');
  const [activo, setActivo] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isEditing = Boolean(cuentaToEdit);
  const cleanUsername = normalizeAccountUsername(username);
  const canonicalTechnicalEmail = cleanUsername
    ? buildCanonicalTechnicalEmail(cleanUsername)
    : cuentaToEdit?.email || '';

  useEffect(() => {
    if (cuentaToEdit) {
      // Campo de reemplazo vacío: el nombre original se conserva sin mostrarlo.
      setNombre('');
      setUsername(cuentaToEdit.username || '');
      setPassword('');
      setAutoGenerateTempPassword(true);
      setRol(cuentaToEdit.rol || 'USUARIO');
      setPersonaId(cuentaToEdit.personaId || '');
      const linked = cuentaToEdit.personaId
        ? personas.find((x) => x.id === cuentaToEdit.personaId)
        : null;
      setGrupo(linked?.grupo || (cuentaToEdit.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'));
      setEmpleo(linked?.empleo || 'ROL 2');
      setActivo(cuentaToEdit.activo !== undefined ? cuentaToEdit.activo : true);
    } else {
      setNombre('');
      setUsername('');
      setPassword('');
      setAutoGenerateTempPassword(true);
      setRol('USUARIO');
      setPersonaId('');
      setGrupo('U.G.');
      setEmpleo('ROL 2');
      setActivo(true);
    }
    setReemplazarNombre(false);
    setError(null);
  }, [cuentaToEdit, isOpen, personas]);

  const handlePersonaSelect = (pId: string) => {
    setPersonaId(pId);
    if (pId) {
      const p = personas.find((x) => x.id === pId);
      if (p) {
        const apellidoLimpio = getApellidoUG(p);
        setGrupo(p.grupo || (p.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'));
        setEmpleo(p.empleo || 'ROL 2');
        if (!nombre || !cuentaToEdit) setNombre(apellidoLimpio);
        if (!username || !cuentaToEdit) {
          const cleanName = apellidoLimpio
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]/g, '');
          const suffix = p.empleo === 'ROL 1' ? 'rol1' : 'rol2';
          setUsername(`${cleanName}${suffix}`);
        }
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const nombreFinal = resolveReplacementName(cuentaToEdit?.nombre, cuentaToEdit && !reemplazarNombre ? '' : nombre);
    if (cuentaToEdit && reemplazarNombre && !nombre.trim()) {
      setError('Introduce el nuevo nombre o desactiva su reemplazo.');
      return;
    }
    if (!nombreFinal.trim()) {
      setError('Por favor completa el nombre visible de la cuenta.');
      return;
    }

    const finalUsername = normalizeAccountUsername(username);
    if (!isEditing && (!finalUsername || finalUsername.length < 4)) {
      setError('El nombre de usuario debe tener al menos 4 caracteres alfanuméricos.');
      return;
    }

    if (!isEditing && !autoGenerateTempPassword) {
      const policy = validateStrongPassword(password, {
        username: finalUsername,
        nombre: nombreFinal,
      });
      if (!policy.valid) {
        setError(`Contraseña insuficiente: ${policy.errors.join(' ')}`);
        return;
      }
    }

    setSaving(true);
    setError(null);
    try {
      await onSave({
        nombre: nombreFinal,
        email: finalUsername
          ? buildCanonicalTechnicalEmail(finalUsername)
          : (cuentaToEdit?.email || '').trim().toLowerCase(),
        username: finalUsername || undefined,
        password: !isEditing && !autoGenerateTempPassword ? password : undefined,
        generateTemporaryPassword: !isEditing ? autoGenerateTempPassword : undefined,
        rol,
        personaId: personaId || null,
        grupo,
        empleo,
        activo,
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Error al guardar la cuenta de acceso.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      id="modal-cuenta-form"
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing ? 'Modificar Cuenta de Acceso' : 'Crear Nueva Cuenta de Acceso (Zero-IAM)'}
      subtitle={
        isEditing
          ? `Editando metadatos de ${maskPersonalLabel(cuentaToEdit?.nombre) || 'la cuenta'} (sin alterar el UID histórico)`
          : 'Crea automáticamente la identidad en Firebase Auth, el vínculo /auth_links y exige cambio de contraseña en el primer acceso.'
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
            {error}
          </div>
        )}

        {/* Vincular a Persona existente */}
        <div>
          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Vincular a Personal del Grupo{' '}
            <span className="text-slate-400 font-normal">
              ({isEditing ? 'preservando relación histórica' : 'recomendado para Rol 1 y Rol 2'})
            </span>
          </label>
          <select
            id="select-vincular-persona"
            value={personaId}
            onChange={(e) => handlePersonaSelect(e.target.value)}
            disabled={isEditing && Boolean(cuentaToEdit?.personaId)}
            className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-xs font-medium text-slate-900 focus:outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-white disabled:opacity-70"
          >
            <option value="">-- Sin vinculación / Nueva ficha operativa --</option>
            {personas.map((p) => (
              <option key={p.id} value={p.id}>
                {personalLabelOnScreen(p)} ({getRolUG(p.empleo)} · {p.grupo === 'US_SEGURIDAD' ? 'U.S.' : 'U.G.'})
              </option>
            ))}
          </select>
        </div>

        {/* Nombre visible */}
        <div>
          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Nombre / Apellido Visible <span className="text-rose-500">*</span>
          </label>
          {isEditing && (
            <label className="mb-2 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input type="checkbox" checked={reemplazarNombre} onChange={(e) => { setReemplazarNombre(e.target.checked); setNombre(''); }} />
              Reemplazar el nombre guardado
            </label>
          )}
          {(!isEditing || reemplazarNombre) && (
          <input
            id="input-cuenta-nombre"
            type="password"
            autoComplete="off"
            required
            placeholder="Introduce el nombre"
            value={nombre}
            onChange={(e) => setNombre(e.target.value)}
            className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-xs font-medium text-slate-900 focus:border-slate-400 focus:bg-white focus:outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-white"
          />
          )}
        </div>

        {/* Unidad y Empleo si es alta nueva sin persona seleccionada */}
        {!isEditing && !personaId && rol === 'USUARIO' && (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Unidad
              </label>
              <select
                value={grupo}
                onChange={(e) => setGrupo(e.target.value as Grupo)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs font-medium text-slate-900 dark:border-slate-800 dark:bg-slate-800 dark:text-white"
              >
                <option value="U.G.">U.G. (Guardia 24h)</option>
                <option value="US_SEGURIDAD">U.S. (Turnos 12h)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Empleo / Rol Operativo
              </label>
              <select
                value={empleo}
                onChange={(e) => setEmpleo(e.target.value as Empleo)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs font-medium text-slate-900 dark:border-slate-800 dark:bg-slate-800 dark:text-white"
              >
                <option value="ROL 1">ROL 1</option>
                <option value="ROL 2">ROL 2</option>
              </select>
            </div>
          </div>
        )}

        {/* Usuario (username) */}
        <div>
          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Nombre de Usuario para Login <span className="text-rose-500">*</span>
          </label>
          <input
            id="input-cuenta-username"
            type="text"
            required
            disabled={isEditing && isPasswordAuthActive}
            placeholder="Ej: garciarol1 o ruizrol2"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-xs font-medium text-slate-900 focus:border-slate-400 focus:bg-white focus:outline-none dark:border-slate-800 dark:bg-slate-800 dark:text-white font-mono disabled:opacity-70 disabled:cursor-not-allowed"
          />
          <p className="mt-1 text-[11px] text-slate-500">
            El usuario solo escribirá este nombre y su contraseña (nunca correos). Identificador técnico interno:{' '}
            <code className="font-mono font-semibold text-slate-700 dark:text-slate-300">
              {canonicalTechnicalEmail || '—'}
            </code>
          </p>
          {isEditing && isPasswordAuthActive && (
            <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
              Bloqueado porque esta cuenta ya tiene credenciales activas en Firebase Auth; cambiar el usuario desincronizaría su acceso.
            </p>
          )}
        </div>

        {/* Contraseña inicial en creación / Aviso en edición */}
        {!isEditing ? (
          <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 bg-slate-50/60 dark:bg-slate-800/40">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200">
                <KeyRound className="w-4 h-4 text-blue-600" />
                <span>Contraseña Temporal de Primer Acceso</span>
              </div>
              <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoGenerateTempPassword}
                  onChange={(e) => setAutoGenerateTempPassword(e.target.checked)}
                  className="rounded border-slate-300"
                />
                <span>Generar automáticamente (recomendado)</span>
              </label>
            </div>

            {autoGenerateTempPassword ? (
              <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                El servidor generará una contraseña temporal criptográficamente aleatoria de 16 caracteres
                (sin almacenarla en Firestore ni en logs) y te la mostrará una sola vez para su entrega controlada.
              </p>
            ) : (
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Contraseña temporal manual (mínimo {MIN_PASSWORD_LENGTH} caracteres con complejidad):
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-2.5 w-3.5 h-3.5 text-slate-400" />
                  <input
                    id="input-cuenta-password"
                    type="password"
                    required
                    placeholder="Mayúscula, minúscula, número y símbolo"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 bg-white pl-9 pr-3 py-2 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-blue-200 bg-blue-50/70 dark:border-blue-900 dark:bg-blue-950/30 p-3 text-[11px] text-blue-900 dark:text-blue-200 flex items-start gap-2">
            <Info className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
            <span>
              En arquitectura Zero-IAM, las contraseñas no se editan directamente en Firestore. Para
              activar o recuperar el acceso de esta cuenta utiliza el botón{' '}
              <strong>«Activar acceso»</strong> o <strong>«Recuperación»</strong> en la tabla de cuentas.
            </span>
          </div>
        )}

        {/* Rol (solo lectura en edición de cuentas existentes si se quiere preservar; o botón seleccionable) */}
        <div>
          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
            Rol de Acceso <span className="text-rose-500">*</span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              id="btn-rol-usuario"
              onClick={() => setRol('USUARIO')}
              className={`flex flex-col items-center gap-1 rounded-xl border p-3 text-xs font-bold transition-all cursor-pointer ${
                rol === 'USUARIO'
                  ? 'border-slate-900 bg-slate-100 text-slate-900 dark:border-slate-100 dark:bg-slate-800 dark:text-white'
                  : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900'
              }`}
            >
              <div className="flex items-center gap-1.5">
                <User className="w-4 h-4" />
                <span>USUARIO</span>
              </div>
              <span className="text-[10px] font-normal text-slate-500">
                Personal del grupo (Rol 1 / Rol 2)
              </span>
            </button>

            <button
              type="button"
              id="btn-rol-admin"
              onClick={() => {
                setRol('ADMIN');
                if (!isEditing) {
                  setPersonaId('');
                }
              }}
              className={`flex flex-col items-center gap-1 rounded-xl border p-3 text-xs font-bold transition-all cursor-pointer ${
                rol === 'ADMIN'
                  ? 'border-purple-600 bg-purple-50 text-purple-900 dark:border-purple-400 dark:bg-purple-950/40 dark:text-purple-200'
                  : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900'
              }`}
            >
              <div className="flex items-center gap-1.5">
                <Shield className="w-4 h-4" />
                <span>ADMIN</span>
              </div>
              <span className="text-[10px] font-normal text-slate-500">
                Administración (sin ficha de personal)
              </span>
            </button>
          </div>
        </div>

        {/* Estado activo */}
        <div className="flex items-center justify-between rounded-xl border border-slate-200 dark:border-slate-800 px-3.5 py-2.5">
          <div>
            <p className="text-xs font-bold text-slate-800 dark:text-slate-200">Cuenta Activa</p>
            <p className="text-[11px] text-slate-500">
              Si está desactivada, el usuario no podrá acceder a la plataforma.
            </p>
          </div>
          <input
            type="checkbox"
            checked={activo}
            onChange={(e) => setActivo(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300"
          />
        </div>

        {/* Botones */}
        <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-100 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
          >
            Cancelar
          </button>
          <button
            id="btn-save-cuenta"
            type="submit"
            disabled={saving}
            className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
          >
            {saving
              ? 'Guardando...'
              : isEditing
                ? 'Guardar Cambios'
                : 'Crear y Activar Cuenta'}
          </button>
        </div>
      </form>
    </Modal>
  );
};
