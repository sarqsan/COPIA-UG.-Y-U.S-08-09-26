import assert from 'node:assert/strict';
import { resolverSolicitudAdmin, setMemorySolicitudesTest, clearMemorySolicitudesTest } from '../src/services/cambiosService';

const data = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => data.get(k) || null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) };
(globalThis as any).window = { localStorage: (globalThis as any).localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} };
async function main() {
  for (const estado of ['PENDIENTE_COMPAÑERO', 'CONTRAOFERTA_COMPAÑERO', 'PENDIENTE_ADMIN']) {
    clearMemorySolicitudesTest();
    setMemorySolicitudesTest([{ id: 's', estado, solicitantePersonaId: 'a', destinatarioPersonaId: 'b', fechaServicio: '2099-01-01' } as any]);
    const before = JSON.stringify([...data.entries()]);
    const result = await resolverSolicitudAdmin({ solicitudId: 's', aprobada: true, adminInfo: { uid: 'admin', nombre: 'Admin' }, personas: [] });
    assert.equal(result.success, false); assert.match(result.message, /temporalmente bloqueada/);
    assert.equal(JSON.stringify([...data.entries()]), before, 'el rechazo no modifica caché ni crea documentos');
  }
  console.log('[PASS] Ninguna solicitud entra en el circuito de aprobación no atómico.');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
