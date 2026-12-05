import assert from 'node:assert/strict';
import React, { useEffect, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useActualizacionAprobaciones } from '../src/hooks/useActualizacionAprobaciones';
import { CoordinadorLecturas } from '../src/utils/coordinadorLecturas';
import type { SolicitudCambio } from '../src/types';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
async function main() {
  const coordinador = new CoordinadorLecturas();
  let emitir!: (solicitudes: SolicitudCambio[]) => void;
  let liberar!: () => void;
  const lecturaInicial = new Promise<void>(resolve => { liberar = resolve; });
  let servidor = 'antiguo', lecturas = 0, invalidaciones = 0, desuscrito = false, fallo = false;
  const solicitud = (id: string) => ({ id, estado: 'APROBADA_ADMIN', cuadranteId: 'ug' }) as SolicitudCambio;
  function Portal() {
    const [valor, setValor] = useState('cargando');
    const [aviso, setAviso] = useState('');
    const cargar = async () => {
      const resultado = await coordinador.leer('ug', async () => {
        const snapshot = servidor;
        if (++lecturas === 1) await lecturaInicial;
        return snapshot;
      });
      setValor(resultado);
    };
    useActualizacionAprobaciones({
      identidad: 'usuario-ug',
      suscribir: callback => { emitir = callback; return () => { desuscrito = true; }; },
      publicarSolicitudes: () => {},
      invalidar: async () => { invalidaciones++; if (fallo) throw new Error('desconexión'); await coordinador.invalidar(() => {}); },
      recargar: cargar,
      informarError: () => setAviso('error'),
    });
    useEffect(() => { void cargar(); }, []);
    return <div><span>{valor}</span><b>{aviso}</b></div>;
  }
  let root!: ReactTestRenderer;
  await act(async () => { root = create(<Portal />); await Promise.resolve(); });
  assert.equal(lecturas, 1);
  servidor = 'confirmado';
  // La primera instantánea aprobada llega mientras todavía se lee el valor antiguo.
  await act(async () => { emitir([solicitud('cambio')]); await Promise.resolve(); });
  assert.equal(root.root.findByType('span').children.join(''), 'cargando');
  await act(async () => { liberar(); await lecturaInicial; for (let i = 0; i < 20; i++) await Promise.resolve(); });
  assert.equal(root.root.findByType('span').children.join(''), 'confirmado');
  assert.equal(lecturas, 2);
  await act(async () => { emitir([solicitud('cambio')]); await Promise.resolve(); });
  assert.equal(invalidaciones, 1, 'No vuelve a invalidar la misma aprobación');
  fallo = true;
  await act(async () => { emitir([solicitud('cambio'), solicitud('otro')]); for (let i = 0; i < 5; i++) await Promise.resolve(); });
  assert.equal(root.root.findByType('b').children.join(''), 'error', 'La desconexión produce un aviso');
  await act(async () => root.unmount());
  assert.equal(desuscrito, true);
  console.log('[PASS] React: instantánea inicial tardía, recarga posterior, deduplicación, error y desuscripción.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
