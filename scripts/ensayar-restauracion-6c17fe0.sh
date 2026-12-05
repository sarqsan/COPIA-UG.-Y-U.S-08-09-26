#!/usr/bin/env bash
# Ensayo de integración sin despliegue ni acceso a datos reales.
# Genera y destruye una copia temporal; no modifica el árbol de trabajo.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE=6c17fe0d31537bca5789023f1c97ff930fb3bad4
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != '--contratos-historicos' ) ]]; then
  echo 'Uso: scripts/ensayar-restauracion-6c17fe0.sh [--contratos-historicos]' >&2
  exit 2
fi
if [[ ! -x "$ROOT/node_modules/.bin/tsc" ]]; then
  echo 'Faltan dependencias locales: instalar con npm ci antes del ensayo.' >&2
  exit 1
fi
if ! git -C "$ROOT" cat-file -e "$BASE^{commit}" 2>/dev/null; then
  echo "Falta el commit histórico. Recuperarlo con: git fetch --no-tags origin $BASE" >&2
  exit 1
fi
TMP="$(mktemp -d "${TMPDIR:-/tmp}/ugus-restauracion-XXXXXX")"
trap 'rm -rf -- "$TMP"' EXIT
cd "$ROOT"
# Solo fuentes históricas. El public histórico incluye capturas con datos
# personales y el index histórico carga un proveedor ajeno al flujo actual.
# No extraerlos, ni reglas antiguas, configuración real, .env o matrículas.
git archive "$BASE" -- src | tar -x -C "$TMP"
cp -a "$ROOT/public" "$TMP/public"
cp "$ROOT/index.html" "$TMP/index.html"
rm -rf -- "$TMP/src/services" "$TMP/src/utils" "$TMP/src/constants" \
  "$TMP/src/firebase" "$TMP/src/types" "$TMP/src/components/chat" \
  "$TMP/src/components/matriculas" "$TMP/src/pages/ChatPage.tsx"
# Adaptador temporal a la identidad y al mantenimiento actuales. Estos archivos
# no son una selección definitiva ni significan que la restauración esté lista.
for d in src/services src/utils src/constants src/firebase src/types \
  src/components/auth src/components/layout src/components/common \
  src/components/cuentas src/components/admin; do
  mkdir -p "$TMP/$d"
  cp -a "$ROOT/$d/." "$TMP/$d/"
done
for f in \
  src/App.tsx src/pages/LoginPage.tsx src/pages/UserPortalPage.tsx \
  src/pages/AdminDashboardPage.tsx src/pages/CuadrantesPage.tsx src/pages/CuentasPage.tsx \
  src/pages/ImportarExcelPage.tsx \
  src/components/ausencias/ComunicarAusenciaModal.tsx \
  src/components/ausencias/AdminAusenciasUSModal.tsx \
  src/components/ausencias/DetalleDiasConsumidosModal.tsx \
  src/components/ausencias/SolicitarAusenciaUSModal.tsx \
  src/components/patrullas/SustituirPatrullaModal.tsx \
  src/components/patrullas/CrearPatrullaModal.tsx \
  src/components/patrullas/PatrullaDetalleModal.tsx \
  src/components/patrullas/PatrullasStatsPanel.tsx \
  src/components/patrullas/PatrullasModule.tsx \
  src/components/patrullas/PatrullasAuditModal.tsx \
  src/components/backups/RespaldosModuleView.tsx \
  src/components/notificaciones/NotificacionesModal.tsx \
  src/components/personal/GenerarEnlaceModal.tsx src/components/personal/WhatsAppModal.tsx \
  src/components/cuadrante/CuadranteGeneralExcelView.tsx \
  src/components/cuadrante/CuadranteEdicionManualModal.tsx \
  src/components/cuadrante/CuadranteImpresionA4Modal.tsx \
  src/components/cuadrante/CuadranteMensualView.tsx \
  src/components/cuadrante/CuadranteMetricasPanel.tsx \
  src/components/cuadrante/CuadranteTableView.tsx \
  src/components/cuadrante/CuadranteUSEdicionManualModal.tsx \
  src/components/cuadrante/CuadranteUSMensualView.tsx \
  src/components/cuadrante/CuadranteUSMetricasPanel.tsx \
  src/components/cuadrante/CuadranteUSSimulacionView.tsx \
  src/components/cuadrante/CuadranteUSTableView.tsx \
  src/components/cuadrante/IncorporarUsuarioUGModal.tsx \
  src/components/cuadrante/NavidadPromptModalUS.tsx \
  src/components/personal/PersonaTable.tsx src/components/personal/PersonaFormModal.tsx \
  src/pages/PersonalPage.tsx \
  src/components/cambios/DetalleAprobacionCambioModal.tsx \
  src/components/cambios/DocumentosCambioSection.tsx \
  src/components/cambios/ResponderContraofertaModal.tsx \
  src/components/cambios/SelectorTransparenteCandidatosUS.tsx \
  src/components/cambios/VerDocumentoCambioModal.tsx \
  src/components/cambios/SolicitarCambioModal.tsx \
  src/components/configuracion/ConsumoLecturasPanel.tsx; do
  mkdir -p "$TMP/$(dirname "$f")"
  cp "$ROOT/$f" "$TMP/$f"
done
cp -a "$ROOT/server" "$ROOT/api" "$TMP/"
cp "$ROOT/package.json" "$ROOT/tsconfig.json" "$ROOT/server.ts" "$ROOT/vite.config.ts" "$TMP/"
ln -s "$ROOT/node_modules" "$TMP/node_modules"
# Nunca incluir la configuración real en esta copia, aunque no se ejecute el servidor.
cat > "$TMP/firebase-applet-config.json" <<'JSON'
{"projectId":"demo-restauracion-aislada","appId":"demo","apiKey":"demo","authDomain":"demo.invalid","firestoreDatabaseId":"(default)","storageBucket":"demo.invalid","messagingSenderId":"0"}
JSON
cat > "$TMP/tsconfig.candidato.json" <<'JSON'
{"extends":"./tsconfig.json","include":["src","server","api","server.ts","vite.config.ts"],"exclude":["node_modules"]}
JSON
mkdir -p "$TMP/tests"
cp "$ROOT/tests/initialCredentialPolicy.test.ts" "$ROOT/tests/maintenanceMode.test.ts" "$ROOT/tests/maintenancePublicationGuard.test.ts" "$ROOT/tests/personalDisplayPrivacy.test.ts" "$ROOT/tests/cuadranteNombresOcultos.test.ts" "$ROOT/tests/nombresOcultosAdministracion.test.ts" "$ROOT/tests/nombresOcultosCambios.test.ts" "$ROOT/tests/nombresOcultosAusencias.test.ts" "$ROOT/tests/nombresOcultosPatrullas.test.ts" "$TMP/tests/"
cd "$TMP"
# No heredar credenciales ni flags del entorno; los tests de mantenimiento usan
# almacén en memoria y no arrancan un servicio accesible externamente.
CLEAN_ENV=(env -i "PATH=$PATH" "HOME=$TMP" NODE_ENV=test VITE_MAINTENANCE_MODE=true MAINTENANCE_MODE=true)
if [[ ${1:-} == '--contratos-historicos' ]]; then
  # Diagnóstico negativo: estos servicios antiguos NO son seguros ni compatibles
  # sin adaptación. Solo se sustituyen en la copia efímera; no se ejecutan,
  # despliegan ni conectan a ninguna base de datos.
  for servicio in cambiosService cuadranteService personasService cuentasService \
    ausenciasUSService ausenciasService patrullaService excelService \
    backupRestoreService backupDataFilter notificacionesService auditService; do
    git -C "$ROOT" show "$BASE:src/services/$servicio.ts" > "src/services/$servicio.ts"
  done
  echo 'Diagnóstico aislado de contratos históricos: se espera que TypeScript señale incompatibilidades.'
  "${CLEAN_ENV[@]}" ./node_modules/.bin/tsc --noEmit -p tsconfig.candidato.json
  echo 'Compilar no acredita seguridad, compatibilidad de datos ni funcionamiento.'
  exit 0
fi
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsc --noEmit -p tsconfig.candidato.json
"${CLEAN_ENV[@]}" ./node_modules/.bin/vite build
"${CLEAN_ENV[@]}" ./node_modules/.bin/esbuild server.ts --bundle --platform=node --format=cjs --packages=external --outfile=dist/server.cjs
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/initialCredentialPolicy.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/maintenanceMode.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/maintenancePublicationGuard.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/personalDisplayPrivacy.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/cuadranteNombresOcultos.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/nombresOcultosAdministracion.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/nombresOcultosCambios.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/nombresOcultosAusencias.test.ts
"${CLEAN_ENV[@]}" ./node_modules/.bin/tsx tests/nombresOcultosPatrullas.test.ts
printf '\nEnsayo parcial superado. No es una restauración lista ni una comprobación de producción.\n'
