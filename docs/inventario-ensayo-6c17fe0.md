# Inventario del ensayo aislado de restauración

**No es el candidato definitivo ni la aplicación lista para producción.** Esta medición corresponde al ensayo sintético después de incorporar las adaptaciones parciales de patrullas, no a la rama desplegable. Se compara el contenido byte a byte de `src` del ensayo con `6c17fe0`; no incluye servidor, reglas, configuración, recursos, pruebas ni datos.

- 37 archivos históricos idénticos.
- 97 archivos históricos sustituidos o modificados.
- 10 archivos históricos ausentes del ensayo.
- 35 archivos añadidos respecto al histórico.
- Frente al árbol local de trabajo, 7 archivos `src` tienen contenido distinto; 0 solo están en el ensayo y 0 solo están en el árbol local.

Se mantiene deliberadamente una parte importante de infraestructura posterior, de modo que esto **no es una restauración integral ni una justificación de que todas las diferencias sean indispensables**. Antes de proponer una fusión deben revisarse las diferencias, eliminar las no necesarias y probar el resultado. No se han desplegado reglas ni modificado datos reales.

## Históricos idénticos

- `src/components/PlanificadorDia10USCard.tsx`
- `src/components/ciclos/NuevoCicloModal.tsx`
- `src/components/common/Modal.tsx`
- `src/components/common/StatCard.tsx`
- `src/components/configuracion/AvisoProgramadoCuadrantesModal.tsx`
- `src/components/configuracion/EmailPersonalConfigPanel.tsx`
- `src/components/cuadrante/CuadranteSimulacionView.tsx`
- `src/components/cuadrante/CuadranteValidacionPanel.tsx`
- `src/components/excel/ExcelPreview.tsx`
- `src/components/excel/ExcelSimulationView.tsx`
- `src/components/excel/ExcelUploader.tsx`
- `src/components/historial/AuditLogTable.tsx`
- `src/components/notificaciones/PushNotificationPrompt.tsx`
- `src/components/personal/PersonaFilters.tsx`
- `src/components/rotacion/OrdenRotacionModal.tsx`
- `src/firebase/errors.ts`
- `src/index.css`
- `src/main.tsx`
- `src/pages/ConfiguracionPage.tsx`
- `src/pages/HistorialPage.tsx`
- `src/pages/PersonaDetailPage.tsx`
- `src/pages/ProximamentePage.tsx`
- `src/services/bolsaDiasService.ts`
- `src/services/cuadranteComparisonService.ts`
- `src/services/cuadranteGeneratorService.ts`
- `src/services/cuadranteMetricsService.ts`
- `src/services/cuadranteUSCalendarHelper.ts`
- `src/services/cuadranteUSEquityHelper.ts`
- `src/services/cuadranteUSMetricsService.ts`
- `src/services/cuadranteUSNavidadHelper.ts`
- `src/services/diasEspecialesService.ts`
- `src/services/emailExportService.ts`
- `src/services/imaginariaStrategy.ts`
- `src/types/patrullaTypes.ts`
- `src/utils/dateUtils.ts`
- `src/utils/firestoreSanitizer.ts`
- `src/utils/formatters.ts`

## Históricos diferentes en el ensayo

- `src/App.tsx`
- `src/components/ausencias/AdminAusenciasUSModal.tsx`
- `src/components/ausencias/ComunicarAusenciaModal.tsx`
- `src/components/ausencias/DetalleDiasConsumidosModal.tsx`
- `src/components/ausencias/SolicitarAusenciaUSModal.tsx`
- `src/components/auth/AccesoUsuarioView.tsx`
- `src/components/auth/AltaPublicaView.tsx`
- `src/components/auth/CambiarPasswordModal.tsx`
- `src/components/auth/CompletarPerfilModal.tsx`
- `src/components/backups/RespaldosModuleView.tsx`
- `src/components/cambios/DetalleAprobacionCambioModal.tsx`
- `src/components/cambios/DocumentosCambioSection.tsx`
- `src/components/cambios/ResponderContraofertaModal.tsx`
- `src/components/cambios/SelectorTransparenteCandidatosUS.tsx`
- `src/components/cambios/SolicitarCambioModal.tsx`
- `src/components/cambios/VerDocumentoCambioModal.tsx`
- `src/components/common/Badge.tsx`
- `src/components/common/ErrorBoundary.tsx`
- `src/components/common/Header.tsx`
- `src/components/common/MobileNav.tsx`
- `src/components/common/Sidebar.tsx`
- `src/components/cuadrante/CuadranteEdicionManualModal.tsx`
- `src/components/cuadrante/CuadranteGeneralExcelView.tsx`
- `src/components/cuadrante/CuadranteImpresionA4Modal.tsx`
- `src/components/cuadrante/CuadranteMensualView.tsx`
- `src/components/cuadrante/CuadranteMetricasPanel.tsx`
- `src/components/cuadrante/CuadranteTableView.tsx`
- `src/components/cuadrante/CuadranteUSEdicionManualModal.tsx`
- `src/components/cuadrante/CuadranteUSMensualView.tsx`
- `src/components/cuadrante/CuadranteUSMetricasPanel.tsx`
- `src/components/cuadrante/CuadranteUSSimulacionView.tsx`
- `src/components/cuadrante/CuadranteUSTableView.tsx`
- `src/components/cuadrante/IncorporarUsuarioUGModal.tsx`
- `src/components/cuadrante/NavidadPromptModalUS.tsx`
- `src/components/cuentas/CompartirEnlaceAltaModal.tsx`
- `src/components/cuentas/CuentaModal.tsx`
- `src/components/cuentas/CuentaTable.tsx`
- `src/components/layout/AdminLayout.tsx`
- `src/components/notificaciones/NotificacionesModal.tsx`
- `src/components/patrullas/CrearPatrullaModal.tsx`
- `src/components/patrullas/PatrullaDetalleModal.tsx`
- `src/components/patrullas/PatrullasAuditModal.tsx`
- `src/components/patrullas/PatrullasModule.tsx`
- `src/components/patrullas/PatrullasStatsPanel.tsx`
- `src/components/patrullas/SustituirPatrullaModal.tsx`
- `src/components/personal/GenerarEnlaceModal.tsx`
- `src/components/personal/PersonaFormModal.tsx`
- `src/components/personal/PersonaTable.tsx`
- `src/components/personal/WhatsAppModal.tsx`
- `src/firebase/config.ts`
- `src/firebase/context.tsx`
- `src/pages/AdminDashboardPage.tsx`
- `src/pages/CuadrantesPage.tsx`
- `src/pages/CuentasPage.tsx`
- `src/pages/ImportarExcelPage.tsx`
- `src/pages/LoginPage.tsx`
- `src/pages/PersonalPage.tsx`
- `src/pages/UserPortalPage.tsx`
- `src/services/auditService.ts`
- `src/services/ausenciasService.ts`
- `src/services/ausenciasUSService.ts`
- `src/services/backupDataFilter.ts`
- `src/services/backupRestoreService.ts`
- `src/services/cambiosService.ts`
- `src/services/ciclosService.ts`
- `src/services/compensacionImaginariasUSService.ts`
- `src/services/cuadranteService.ts`
- `src/services/cuadranteUSGeneratorService.ts`
- `src/services/cuadranteUSValidatorService.ts`
- `src/services/cuadranteValidatorService.ts`
- `src/services/cuentasService.ts`
- `src/services/documentoCambioExcelService.ts`
- `src/services/emailAvisoManualService.ts`
- `src/services/emailCambioEnvioService.ts`
- `src/services/emailPersonalConfigService.ts`
- `src/services/emailProgramacionScheduleHelper.ts`
- `src/services/excelCuadranteExport.ts`
- `src/services/excelService.ts`
- `src/services/excelUSCuadranteExport.ts`
- `src/services/fcmTokenService.ts`
- `src/services/festivosUSService.ts`
- `src/services/gmailAuthService.ts`
- `src/services/notificacionesService.ts`
- `src/services/patrullaService.ts`
- `src/services/personasService.ts`
- `src/services/planificadorMensualUSService.ts`
- `src/services/pushNotificationService.ts`
- `src/services/rotacionService.ts`
- `src/services/seedService.ts`
- `src/services/whatsappService.ts`
- `src/types/backupTypes.ts`
- `src/types/index.ts`
- `src/types/usTypes.ts`
- `src/utils/credencialesHelper.ts`
- `src/utils/cryptoHelper.ts`
- `src/utils/ugNomenclatura.ts`
- `src/utils/validators.ts`

## Históricos ausentes en el ensayo

- `src/components/chat/ChatModal.tsx`
- `src/components/matriculas/MatriculaScannerModal.tsx`
- `src/components/matriculas/MatriculasModuleView.tsx`
- `src/pages/ChatPage.tsx`
- `src/services/chatService.ts`
- `src/services/matriculas/matriculaDataService.ts`
- `src/services/matriculas/matriculaNormalizerService.ts`
- `src/services/matriculas/matriculaScannerService.ts`
- `src/services/matriculas/matriculaSecurityGuard.ts`
- `src/types/matriculaTypes.ts`

## Añadidos desde el histórico

- `src/components/admin/RevisionAliasAdminPanel.tsx`
- `src/components/auth/AvisoProteccionDatosModal.tsx`
- `src/components/auth/ConsultaAvisoPrivacidadModal.tsx`
- `src/components/auth/MaintenanceView.tsx`
- `src/components/auth/MiPerfilAliasModal.tsx`
- `src/components/configuracion/ConsumoLecturasPanel.tsx`
- `src/components/cuentas/EntregaCredencialTemporalModal.tsx`
- `src/components/cuentas/RestauracionCredencialesPanel.tsx`
- `src/components/layout/DataAccessIssueBanner.tsx`
- `src/constants/dataIntegrity.ts`
- `src/constants/featureFlags.ts`
- `src/constants/maintenance.ts`
- `src/constants/proteccionDatosAviso.ts`
- `src/services/adminMaintenanceDiagnostics.ts`
- `src/services/authClientService.ts`
- `src/services/browserNotificationDeliveryService.ts`
- `src/services/conciliacionPlantillaMantenimiento.ts`
- `src/services/dataAccessDiagnostics.ts`
- `src/services/dataIntegrityInventoryService.ts`
- `src/services/dataLoadState.ts`
- `src/services/firestoreReadUsage.ts`
- `src/services/permutaCoverage.ts`
- `src/services/readUsageWindow.ts`
- `src/utils/aliasHelper.ts`
- `src/utils/ausenciaSobrevenidaValidator.ts`
- `src/utils/authIdentifierHelper.ts`
- `src/utils/cuadranteDisplayHelper.ts`
- `src/utils/cuadrantePrivacyMask.ts`
- `src/utils/documentoCambioText.ts`
- `src/utils/impersonationGuard.ts`
- `src/utils/nameMask.ts`
- `src/utils/passwordPolicy.ts`
- `src/utils/personalDisplayPrivacy.ts`
- `src/utils/projectedIdentity.ts`
- `src/utils/quadrantIdentityCoverage.ts`

## Contenido distinto respecto al árbol de trabajo

- `src/components/excel/ExcelUploader.tsx`
- `src/components/personal/PersonaFilters.tsx`
- `src/main.tsx`
- `src/pages/ConfiguracionPage.tsx`
- `src/pages/HistorialPage.tsx`
- `src/pages/PersonaDetailPage.tsx`
- `src/pages/ProximamentePage.tsx`

## Solo en el ensayo

Ninguno.

## Solo en el árbol de trabajo

Ninguno.

