# Inventario de commits posteriores a la base solicitada

Base: `6c17fe0d31537bca5789023f1c97ff930fb3bad4`. El repositorio se completó antes de generar este inventario (no es superficial). Enumera **todos los commits alcanzables desde esta rama que no son alcanzables desde la base**, incluidas fusiones y reversiones. Los archivos de cada commit se calculan contra su primer padre; las fusiones pueden incorporar cambios que también aparecen en otros commits.

Este inventario es un mapa de cambios, **no una aprobación funcional de cada modificación**. La eliminación exige contrastar sus dependencias e implicaciones sobre identidades y datos; no se ha ejecutado ninguna operación sobre datos reales.

## Decisiones actuales

- Retirar Zero-IAM de la aplicación: pendiente de sustitución del inicio de sesión, resolución de cuentas, almacenamiento de servidor, proyecciones, pruebas y reglas. No basta con borrar el módulo: el modo de mantenimiento vigente también depende de la identidad Firebase verificada por esa ruta.
- Conservar el mantenimiento exclusivo del propietario, las cuentas y los registros. No reintroducir chat, matrículas ni el inicio de sesión Google visible. No efectuar importación masiva.
- Ocultar el cartel global de sincronización durante mantenimiento y omitir las peticiones de sincronización del cliente en ese modo. Se mantiene el aviso cuando falla una lectura real y los errores de operaciones no se convierten en guardados correctos. El endpoint de servidor y otros componentes de Zero-IAM siguen pendientes de sustitución.
- Las decisiones por commit se siguen revisando: un commit puede mezclar código necesario y código que debe retirarse; no se asumirá que un revert completo es seguro.

## 168 commits y archivos afectados

### `68fd51f27305` · 2026-11-28 · feat(us): actualización integral U.S. y rectificación final del lector de matrículas y Aviso v4
Archivos: `.env.example`, `.firebaserc`, `.gitignore`, `api/[...route].ts`, `firebase-blueprint.json`, `firebase.json`, `firestore.rules`, `package-lock.json`, `package.json`, `public/assets/aistudio/Screenshot_2026-11-09-10-01-14-68_40deb401b9ffe8e1df2f1cc5ba480b12_d884da98.jpg`, `public/assets/aistudio/Screenshot_2026-11-11-09-23-22-16_40deb401b9ffe8e1df2f1cc5ba480b12_015f4828.jpg`, `public/assets/aistudio/Screenshot_2026-11-14-16-10-49-91_40deb401b9ffe8e1df2f1cc5ba480b12_9935d396.jpg`, `public/assets/aistudio/Screenshot_2026-11-22-10-29-58-89_40deb401b9ffe8e1df2f1cc5ba480b12_c82cef1a.jpg`, `scripts/auditarAliasExistentesSoloLectura.ts`, `scripts/migracionSeguraConRespaldo.ts`, `scripts/restaurarPermisosCargados.ts`, `server.ts`, `server/aliasPolicyService.ts`, `server/authMiddleware.ts`, `server/firebaseAdminStore.ts`, `server/securityConfig.ts`, `src/App.tsx`, `src/components/admin/RevisionAliasAdminPanel.tsx`, `src/components/ausencias/ComunicarAusenciaModal.tsx`, `src/components/ausencias/DetalleDiasConsumidosModal.tsx`, `src/components/ausencias/SolicitarAusenciaUSModal.tsx`, `src/components/auth/AccesoUsuarioView.tsx`, `src/components/auth/AltaPublicaView.tsx`, `src/components/auth/AvisoProteccionDatosModal.tsx`, `src/components/auth/CambiarPasswordModal.tsx`, `src/components/auth/CompletarPerfilModal.tsx`, `src/components/auth/ConsultaAvisoPrivacidadModal.tsx`, `src/components/auth/MiPerfilAliasModal.tsx`, `src/components/backups/RespaldosModuleView.tsx`, `src/components/cambios/DetalleAprobacionCambioModal.tsx`, `src/components/cambios/DocumentosCambioSection.tsx`, `src/components/cambios/ResponderContraofertaModal.tsx`, `src/components/cambios/SelectorTransparenteCandidatosUS.tsx`, `src/components/cambios/SolicitarCambioModal.tsx`, `src/components/cambios/VerDocumentoCambioModal.tsx`, `src/components/chat/ChatModal.tsx`, `src/components/common/Badge.tsx`, `src/components/common/ErrorBoundary.tsx`, `src/components/common/Header.tsx`, `src/components/common/MobileNav.tsx`, `src/components/common/Sidebar.tsx`, `src/components/cuadrante/CuadranteGeneralExcelView.tsx`, `src/components/cuadrante/CuadranteImpresionA4Modal.tsx`, `src/components/cuadrante/CuadranteMensualView.tsx`, `src/components/cuadrante/CuadranteUSMensualView.tsx`, `src/components/cuadrante/CuadranteUSTableView.tsx`, `src/components/cuadrante/IncorporarUsuarioUGModal.tsx`, `src/components/cuentas/CompartirEnlaceAltaModal.tsx`, `src/components/excel/ExcelUploader.tsx`, `src/components/layout/AdminLayout.tsx`, `src/components/matriculas/MatriculaScannerModal.tsx`, `src/components/matriculas/MatriculasModuleView.tsx`, `src/components/notificaciones/NotificacionesModal.tsx`, `src/components/patrullas/PatrullasStatsPanel.tsx`, `src/components/patrullas/SustituirPatrullaModal.tsx`, `src/components/personal/GenerarEnlaceModal.tsx`, `src/components/personal/PersonaFilters.tsx`, `src/components/personal/WhatsAppModal.tsx`, `src/constants/proteccionDatosAviso.ts`, `src/firebase/config.ts`, `src/firebase/context.tsx`, `src/main.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/pages/ChatPage.tsx`, `src/pages/ConfiguracionPage.tsx`, `src/pages/CuadrantesPage.tsx`, `src/pages/HistorialPage.tsx`, `src/pages/ImportarExcelPage.tsx`, `src/pages/LoginPage.tsx`, `src/pages/PersonaDetailPage.tsx`, `src/pages/ProximamentePage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/auditService.ts`, `src/services/ausenciasService.ts`, `src/services/ausenciasUSService.ts`, `src/services/authClientService.ts`, `src/services/backupDataFilter.ts`, `src/services/backupRestoreService.ts`, `src/services/cambiosService.ts`, `src/services/chatService.ts`, `src/services/ciclosService.ts`, `src/services/compensacionImaginariasUSService.ts`, `src/services/cuadranteService.ts`, `src/services/cuadranteUSGeneratorService.ts`, `src/services/cuadranteUSValidatorService.ts`, `src/services/cuadranteValidatorService.ts`, `src/services/cuentasService.ts`, `src/services/dataIntegrityInventoryService.ts`, `src/services/documentoCambioExcelService.ts`, `src/services/emailAvisoManualService.ts`, `src/services/emailCambioEnvioService.ts`, `src/services/emailPersonalConfigService.ts`, `src/services/emailProgramacionScheduleHelper.ts`, `src/services/excelCuadranteExport.ts`, `src/services/excelService.ts`, `src/services/excelUSCuadranteExport.ts`, `src/services/fcmTokenService.ts`, `src/services/festivosUSService.ts`, `src/services/gmailAuthService.ts`, `src/services/matriculas/matriculaDataService.ts`, `src/services/matriculas/matriculaNormalizerService.ts`, `src/services/matriculas/matriculaScannerService.ts`, `src/services/matriculas/matriculaSecurityGuard.ts`, `src/services/notificacionesService.ts`, `src/services/patrullaService.ts`, `src/services/personasService.ts`, `src/services/planificadorMensualUSService.ts`, `src/services/pushNotificationService.ts`, `src/services/rotacionService.ts`, `src/services/seedService.ts`, `src/services/whatsappService.ts`, `src/types/index.ts`, `src/types/matriculaTypes.ts`, `src/types/usTypes.ts`, `src/utils/aliasHelper.ts`, `src/utils/ausenciaSobrevenidaValidator.ts`, `src/utils/credencialesHelper.ts`, `src/utils/cryptoHelper.ts`, `src/utils/impersonationGuard.ts`, `src/utils/passwordPolicy.ts`, `src/utils/ugNomenclatura.ts`, `src/utils/validators.ts`, `tests/aliasLibreYPerfilProtegido.test.ts`, `tests/avisoPrivacidadV4YAliasVoluntario.test.ts`, `tests/backupAccessVisibility.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/cuadranteUSImaginariaCupo.test.ts`, `tests/dataPreservationAndContinuity.test.ts`, `tests/festivosAlicanteYRestriccionNavidad.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/gestionPermisosConcedidos.test.ts`, `tests/imaginariasYRobustezOcr.test.ts`, `tests/lectorMatriculasYAvisoV4.test.ts`, `tests/matriculasModule.test.ts`, `tests/matriculasVisibilidadUI.test.ts`, `tests/navidadEquidadUS.test.ts`, `tests/preparacionPdfYProgramacionMadrid.test.ts`, `tests/proteccionDatosYRemediacionIntegral.test.ts`, `tests/retiradaAusenciasMedicas.test.ts`, `tests/retiradaChatInterno.test.ts`, `tests/securityRemediationSuite.test.ts`, `tests/terminologiaYPrivacidadRegresion.test.ts`, `tests/validacionYAprobacionAlias.test.ts`, `vercel.json`

### `fa996408eff6` · 2026-11-28 · fix(audit-pr1): remediar hallazgos C-01..C-04, I-01..I-06 y M-01..M-05 del PR #1
Archivos: `api/[...route].ts`, `firestore.rules`, `package.json`, `server.ts`, `server/firebaseAdminStore.ts`, `server/securityConfig.ts`, `src/components/ausencias/DetalleDiasConsumidosModal.tsx`, `src/components/ausencias/SolicitarAusenciaUSModal.tsx`, `src/components/common/Header.tsx`, `src/components/notificaciones/NotificacionesModal.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/ausenciasUSService.ts`, `src/services/authClientService.ts`, `src/services/backupDataFilter.ts`, `src/services/backupRestoreService.ts`, `src/services/cambiosService.ts`, `src/services/cuadranteService.ts`, `src/services/dataIntegrityInventoryService.ts`, `src/services/notificacionesService.ts`, `src/services/pushNotificationService.ts`, `src/types/backupTypes.ts`, `tests/dataPreservationAndContinuity.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/retiradaChatInterno.test.ts`, `tests/securityRemediationSuite.test.ts`, `vercel.json`

### `4ea9a40ff734` · 2026-11-28 · fix(audit-pr1-r2): remediar defectos 3.A..3.I y validar firestore.rules en emulador oficial
Archivos: `.github/workflows/ci-verification.yml`, `api/[...route].ts`, `firebase.emulator.json`, `firestore.rules`, `package-lock.json`, `package.json`, `server.ts`, `server/firebaseAdminStore.ts`, `server/securityConfig.ts`, `src/components/ausencias/AdminAusenciasUSModal.tsx`, `src/components/notificaciones/NotificacionesModal.tsx`, `src/services/ausenciasUSService.ts`, `src/services/backupDataFilter.ts`, `src/services/notificacionesService.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/pr1AuditRemediation.test.ts`

### `f04501e5ff64` · 2026-11-28 · ci(rules-emulator): añadir trazabilidad por aserción y resumen de resultados en CI
Archivos: `.github/workflows/ci-verification.yml`, `tests/firestore.rules.emulator.test.mjs`

### `edb4f7cc34af` · 2026-11-28 · ci(rules-emulator): filtrar anotación de fallo para mostrar el check exacto
Archivos: `.github/workflows/ci-verification.yml`

### `a5d2b84285ce` · 2026-11-28 · fix(firestore-rules): separar get/list con predicados positivos en list() y guardas nativas en helpers
Archivos: `firestore.rules`, `tests/firestoreRulesVerification.test.ts`

### `c73704a33b2a` · 2026-11-28 · Cerrar 3.G y 3.E: limitador distribuido fail-closed, limpieza expirados y respaldo >1 MiB fragmentado
Archivos: `.github/workflows/ci-verification.yml`, `firestore.rules`, `package.json`, `server.ts`, `server/firebaseAdminStore.ts`, `src/services/backupRestoreService.ts`, `src/types/backupTypes.ts`, `tests/firestore.distributed.emulator.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/pr1AuditRemediation.test.ts`

### `1d2c95eb03af` · 2026-11-28 · Exigir validación SHA-256 obligatoria en respaldos inline/fragmentados y limpiar fragmentos incompletos
Archivos: `server.ts`, `server/firebaseAdminStore.ts`, `src/services/backupRestoreService.ts`, `src/types/backupTypes.ts`, `tests/firestore.distributed.emulator.test.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/proteccionDatosYRemediacionIntegral.test.ts`

### `a20b8391d3ad` · 2026-11-28 · fix(backups): eliminar fallback cliente en restauración, delegar fragmentados al servidor e identificar históricos v1.0
Archivos: `package.json`, `src/components/backups/RespaldosModuleView.tsx`, `src/services/authClientService.ts`, `src/services/backupDataFilter.ts`, `src/services/backupRestoreService.ts`, `src/types/backupTypes.ts`, `tests/backupRestoreNoFallbackAndFragmented.test.ts`

### `a39b445c2fd9` · 2026-11-28 · feat(zero-iam): desbloqueo de producción sin clave IAM privada (Firebase ID Token RS256, Firestore REST, auth_links y Web Push VAPID)
Archivos: `.env.example`, `firestore.rules`, `package-lock.json`, `package.json`, `server.ts`, `server/authMiddleware.ts`, `server/firebaseAdminStore.ts`, `server/firebaseAuthRestClient.ts`, `server/firebaseIdTokenVerifier.ts`, `server/firestoreRestClient.ts`, `server/securityConfig.ts`, `server/webPushVapidService.ts`, `server/zeroIamServerStore.ts`, `src/firebase/context.tsx`, `src/services/ausenciasUSService.ts`, `src/services/authClientService.ts`, `src/services/matriculas/matriculaDataService.ts`, `src/services/personasService.ts`, `src/services/pushNotificationService.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `817a7fce7334` · 2026-11-28 · fix(firestore-rules): optimizar evaluación en una sola pasada para auth_links dentro del límite de 10 lecturas
Archivos: `firestore.rules`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`

### `7ae4a5b5e0f5` · 2026-11-28 · test(firestore-rules): alinear CF-04 con helper canReadOwnPersonaOrAdmin
Archivos: `tests/correccionesFinalesUS.test.ts`

### `095c80b1238f` · 2026-11-28 · fix(zero-iam): full U.G.+U.S. compatibility, Vercel 4-var packaging, onboarding & rules schema parity
Archivos: `firestore.rules`, `server.ts`, `server/firebaseIdTokenVerifier.ts`, `server/firebaseWebClientConfig.ts`, `server/firestoreRestClient.ts`, `server/zeroIamServerStore.ts`, `src/services/authClientService.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/zeroIamProductionSuite.test.ts`, `vercel.json`

### `38c62c734706` · 2026-11-28 · feat(transition): safe Zero-IAM cutover readiness, legacy doc normalization & 72421 compatibility suites
Archivos: `firestore.rules`, `package.json`, `server.ts`, `server/authMiddleware.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/transitionCompatibilitySuite.test.ts`

### `4c889b547962` · 2026-11-28 · fix(test): use CURRENT_DP_VERSION and V4_SHA256 in emulator section 13.8
Archivos: `tests/firestore.rules.emulator.test.mjs`

### `3991fdfa968d` · 2026-11-29 · fix(vercel): enrutar /api/* multi-segmento a api/index.ts y corregir imports ESM (.js)
Archivos: `api/[...route].ts`, `api/index.ts`, `package.json`, `server.ts`, `server/aliasPolicyService.ts`, `server/authMiddleware.ts`, `server/firebaseAdminStore.ts`, `server/firebaseAuthRestClient.ts`, `server/firebaseIdTokenVerifier.ts`, `server/firestoreRestClient.ts`, `server/securityConfig.ts`, `server/webPushVapidService.ts`, `server/zeroIamServerStore.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`, `vercel.json`

### `6512765f31ec` · 2026-11-29 · Merge pull request #1 from sarqsan/arena/45efa376-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `cf81073a4ecf` · 2026-11-29 · fix(auth): move Zero-IAM login to browser Firebase Auth SDK + server RS256 ID token verification
Archivos: `package.json`, `server.ts`, `server/firebaseAuthRestClient.ts`, `src/firebase/context.tsx`, `src/pages/LoginPage.tsx`, `src/services/authClientService.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/transitionCompatibilitySuite.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `fe7c56205976` · 2026-11-29 · feat(auth): add Zero-IAM Firebase Auth password reset flow and block email-as-password policy
Archivos: `src/pages/LoginPage.tsx`, `src/services/authClientService.ts`, `src/utils/passwordPolicy.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`

### `64e122a8ff1b` · 2026-11-29 · Merge pull request #2 from sarqsan/arena/10f222d9-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `7f5513bc6eae` · 2026-11-29 · auth: acceso solo usuario y contraseña sin recuperación por email y cambio obligatorio en primer acceso
Archivos: `server.ts`, `server/authMiddleware.ts`, `server/firebaseAuthRestClient.ts`, `src/App.tsx`, `src/firebase/context.tsx`, `src/pages/LoginPage.tsx`, `src/services/authClientService.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`

### `5a5ff4437682` · 2026-11-29 · Merge pull request #3 from sarqsan/arena/1dcc9e6c-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `d96669d3f015` · 2026-11-29 · auth: conectar acceso Google vinculado vía POST /api/auth/login en LoginPage
Archivos: `src/firebase/context.tsx`, `src/pages/LoginPage.tsx`, `src/services/authClientService.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`

### `3b9a206ffd11` · 2026-11-30 · Merge pull request #4 from sarqsan/arena/93ea7b16-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `c00fab71a913` · 2026-11-29 · test(emulator): add real FirestoreRestClient + Zero-IAM data protection acceptance emulator suite
Archivos: `package.json`, `tests/firestore.rest.emulator.test.ts`

### `ed0b81d0c1e8` · 2026-11-29 · test(emulator): pass zeroIamVerifyOptions to createServerApp in REST emulator suite
Archivos: `tests/firestore.rest.emulator.test.ts`

### `55331b3fb877` · 2026-11-29 · test(emulator): log granular Firestore REST trace for data-protection acceptance
Archivos: `tests/firestore.rest.emulator.test.ts`

### `5dfbfa77d3b6` · 2026-11-29 · fix(data-protection): harden Zero-IAM acceptance persistence, use RunQuery for history, and expose safe failure diagnostics
Archivos: `server.ts`, `server/zeroIamServerStore.ts`, `src/services/authClientService.ts`, `tests/firestore.rest.emulator.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `8d35d6e94fc0` · 2026-11-29 · test(emulator): assert root aceptadoVigente on GET /api/proteccion-datos/estado
Archivos: `tests/firestore.rest.emulator.test.ts`

### `03c1daea732f` · 2026-11-30 · Merge pull request #5 from sarqsan/arena/46ccaf4d-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `0c7d99c33888` · 2026-11-30 · feat(auth): Fase 2 Opción A Zero-IAM — acceso ordinario usuario+contraseña para ADMIN, Rol 1 y Rol 2
Archivos: `package.json`, `server.ts`, `server/authMiddleware.ts`, `server/firebaseAdminStore.ts`, `server/securityConfig.ts`, `server/zeroIamServerStore.ts`, `src/components/auth/AltaPublicaView.tsx`, `src/components/auth/CambiarPasswordModal.tsx`, `src/components/cuentas/CompartirEnlaceAltaModal.tsx`, `src/components/cuentas/CuentaModal.tsx`, `src/components/cuentas/CuentaTable.tsx`, `src/components/cuentas/EntregaCredencialTemporalModal.tsx`, `src/components/layout/AdminLayout.tsx`, `src/firebase/context.tsx`, `src/pages/CuentasPage.tsx`, `src/pages/LoginPage.tsx`, `src/services/authClientService.ts`, `src/services/cuentasService.ts`, `src/services/seedService.ts`, `src/utils/authIdentifierHelper.ts`, `src/utils/credencialesHelper.ts`, `tests/firestore.rest.emulator.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`

### `91db620d6d5a` · 2026-11-30 · Merge pull request #6 from sarqsan/arena/09cd0c12-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `93d92e1d80a6` · 2026-11-30 · feat(auth,cleanup): retirar login Google visible y eliminar OCR/matrículas por completo
Archivos: `.env.example`, `package-lock.json`, `package.json`, `server.ts`, `server/authMiddleware.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `src/components/common/MobileNav.tsx`, `src/components/common/Sidebar.tsx`, `src/components/layout/AdminLayout.tsx`, `src/components/matriculas/MatriculaScannerModal.tsx`, `src/components/matriculas/MatriculasModuleView.tsx`, `src/pages/LoginPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/authClientService.ts`, `src/services/backupDataFilter.ts`, `src/services/dataIntegrityInventoryService.ts`, `src/services/matriculas/matriculaDataService.ts`, `src/services/matriculas/matriculaNormalizerService.ts`, `src/services/matriculas/matriculaScannerService.ts`, `src/services/matriculas/matriculaSecurityGuard.ts`, `src/types/matriculaTypes.ts`, `tests/aliasLibreYPerfilProtegido.test.ts`, `tests/backupAccessVisibility.test.ts`, `tests/backupRestoreModule.test.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/dataPreservationAndContinuity.test.ts`, `tests/firestore.rest.emulator.test.ts`, `tests/imaginariasYRobustezOcr.test.ts`, `tests/lectorMatriculasYAvisoV4.test.ts`, `tests/matriculasModule.test.ts`, `tests/matriculasVisibilidadUI.test.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/proteccionDatosYRemediacionIntegral.test.ts`, `tests/retiradaChatInterno.test.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/securityRemediationSuite.test.ts`, `tests/terminologiaYPrivacidadRegresion.test.ts`, `tests/transitionCompatibilitySuite.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `418af076c9b6` · 2026-11-30 · Merge pull request #7 from sarqsan/arena/dc4df529-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `d0affd5cd712` · 2026-11-30 · feat(security,backup,cleanup): provisión admin Zero-IAM, copia externa JSON SHA-256, 0 vulnerabilidades y limpieza de restos retirados
Archivos: `eng.traineddata`, `firebase-blueprint.json`, `index.html`, `metadata.json`, `package-lock.json`, `package.json`, `server.ts`, `src/components/backups/RespaldosModuleView.tsx`, `src/components/cuentas/CuentaModal.tsx`, `src/components/layout/AdminLayout.tsx`, `src/services/authClientService.ts`, `src/services/backupRestoreService.ts`, `tests/ordenPrioritariaRemediacion.test.ts`

### `8893a9daeeef` · 2026-11-30 · fix(auth): endurecer compatibilidad de recuperación general de acceso, preparación B1/B2 y pruebas
Archivos: `package.json`, `scripts/prepararImportacionAuthB1.ts`, `server.ts`, `server/authMiddleware.ts`, `server/securityConfig.ts`, `server/zeroIamServerStore.ts`, `src/firebase/context.tsx`, `src/services/authClientService.ts`, `src/services/cuentasService.ts`, `src/utils/authIdentifierHelper.ts`, `tests/recuperacionAccesoGeneral.test.ts`

### `46216c933752` · 2026-11-30 · feat(auth-recovery): diagnóstico cruzado anonimizado /cuentas-/auth_links-Auth, simulación B1 y matriz de pruebas de 4 perfiles
Archivos: `scripts/prepararImportacionAuthB1.ts`, `tests/recuperacionAccesoGeneral.test.ts`

### `1e3751adc417` · 2026-11-30 · feat(auth-recovery): orquestador Zero-IAM automatizado, clasificación técnica de identidades sin correo y fallback de dominios internos
Archivos: `.gitignore`, `scripts/operacionRecuperacionZeroIam.ts`, `scripts/prepararImportacionAuthB1.ts`, `src/utils/authIdentifierHelper.ts`, `tests/recuperacionAccesoGeneral.test.ts`

### `c3c54b9477fb` · 2026-11-30 · security(auth-recovery): harden Zero-IAM read-only diagnosis (700/600, no-overwrite, outside-Git, fail-closed, strict anonymization)
Archivos: `.gitignore`, `.vercelignore`, `scripts/operacionRecuperacionZeroIam.ts`, `scripts/prepararImportacionAuthB1.ts`, `tests/recuperacionAccesoGeneral.test.ts`

### `d0cb7faabcef` · 2026-11-30 · Harden B1 preparation: dual SHA256/PBKDF2 probe, strict direct-UID and 14-identity preservation guards
Archivos: `scripts/operacionRecuperacionZeroIam.ts`, `scripts/prepararImportacionAuthB1.ts`, `tests/recuperacionAccesoGeneral.test.ts`

### `dbfab75d9ddf` · 2026-11-30 · Add read-only B1 state audit (estado-b1) and idempotent continuation (continuar-b1) for interrupted runs
Archivos: `scripts/operacionRecuperacionZeroIam.ts`, `tests/recuperacionAccesoGeneral.test.ts`

### `ac153594d04b` · 2026-11-30 · feat(privacidad): enmascarar alias de terceros en descargas e impresión de cuadrantes para Rol 1/Rol 2
Archivos: `src/components/cambios/DetalleAprobacionCambioModal.tsx`, `src/components/cambios/DocumentosCambioSection.tsx`, `src/components/cambios/VerDocumentoCambioModal.tsx`, `src/components/cuadrante/CuadranteImpresionA4Modal.tsx`, `src/components/cuadrante/CuadranteMensualView.tsx`, `src/components/cuadrante/CuadranteUSMensualView.tsx`, `src/services/documentoCambioExcelService.ts`, `src/services/emailAvisoManualService.ts`, `src/services/emailCambioEnvioService.ts`, `src/services/excelCuadranteExport.ts`, `src/services/excelUSCuadranteExport.ts`, `src/utils/cuadrantePrivacyMask.ts`, `tests/privacidadDescargasCuadrante.test.ts`

### `5fb83a06d483` · 2026-11-30 · fix(notificaciones): entregar avisos de patrullas en Chrome solo al destinatario real
Archivos: `package.json`, `src/firebase/context.tsx`, `src/services/authClientService.ts`, `src/services/browserNotificationDeliveryService.ts`, `src/services/pushNotificationService.ts`, `tests/notificacionesPatrullasDestinatario.test.ts`

### `589e2e2d512e` · 2026-11-30 · fix(cuadrantes,alias): corregir visualización de cuadrantes (diario/mensual), directorio operativo idempotente y coherencia de alias aprobados (Opción A)
Archivos: `package.json`, `server.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `src/components/admin/RevisionAliasAdminPanel.tsx`, `src/components/auth/AvisoProteccionDatosModal.tsx`, `src/components/auth/MiPerfilAliasModal.tsx`, `src/components/cuadrante/CuadranteGeneralExcelView.tsx`, `src/components/cuadrante/CuadranteMensualView.tsx`, `src/components/cuadrante/CuadranteUSMensualView.tsx`, `src/components/layout/AdminLayout.tsx`, `src/firebase/context.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/cuadranteService.ts`, `src/utils/aliasHelper.ts`, `src/utils/cuadranteDisplayHelper.ts`, `tests/aliasLibreYPerfilProtegido.test.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `64d1b1638240` · 2026-12-01 · feat(privacidad): identidad visible por rol — ADMIN datos completos; usuarios ordinarios ven alias aprobado o nombre enmascarado (3 letras + *)
Archivos: `src/components/cambios/DetalleAprobacionCambioModal.tsx`, `src/components/cambios/DocumentosCambioSection.tsx`, `src/components/cambios/ResponderContraofertaModal.tsx`, `src/components/cambios/SolicitarCambioModal.tsx`, `src/components/cambios/VerDocumentoCambioModal.tsx`, `src/components/cuadrante/CuadranteUSMensualView.tsx`, `src/components/cuadrante/CuadranteUSTableView.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/ausenciasService.ts`, `src/services/cambiosService.ts`, `src/utils/aliasHelper.ts`, `src/utils/cuadranteDisplayHelper.ts`, `src/utils/nameMask.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `0f81b5d85ce3` · 2026-12-01 · fix(privacidad): visibilidad alias 2026-12 — ordinarios GU/US alias integro o «Mar***»; ADMIN alias exacto; exports fail-closed y tests
Archivos: `src/components/ausencias/AdminAusenciasUSModal.tsx`, `src/components/ausencias/ComunicarAusenciaModal.tsx`, `src/components/ausencias/DetalleDiasConsumidosModal.tsx`, `src/components/cambios/DetalleAprobacionCambioModal.tsx`, `src/components/cuadrante/CuadranteGeneralExcelView.tsx`, `src/components/cuadrante/CuadranteImpresionA4Modal.tsx`, `src/components/cuadrante/CuadranteUSEdicionManualModal.tsx`, `src/components/cuadrante/CuadranteUSMensualView.tsx`, `src/components/cuadrante/CuadranteUSMetricasPanel.tsx`, `src/components/cuadrante/IncorporarUsuarioUGModal.tsx`, `src/components/cuadrante/NavidadPromptModalUS.tsx`, `src/components/layout/AdminLayout.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/pages/CuadrantesPage.tsx`, `src/pages/PersonaDetailPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/cambiosService.ts`, `src/services/documentoCambioExcelService.ts`, `src/services/excelCuadranteExport.ts`, `src/services/excelUSCuadranteExport.ts`, `src/utils/cuadranteDisplayHelper.ts`, `src/utils/cuadrantePrivacyMask.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `569927e0dd99` · 2026-12-01 · fix(privacidad): email 'Reenviar a Personal' resuelve etiquetas ADMIN exactas por personaId (alias aprobado o dato disponible)
Archivos: `src/services/emailCambioEnvioService.ts`

### `59870fc63bb1` · 2026-12-01 · diagnostico: comprobación A9 U.S. estrictamente read-only (GET-only, salida anonimizada, puerta fail-closed)
Archivos: `scripts/diagnosticoA9UsSoloLectura.mjs`

### `692b638135f9` · 2026-12-01 · diagnostico: precheck Opción B (--precheck-b) estrictamente read-only, destino libre/ocupa, puerta anonimización
Archivos: `scripts/diagnosticoA9UsSoloLectura.mjs`

### `dd37c4f65d87` · 2026-12-01 · docs+diag: guion Opción B para administrador autorizado (US-A9-1); modo operador doble-flag para localización local
Archivos: `docs/opcionB-us-a9-1.md`, `scripts/diagnosticoA9UsSoloLectura.mjs`

### `ca7789123708` · 2026-12-01 · diagnostico: sondeo A9 multiunidad (--unidad=us\|ug\|todas), read-only; verifica también U.G. y todas las cuentas
Archivos: `scripts/diagnosticoA9UsSoloLectura.mjs`

### `ebb3254b6e22` · 2026-12-01 · Merge pull request #8 from sarqsan/arena/60ac3cfe-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `75fda1d6d3bd` · 2026-12-01 · feat(reversion-temporal): desactivar bloqueo de Aviso de Privacidad/alias en acceso por orden expresa
Archivos: `docs/reversion-temporal-alias-aviso-privacidad.md`, `server/authMiddleware.ts`, `src/App.tsx`, `src/constants/featureFlags.ts`, `src/firebase/context.tsx`, `src/pages/LoginPage.tsx`, `tests/aliasLibreYPerfilProtegido.test.ts`, `tests/avisoPrivacidadV4YAliasVoluntario.test.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/proteccionDatosYRemediacionIntegral.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/securityRemediationSuite.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `f69a81a69d52` · 2026-12-01 · Merge pull request #9 from sarqsan/arena/920833f1-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `19b38d720868` · 2026-12-01 · docs(recuperacion): reconciliación de evidencias + plan individualizado por fases (A-D) — sin ejecutar operaciones (STOP)
Archivos: `docs/recuperacion-acceso-integral-2026-12-01.md`

### `7e61e9ff0b26` · 2026-12-01 · docs(auditoria): incorporar informes de diagnóstico previos (recuperados como ficheros sin seguimiento en el clon actual)
Archivos: `docs/auditoria-fallo-acceso-ampliacion-2026-12-01.md`, `docs/auditoria-fallo-acceso-zero-iam-2026-12-01.md`, `docs/auditoria-integral-2026-12-01.md`

### `9590d2cdcbb0` · 2026-12-01 · feat(admin): restablecimiento administrativo de contraseña y activación inicial
Archivos: `.env.example`, `docs/restablecimiento-administrativo-password-2026-12-01.md`, `package.json`, `server.ts`, `server/adminPasswordResetService.ts`, `src/components/cuentas/CuentaTable.tsx`, `src/pages/CuentasPage.tsx`, `src/services/authClientService.ts`, `tests/restablecimientoAdministrativoPassword.test.ts`

### `c0cf2a18e522` · 2026-12-01 · test(admin): ciclo completo activación inicial, rechazo de clave previa y separación U.G./U.S.
Archivos: `tests/restablecimientoAdministrativoPassword.test.ts`

### `a7c34c8cc0eb` · 2026-12-01 · docs(restablecimiento): suite ampliada a 19 pruebas (T-16/17/18) y estado npm test completo
Archivos: `docs/restablecimiento-administrativo-password-2026-12-01.md`

### `1798cb99b5bc` · 2026-12-01 · feat(admin): arranque registra en logs privados un booleano no secreto de configuración del restablecimiento administrativo (A)
Archivos: `server.ts`

### `666f438a5d13` · 2026-12-01 · feat(acceso): herramienta RO+sellada para restaurar credenciales iniciales (apellido+rol) de todas las cuentas Rol 1/2 y admins
Archivos: `docs/restauracion-credenciales-iniciales-2026-12-01.md`, `package.json`, `scripts/restaurarCredencialesIniciales.ts`, `tests/restauracionCredencialesIniciales.test.ts`

### `bd95b8ae0cd2` · 2026-12-01 · feat(acceso): Vía B — panel admin de restauración de credenciales iniciales con endpoints sellados
Archivos: `package.json`, `scripts/restaurarCredencialesIniciales.ts`, `server.ts`, `server/restauracionCredencialesService.ts`, `src/components/cuentas/RestauracionCredencialesPanel.tsx`, `src/pages/CuentasPage.tsx`, `src/services/authClientService.ts`, `tests/restauracionInApp.test.ts`

### `db830d8a107e` · 2026-12-01 · feat(admin): integración restauración de credenciales y control individual de acceso
Archivos: `firestore.rules`, `package.json`, `scripts/restaurarCredencialesIniciales.ts`, `server.ts`, `server/authMiddleware.ts`, `server/restauracionCredencialesService.ts`, `server/suspensionAccesoService.ts`, `src/components/cuentas/CuentaTable.tsx`, `src/pages/CuentasPage.tsx`, `src/services/authClientService.ts`, `src/types/index.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/firestoreRulesVerification.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/restauracionCredencialesIniciales.test.ts`, `tests/restauracionInApp.test.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/suspensionAccesoRestablecimientoIndividual.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `8046ed65919b` · 2026-12-01 · docs(acceso): informe final de integración restauración + control individual de acceso
Archivos: `docs/integracion-restauracion-suspension-2026-12-01.md`, `docs/restablecimiento-administrativo-password-2026-12-01.md`

### `d8ae1d984d25` · 2026-12-01 · test(rules): matriz dinámica de suspensión en emulador + docs de cierre
Archivos: `docs/integracion-restauracion-suspension-2026-12-01.md`, `docs/restablecimiento-administrativo-password-2026-12-01.md`, `tests/firestore.rules.emulator.test.mjs`

### `7a8fd85cd367` · 2026-12-01 · docs(acceso): cierre §9 — verificación en CI verde y seis baselines
Archivos: `docs/integracion-restauracion-suspension-2026-12-01.md`

### `941120e87db7` · 2026-12-01 · Merge pull request #10 from sarqsan/arena/d66cf238-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `939ab9942cdc` · 2026-12-02 · fix(acceso): Opción B — retirar exigencia de constancia Aviso v4 en firestore.rules
Archivos: `docs/correccion-reglas-reversion-aviso-v4-2026-12-02.md`, `firestore.rules`, `package.json`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules`, `tests/opcionBAvisoV4.emulator.test.mjs`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `9f4e9e058d09` · 2026-12-02 · fix(admin): diagnóstico diferenciado y mensajes ante fallo de lectura de datos
Archivos: `docs/correccion-reglas-reversion-aviso-v4-2026-12-02.md`, `src/components/layout/AdminLayout.tsx`, `src/components/layout/DataAccessIssueBanner.tsx`, `src/firebase/context.tsx`, `src/pages/LoginPage.tsx`, `src/services/cambiosService.ts`, `src/services/cuadranteService.ts`, `src/services/cuentasService.ts`, `src/services/dataAccessDiagnostics.ts`, `src/services/patrullaService.ts`, `src/services/personasService.ts`

### `561dfcc89f51` · 2026-12-02 · docs: registrar CI verde (run 46828223898) de la corrección Opción B
Archivos: `docs/correccion-reglas-reversion-aviso-v4-2026-12-02.md`

### `c6a1272a327c` · 2026-12-02 · chore(acceso): verificación RO de producción (solo agregados, sin datos personales)
Archivos: `scripts/verificacionROProduccion.mjs`

### `2633642ef7b5` · 2026-12-02 · test(e2e): E2E sintético contra emulador (alternativa B), sin tocar datos reales
Archivos: `.github/workflows/ci-verification.yml`, `.gitignore`, `firebase.e2e.json`, `package-lock.json`, `package.json`, `playwright.config.ts`, `src/firebase/config.ts`, `tests/e2e/accounts.mjs`, `tests/e2e/app.spec.ts`, `tests/e2e/e2eServer.ts`, `tests/e2e/run-e2e.mjs`, `tests/e2e/seed.mjs`, `tests/e2e/tokenFactory.mjs`

### `8b228bd46b5d` · 2026-12-02 · fix(e2e): estáticos desde dist/ (no raíz del repo), CSP emulador bajo bandera y diagnósticos
Archivos: `.github/workflows/ci-verification.yml`, `server.ts`, `tests/e2e/app.spec.ts`, `tests/e2e/e2eServer.ts`, `tests/e2e/run-e2e.mjs`

### `3ce4a027a198` · 2026-12-02 · fix(e2e): permitir origen del propio servidor de pruebas (crossorigin subresources) y diagnóstico REST completo
Archivos: `.github/workflows/ci-verification.yml`, `tests/e2e/app.spec.ts`, `tests/e2e/e2eServer.ts`

### `4ca935d19c7f` · 2026-12-02 · fix(e2e): diagnóstico completo en fallo (volcado HTML+texto visible y bodies REST como annotations)
Archivos: `.github/workflows/ci-verification.yml`, `tests/e2e/app.spec.ts`

### `f25ebcc0647e` · 2026-12-02 · fix(e2e): stub de identidad con CORS completo (OPTIONS 204 + cabeceras) y expectativa directorio U.G. corregida a 4 (admin+2 U.G.+suspendido)
Archivos: `tests/e2e/app.spec.ts`

### `c15888761063` · 2026-12-02 · ci(e2e): anotación de diagnóstico específica (browser-console/pageerror/requestfailed/rest) para no truncar la causa
Archivos: `.github/workflows/ci-verification.yml`

### `35fac31d0f43` · 2026-12-02 · fix(e2e): stub sintético de accounts:lookup (el SDK lo exige tras signInWithPassword)
Archivos: `tests/e2e/app.spec.ts`

### `fddda85fecb6` · 2026-12-02 · fix(e2e): instrumentar respuestas HTTP a Firestore/errores ([http]) para diagnosticar el backend inalcanzable del SDK web
Archivos: `.github/workflows/ci-verification.yml`, `tests/e2e/app.spec.ts`

### `27dc9b0a37db` · 2026-12-02 · fix(e2e): diagnóstico — cuerpo de respuestas /api ≥400 en el navegador + sondas node del camino Zero-IAM (GET cuentas/auth_links RS256, runQuery y POST /api/auth/login)
Archivos: `tests/e2e/app.spec.ts`, `tests/e2e/run-e2e.mjs`

### `c2c179ef6132` · 2026-12-02 · fix(e2e): connectFirestoreEmulator con host SIN puerto — el SDK compone ${host}:${port} y un host con puerto embebido dejaba al cliente web sin conexión (`127.0.0.1:8080:8080`) → listas vacías en el portal
Archivos: `src/firebase/config.ts`

### `d2efc7b54a3b` · 2026-12-02 · fix(acceso): ruta documents:runAggregationQuery y puerta de éxito estricta (respuestas incompletas nunca cuentan como verificadas)
Archivos: `scripts/verificacionROProduccion.mjs`

### `f02e70a1cc40` · 2026-12-02 · fix(acceso): la puerta de éxito RO invalida ante CUALQUIER consulta (primaria o secundaria) con error o respuesta incompleta
Archivos: `scripts/verificacionROProduccion.mjs`

### `301226ef1a69` · 2026-12-02 · merge: integra la reparación de acceso U.G./U.S. en main
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `e45414587c77` · 2026-12-02 · fix(auth): la activación ordinaria ya no se bloquea como «recuperación Google» en sesiones por contraseña
Archivos: `package.json`, `src/firebase/context.tsx`, `src/pages/LoginPage.tsx`, `src/services/authClientService.ts`, `src/utils/authIdentifierHelper.ts`, `tests/activacionAccesoOrdinarioSuite.test.ts`

### `620de825811f` · 2026-12-02 · merge: integra la corrección de activación de acceso ordinario (e454145)
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `947fd58c80d1` · 2026-12-02 · fix(auth): reconocer identidades dotted internas al activar contraseña
Archivos: `src/services/authClientService.ts`, `src/utils/authIdentifierHelper.ts`, `tests/activacionAccesoOrdinarioSuite.test.ts`

### `28590a9df624` · 2026-12-02 · test(auth): exigir proveedor demostrado para activar
Archivos: `tests/activacionAccesoOrdinarioSuite.test.ts`

### `4da5a210f9ef` · 2026-12-02 · Merge pull request #11 from sarqsan/arena/3d42b7d1-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `f4a42cb1cabb` · 2026-12-03 · fix: reducir lecturas Firestore y exponer cuota agotada de forma segura
Archivos: `package.json`, `server.ts`, `server/firestoreQuota.ts`, `src/components/common/Header.tsx`, `src/components/layout/AdminLayout.tsx`, `src/firebase/context.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/authClientService.ts`, `src/services/emailAvisoManualService.ts`, `src/services/notificacionesService.ts`, `src/services/patrullaService.ts`, `tests/firestoreQuotaResilience.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `13ba18f9f13c` · 2026-12-03 · Merge pull request #12 from sarqsan/arena/fed8d1d3-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `b0b20e12d5a0` · 2026-12-03 · Optimiza mutaciones de credenciales con estado O(1) fail-closed
Archivos: `server.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `src/components/cuentas/CuentaTable.tsx`, `src/components/layout/AdminLayout.tsx`, `src/pages/CuentasPage.tsx`, `src/services/authClientService.ts`, `tests/firestoreQuotaResilience.test.ts`, `tests/restablecimientoAdministrativoPassword.test.ts`

### `86353e2e4f64` · 2026-12-03 · Corrige estados de carga, reduce lecturas y añade visor estimado de consumo
Archivos: `package.json`, `src/components/cambios/SolicitarCambioModal.tsx`, `src/components/configuracion/ConsumoLecturasPanel.tsx`, `src/firebase/context.tsx`, `src/pages/ConfiguracionPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/auditService.ts`, `src/services/ausenciasService.ts`, `src/services/ausenciasUSService.ts`, `src/services/cambiosService.ts`, `src/services/cuadranteService.ts`, `src/services/cuentasService.ts`, `src/services/dataLoadState.ts`, `src/services/firestoreReadUsage.ts`, `src/services/notificacionesService.ts`, `src/services/patrullaService.ts`, `src/services/personasService.ts`, `src/services/readUsageWindow.ts`, `tests/visorConsumoYEstadosCarga.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `63bde5281a90` · 2026-12-03 · Merge pull request #13 from sarqsan/arena/8093c8d2-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `c0c616c00322` · 2026-12-03 · fix: reducir lecturas Firestore y cortar realimentacion de ausencias US
Archivos: `server.ts`, `src/components/admin/RevisionAliasAdminPanel.tsx`, `src/components/ausencias/AdminAusenciasUSModal.tsx`, `src/components/common/Header.tsx`, `src/components/layout/AdminLayout.tsx`, `src/components/notificaciones/NotificacionesModal.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/pages/CuentasPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/ausenciasUSService.ts`, `src/services/authClientService.ts`, `src/services/cuadranteService.ts`, `src/services/cuentasService.ts`, `src/services/personasService.ts`, `tests/firestoreQuotaResilience.test.ts`

### `fcc8239d7534` · 2026-12-03 · Merge pull request #14 from sarqsan/arena/c64568b1-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `673d9f919926` · 2026-12-03 · fix: corrige Cuentas de Acceso y reduce lecturas Firestore
Archivos: `src/components/configuracion/ConsumoLecturasPanel.tsx`, `src/components/cuentas/CuentaTable.tsx`, `src/components/layout/AdminLayout.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/pages/CuentasPage.tsx`, `src/services/ausenciasService.ts`, `src/services/ausenciasUSService.ts`, `src/services/authClientService.ts`, `src/services/cambiosService.ts`, `src/services/firestoreReadUsage.ts`, `src/services/notificacionesService.ts`, `tests/firestoreQuotaResilience.test.ts`, `tests/visorConsumoYEstadosCarga.test.ts`

### `99f1946416fd` · 2026-12-03 · Merge pull request #15 from sarqsan/arena/a55d5ff7-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `d369dfdfdcf0` · 2026-12-03 · Corrige el restablecimiento administrativo para seguir el orden real de login
Archivos: `server.ts`, `server/adminPasswordResetService.ts`, `server/authIdentityResolution.ts`, `server/restauracionCredencialesService.ts`, `tests/authIdentityResolution.test.ts`, `tests/restablecimientoAdministrativoPassword.test.ts`

### `82d5428b5a2a` · 2026-12-03 · Aisla permutas U.G./U.S. y corrige su aplicacion en cuadrante
Archivos: `package.json`, `src/components/cambios/SelectorTransparenteCandidatosUS.tsx`, `src/components/cambios/SolicitarCambioModal.tsx`, `src/services/cambiosService.ts`, `src/services/cuadranteService.ts`, `src/services/personasService.ts`, `tests/flujoIntegralPermutasUGUS.test.ts`

### `d941612e814f` · 2026-12-03 · Merge pull request #16 from sarqsan/arena/2b8e861f-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `d85cba3a50cd` · 2026-12-03 · fix(diagnostico): acotar afectados a documentos exactos y salida anónima
Archivos: `docs/diagnostico-afectados-acotado-2026-12-03.md`, `scripts/__tests__/diagnosticoAfectadosSoloLectura.test.mjs`, `scripts/__tests__/prepararSnapshotAuthAfectados.test.mjs`, `scripts/diagnosticoA9UsSoloLectura.mjs`, `scripts/prepararSnapshotAuthAfectados.mjs`

### `6fde283f99f2` · 2026-12-03 · Integra identidad Auth verificada y privacidad de alias
Archivos: `.env.example`, `scripts/auditarAliasExistentesSoloLectura.ts`, `server.ts`, `server/adminPasswordResetService.ts`, `server/authIdentityLookup.ts`, `server/authIdentityResolution.ts`, `server/authMiddleware.ts`, `src/components/cuentas/CuentaTable.tsx`, `src/pages/CuentasPage.tsx`, `src/services/authClientService.ts`, `src/utils/cuadrantePrivacyMask.ts`, `src/utils/nameMask.ts`, `tests/authIdentitySharedAccess.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/restablecimientoAdministrativoPassword.test.ts`, `tests/suspensionAccesoRestablecimientoIndividual.test.ts`

### `466eab9e5d43` · 2026-12-03 · Integra diagnóstico acotado de afectados (d85cba3)
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `859afd363481` · 2026-12-03 · Integra permutas U.G./U.S., autenticación fail-closed y privacidad
Archivos: `.env.example`, `docs/diagnostico-afectados-acotado-2026-12-03.md`, `docs/fase1-linea-base-2026-12-03.md`, `docs/fase2-permutas-cobertura-2026-12-03.md`, `docs/fase3-activacion-owner-oauth-2026-12-03.md`, `docs/fase4-harness-nominal-sintetico-2026-12-03.md`, `docs/fase5-validacion-final-2026-12-03.md`, `package.json`, `scripts/__tests__/diagnosticoAfectadosSoloLectura.test.mjs`, `scripts/__tests__/prepararSnapshotAuthAfectados.test.mjs`, `scripts/auditarAliasExistentesSoloLectura.ts`, `scripts/diagnosticoA9UsSoloLectura.mjs`, `scripts/prepararSnapshotAuthAfectados.mjs`, `server.ts`, `server/adminPasswordResetService.ts`, `server/authIdentityLookup.ts`, `server/authIdentityResolution.ts`, `server/authMiddleware.ts`, `server/restauracionCredencialesService.ts`, `server/zeroIamServerStore.ts`, `src/components/cambios/SolicitarCambioModal.tsx`, `src/components/cuentas/CuentaTable.tsx`, `src/pages/CuentasPage.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/authClientService.ts`, `src/services/permutaCoverage.ts`, `src/utils/cuadranteDisplayHelper.ts`, `src/utils/cuadrantePrivacyMask.ts`, `src/utils/nameMask.ts`, `tests/activacionNominalSinteticaFase4.test.ts`, `tests/activacionOwnerOauthToken.test.ts`, `tests/authIdentitySharedAccess.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/permutasCoberturaParcialUG.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/restablecimientoAdministrativoPassword.test.ts`, `tests/suspensionAccesoRestablecimientoIndividual.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `4f11f121bada` · 2026-12-03 · Integra main y consolida trabajo U.G./U.S. validado
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `83d5b7fa86d0` · 2026-12-03 · docs: normaliza espacios finales para higiene de PR
Archivos: `docs/fase3-activacion-owner-oauth-2026-12-03.md`, `docs/fase4-harness-nominal-sintetico-2026-12-03.md`, `docs/fase5-validacion-final-2026-12-03.md`

### `a9c724780574` · 2026-12-03 · Merge pull request #18 from sarqsan/arena/779c26e7-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `c7912ed48fa4` · 2026-12-03 · fix: diagnosticar y corregir acceso denegado por reglas Firestore
Archivos: `.github/workflows/firestore-rules-deploy.yml`, `docs/incidencia-39-usuarios-causa-raiz-2026-12-03.md`, `package.json`, `scripts/deployFirestoreRules.mjs`, `server.ts`, `server/firestoreAccessError.ts`, `src/components/cambios/SolicitarCambioModal.tsx`, `src/components/layout/AdminLayout.tsx`, `src/pages/UserPortalPage.tsx`, `src/services/adminMaintenanceDiagnostics.ts`, `src/services/authClientService.ts`, `src/services/dataAccessDiagnostics.ts`, `src/services/personasService.ts`, `tests/firestoreAccessError.test.ts`, `tests/regresion39UsuariosReglas.emulator.test.ts`, `tests/visorConsumoYEstadosCarga.test.ts`

### `b7ad65034f2f` · 2026-12-03 · Merge pull request #19 from sarqsan/arena/63bf1088-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `bda6d2f70b44` · 2026-12-03 · fix: evita proyecciones neutras de identidades válidas y bloquea permutas incoherentes
Archivos: `server.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `src/components/layout/AdminLayout.tsx`, `src/constants/dataIntegrity.ts`, `src/pages/UserPortalPage.tsx`, `src/services/authClientService.ts`, `src/services/dataLoadState.ts`, `src/services/personasService.ts`, `src/types/index.ts`, `src/utils/projectedIdentity.ts`, `src/utils/quadrantIdentityCoverage.ts`, `tests/neutralProjectionRecovery.emulator.test.ts`, `tests/projectedIdentityIntegrity.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`

### `78acdd09195b` · 2026-12-03 · Merge pull request #20 from sarqsan/arena/231d6835-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `91226aab5130` · 2026-12-04 · Prepare read-only maintenance mode
Archivos: `.env.example`, `.github/workflows/ci-verification.yml`, `.github/workflows/firestore-rules-deploy.yml`, `docs/MAINTENANCE_MODE.md`, `firestore.maintenance.rules`, `package.json`, `scripts/generateMaintenanceRules.mjs`, `server.ts`, `server/maintenanceMode.ts`, `src/App.tsx`, `src/components/auth/MaintenanceView.tsx`, `src/components/layout/AdminLayout.tsx`, `src/constants/maintenance.ts`, `src/firebase/config.ts`, `src/firebase/context.tsx`, `tests/firestore.maintenance.emulator.test.mjs`, `tests/maintenanceMode.test.ts`, `tests/maintenanceRules.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`

### `f2906e5ce386` · 2026-12-04 · Test maintenance mode in browser with Firestore emulator
Archivos: `.github/workflows/ci-verification.yml`, `firebase.e2e.maintenance.json`, `package.json`, `tests/e2e/app.spec.ts`

### `c81271221122` · 2026-12-04 · Limit browser installation wait in CI
Archivos: `.github/workflows/ci-verification.yml`

### `08df1853df66` · 2026-12-04 · Verify maintenance reads of schedules and patrols
Archivos: `tests/e2e/app.spec.ts`, `tests/e2e/seed.mjs`

### `18dfa8215404` · 2026-12-04 · Expose maintenance E2E diagnostics in CI
Archivos: `.github/workflows/ci-verification.yml`

### `ec8a78927ec8` · 2026-12-04 · Avoid automatic admin writes during maintenance
Archivos: `src/components/layout/AdminLayout.tsx`, `tests/e2e/app.spec.ts`

### `131594be5689` · 2026-12-04 · Verify maintenance reads without merging stale local data
Archivos: `docs/MAINTENANCE_MODE.md`, `src/services/cuadranteService.ts`, `src/services/patrullaService.ts`, `tests/e2e/app.spec.ts`

### `022639cad845` · 2026-12-04 · Check maintenance behavior when Firestore is offline
Archivos: `tests/e2e/app.spec.ts`

### `5e7973f2f4fc` · 2026-12-04 · Recover reliable roster reads and scheduled Excel tests
Archivos: `package.json`, `src/services/emailAvisoManualService.ts`, `src/services/personasService.ts`, `tests/e2e/app.spec.ts`, `tests/preparacionPdfYProgramacionMadrid.test.ts`, `tests/visorConsumoYEstadosCarga.test.ts`

### `8509503d4946` · 2026-12-04 · Allow authorized administrators to work during maintenance
Archivos: `.env.example`, `docs/MAINTENANCE_MODE.md`, `firestore.maintenance.rules`, `scripts/generateMaintenanceRules.mjs`, `server/maintenanceMode.ts`, `src/components/layout/AdminLayout.tsx`, `src/constants/maintenance.ts`, `src/firebase/config.ts`, `tests/e2e/app.spec.ts`, `tests/firestore.maintenance.emulator.test.mjs`, `tests/maintenanceMode.test.ts`, `tests/maintenanceRules.test.ts`

### `53065ffa3250` · 2026-12-04 · Preserve session revocation and login during maintenance
Archivos: `docs/MAINTENANCE_MODE.md`, `firestore.maintenance.rules`, `scripts/generateMaintenanceRules.mjs`, `tests/firestore.maintenance.emulator.test.mjs`, `tests/maintenanceRules.test.ts`

### `b311d633289a` · 2026-12-04 · Report synthetic server failures in maintenance E2E
Archivos: `.github/workflows/ci-verification.yml`, `tests/e2e/run-e2e.mjs`

### `57c125a83df5` · 2026-12-04 · Keep maintenance session restoration resilient
Archivos: `server.ts`, `tests/maintenanceMode.test.ts`

### `aebc5aba8cfc` · 2026-12-04 · Suspend user notification listeners during maintenance
Archivos: `src/firebase/context.tsx`

### `9b2f781d651f` · 2026-12-04 · Verify server roster before maintenance patrol changes
Archivos: `src/services/cuadranteService.ts`, `src/services/patrullaService.ts`, `tests/e2e/app.spec.ts`

### `736c36f7e67a` · 2026-12-04 · Confirm maintenance schedule edits in Firestore atomically
Archivos: `src/services/cuadranteService.ts`, `tests/e2e/app.spec.ts`, `tests/e2e/seed.mjs`

### `9cb351db1d03` · 2026-12-04 · Wait for confirmed roster edit and isolate changes
Archivos: `src/services/cuadranteService.ts`, `tests/e2e/app.spec.ts`

### `abefcf1d9524` · 2026-12-04 · Confirm administrative roster swaps before reporting success
Archivos: `src/services/cuadranteService.ts`, `tests/e2e/app.spec.ts`

### `ff6ad61a8ed2` · 2026-12-04 · Exercise administrative password recovery in maintenance
Archivos: `tests/restablecimientoAdministrativoPassword.test.ts`

### `5cc4e1b53742` · 2026-12-04 · Confirm maintenance roster publication and archive operations
Archivos: `src/pages/CuadrantesPage.tsx`, `src/services/cuadranteService.ts`, `tests/e2e/app.spec.ts`

### `c3f48b840011` · 2026-12-04 · Deny direct access to retired historical collections
Archivos: `firestore.maintenance.rules`, `firestore.rules`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/firestore.rest.emulator.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/retiradaChatInterno.test.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `0796cfb728f9` · 2026-12-04 · Preserve account and historical integrity rule tests
Archivos: `tests/firestoreRulesVerification.test.ts`

### `3b7bf6760cc2` · 2026-12-04 · Document tested maintenance limits and recovery prerequisites
Archivos: `docs/MAINTENANCE_MODE.md`

### `050329d37b2d` · 2026-12-04 · Version privacy notice and protect previous acknowledgements
Archivos: `docs/MAINTENANCE_MODE.md`, `firestore.maintenance.rules`, `firestore.rules`, `server.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `src/constants/proteccionDatosAviso.ts`, `tests/aliasLibreYPerfilProtegido.test.ts`, `tests/avisoPrivacidadV4YAliasVoluntario.test.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/firestore.maintenance.emulator.test.mjs`, `tests/firestore.rest.emulator.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/retiradaAusenciasMedicas.test.ts`, `tests/retiradaChatInterno.test.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/validacionYAprobacionAlias.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `0656a04327a1` · 2026-12-04 · Preserve generic legacy cache inspection without retired module code
Archivos: `src/services/dataIntegrityInventoryService.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`

### `537a91d14830` · 2026-12-04 · Use neutral name for retired-module regression suite
Archivos: `package.json`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/retiradaModuloYGoogleLogin.test.ts`

### `cb71f1ff9871` · 2026-12-04 · Revert "Use neutral name for retired-module regression suite"
Archivos: `package.json`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/retiradaModuloYGoogleLogin.test.ts`

### `07e2b92802c1` · 2026-12-04 · Revert "Preserve generic legacy cache inspection without retired module code"
Archivos: `src/services/dataIntegrityInventoryService.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`

### `080e85042adb` · 2026-12-04 · Revert "Version privacy notice and protect previous acknowledgements"
Archivos: `docs/MAINTENANCE_MODE.md`, `firestore.maintenance.rules`, `firestore.rules`, `server.ts`, `server/firebaseAdminStore.ts`, `server/zeroIamServerStore.ts`, `src/constants/proteccionDatosAviso.ts`, `tests/aliasLibreYPerfilProtegido.test.ts`, `tests/avisoPrivacidadV4YAliasVoluntario.test.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/firestore.maintenance.emulator.test.mjs`, `tests/firestore.rest.emulator.test.ts`, `tests/firestore.rules.emulator.test.mjs`, `tests/firestoreRulesVerification.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/pr1AuditRemediation.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/retiradaAusenciasMedicas.test.ts`, `tests/retiradaChatInterno.test.ts`, `tests/retiradaMatriculasYGoogleLogin.test.ts`, `tests/validacionYAprobacionAlias.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`, `tests/zeroIamProductionSuite.test.ts`

### `354575150233` · 2026-12-04 · Document draft privacy notice and preservation risk
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/borrador-aviso-privacidad-v5.md`

### `f46268d45906` · 2026-12-04 · Test maintenance bulk archival and document publication risk
Archivos: `docs/MAINTENANCE_MODE.md`, `tests/e2e/app.spec.ts`

### `37144cc30963` · 2026-12-04 · Record controlled deployment prerequisites and bulk test
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/plan-pruebas-y-despliegue-controlado.md`

### `f285a9bd9f53` · 2026-12-04 · Fail closed on unsafe maintenance publication flow
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/plan-pruebas-y-despliegue-controlado.md`, `package.json`, `src/constants/maintenance.ts`, `src/pages/CuadrantesPage.tsx`, `src/services/cuadranteService.ts`, `tests/maintenancePublicationGuard.test.ts`

### `b2334b2244e5` · 2026-12-04 · Prepare explicit identity review for maintenance spreadsheet simulations
Archivos: `package.json`, `src/pages/CuadrantesPage.tsx`, `src/services/conciliacionPlantillaMantenimiento.ts`, `tests/conciliacionPlantillaMantenimiento.test.ts`, `tests/e2e/app.spec.ts`

### `2c64cbead86f` · 2026-12-04 · Suspend unsafe maintenance roster imports pending redesign
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/plan-pruebas-y-despliegue-controlado.md`, `src/constants/maintenance.ts`, `src/pages/CuadrantesPage.tsx`, `src/pages/ImportarExcelPage.tsx`, `src/services/excelService.ts`, `tests/maintenancePublicationGuard.test.ts`

### `f0835a57195b` · 2026-12-04 · Verify suspended import preserves synthetic data
Archivos: `tests/e2e/app.spec.ts`

### `fd5d63f823a2` · 2026-12-04 · Require explicit spreadsheet roles during maintenance review
Archivos: `docs/MAINTENANCE_MODE.md`, `src/pages/CuadrantesPage.tsx`, `src/services/excelService.ts`, `tests/maintenancePublicationGuard.test.ts`

### `1fe62e2cc1a7` · 2026-12-04 · Suspend unsafe US manual edits during maintenance
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/plan-pruebas-y-despliegue-controlado.md`, `src/constants/maintenance.ts`, `src/pages/CuadrantesPage.tsx`, `src/services/cuadranteService.ts`, `tests/e2e/app.spec.ts`, `tests/maintenancePublicationGuard.test.ts`

### `6d012af82048` · 2026-12-04 · Merge pull request #21 from sarqsan/arena/fc410c5a-copia-ug-y-u-s-08-09-26
Fusión; comparación contra el primer padre.
Archivos: sin cambios frente al primer padre.

### `dd0237262c67` · 2026-12-04 · Prepare owner-only maintenance and restoration adapters
Archivos: `.env.example`, `.github/workflows/firestore-rules-deploy.yml`, `docs/MAINTENANCE_MODE.md`, `docs/inventario-comparativo-6c17fe0.md`, `docs/inventario-ensayo-6c17fe0.md`, `docs/restauracion-6c17fe0.md`, `firestore.owner-maintenance.rules`, `package.json`, `scripts/ensayar-restauracion-6c17fe0.sh`, `scripts/generateOwnerMaintenanceRules.mjs`, `scripts/ownerMaintenanceRules.mjs`, `server.ts`, `server/authMiddleware.ts`, `server/maintenanceMode.ts`, `src/App.tsx`, `src/components/ausencias/AdminAusenciasUSModal.tsx`, `src/components/ausencias/DetalleDiasConsumidosModal.tsx`, `src/components/ausencias/SolicitarAusenciaUSModal.tsx`, `src/components/cambios/DetalleAprobacionCambioModal.tsx`, `src/components/cambios/DocumentosCambioSection.tsx`, `src/components/cambios/ResponderContraofertaModal.tsx`, `src/components/cambios/SelectorTransparenteCandidatosUS.tsx`, `src/components/cambios/VerDocumentoCambioModal.tsx`, `src/components/cuadrante/CuadranteEdicionManualModal.tsx`, `src/components/cuadrante/CuadranteImpresionA4Modal.tsx`, `src/components/cuadrante/CuadranteMensualView.tsx`, `src/components/cuadrante/CuadranteMetricasPanel.tsx`, `src/components/cuadrante/CuadranteTableView.tsx`, `src/components/cuadrante/CuadranteUSEdicionManualModal.tsx`, `src/components/cuadrante/CuadranteUSMensualView.tsx`, `src/components/cuadrante/CuadranteUSMetricasPanel.tsx`, `src/components/cuadrante/CuadranteUSSimulacionView.tsx`, `src/components/cuadrante/CuadranteUSTableView.tsx`, `src/components/cuadrante/IncorporarUsuarioUGModal.tsx`, `src/components/cuadrante/NavidadPromptModalUS.tsx`, `src/components/cuentas/CuentaModal.tsx`, `src/components/cuentas/CuentaTable.tsx`, `src/components/patrullas/CrearPatrullaModal.tsx`, `src/components/patrullas/PatrullaDetalleModal.tsx`, `src/components/patrullas/PatrullasAuditModal.tsx`, `src/components/patrullas/PatrullasModule.tsx`, `src/components/patrullas/PatrullasStatsPanel.tsx`, `src/components/patrullas/SustituirPatrullaModal.tsx`, `src/components/personal/PersonaFormModal.tsx`, `src/components/personal/PersonaTable.tsx`, `src/constants/maintenance.ts`, `src/pages/CuentasPage.tsx`, `src/pages/LoginPage.tsx`, `src/pages/PersonalPage.tsx`, `src/services/ausenciasUSService.ts`, `src/services/authClientService.ts`, `src/services/documentoCambioExcelService.ts`, `src/services/excelCuadranteExport.ts`, `src/services/excelUSCuadranteExport.ts`, `src/utils/cuadrantePrivacyMask.ts`, `src/utils/documentoCambioText.ts`, `src/utils/initialCredentialPolicy.ts`, `src/utils/personalDisplayPrivacy.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/correccionesFinalesUS.test.ts`, `tests/cuadranteNombresOcultos.test.ts`, `tests/e2e/app.spec.ts`, `tests/e2e/run-owner-maintenance.mjs`, `tests/e2e/seed.mjs`, `tests/e2e/tokenFactory.mjs`, `tests/initialCredentialPolicy.test.ts`, `tests/maintenanceMode.test.ts`, `tests/maintenancePublicationGuard.test.ts`, `tests/nombresOcultosAdministracion.test.ts`, `tests/nombresOcultosAusencias.test.ts`, `tests/nombresOcultosCambios.test.ts`, `tests/nombresOcultosPatrullas.test.ts`, `tests/ownerMaintenanceRules.emulator.test.mjs`, `tests/ownerMaintenanceRules.test.mjs`, `tests/personalDisplayPrivacy.test.ts`, `tests/phase2OrdinaryAuthSuite.test.ts`, `tests/preparacionPdfYProgramacionMadrid.test.ts`, `tests/privacidadDescargasCuadrante.test.ts`, `tests/recuperacionAccesoGeneral.test.ts`, `tests/restablecimientoAdministrativoPassword.test.ts`, `tests/vercelServerlessEsmSuite.test.ts`, `tests/visualizacionCuadrantesAlias.test.ts`

### `1132e89e8659` · 2026-12-04 · Reject non-owner identities before account lookup
Archivos: `docs/restauracion-6c17fe0.md`, `server.ts`, `server/authMiddleware.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/e2e/app.spec.ts`

### `11e4316e5dee` · 2026-12-04 · Restore complete paginated absence incident history
Archivos: `docs/restauracion-6c17fe0.md`, `package.json`, `src/services/ausenciasService.ts`, `src/utils/readAllPages.ts`, `tests/firestoreQuotaResilience.test.ts`, `tests/historicoPaginado.test.ts`, `tests/ownerMaintenanceRules.emulator.test.mjs`

### `be6f9f2d4ecc` · 2026-12-04 · Enable owner schedule operations during maintenance
Archivos: `docs/restauracion-6c17fe0.md`, `package.json`, `src/components/cuadrante/CuadranteUSEdicionManualModal.tsx`, `src/constants/maintenance.ts`, `src/pages/CuadrantesPage.tsx`, `src/services/cuadranteService.ts`, `src/utils/edicionServicioUS.ts`, `tests/e2e/app.spec.ts`, `tests/edicionServicioUS.test.ts`, `tests/maintenancePublicationGuard.test.ts`

### `e4144cc68310` · 2026-12-04 · Exercise confirmed owner schedule publication
Archivos: `tests/e2e/app.spec.ts`, `tests/ownerMaintenanceRules.emulator.test.mjs`

### `752c35f2050e` · 2026-12-04 · Verify conflicting schedule edits and document maintenance operations
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/plan-pruebas-y-despliegue-controlado.md`, `docs/restauracion-6c17fe0.md`, `src/services/cuadranteService.ts`, `tests/e2e/app.spec.ts`

### `d4e460900fb8` · 2026-12-04 · Test US schedule publication and compensation in maintenance
Archivos: `tests/e2e/app.spec.ts`

### `bd50a2665ca9` · 2026-12-04 · Prevent unverified maintenance recovery writes
Archivos: `docs/MAINTENANCE_MODE.md`, `docs/restauracion-6c17fe0.md`, `src/services/ausenciasUSService.ts`, `src/services/compensacionImaginariasUSService.ts`, `tests/e2e/app.spec.ts`, `tests/firestoreQuotaResilience.test.ts`, `tests/pr1AuditRemediation.test.ts`

### `a753cb1ab195` · 2026-12-04 · Evitar escritura de solicitudes al consultar caché
Archivos: `docs/restauracion-6c17fe0.md`, `package.json`, `src/services/cambiosService.ts`, `tests/lecturaSolicitudesSinEscritura.test.ts`

### `bd758454f75b` · 2026-12-04 · Proteger pendientes y constancias en mantenimiento
Archivos: `docs/restauracion-6c17fe0.md`, `firestore.maintenance.rules`, `firestore.owner-maintenance.rules`, `package.json`, `scripts/generateMaintenanceRules.mjs`, `server.ts`, `src/components/patrullas/PatrullasAuditModal.tsx`, `src/pages/AdminDashboardPage.tsx`, `src/services/cambiosService.ts`, `src/utils/persistenciaConfirmada.ts`, `tests/clientFirebaseLoginFlowSuite.test.ts`, `tests/e2e/app.spec.ts`, `tests/maintenanceRules.test.ts`, `tests/nombresOcultosPatrullas.test.ts`, `tests/ownerMaintenanceRules.emulator.test.mjs`, `tests/persistenciaConfirmada.test.ts`

### `3d045c0c412a` · 2026-12-04 · Verificar ausencias U.S. antes de generar
Archivos: `docs/restauracion-6c17fe0.md`, `package.json`, `src/services/ausenciasUSService.ts`, `src/utils/ausenciasUSGeneracion.ts`, `tests/ausenciasUSGeneracion.test.ts`, `tests/e2e/app.spec.ts`

### `4bbe3216aec1` · 2026-12-04 · Ocultar datos libres en historial y patrullas
Archivos: `docs/restauracion-6c17fe0.md`, `package.json`, `src/components/historial/AuditLogTable.tsx`, `src/components/patrullas/PatrullaDetalleModal.tsx`, `src/components/patrullas/PatrullasStatsPanel.tsx`, `src/pages/HistorialPage.tsx`, `tests/nombresOcultosHistorial.test.ts`

### `04ed65a7f0c5` · 2026-12-04 · Revalidar ausencias U.S. al publicar y proteger vistas
Archivos: `docs/restauracion-6c17fe0.md`, `src/pages/AdminDashboardPage.tsx`, `src/pages/PersonaDetailPage.tsx`, `src/services/ausenciasUSService.ts`, `src/services/cuadranteService.ts`, `src/services/cuadranteUSGeneratorService.ts`, `src/types/usTypes.ts`, `src/utils/ausenciasUSGeneracion.ts`, `tests/ausenciasUSGeneracion.test.ts`, `tests/e2e/app.spec.ts`, `tests/nombresOcultosAdministracion.test.ts`

### `0c4d4eaab71e` · 2026-12-04 · Archivar raiz previa de constancia en transaccion Admin
Archivos: `docs/restauracion-6c17fe0.md`, `server/firebaseAdminStore.ts`, `tests/firestore.distributed.emulator.test.ts`

### `ed3025fcaf5a` · 2026-12-04 · Reconocer denominaciones historicas de unidad U.S.
Archivos: `docs/restauracion-6c17fe0.md`, `src/utils/validators.ts`, `tests/conciliacionPlantillaMantenimiento.test.ts`

### `7b886d05ccfe` · 2026-12-04 · Revert "Reconocer denominaciones historicas de unidad U.S."
Archivos: `docs/restauracion-6c17fe0.md`, `src/utils/validators.ts`, `tests/conciliacionPlantillaMantenimiento.test.ts`

### `b990858e3b88` · 2026-12-04 · Documentar incompatibilidad historica y pruebas de constancias
Archivos: `docs/restauracion-6c17fe0.md`
