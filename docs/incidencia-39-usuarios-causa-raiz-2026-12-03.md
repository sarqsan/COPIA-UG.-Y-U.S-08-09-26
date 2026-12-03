# Incidencia de 39 usuarios — causa raíz y corrección (2026-12-03)

## Resumen ejecutivo

**Causa raíz acreditada:** la aplicación dejó de exigir el Aviso de Privacidad v4 en cliente y servidor, pero **las reglas de Firestore no se publicaron**. Vercel despliega la aplicación; nunca publica `firestore.rules`.

Las reglas anteriores conservadas en `tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules` exigen `isDpAcceptedForUid` para toda lectura operativa. Como la reversión desactivó el registro de constancias, los 39 usuarios normales quedaron sin aceptación vigente y Firestore les devolvió `PERMISSION_DENIED`. El ADMIN que sí tenía constancia veía los datos con normalidad, lo que explica la diferencia de percepción.

**No es un problema de tamaño de lote ni de alias/enmascarado.** Esos mecanismos funcionan según su contrato. El fallo es de autorización de lectura y de diagnóstico.

## Evidencia reproducible

`tests/regresion39UsuariosReglas.emulator.test.ts` levanta el servidor Express real, el store Zero-IAM y 23 personas U.G. + 16 U.S. contra el emulador:

| Fase | ADMIN | Usuario U.G. | Usuario U.S. |
|---|---|---|---|
| Reglas antiguas (gate v4) | 200, 39 fichas | 403 `FIRESTORE_PERMISSION_DENIED` | 403 `FIRESTORE_PERMISSION_DENIED` |
| Reglas corregidas (`firestore.rules`) | 200, 39 fichas | 200, 23 fichas | 200, 16 fichas |

La consulta REST cruda contra `directorio_operativo` confirma `403 PERMISSION_DENIED` para ambos usuarios ordinarios bajo las reglas antiguas. Tras aplicar las reglas corregidas no hay etiquetas neutras ni mezcla de unidades.

La sincronización ADMIN de las 39 proyecciones ya se había comprobado correcta en emulador (`directorioCount=39`, `directorioActualizadosCount=39`); el tamaño no explica el fallo.

## Por qué se veía como «usuarios neutros» y no como error

1. El endpoint `/api/personas/directorio-operativo` convertía cualquier excepción en HTTP 500 genérico.
2. `fetchOperationalPersonasDirectoryViaServer` sólo conservaba el texto del error, sin código estable.
3. `personasService` caía a caché local sanitizada; si había datos, marcaba `cached`, y si no, error genérico.
4. Cuadrantes y permutas completan IDs desde servicios con etiquetas neutras cuando el directorio llega incompleto. Es un respaldo intencionado, pero sin un diagnóstico visible parecía un problema de alias.
5. El aviso de carga sólo bloqueaba el envío si la lista estaba vacía; una caché parcial podía seguir pareciendo válida.

## Corrección aplicada en esta rama

### Diagnóstico de permisos
- Nuevo `server/firestoreAccessError.ts`: clasifica `PERMISSION_DENIED` como HTTP 403 con código estable `FIRESTORE_PERMISSION_DENIED`, sin exponer rutas, tokens ni datos personales. Mantiene cuota como 503 y errores no clasificables como 500.
- `server.ts`: `/api/personas/directorio-operativo` y `/api/admin/indices/sincronizar` devuelven `code` + `httpStatus` correctos.
- `src/services/authClientService.ts`: conserva `httpStatus` y `code` del servidor.
- `src/services/dataAccessDiagnostics.ts`: reconoce `FIRESTORE_PERMISSION_DENIED`.
- `src/services/personasService.ts`: el estado de carga distingue denegación de reglas de una caída de red; la caché se presenta explícitamente como incompleta.
- `src/pages/UserPortalPage.tsx`: muestra `DataAccessIssueBanner` también a usuarios ordinarios.

### Permutas seguras

`src/components/cambios/SolicitarCambioModal.tsx` bloquea el envío siempre que `dataLoadNotice` indique datos no fiables, **aunque exista caché parcial**. No se puede afirmar disponibilidad completa con datos incompletos.

### Mantenimiento ADMIN visible

- Nuevo `src/services/adminMaintenanceDiagnostics.ts`.
- `src/components/layout/AdminLayout.tsx`: un fallo de sincronización ya no se descarta en silencio; muestra aviso y botón «Reintentar sincronización».

### Publicación verificable de reglas

- `scripts/deployFirestoreRules.mjs`: compila, publica y verifica por SHA-256 el ruleset de la base nombrada usando la API oficial de Firebase Rules. No lee ni escribe documentos.
- `.github/workflows/firestore-rules-deploy.yml`: publicación manual protegida por entorno `firebase_rules_deploy` y confirmación `PUBLICAR_REGLAS`. Sin credencial no publica y avisa.

## Acción requerida en producción (propietario)

1. **Publicar `firestore.rules` de esta rama** en la base `ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13`.
   - Automático: configurar `FIREBASE_SERVICE_ACCOUNT_JSON` en el entorno protegido `firebase_rules_deploy` y ejecutar el workflow «Publicar y verificar reglas Firestore».
   - Manual: Firebase Console → base nombrada → Reglas → pegar `firestore.rules` → Publicar.
   - CLI: `firebase deploy --only firestore:rules --project startup-sanctuary-sln7n`.
2. Verificar que el SHA-256 publicado coincide con:
   `01e48da58e05206664417ab2faf60cdea9f210575f110ec4c6c3ef64fd18e98a`.
3. Fusionar/desplegar la aplicación para que el diagnóstico nuevo quede visible.
4. Con una cuenta ordinaria real: comprobar que el directorio devuelve 23 U.G. o 16 U.S., sin etiquetas neutras, y que cuadrantes/permutas muestran compañeros reales.

**No se han ejecutado escrituras, restauraciones, activaciones, cambios de cuentas ni despliegues productivos desde esta sesión.**