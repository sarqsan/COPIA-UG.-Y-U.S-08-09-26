import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { performance } from 'perf_hooks';
import {
  assertPathOutsideGitRepository,
  createReadOnlyFetch,
  loadFirebaseProjectRuntimeConfig,
  redactHomePath,
  redactSecretFromText,
  verifyBackupManifestIntegrity,
  writePrivateFile,
} from './operacionRecuperacionZeroIam.js';
import {
  applyRestorationPlan,
  buildRestorationPlan,
  computePlanSha256,
  fetchAllFirebaseAuthUsers,
  fetchAllFirestoreCollectionDocs,
  RESTAURACION_PLAN_VERSION,
  type AdminRestoreMode,
  type AuthUserLookup,
  type CuentaLookup,
  type PersonaLookup,
  type PlanEntryKind,
  type RestorationPlanEntry,
  type RestorationPlan,
  type RestorationPlanSummary,
  type ApplyRestorationResult,
} from '../server/restauracionCredencialesService.js';

export {
  buildInitialPasswordImportRecord,
  buildRestorationPlan,
  computePlanSha256,
  RESTAURACION_PLAN_VERSION,
} from '../server/restauracionCredencialesService.js';
export type {
  AdminRestoreMode,
  AuthUserLookup,
  CuentaLookup,
  PersonaLookup,
  PlanEntryKind,
  RestorationPlanEntry,
  RestorationPlan,
  RestorationPlanSummary,
} from '../server/restauracionCredencialesService.js';

/**
 * RESTAURACIÓN DE CREDENCIALES INICIALES (apellido + rol1/rol2) — CLI de diagnóstico/aplicación
 *
 * Variante por LÍNEA DE COMANDOS de la misma operación que el panel administrativo
 * (`/api/admin/restauracion-credenciales/*`). Sin Service Account ni IAM nueva:
 * token OAuth2 del PROPIETARIO (`GOOGLE_OAUTH_ACCESS_TOKEN` o `gcloud auth print-access-token`).
 *
 * NINGUNA cuenta se elimina ni se recrea; UID conservado (allowOverwrite=true sobre el
 * localId histórico); ambigüedad/discrepancia → exclusión fail-closed y reportada.
 */

const PLAN_VERSION = RESTAURACION_PLAN_VERSION;

function resolveOwnerAccessToken(): string {
  const fromEnv = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const out = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const token = String(out || '').trim();
    if (token) return token;
  } catch {
    // cae al error explícito de abajo
  }
  throw new Error(
    'Falta el token OAuth2 del propietario. Ejecuta `gcloud auth login` o exporta GOOGLE_OAUTH_ACCESS_TOKEN. Nunca se usa Service Account ni claves IAM.'
  );
}

// ============================================================================
// FASE 1 — DIAGNÓSTICO (SOLO LECTURA) + PLAN PRIVADO FUERA DE GIT
// ============================================================================

export interface RunDiagnosticsOptions {
  planOutDir: string;
  includeRenamed?: boolean;
  backupDir?: string;
  fetchImpl?: typeof fetch;
  baseCommit?: string;
}

export interface RunDiagnosticsResult {
  summary: RestorationPlanSummary;
  planFile: string;
  ambiguousUids: number;
}

export async function runFaseDiagnostico(opts: RunDiagnosticsOptions): Promise<RunDiagnosticsResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const planOutDir = path.resolve(opts.planOutDir);
  assertPathOutsideGitRepository(planOutDir);
  const cfg = loadFirebaseProjectRuntimeConfig();
  const accessToken = resolveOwnerAccessToken();

  if (opts.backupDir) {
    const backup = verifyBackupManifestIntegrity(opts.backupDir, { requireCompleteDiagnosticSet: true });
    if (!backup.valid) {
      throw new Error(
        `Respaldo privado requerido no válido (${redactHomePath(opts.backupDir)}):\n- ${backup.errors.join('\n- ')}\nEjecuta primero --fase=diagnostico del orquestador de recuperación (crea el respaldo verificado).`
      );
    }
  }

  const roFetch = createReadOnlyFetch(fetchImpl) as unknown as typeof fetch;
  const serviceCfg = { projectId: cfg.projectId, databaseId: cfg.firestoreDatabaseId, fetchImpl: roFetch };
  const [cuentaDocs, personaDocs, authLinks, authUsers] = await Promise.all([
    fetchAllFirestoreCollectionDocs(serviceCfg, 'cuentas', accessToken),
    fetchAllFirestoreCollectionDocs(serviceCfg, 'personas', accessToken),
    fetchAllFirestoreCollectionDocs(serviceCfg, 'auth_links', accessToken),
    fetchAllFirebaseAuthUsers(serviceCfg, accessToken),
  ]);

  const personas = new Map<string, PersonaLookup>();
  for (const d of personaDocs) {
    personas.set(d.id, { id: d.id, ...d.data } as PersonaLookup);
  }
  const cuentas: CuentaLookup[] = cuentaDocs.map((d) => ({ uid: String(d.data.uid || d.id), ...d.data }));

  const { entries, summary } = buildRestorationPlan({
    cuentas,
    personas,
    authUsers,
    includeRenamed: opts.includeRenamed === true,
  });

  const tokenByUid = new Map(cuentaDocs.map((d) => [String(d.data.uid || d.id), d.data.tokenValidAfter]));
  for (const e of entries) e.tokenValidAfter = tokenByUid.get(e.uid);

  const linksByFirebaseUid = new Set(authLinks.map((d) => String(d.data.firebaseUid || d.id)));
  for (const e of entries) {
    if (e.kind === 'RESTORE_CREATE_IDENTITY') e.linkMustBeCreated = !linksByFirebaseUid.has(e.uid);
  }

  const plan: RestorationPlan = {
    version: PLAN_VERSION,
    generatedAt: new Date().toISOString(),
    baseCommit: opts.baseCommit || 'desconocido',
    includeRenamed: opts.includeRenamed === true,
    entries,
    summary,
    planSha256: computePlanSha256(entries, opts.includeRenamed === true),
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const planFile = path.join(planOutDir, `restauracion_credenciales_iniciales_${stamp}.json`);
  writePrivateFile(planFile, JSON.stringify(plan, null, 2));

  return { summary, planFile, ambiguousUids: summary.ambiguous };
}

// ============================================================================
// FASE 2 — APLICACIÓN SELLADA (--confirmar-restauracion obligatoria)
// ============================================================================

export interface ApplyRestorationOptions {
  planFile: string;
  backupDir: string;
  confirmRestauracion: boolean;
  adminMode?: AdminRestoreMode;
  includeRenamed?: boolean;
  fetchImpl?: typeof fetch;
  reportDir?: string;
  now?: number;
  /** Inyectable SOLO en pruebas sintéticas: por defecto se usa verifyBackupManifestIntegrity real. */
  backupVerifier?: (backupDir: string) => { valid: boolean; errors: string[] };
}

export interface CliApplyRestorationResult extends ApplyRestorationResult {
  reportFile?: string;
}

export async function runFaseAplicarRestauracion(opts: ApplyRestorationOptions): Promise<CliApplyRestorationResult> {
  if (opts.confirmRestauracion !== true) {
    throw new Error('Aplicación detenida: falta --confirmar-restauracion. Es una operación sobre cuentas reales; requiere orden expresa del propietario.');
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const planFile = path.resolve(opts.planFile);
  assertPathOutsideGitRepository(planFile);
  const planRaw = fs.readFileSync(planFile, 'utf8');
  const plan = JSON.parse(planRaw) as RestorationPlan;
  if (!plan || plan.version !== PLAN_VERSION || !Array.isArray(plan.entries)) {
    throw new Error('Aplicación detenida: plan ilegible o de versión incompatible.');
  }
  const recomputed = computePlanSha256(plan.entries, plan.includeRenamed === true);
  if (recomputed !== plan.planSha256) {
    throw new Error('Aplicación detenida: el plan fue alterado (huella SHA-256 no coincide). Genera uno nuevo con --fase=diagnostico.');
  }

  const verifyBackup =
    opts.backupVerifier ||
    ((dir: string) => verifyBackupManifestIntegrity(dir, { requireCompleteDiagnosticSet: true }));
  const backup = verifyBackup(opts.backupDir);
  if (!backup.valid) {
    throw new Error(
      `Aplicación detenida: respaldo privado no válido (${redactHomePath(opts.backupDir)}):\n- ${backup.errors.join('\n- ')}`
    );
  }

  const adminMode: AdminRestoreMode = opts.adminMode || 'ninguno';
  const cfg = loadFirebaseProjectRuntimeConfig();
  const accessToken = resolveOwnerAccessToken();
  const serviceCfg = { projectId: cfg.projectId, databaseId: cfg.firestoreDatabaseId, fetchImpl };

  const result = await applyRestorationPlan({
    cfg: serviceCfg,
    accessToken,
    entries: plan.entries,
    includeRenamed: opts.includeRenamed === true,
    adminMode,
    now: opts.now,
  });

  const reportDir = opts.reportDir ? path.resolve(opts.reportDir) : path.dirname(planFile);
  assertPathOutsideGitRepository(reportDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportFile = path.join(reportDir, `restauracion_informe_${stamp}.json`);
  const reportPayload = {
    generatedAt: new Date().toISOString(),
    restored: result.restored,
    created: result.created,
    rebased: result.rebased,
    adminsRestored: result.adminsRestored,
    skipped: result.skipped,
    failed: result.failed,
    adminTemporaryPasswords: result.adminTemporaryPasswords,
  };
  writePrivateFile(reportFile, JSON.stringify(reportPayload, null, 2));

  return { ...result, reportFile };
}

// ============================================================================
// CLI
// ============================================================================

interface CliArgs {
  fase?: string;
  planOutDir?: string;
  planIn?: string;
  backupDir?: string;
  adminMode?: AdminRestoreMode;
  includeRenamed?: boolean;
  confirmRestauracion?: boolean;
  reportDir?: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (const raw of argv) {
    if (raw.startsWith('--fase=')) args.fase = raw.slice('--fase='.length);
    else if (raw.startsWith('--plan-out=')) args.planOutDir = raw.slice('--plan-out='.length);
    else if (raw.startsWith('--plan-in=')) args.planIn = raw.slice('--plan-in='.length);
    else if (raw.startsWith('--backup-dir=')) args.backupDir = raw.slice('--backup-dir='.length);
    else if (raw.startsWith('--admin-mode=')) args.adminMode = raw.slice('--admin-mode='.length) as AdminRestoreMode;
    else if (raw === '--incluir-renombradas') args.includeRenamed = true;
    else if (raw === '--confirmar-restauracion') args.confirmRestauracion = true;
    else if (raw.startsWith('--report-dir=')) args.reportDir = raw.slice('--report-dir='.length);
  }
  return args;
}

function formatSummary(summary: RestorationPlanSummary): string {
  return [
    `  Cuentas Rol 1/Rol 2 restaurables (identidad existente, email ya canónico): ${summary.restoreReady}`,
    `  Cuentas Rol 1/Rol 2 sin identidad en Firebase Auth (se crearía con UID histórico): ${summary.restoreCreate}`,
    `  Cuentas renombradas (identificador ≠ apellido+rol):                          ${summary.renamed}`,
    `  Cuentas AMBIGUAS (mismo identificador derivado) [NO se tocan]:               ${summary.ambiguous}`,
    `  Cuentas cuyo email destino está ocupado por OTRA identidad [NO se tocan]:    ${summary.emailTakenOtherUid}`,
    `  Cuentas inactivas [no se tocan]:                                             ${summary.inactive}`,
    `  Cuentas sin persona vinculada [no se tocan]:                                 ${summary.noPersona}`,
    `  Cuentas con empleo no ROL 1/ROL 2 [no se tocan]:                             ${summary.noDerivation}`,
    `  Administradores (requiere decisión --admin-mode):                            ${summary.adminDecision}`,
    `  Total de cuentas evaluadas:                                                  ${summary.total}`,
  ].join('\n');
}

async function main(): Promise<void> {
  const started = performance.now();
  const args = parseCliArgs(process.argv.slice(2));
  const baseCommit = (() => {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      return 'desconocido';
    }
  })();

  if (args.fase === 'diagnostico') {
    if (!args.planOutDir) {
      throw new Error('Falta --plan-out=<directorio_privado_fuera_de_git>. El plan detallado nunca se escribe en el repositorio.');
    }
    const { summary, planFile } = await runFaseDiagnostico({
      planOutDir: args.planOutDir,
      includeRenamed: args.includeRenamed,
      backupDir: args.backupDir,
      baseCommit,
    });
    console.log('\n=== DIAGNÓSTICO DE RESTAURACIÓN (SOLO LECTURA) — RESUMEN ANONIMIZADO ===');
    console.log(formatSummary(summary));
    console.log(`\nPlan detallado (privado, modo 600, FUERA de Git): ${redactHomePath(planFile)}`);
    console.log('Ninguna cuenta ha sido modificada. Revisa el plan y entrega autorización expresa para aplicar.');
    return;
  }

  if (args.fase === 'aplicar-restauracion') {
    if (!args.planIn || !args.backupDir) {
      throw new Error('Faltan --plan-in=<fichero_plan> y --backup-dir=<directorio_de_respaldo_privado>.');
    }
    const result = await runFaseAplicarRestauracion({
      planFile: args.planIn,
      backupDir: args.backupDir,
      confirmRestauracion: args.confirmRestauracion === true,
      adminMode: args.adminMode,
      includeRenamed: args.includeRenamed,
      reportDir: args.reportDir,
    });
    console.log('\n=== APLICACIÓN DE RESTAURACIÓN — RESUMEN ANONIMIZADO ===');
    console.log(`  Restauradas (identidad existente):            ${result.restored}`);
    console.log(`  Creadas (identidad histórica ausente):        ${result.created}`);
    console.log(`  Renombradas revertidas al identificador original: ${result.rebased}`);
    console.log(`  Administradores restaurados:                  ${result.adminsRestored}`);
    console.log(`  Administradores omitidos (--admin-mode=ninguno): ${result.skipped}`);
    console.log(`  Fallidas (no modificadas o error individual): ${result.failed.length}`);
    if (result.failed.length) {
      console.log('  Detalle de fallidas (UID y motivo, SIN contraseñas):');
      for (const f of result.failed) console.log(`    - ${f.uid}: ${f.reason}`);
    }
    console.log(`\nInforme privado (modo 600, FUERA de Git): ${result.reportFile ? redactHomePath(result.reportFile) : '(no escrito)'}`);
    if (result.adminTemporaryPasswords?.length) {
      console.log('Contraseñas temporales CSPRNG de administradores: entregadas UNA SOLA VEZ en el informe privado.');
    }
    console.log('Todas las cuentas restauradas quedan con requiereCambioCredenciales=true y sesiones previas invalidadas.');
    void started;
    return;
  }

  console.log(
    [
      'Restauración de credenciales iniciales (apellido + rol1/rol2) — U.G. y U.S.',
      '',
      'Fases:',
      '  1) node scripts/restaurarCredencialesIniciales.ts --fase=diagnostico --plan-out=<dir_privado_fuera_de_git> [--backup-dir=<respaldo>] [--incluir-renombradas]',
      '  2) Revisar el resumen anonimizado y el plan privado.',
      '  3) node scripts/restaurarCredencialesIniciales.ts --fase=aplicar-restauracion --plan-in=<plan.json> --backup-dir=<respaldo> --confirmar-restauracion [--admin-mode=ninguno|identifier|csprng] [--incluir-renombradas]',
      '',
      'La misma operación está disponible desde el panel administrativo (botón «Restaurar acceso original»).',
      'REQUISITOS: token OAuth2 del propietario (gcloud auth login o GOOGLE_OAUTH_ACCESS_TOKEN).',
    ].join('\n')
  );
}

const invokedAsScript = process.argv[1] && process.argv[1].endsWith('restaurarCredencialesIniciales.ts');
if (invokedAsScript) {
  main().catch((err) => {
    console.error(`Operación detenida: ${redactSecretFromText(String(err?.message || err), [process.env.GOOGLE_OAUTH_ACCESS_TOKEN || ''])}`);
    process.exit(1);
  });
}
